// 开发者 API Key 引擎（开启 site.apiKeys / site.mcp 后）：明文只出现一次、活跃 Key 原子上限、吊销即时失效、
// 封禁 / 注销联动、导出不含 key_hash、Query 传 Key 拦截、未付费用户 Turnstile 门禁、扣费竞态整批回滚。
// 默认关闭时的行为见 developer-api.test.ts。
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { site } from '#/config/site'
import {
  apiKeyConfig,
  apiKeyDailyChargeStatements,
  apiKeyPattern,
  DEFAULT_API_KEY_CONFIG,
  generateApiKey,
  timingSafeEqualHex,
  utcDay,
  utcResetAt,
} from '#/server/api-keys'
import { app } from '#/server/app'
import { ledgerStatements } from '#/server/credits'
import { sha256Hex } from '#/server/util'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

vi.mock('#/server/notifications', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#/server/notifications')>()),
  notifyOrderPaid: async () => {},
  notifyDispute: async () => {},
}))

const ORIGIN = 'http://127.0.0.1:3000'
const PREFIX = site.apiKeys.prefix
const flags = { apiKeys: site.apiKeys as { enabled: boolean }, mcp: site.mcp as { enabled: boolean } }
const original = { apiKeys: flags.apiKeys.enabled, mcp: flags.mcp.enabled }

beforeAll(() => {
  flags.apiKeys.enabled = true
  flags.mcp.enabled = true
})
afterAll(() => {
  flags.apiKeys.enabled = original.apiKeys
  flags.mcp.enabled = original.mcp
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function setup(extraEnv: Record<string, unknown> = {}) {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON')
  migrate(sqlite)
  const env = {
    DB: d1Shim(sqlite) as unknown as D1Database,
    KV: kvShim(),
    MEDIA: {
      get: vi.fn(async () => null),
      put: async () => {},
      delete: async () => {},
      list: async () => ({ objects: [], truncated: false }),
    },
    VIDEO_QUEUE: { send: async () => {} },
    PAYMENT_PROVIDER: 'mock',
    VIDEO_PROVIDER: 'mock',
    MODERATION_PROVIDER: 'none',
    SESSION_SECRET: 's'.repeat(64),
    ADMIN_EMAILS: 'admin@example.com',
    APP_ENV: 'development',
    SITE_URL: ORIGIN,
    WAFFO_PRODUCTS: '{}',
    DODO_PRODUCTS: '{}',
    STRIPE_PRODUCTS: '{}',
    ...extraEnv,
  } as unknown as Env
  return { sqlite, env }
}

async function login(env: Env, email: string) {
  const res = await app.request(
    `${ORIGIN}/api/auth/dev-login`,
    { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ email, name: 'Dev' }) },
    env,
  )
  expect(res.status).toBe(200)
  const data = (await res.json()) as { user: { id: string } }
  return { userId: data.user.id, cookie: (res.headers.get('set-cookie') ?? '').split(';')[0]! }
}

function session(env: Env, cookie: string, path: string, method = 'GET', body?: unknown) {
  return app.request(
    `${ORIGIN}${path}`,
    {
      method,
      headers: { origin: ORIGIN, cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    env,
  )
}

async function createKey(env: Env, cookie: string, body: Record<string, unknown> = { name: 'My laptop' }) {
  const res = await session(env, cookie, '/api/account/api-keys', 'POST', body)
  return { res, json: (await res.json()) as { apiKey: { id: string; keyPrefix: string }; secretKey: string; error?: string } }
}

function bearer(env: Env, path: string, key: string, body?: unknown) {
  return app.request(
    `${ORIGIN}${path}`,
    {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    env,
  )
}

function mcpCall(env: Env, key: string, name: string, args: Record<string, unknown>) {
  return app.request(
    `${ORIGIN}/mcp`,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } }),
    },
    env,
  )
}

