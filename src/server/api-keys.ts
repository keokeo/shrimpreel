// 开发者 API Key 引擎（模板共用层：只依赖 #/config/site 的 site.apiKeys 与 src/server 的通用模块，0 站点业务依赖）。
// 默认关闭：site.apiKeys.enabled = false 时管理接口 404，任何 Authorization 头都按无效 Key 401（不查库）。
// - Key 明文 = <prefix> + 43 字符 base64url（32 字节 CSPRNG），只在创建成功的那一次响应里返回；库里只存 SHA-256 hex 与 18 字符展示前缀
// - Bearer 校验：先正则过滤（格式不符不查库）→ SHA-256 → D1 按 key_hash 查未吊销 Key → crypto.subtle.timingSafeEqual 二次比对；不加载邮箱、余额等 PII
// - 限流：匿名按 IP（PUBLIC_LIMITER mcp-anon:<ip>），有效 Key 按 Key（api-rpm:<keyId>），非法 Key 按 IP 计失败（AUTH_LIMITER mcp-badkey:<ip>）
// - 每日积分熔断：api_key_daily_usage 与扣费同一个 db.batch，credit_guard 断言 changes() = 1 且 credits_used <= daily_credit_limit
// - Web 控制台管理接口 /api/account/api-keys：走现有会话 + 同源 CSRF；单用户活跃 Key 数原子上限；未付费用户每次新建都须过 Turnstile
import { Hono } from 'hono'
import { site } from '#/config/site'
import { userHasPaidOrder } from './anti-abuse'
import { rateLimit, readJson, requireUser } from './http'
import { failClosed } from './mcp/security'
import type { ApiKeyPrincipal } from './mcp/types'
import { turnstileSiteKey, verifyTurnstile } from './turnstile'
import type { AppContext } from './types'
import { ApiError, base64Url, createId, isCheckConstraintError, isProduction, nowIso, sha256Hex } from './util'

export interface ApiKeyConfig {
  readonly enabled: boolean
  readonly prefix: string
  readonly maxActivePerUser: number
  readonly defaultDailyCreditLimit: number
  readonly maxDailyCreditLimit: number
  // 新建 Key 写入的 scopes：站点在 site.apiKeys.defaultScopes 里按自己的工具声明，共用层只给通用的 account:read
  readonly defaultScopes: readonly string[]
}

// 站点没声明 site.apiKeys 时的兜底：保持关闭
export const DEFAULT_API_KEY_CONFIG: ApiKeyConfig = {
  enabled: false,
  prefix: 'sk_live_',
  maxActivePerUser: 5,
  defaultDailyCreditLimit: 20,
  maxDailyCreditLimit: 1000,
  defaultScopes: ['account:read'],
}

export const API_KEY_RANDOM_CHARS = 43
export const API_KEY_DISPLAY_LENGTH = 18
export const API_RPM_LIMIT = 60
export const API_GENERATE_RPM_LIMIT = 10
const LAST_USED_THROTTLE_MS = 60_000

export function apiKeyConfig(): ApiKeyConfig {
  const configured = (site as { apiKeys?: Partial<ApiKeyConfig> }).apiKeys
  return { ...DEFAULT_API_KEY_CONFIG, ...configured }
}