function insertOrder(sqlite: DatabaseSync, userId: string, id: string, status: 'paid' | 'refunded') {
  sqlite
    .prepare(
      `INSERT INTO orders (id, user_id, package_id, credits, amount_cents, currency, provider, status, created_at, updated_at)
       VALUES (?, ?, 'starter', 30, 599, 'usd', 'mock', ?, '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z')`,
    )
    .run(id, userId, status)
}

describe('Key 格式、熵与常量时间比对', () => {
  it('<prefix> + 43 字符 base64url（32 字节 CSPRNG），展示前缀 18 字符，库里只存 SHA-256', async () => {
    expect(apiKeyConfig()).toEqual({
      enabled: true,
      prefix: PREFIX,
      maxActivePerUser: 5,
      defaultDailyCreditLimit: 20,
      maxDailyCreditLimit: 1000,
      defaultScopes: ['account:read'],
    })
    // 共用层兜底保持关闭，只给通用的 account:read
    expect(DEFAULT_API_KEY_CONFIG).toMatchObject({ enabled: false, defaultScopes: ['account:read'] })
    const keys = await Promise.all(Array.from({ length: 64 }, () => generateApiKey()))
    for (const key of keys) {
      expect(key.fullKey).toMatch(apiKeyPattern())
      expect(key.fullKey).toHaveLength(PREFIX.length + 43)
      expect(key.keyPrefix).toBe(key.fullKey.slice(0, 18))
      expect(key.keyHash).toBe(await sha256Hex(key.fullKey))
    }
    expect(new Set(keys.map((k) => k.fullKey)).size).toBe(64)
    expect(apiKeyPattern().test(`${PREFIX}short`)).toBe(false)
    expect(apiKeyPattern().test(`other_live_${'a'.repeat(43)}`)).toBe(false)
  })

  it('timingSafeEqualHex：等长相等才为 true，长度不同直接 false', () => {
    const a = 'ab'.repeat(32)
    expect(timingSafeEqualHex(a, a)).toBe(true)
    expect(timingSafeEqualHex(a, `${'ab'.repeat(31)}ac`)).toBe(false)
    expect(timingSafeEqualHex(a, a.slice(2))).toBe(false)
  })

  it('UTC 自然日与重置时间', () => {
    expect(utcDay('2026-12-16T23:59:58.000Z')).toBe('2026-12-16')
    expect(utcResetAt('2026-12-16T23:59:58.000Z')).toBe('2026-12-17T00:00:00.000Z')
    expect(utcResetAt('2026-12-31T10:00:00.000Z')).toBe('2027-01-01T00:00:00.000Z')
  })
})

describe('Key 生命周期', () => {
  it('创建只返回一次明文，列表 / 导出不含 key_hash 与明文；第 6 把活跃 Key 409', async () => {
    const { env, sqlite } = setup()
    const user = await login(env, 'keys@example.com')
    const first = await createKey(env, user.cookie, { name: 'Laptop', dailyCreditLimit: 50 })
    expect(first.res.status).toBe(201)
    expect(first.res.headers.get('cache-control')).toBe('private, no-store')
    expect(first.json.secretKey).toMatch(apiKeyPattern())
    expect(first.json.apiKey).toMatchObject({ name: 'Laptop', keyPrefix: first.json.secretKey.slice(0, 18), dailyCreditLimit: 50 })
    expect(JSON.stringify(first.json.apiKey)).not.toContain(first.json.secretKey)
    const stored = sqlite.prepare('SELECT key_hash, scopes FROM api_keys WHERE id = ?').get(first.json.apiKey.id) as { key_hash: string; scopes: string }
    expect(stored.key_hash).toBe(await sha256Hex(first.json.secretKey))
    expect(stored.scopes).toBe(site.apiKeys.defaultScopes.join(','))

    for (let i = 2; i <= 5; i += 1) expect((await createKey(env, user.cookie, { name: `Key ${i}` })).res.status).toBe(201)
    const sixth = await createKey(env, user.cookie, { name: 'Key 6' })
    expect(sixth.res.status).toBe(409)
    expect(sixth.json.error).toBe('api_key_limit_reached')

    const list = await session(env, user.cookie, '/api/account/api-keys')
    const listText = await list.text()
    const listed = JSON.parse(listText) as { apiKeys: unknown[]; maxActiveKeys: number; requireCaptcha: boolean }
    expect(listed.apiKeys).toHaveLength(5)
    expect(listed.maxActiveKeys).toBe(5)
    expect(listed.requireCaptcha).toBe(false)
    expect(listText).not.toMatch(/key_hash|keyHash/)
    expect(listText).not.toContain(first.json.secretKey)
    expect(listText).not.toContain(stored.key_hash)

    const exported = await session(env, user.cookie, '/api/account/export')
    expect(exported.status).toBe(200)
    const exportText = await exported.text()
    expect((JSON.parse(exportText) as { apiKeys: unknown[] }).apiKeys).toHaveLength(5)
    expect(exportText).toContain(first.json.apiKey.id)
    expect(exportText).not.toMatch(/key_hash|keyHash/)
    expect(exportText).not.toContain(stored.key_hash)
    expect(exportText).not.toContain(first.json.secretKey)

    // 吊销一把后可以再建
    expect((await session(env, user.cookie, `/api/account/api-keys/${first.json.apiKey.id}`, 'DELETE')).status).toBe(200)
    expect((await createKey(env, user.cookie, { name: 'Key 6' })).res.status).toBe(201)
  })

  it('并发创建 8 把：原子上限只放行 5 把', async () => {
    const { env, sqlite } = setup()
    const user = await login(env, 'burst@example.com')
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => createKey(env, user.cookie, { name: `Burst ${i}` })))
    expect(results.filter((r) => r.res.status === 201)).toHaveLength(5)
    expect(results.filter((r) => r.res.status === 409)).toHaveLength(3)
    expect(Number((sqlite.prepare('SELECT COUNT(*) AS n FROM api_keys WHERE revoked_at IS NULL').get() as { n: number }).n)).toBe(5)
  })

  it('非法名称 / 额度 400；PATCH 他人 Key 404；未登录 401、跨站 403', async () => {
    const { env } = setup()
    const a = await login(env, 'a@example.com')
    const b = await login(env, 'b@example.com')
    expect((await createKey(env, a.cookie, { name: '' })).json.error).toBe('invalid_name')
    expect((await createKey(env, a.cookie, { name: 'x'.repeat(65) })).json.error).toBe('invalid_name')
    expect((await createKey(env, a.cookie, { name: 'line\nbreak' })).json.error).toBe('invalid_name')
    expect((await createKey(env, a.cookie, { name: 'ok', dailyCreditLimit: 1001 })).json.error).toBe('invalid_daily_credit_limit')
    expect((await createKey(env, a.cookie, { name: 'ok', dailyCreditLimit: 1.5 })).json.error).toBe('invalid_daily_credit_limit')
    const key = (await createKey(env, a.cookie, { name: 'mine' })).json.apiKey
    expect((await session(env, b.cookie, `/api/account/api-keys/${key.id}`, 'PATCH', { dailyCreditLimit: 5 })).status).toBe(404)
    expect((await session(env, b.cookie, `/api/account/api-keys/${key.id}`, 'DELETE')).status).toBe(404)
    const ok = await session(env, a.cookie, `/api/account/api-keys/${key.id}`, 'PATCH', { dailyCreditLimit: 0, name: 'renamed' })
    expect(ok.status).toBe(200)
    expect(((await ok.json()) as { apiKey: { name: string; dailyCreditLimit: number } }).apiKey).toMatchObject({ name: 'renamed', dailyCreditLimit: 0 })
    const anon = await app.request(`${ORIGIN}/api/account/api-keys`, { headers: { origin: ORIGIN } }, env)
    expect(anon.status).toBe(401)
    const crossSite = await app.request(
      `${ORIGIN}/api/account/api-keys`,
      { method: 'POST', headers: { origin: 'https://evil.example', cookie: a.cookie, 'content-type': 'application/json' }, body: '{"name":"x"}' },
      env,
    )
    expect(crossSite.status).toBe(403)
  })

  it('Cookie 与 Bearer 隔离：Key 管理接口不认 Bearer；/api/v1 与 /mcp 不认会话 Cookie', async () => {
    const { env } = setup()
    const user = await login(env, 'isolation@example.com')
    const { json } = await createKey(env, user.cookie)
    // Bearer 访问会话接口：不会被当成登录用户
    expect((await bearer(env, '/api/account/api-keys', json.secretKey)).status).toBe(401)
    expect(((await (await bearer(env, '/api/me', json.secretKey)).json()) as { user: unknown }).user).toBeNull()
    expect((await bearer(env, '/api/account/export', json.secretKey)).status).toBe(401)
    // 只带会话 Cookie 调需 Key 的工具：按匿名处理，401 api_key_required
    const rest = await app.request(`${ORIGIN}/api/v1/account/status`, { headers: { cookie: user.cookie } }, env)
    expect(rest.status).toBe(401)
    expect(((await rest.json()) as { error: string }).error).toBe('api_key_required')
    const mcp = await app.request(
      `${ORIGIN}/mcp`,
      {
        method: 'POST',
        headers: { cookie: user.cookie, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_account_status', arguments: {} } }),
      },
      env,
    )
    expect(mcp.status).toBe(200)
    expect(((await mcp.json()) as { result: { structuredContent: { error: string } } }).result.structuredContent.error).toBe('api_key_required')
  })

  it('get_account_status：只返回余额与当日额度，不含邮箱；REST 与 MCP 同构', async () => {
    const { env } = setup()
    const user = await login(env, 'status@example.com')
    await env.DB.batch(ledgerStatements(env.DB, { userId: user.userId, delta: 12, reason: 'admin_adjust', idempotencyKey: 'status-grant' }))
    const { json } = await createKey(env, user.cookie, { name: 'Status', dailyCreditLimit: 7 })
    const rest = await bearer(env, '/api/v1/account/status', json.secretKey)
    expect(rest.status).toBe(200)
    expect(rest.headers.get('cache-control')).toBe('no-store')
    expect(rest.headers.get('x-robots-tag')).toBe('noindex')
    const restBody = (await rest.json()) as Record<string, unknown>
    expect(restBody).toMatchObject({
      credits: 12,
      apiKey: { name: 'Status', keyPrefix: json.apiKey.keyPrefix, scopes: ['account:read'], dailyCreditLimit: 7, dailyCreditsUsed: 0, dailyCreditsRemaining: 7 },
    })
    expect(JSON.stringify(restBody)).not.toContain('status@example.com')
    const generic = await bearer(env, '/api/v1/tools/get_account_status', json.secretKey, {})
    expect(await generic.json()).toEqual(restBody)
    const mcp = (await (await mcpCall(env, json.secretKey, 'get_account_status', {})).json()) as { result: { structuredContent: unknown; isError: boolean } }
    expect(mcp.result.isError).toBe(false)
    expect(mcp.result.structuredContent).toEqual(restBody)
    expect((await bearer(env, '/api/v1/tools/no_such_tool', json.secretKey, {})).status).toBe(404)
  })

  it('吊销后立即失效：REST 与 MCP 全部 401 + WWW-Authenticate', async () => {
    const { env } = setup()
    const user = await login(env, 'revoke@example.com')
    const { json } = await createKey(env, user.cookie)
    expect((await bearer(env, '/api/v1/account/status', json.secretKey)).status).toBe(200)
    const revoke = await session(env, user.cookie, `/api/account/api-keys/${json.apiKey.id}`, 'DELETE')
    expect(revoke.status).toBe(200)
    expect(((await revoke.json()) as { ok: boolean }).ok).toBe(true)
    expect((await bearer(env, '/api/v1/account/status', json.secretKey)).status).toBe(401)
    expect((await bearer(env, '/api/v1/tools/get_account_status', json.secretKey, {})).status).toBe(401)
    const res = await mcpCall(env, json.secretKey, 'get_account_status', {})
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toMatch(/^Bearer/)
    expect(((await res.json()) as { error: string }).error).toBe('invalid_api_key')
    const list = (await (await session(env, user.cookie, '/api/account/api-keys')).json()) as { apiKeys: { id: string; revokedAt: string | null }[] }
    expect(list.apiKeys.find((k) => k.id === json.apiKey.id)?.revokedAt).toBeTruthy()
  })

  it('格式非法 / 不存在的 Key 401，绝不降级为匿名；管理员封禁后 403，解封恢复', async () => {
    const { env } = setup()
    const user = await login(env, 'banned@example.com')
    const admin = await login(env, 'admin@example.com')
    const { json } = await createKey(env, user.cookie)
    expect((await bearer(env, '/api/v1/account/status', 'not-a-key')).status).toBe(401)
    expect((await bearer(env, '/api/v1/account/status', `${PREFIX}${'A'.repeat(43)}`)).status).toBe(401)
    expect((await app.request(`${ORIGIN}/api/v1/account/status`, { headers: { authorization: 'Basic abc' } }, env)).status).toBe(401)

    const ban = await session(env, admin.cookie, `/api/admin/users/${user.userId}/status`, 'POST', { status: 'banned' })
    expect(ban.status).toBe(200)
    const banned = await bearer(env, '/api/v1/account/status', json.secretKey)
    expect(banned.status).toBe(403)
    expect(((await banned.json()) as { error: string }).error).toBe('account_disabled')
    expect((await mcpCall(env, json.secretKey, 'get_account_status', {})).status).toBe(403)
    expect((await session(env, admin.cookie, `/api/admin/users/${user.userId}/status`, 'POST', { status: 'active' })).status).toBe(200)
    expect((await bearer(env, '/api/v1/account/status', json.secretKey)).status).toBe(200)
  })

  it('注销账号彻底删除 api_keys 与 api_key_daily_usage，旧 Key 401', async () => {
    const { env, sqlite } = setup()
    const user = await login(env, 'delete-me@example.com')
    const { json } = await createKey(env, user.cookie)
    sqlite
      .prepare(`INSERT INTO api_key_daily_usage (key_id, utc_day, credits_used, requests_count, updated_at) VALUES (?, '2026-12-16', 1, 1, 'x')`)
      .run(json.apiKey.id)
    const res = await session(env, user.cookie, '/api/account', 'DELETE')
    expect(res.status).toBe(200)
    const n = (sql: string) => Number((sqlite.prepare(sql).get() as { n: number }).n)
    expect(n('SELECT COUNT(*) AS n FROM api_keys')).toBe(0)
    expect(n('SELECT COUNT(*) AS n FROM api_key_daily_usage')).toBe(0)
    expect((await bearer(env, '/api/v1/account/status', json.secretKey)).status).toBe(401)
  })
})