// 每次请求时读取（不在模块加载时缓存），关闭时 Bearer 鉴权与管理接口全部失效
export function apiKeysEnabled() {
  return apiKeyConfig().enabled === true
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function apiKeyPattern(prefix = apiKeyConfig().prefix) {
  return new RegExp(`^${escapeRegExp(prefix)}[A-Za-z0-9_-]{${API_KEY_RANDOM_CHARS}}$`)
}

export interface GeneratedApiKey {
  readonly fullKey: string
  readonly keyPrefix: string
  readonly keyHash: string
}

export async function generateApiKey(prefix = apiKeyConfig().prefix): Promise<GeneratedApiKey> {
  const raw = crypto.getRandomValues(new Uint8Array(32))
  const fullKey = `${prefix}${base64Url(raw)}`
  return { fullKey, keyPrefix: fullKey.slice(0, API_KEY_DISPLAY_LENGTH), keyHash: await sha256Hex(fullKey) }
}

function hexToBytes(hex: string) {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

// Workers 运行时提供 crypto.subtle.timingSafeEqual；Node（单测）没有时回退到逐字节异或
export function timingSafeEqualHex(a: string, b: string) {
  if (a.length !== b.length || a.length % 2 !== 0) return false
  const left = hexToBytes(a)
  const right = hexToBytes(b)
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (x: ArrayBufferView, y: ArrayBufferView) => boolean }
  if (typeof subtle.timingSafeEqual === 'function') return subtle.timingSafeEqual(left, right)
  let diff = 0
  for (let i = 0; i < left.length; i += 1) diff |= left[i]! ^ right[i]!
  return diff === 0
}

export function parseScopes(value: string | null | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((scope) => scope.trim())
    .filter(Boolean)
}

export function utcDay(now = nowIso()) {
  return now.slice(0, 10)
}

export function utcResetAt(now = nowIso()) {
  const next = new Date(`${utcDay(now)}T00:00:00.000Z`)
  next.setUTCDate(next.getUTCDate() + 1)
  return next.toISOString()
}

export interface AuthInput {
  readonly env: Env
  readonly request: Request
  readonly ip: string
  readonly waitUntil: (promise: Promise<unknown>) => void
}

interface ApiKeyLookupRow {
  id: string
  user_id: string
  name: string
  key_prefix: string
  key_hash: string
  scopes: string
  daily_credit_limit: number
  last_used_at: string | null
  role: string
  user_status: string
}

async function rejectBadKey(env: Env, ip: string): Promise<never> {
  if (env.AUTH_LIMITER) {
    const { success } = await env.AUTH_LIMITER.limit({ key: `mcp-badkey:${ip}` })
    if (!success) throw new ApiError(429, 'rate_limited')
  }
  throw new ApiError(401, 'invalid_api_key', 'The API key is invalid or has been revoked.')
}

// 没带 Authorization 头 → null（匿名）；带了就必须是有效 Key，否则 401 / 403，绝不静默降级成匿名
export async function authenticateBearer(input: AuthInput): Promise<ApiKeyPrincipal | null> {
  const header = input.request.headers.get('authorization')
  if (header === null) return null
  // 站点没开启 API Key：带了 Authorization 头一律按无效 Key 处理，不查库、不降级成匿名
  if (!apiKeysEnabled()) return rejectBadKey(input.env, input.ip)
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header)
  const token = match?.[1] ?? ''
  if (!apiKeyPattern().test(token)) return rejectBadKey(input.env, input.ip)
  const providedHash = await sha256Hex(token)
  const row = await failClosed('api-key-lookup', () =>
    input.env.DB.prepare(
      `SELECT k.id, k.user_id, k.name, k.key_prefix, k.key_hash, k.scopes, k.daily_credit_limit, k.last_used_at,
              u.role, u.status AS user_status
       FROM api_keys k
       JOIN users u ON u.id = k.user_id
       WHERE k.key_hash = ?1 AND k.revoked_at IS NULL
       LIMIT 1`,
    )
      .bind(providedHash)
      .first<ApiKeyLookupRow>(),
  )
  if (!row || !timingSafeEqualHex(providedHash, row.key_hash)) return rejectBadKey(input.env, input.ip)
  if (row.user_status !== 'active') throw new ApiError(403, 'account_disabled', 'This account is disabled.')
  const lastUsed = row.last_used_at ? Date.parse(row.last_used_at) : Number.NaN
  if (!Number.isFinite(lastUsed) || Date.now() - lastUsed >= LAST_USED_THROTTLE_MS) {
    input.waitUntil(
      input.env.DB.prepare('UPDATE api_keys SET last_used_at = ?1 WHERE id = ?2')
        .bind(nowIso(), row.id)
        .run()
        .catch((error: unknown) => console.warn('[api-keys] last_used_at update failed', error instanceof Error ? error.message : String(error))),
    )
  }
  return {
    keyId: row.id,
    userId: row.user_id,
    name: row.name,
    keyPrefix: row.key_prefix,
    scopes: parseScopes(row.scopes),
    dailyCreditLimit: Number(row.daily_credit_limit),
    userRole: row.role,
  }
}

// 每个 HTTP 请求一次：有效 Key 按 Key 计 60 RPM，匿名按 IP 计 60 RPM
export async function authenticateAndLimit(input: AuthInput): Promise<ApiKeyPrincipal | null> {
  const principal = await authenticateBearer(input)
  const key = principal ? `api-rpm:${principal.keyId}` : `mcp-anon:${input.ip}`
  await rateLimit(input.env.PUBLIC_LIMITER, key)
  return principal
}

export function hasScope(principal: ApiKeyPrincipal, scope: string) {
  return principal.scopes.includes(scope)
}