describe('Query 传 Key 拦截与 Turnstile 门禁', () => {
  it('?api_key= / ?token= / 查询串含 Key 前缀（含百分号编码）一律 400 query_key_forbidden', async () => {
    const { env } = setup()
    const key = `${PREFIX}${'A'.repeat(43)}`
    const encodedPrefix = PREFIX.replace(/_/g, '%5F')
    for (const url of [
      `${ORIGIN}/api/v1/account/status?api_key=${key}`,
      `${ORIGIN}/api/v1/account/status?Token=abc`,
      `${ORIGIN}/api/v1/account/status?q=${key}`,
      `${ORIGIN}/api/v1/account/status?authorization=Bearer%20x`,
      `${ORIGIN}/api/v1/account/status?q=${encodedPrefix}${'A'.repeat(43)}`,
      `${ORIGIN}/api/v1/account/status?${encodedPrefix.toLowerCase()}=1`,
    ]) {
      const res = await app.request(url, {}, env)
      expect(res.status, url).toBe(400)
      expect(((await res.json()) as { error: string }).error).toBe('query_key_forbidden')
    }
    const mcp = await app.request(
      `${ORIGIN}/mcp?token=abc`,
      { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' },
      env,
    )
    expect(mcp.status).toBe(400)
    expect(((await mcp.json()) as { error: string }).error).toBe('query_key_forbidden')
    // 普通参数不受影响
    const user = await login(env, 'query@example.com')
    const { json } = await createKey(env, user.cookie)
    expect((await bearer(env, '/api/v1/account/status?lang=en', json.secretKey)).status).toBe(200)
  })

  it('启用 Turnstile：未付费用户不带 token 400 captcha_required，带有效 token 201；付费用户免验证码', async () => {
    const { env, sqlite } = setup({ TURNSTILE_SITE_KEY: '1x00000000000000000000AA', TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA' })
    const siteverify = vi.fn(async () => Response.json({ success: true }))
    vi.stubGlobal('fetch', siteverify)
    const free = await login(env, 'free@example.com')
    const list = (await (await session(env, free.cookie, '/api/account/api-keys')).json()) as { requireCaptcha: boolean }
    expect(list.requireCaptcha).toBe(true)
    const missing = await createKey(env, free.cookie, { name: 'No captcha' })
    expect(missing.res.status).toBe(400)
    expect(missing.json.error).toBe('captcha_required')
    expect(siteverify).not.toHaveBeenCalled()
    // 输入格式不对时不消耗 token
    expect((await createKey(env, free.cookie, { name: '', turnstileToken: 'tok' })).json.error).toBe('invalid_name')
    expect(siteverify).not.toHaveBeenCalled()
    const ok = await createKey(env, free.cookie, { name: 'With captcha', turnstileToken: 'tok' })
    expect(ok.res.status).toBe(201)
    expect(siteverify).toHaveBeenCalledTimes(1)

    const paid = await login(env, 'paid@example.com')
    insertOrder(sqlite, paid.userId, 'ord_paid', 'paid')
    const paidList = (await (await session(env, paid.cookie, '/api/account/api-keys')).json()) as { requireCaptcha: boolean }
    expect(paidList.requireCaptcha).toBe(false)
    expect((await createKey(env, paid.cookie, { name: 'Paid' })).res.status).toBe(201)
    expect(siteverify).toHaveBeenCalledTimes(1)
  })

  it('唯一订单已退款的用户仍视为未付费：requireCaptcha true，不带 token 400', async () => {
    const { env, sqlite } = setup({ TURNSTILE_SITE_KEY: '1x00000000000000000000AA', TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA' })
    const siteverify = vi.fn(async () => Response.json({ success: true }))
    vi.stubGlobal('fetch', siteverify)
    const refunded = await login(env, 'refunded@example.com')
    insertOrder(sqlite, refunded.userId, 'ord_refunded', 'refunded')
    const list = (await (await session(env, refunded.cookie, '/api/account/api-keys')).json()) as { requireCaptcha: boolean }
    expect(list.requireCaptcha).toBe(true)
    const missing = await createKey(env, refunded.cookie, { name: 'Refunded' })
    expect(missing.res.status).toBe(400)
    expect(missing.json.error).toBe('captcha_required')
    expect(siteverify).not.toHaveBeenCalled()
    expect((await createKey(env, refunded.cookie, { name: 'Refunded', turnstileToken: 'tok' })).res.status).toBe(201)
    expect(siteverify).toHaveBeenCalledTimes(1)
  })

  it('未付费用户吊销全部 Key 后再建，仍要过 Turnstile（每次新建都校验）', async () => {
    const { env } = setup({ TURNSTILE_SITE_KEY: '1x00000000000000000000AA', TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA' })
    const siteverify = vi.fn(async () => Response.json({ success: true }))
    vi.stubGlobal('fetch', siteverify)
    const free = await login(env, 'recreate@example.com')
    const first = await createKey(env, free.cookie, { name: 'First', turnstileToken: 'tok-1' })
    expect(first.res.status).toBe(201)
    expect((await session(env, free.cookie, `/api/account/api-keys/${first.json.apiKey.id}`, 'DELETE')).status).toBe(200)
    const missing = await createKey(env, free.cookie, { name: 'Recreated' })
    expect(missing.res.status).toBe(400)
    expect(missing.json.error).toBe('captcha_required')
    expect(siteverify).toHaveBeenCalledTimes(1)
    expect((await createKey(env, free.cookie, { name: 'Recreated', turnstileToken: 'tok-2' })).res.status).toBe(201)
    expect(siteverify).toHaveBeenCalledTimes(2)
  })
})

describe('封禁 / 吊销竞态：apiKeyDailyChargeStatements 整批原子回滚', () => {
  it('当天已有用量行时，鉴权后被封或 Key 被吊销，记账 0 行 → 整批回滚；超过日额度同样回滚', async () => {
    const { env, sqlite } = setup()
    const db = env.DB
    const user = await login(env, 'race@example.com')
    const { json } = await createKey(env, user.cookie, { name: 'Race', dailyCreditLimit: 3 })
    const keyId = json.apiKey.id
    const now = '2026-12-16T12:00:00.000Z'
    const day = utcDay(now)
    await db.batch(ledgerStatements(db, { userId: user.userId, delta: 10, reason: 'admin_adjust', idempotencyKey: 'race-grant' }))
    const balance = () => Number((sqlite.prepare('SELECT credits AS n FROM users WHERE id = ?').get(user.userId) as { n: number }).n)
    const used = () => Number((sqlite.prepare('SELECT credits_used AS n FROM api_key_daily_usage WHERE key_id = ? AND utc_day = ?').get(keyId, day) as { n: number }).n)
    const ledgerRows = () => Number((sqlite.prepare("SELECT COUNT(*) AS n FROM credit_ledger WHERE user_id = ? AND reason = 'generation'").get(user.userId) as { n: number }).n)
    const charge = (tag: string) =>
      db.batch([
        ...apiKeyDailyChargeStatements(db, { keyId, userId: user.userId, utcDay: day, credits: 1, now }),
        ...ledgerStatements(db, { userId: user.userId, delta: -1, reason: 'generation', refId: tag, idempotencyKey: `generation:${tag}` }),
      ])

    await charge('gen_ok_1')
    await charge('gen_ok_2')
    expect(used()).toBe(2)
    expect(balance()).toBe(8)
    expect(ledgerRows()).toBe(2)

    // 竞态 1：鉴权通过后管理员封号。旧用量行 2 ≤ 3 仍满足额度断言，必须靠 changes() = 1 与 users.status 拦住
    sqlite.prepare("UPDATE users SET status = 'banned' WHERE id = ?").run(user.userId)
    await expect(charge('gen_banned')).rejects.toThrow(/CHECK constraint/i)
    expect([used(), balance(), ledgerRows()]).toEqual([2, 8, 2])
    expect(Number((sqlite.prepare('SELECT COUNT(*) AS n FROM credit_guard').get() as { n: number }).n)).toBe(0)

    // 竞态 2：解封后 Key 在鉴权后被吊销，同样整批回滚
    sqlite.prepare("UPDATE users SET status = 'active' WHERE id = ?").run(user.userId)
    sqlite.prepare('UPDATE api_keys SET revoked_at = NULL WHERE id = ?').run(keyId)
    await charge('gen_ok_3')
    expect(used()).toBe(3)
    // 日额度 3 用完：第 4 次超额，整批回滚
    await expect(charge('gen_over')).rejects.toThrow(/CHECK constraint/i)
    expect([used(), balance(), ledgerRows()]).toEqual([3, 7, 3])
    sqlite.prepare('UPDATE api_keys SET revoked_at = ?, daily_credit_limit = 100 WHERE id = ?').run(now, keyId)
    await expect(charge('gen_revoked')).rejects.toThrow(/CHECK constraint/i)
    expect([used(), balance(), ledgerRows()]).toEqual([3, 7, 3])
  })
})