// §3.2(B) 前两步：Key 日额度累加（Key 未吊销且账号 active 才写）+ 日熔断不变量断言。调用方把它们和扣费放进同一个 db.batch。
// 两道 credit_guard 缺一不可：changes() = 1 保证这次确实记了账（Key 在检查后被吊销、账号被封时第一句命中 0 行，
// 当天已有的旧用量行不能替它放行）；第二道再确认记账后仍在日额度内，且 Key 未吊销、账号仍 active
export function apiKeyDailyChargeStatements(
  db: D1Database,
  input: { keyId: string; userId: string; utcDay: string; credits: number; now: string },
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `INSERT INTO api_key_daily_usage (key_id, utc_day, credits_used, requests_count, updated_at)
         SELECT ?1, ?2, ?3, 1, ?4
         WHERE EXISTS (
           SELECT 1 FROM api_keys k
           JOIN users u ON u.id = k.user_id
           WHERE k.id = ?1 AND k.user_id = ?5 AND k.revoked_at IS NULL AND u.status = 'active'
         )
         ON CONFLICT (key_id, utc_day) DO UPDATE SET
           credits_used = api_key_daily_usage.credits_used + excluded.credits_used,
           requests_count = api_key_daily_usage.requests_count + 1,
           updated_at = excluded.updated_at`,
      )
      .bind(input.keyId, input.utcDay, input.credits, input.now, input.userId),
    db.prepare('INSERT INTO credit_guard (ok) SELECT changes() = 1'),
    db
      .prepare(
        `INSERT INTO credit_guard (ok)
         SELECT EXISTS (
           SELECT 1 FROM api_key_daily_usage u
           JOIN api_keys k ON k.id = u.key_id
           JOIN users usr ON usr.id = k.user_id
           WHERE u.key_id = ?1 AND u.utc_day = ?2 AND k.user_id = ?3
             AND k.revoked_at IS NULL
             AND usr.status = 'active'
             AND u.credits_used <= k.daily_credit_limit
         )`,
      )
      .bind(input.keyId, input.utcDay, input.userId),
    db.prepare('DELETE FROM credit_guard'),
  ]
}

export async function apiKeyCreditsUsed(db: D1Database, keyId: string, day: string) {
  const used = await db
    .prepare('SELECT credits_used FROM api_key_daily_usage WHERE key_id = ?1 AND utc_day = ?2')
    .bind(keyId, day)
    .first<number>('credits_used')
  return Number(used ?? 0)
}

// ---------- Web 控制台：/api/account/api-keys ----------

interface ApiKeyRow {
  id: string
  name: string
  key_prefix: string
  scopes: string
  daily_credit_limit: number
  last_used_at: string | null
  revoked_at: string | null
  created_at: string
  credits_used_today?: number | null
}

export function publicApiKey(row: ApiKeyRow) {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.key_prefix,
    scopes: parseScopes(row.scopes),
    dailyCreditLimit: Number(row.daily_credit_limit),
    dailyCreditsUsedToday: Number(row.credits_used_today ?? 0),
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  }
}

const KEY_COLUMNS = `k.id, k.name, k.key_prefix, k.scopes, k.daily_credit_limit, k.last_used_at, k.revoked_at, k.created_at,
  (SELECT u.credits_used FROM api_key_daily_usage u WHERE u.key_id = k.id AND u.utc_day = ?2) AS credits_used_today`

function parseName(value: unknown) {
  if (typeof value !== 'string') throw new ApiError(400, 'invalid_name')
  const name = value.trim()
  // 控制字符（含换行、DEL）一律拒绝
  if (!name || [...name].length > 64 || /[\u0000-\u001f\u007f]/.test(name)) throw new ApiError(400, 'invalid_name')
  return name
}

function parseDailyLimit(value: unknown, fallback?: number) {
  if (value === undefined && fallback !== undefined) return fallback
  const max = apiKeyConfig().maxDailyCreditLimit
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) throw new ApiError(400, 'invalid_daily_credit_limit')
  return value
}

async function loadOwnKey(db: D1Database, userId: string, id: string) {
  return db
    .prepare(`SELECT ${KEY_COLUMNS} FROM api_keys k WHERE k.user_id = ?1 AND k.id = ?3`)
    .bind(userId, utcDay(), id)
    .first<ApiKeyRow>()
}

export const apiKeyRoutes = new Hono<AppContext>()

apiKeyRoutes.use('*', async (c, next) => {
  // 默认关闭：和没有这组路由时（app.ts 末尾的 /api/* 兜底）一样 404 not_found
  if (!apiKeysEnabled()) throw new ApiError(404, 'not_found')
  await next()
  c.res.headers.set('Cache-Control', 'private, no-store')
})

apiKeyRoutes.get('/', async (c) => {
  const user = requireUser(c)
  const day = utcDay()
  const db = c.env.DB
  const [active, revoked] = await db.batch<ApiKeyRow>([
    db.prepare(`SELECT ${KEY_COLUMNS} FROM api_keys k WHERE k.user_id = ?1 AND k.revoked_at IS NULL ORDER BY k.created_at DESC`).bind(user.id, day),
    db
      .prepare(`SELECT ${KEY_COLUMNS} FROM api_keys k WHERE k.user_id = ?1 AND k.revoked_at IS NOT NULL ORDER BY k.revoked_at DESC LIMIT 10`)
      .bind(user.id, day),
  ])
  const config = apiKeyConfig()
  return c.json({
    apiKeys: [...active!.results, ...revoked!.results].map(publicApiKey),
    utcDay: day,
    maxActiveKeys: config.maxActivePerUser,
    maxDailyCreditLimit: config.maxDailyCreditLimit,
    defaultDailyCreditLimit: config.defaultDailyCreditLimit,
    requireCaptcha: Boolean(turnstileSiteKey(c.env)) && user.role !== 'admin' && !(await userHasPaidOrder(db, user.id)),
  })
})

apiKeyRoutes.post('/', async (c) => {
  const user = requireUser(c)
  const ip = c.req.header('cf-connecting-ip')
  await rateLimit(c.env.AUTH_LIMITER, `apikey-create:${user.id}`)
  // 模板只有 Google 登录：正式环境要求账号绑定过 Google（开发登录建的账号不能建 Key）
  if (isProduction(c.env) && !user.google_sub) {
    throw new ApiError(403, 'api_key_verified_account_required')
  }
  const config = apiKeyConfig()
  const body = await readJson<{ name: string; dailyCreditLimit: number; turnstileToken: string }>(c)
  // 先校验输入格式，再消耗一次性 Turnstile token
  const name = parseName(body.name)
  const dailyCreditLimit = parseDailyLimit(body.dailyCreditLimit, config.defaultDailyCreditLimit)
  const db = c.env.DB
  // 防批量建号撸注册赠分：未付费的非管理员账号必须过人机验证；付费用户与管理员免验证码
  if (user.role !== 'admin' && !(await userHasPaidOrder(db, user.id))) {
    await verifyTurnstile(c.env, body.turnstileToken, ip)
  }
  const id = createId('key')
  const generated = await generateApiKey(config.prefix)
  const now = nowIso()
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO api_keys (id, user_id, name, key_prefix, key_hash, scopes, daily_credit_limit, revoked_at, last_used_at, created_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, NULL, ?8
           WHERE EXISTS (SELECT 1 FROM users WHERE id = ?2 AND status = 'active')
             AND (SELECT COUNT(*) FROM api_keys WHERE user_id = ?2 AND revoked_at IS NULL) < ?9`,
        )
        .bind(id, user.id, name, generated.keyPrefix, generated.keyHash, config.defaultScopes.join(','), dailyCreditLimit, now, config.maxActivePerUser),
      db.prepare('INSERT INTO credit_guard (ok) SELECT changes() = 1'),
      db.prepare('DELETE FROM credit_guard'),
    ])
  } catch (error) {
    if (isCheckConstraintError(error)) {
      const active = await db
        .prepare('SELECT COUNT(*) AS n FROM api_keys WHERE user_id = ? AND revoked_at IS NULL')
        .bind(user.id)
        .first<number>('n')
      if (Number(active ?? 0) >= config.maxActivePerUser) {
        throw new ApiError(
          409,
          'api_key_limit_reached',
          `Each account can keep at most ${config.maxActivePerUser} active API keys. Revoke an old key first.`,
        )
      }
      throw new ApiError(403, 'account_disabled')
    }
    throw error
  }
  const row = await loadOwnKey(db, user.id, id)
  return c.json({ apiKey: publicApiKey(row!), secretKey: generated.fullKey }, 201)
})

apiKeyRoutes.patch('/:id', async (c) => {
  const user = requireUser(c)
  await rateLimit(c.env.AUTH_LIMITER, `apikey-update:${user.id}`)
  const body = await readJson<{ dailyCreditLimit: number; name: string }>(c)
  const dailyCreditLimit = parseDailyLimit(body.dailyCreditLimit)
  const name = body.name === undefined ? null : parseName(body.name)
  const id = c.req.param('id')
  const result = await c.env.DB.prepare(
    `UPDATE api_keys SET daily_credit_limit = ?1, name = COALESCE(?2, name) WHERE id = ?3 AND user_id = ?4 AND revoked_at IS NULL`,
  )
    .bind(dailyCreditLimit, name, id, user.id)
    .run()
  if (!result.meta.changes) throw new ApiError(404, 'not_found')
  return c.json({ apiKey: publicApiKey((await loadOwnKey(c.env.DB, user.id, id))!) })
})

apiKeyRoutes.delete('/:id', async (c) => {
  const user = requireUser(c)
  const revokedAt = nowIso()
  const result = await c.env.DB.prepare('UPDATE api_keys SET revoked_at = ?1 WHERE id = ?2 AND user_id = ?3 AND revoked_at IS NULL')
    .bind(revokedAt, c.req.param('id'), user.id)
    .run()
  if (!result.meta.changes) throw new ApiError(404, 'not_found')
  return c.json({ ok: true, revokedAt })
})
