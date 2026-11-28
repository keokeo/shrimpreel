// 注册赠送积分（免费额度）的 4 层防刷，只影响“送不送分”，不拦注册和付费：
// 1. 一次性/临时邮箱域名黑名单：照常注册、可以买积分包，但不发注册赠送（注重隐私的付费用户不受影响）；
// 2. 规范化邮箱去重：去掉 +tag 子地址、Gmail 忽略点号（googlemail.com 视同 gmail.com），
//    加盐 SHA-256 后存 users.bonus_email_hash（唯一索引），同一邮箱的别名只能领一次；
// 3. 同一 IPv4 / IPv6 /64 网段每 24 小时最多 MAX_SIGNUP_BONUSES_PER_IP_24H 次注册赠送（D1 计数 + KV 时间戳，取较大值）；
// 4. 付费用户识别：没有已付订单的用户提交生成时要过 Turnstile（站点配了 TURNSTILE_SITE_KEY 才生效），
//    付费用户和管理员免验证，见 src/server/app.ts 的 /api/generations 与 /api/me。
// 哈希的盐是 SESSION_SECRET：不存明文邮箱别名和 IP，换密钥后旧记录对不上（同 deletedEmailHash）。

import { sha256Hex } from './util'

export const MAX_SIGNUP_BONUSES_PER_IP_24H = 2
const IP_WINDOW_MS = 24 * 3600_000
const IP_WINDOW_TTL_SECONDS = 86_400

export const DISPOSABLE_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  '10minutemail.com',
  '10minutemail.net',
  '20minutemail.com',
  '33mail.com',
  'anonaddy.me',
  'bccto.me',
  'burnermail.io',
  'chacuo.net',
  'cock.li',
  'crazymailing.com',
  'deadaddress.com',
  'discard.email',
  'discardmail.com',
  'dispostable.com',
  'dropmail.me',
  'emailondeck.com',
  'emeil.in',
  'fakeinbox.com',
  'fakemail.net',
  'fakemailgenerator.com',
  'getairmail.com',
  'getnada.com',
  'grr.la',
  'guerrillamail.biz',
  'guerrillamail.com',
  'guerrillamail.de',
  'guerrillamail.info',
  'guerrillamail.net',
  'guerrillamail.org',
  'guerrillamailblock.com',
  'harakirimail.com',
  'inboxbear.com',
  'inboxkitten.com',
  'jetable.org',
  'linshi-email.com',
  'mailcatch.com',
  'maildrop.cc',
  'mailexpire.com',
  'mailforspam.com',
  'mailinator.com',
  'mailinator.net',
  'mailinator2.com',
  'mailnesia.com',
  'mailnull.com',
  'mailsac.com',
  'mailtemp.info',
  'meltmail.com',
  'mintemail.com',
  'moakt.com',
  'mohmal.com',
  'mytemp.email',
  'nada.email',
  'nowmymail.com',
  'pokemail.net',
  'sharklasers.com',
  'spam4.me',
  'spambox.us',
  'spamgourmet.com',
  'temp-mail.io',
  'temp-mail.org',
  'tempail.com',
  'tempinbox.com',
  'tempmail.com',
  'tempmail.de',
  'tempmail.net',
  'tempmail.org',
  'tempmail.plus',
  'tempmailo.com',
  'tempr.email',
  'throwaway.email',
  'throwawaymail.com',
  'tmpmail.net',
  'tmpmail.org',
  'trashmail.com',
  'trashmail.de',
  'trashmail.me',
  'trashmail.net',
  'wegwerfmail.de',
  'wegwerfmail.net',
  'yopmail.com',
  'yopmail.fr',
  'yopmail.net',
])

// 按域名及其上级域匹配（mx.mailinator.com 也算 mailinator.com）
export function isDisposableEmail(email: string): boolean {
  const at = email.lastIndexOf('@')
  if (at < 0) return false
  const domain = email
    .slice(at + 1)
    .trim()
    .toLowerCase()
    .replace(/\.+$/, '')
  if (!domain) return false
  const labels = domain.split('.')
  for (let i = 0; i < labels.length - 1; i += 1) {
    const candidate = labels.slice(i).join('.')
    if (DISPOSABLE_EMAIL_DOMAINS.has(candidate)) return true
  }
  return false
}

// 只用于赠送去重的规范化，不改变账户邮箱本身
export function canonicalBonusEmail(email: string): string {
  const clean = email.trim().toLowerCase()
  const at = clean.lastIndexOf('@')
  if (at <= 0) return clean
  let local = clean.slice(0, at)
  let domain = clean.slice(at + 1).replace(/\.+$/, '')

  if (domain === 'googlemail.com') domain = 'gmail.com'
  const plus = local.indexOf('+')
  if (plus >= 0) local = local.slice(0, plus)
  if (domain === 'gmail.com') local = local.replace(/\./g, '')
  return `${local}@${domain}`
}

export async function bonusEmailHash(env: Pick<Env, 'SESSION_SECRET'>, email: string): Promise<string> {
  return sha256Hex(`bonus-email:${env.SESSION_SECRET ?? ''}:${canonicalBonusEmail(email)}`)
}

// 本机地址（dev、e2e）不计入；IPv4 按单个地址计
export function normalizeIpSubnet(ip: string | null | undefined): string | null {
  const raw = ip?.trim().toLowerCase()
  if (!raw || raw === 'local' || raw === '127.0.0.1' || raw === '::1') return null
  if (!raw.includes(':')) return raw

  // IPv6 归一到 /64（前 4 组 16 位）：同一网段轮换接口标识也落进同一个桶
  const zoneStripped = raw.split('%')[0]!
  const doubleColon = zoneStripped.indexOf('::')
  let groups: string[]
  if (doubleColon >= 0) {
    const left = zoneStripped.slice(0, doubleColon).split(':').filter(Boolean)
    const right = zoneStripped.slice(doubleColon + 2).split(':').filter(Boolean)
    const missing = Math.max(0, 8 - left.length - right.length)
    groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right]
  } else {
    groups = zoneStripped.split(':')
  }
  if (groups.length < 4) return zoneStripped
  return groups
    .slice(0, 4)
    .map((g) => g.padStart(4, '0'))
    .join(':')
}

export async function signupIpHash(env: Pick<Env, 'SESSION_SECRET'>, ip: string | null | undefined): Promise<string | null> {
  const normalized = normalizeIpSubnet(ip)
  if (!normalized) return null
  return sha256Hex(`signup-ip:${env.SESSION_SECRET ?? ''}:${normalized}`)
}

export type SignupBonusDenialReason = 'disposable_email' | 'alias_claimed' | 'ip_cap'

// 注册时判断是否发放赠送。返回的 ipHash 总会写进 users.signup_ip_hash；emailHash 只在真正发放时写入 bonus_email_hash
export async function evaluateSignupBonus(
  env: Pick<Env, 'DB' | 'KV' | 'SESSION_SECRET'>,
  email: string,
  signupIp: string | null | undefined,
  nowIsoStr: string,
): Promise<{
  grantBonus: boolean
  reason?: SignupBonusDenialReason
  ipHash: string | null
  emailHash: string
}> {
  const [emailHash, ipHash] = await Promise.all([bonusEmailHash(env, email), signupIpHash(env, signupIp)])

  if (isDisposableEmail(email)) {
    return { grantBonus: false, reason: 'disposable_email', ipHash, emailHash }
  }

  // 单条原子 SQL 同时检查 users.bonus_email_hash、deleted_accounts.bonus_email_hash
  // 以及存量未回填老用户的规范化邮箱：配合 DELETE /api/account 的单 batch 事务，彻底消除两次查询间的 TOCTOU 窗口
  if (await bonusAliasClaimed(env.DB, email, emailHash)) {
    return { grantBonus: false, reason: 'alias_claimed', ipHash, emailHash }
  }

  if (ipHash) {
    const nowMs = Date.parse(nowIsoStr)
    const [d1Row, kvRaw] = await Promise.all([
      env.DB.prepare(
        'SELECT COUNT(*) AS n FROM users WHERE signup_ip_hash = ? AND bonus_email_hash IS NOT NULL AND created_at >= ?',
      )
        .bind(ipHash, ipWindowStart(nowIsoStr))
        .first<{ n: number }>(),
      readSignupIpStamps(env.KV, ipHash),
    ])
    const kvStamps = parseRecentTimestamps(kvRaw, nowMs - IP_WINDOW_MS)
    const recentBonuses = Math.max(d1Row?.n ?? 0, kvStamps.length)
    if (recentBonuses >= MAX_SIGNUP_BONUSES_PER_IP_24H) {
      return { grantBonus: false, reason: 'ip_cap', ipHash, emailHash }
    }
  }

  return { grantBonus: true, ipHash, emailHash }
}

function ipWindowStart(nowIsoStr: string) {
  return new Date(Date.parse(nowIsoStr) - IP_WINDOW_MS).toISOString()
}

// 第 3 层的原子兜底：和建号、发赠送放在同一个 db.batch 里，写入后同网段 24 小时内领过赠送的人数超过上限时
// credit_guard 的 CHECK (ok = 1) 失败，整个 batch 回滚（调用方降级为不送分建号）。
// 先读后写的 evaluateSignupBonus 挡不住同一时刻的并发注册，这条在事务里重新计数
export function signupIpGuardStatements(db: D1Database, ipHash: string | null, nowIsoStr: string): D1PreparedStatement[] {
  if (!ipHash) return []
  return [
    db
      .prepare(
        `INSERT INTO credit_guard (ok) SELECT COUNT(*) <= ? FROM users
         WHERE signup_ip_hash = ? AND bonus_email_hash IS NOT NULL AND created_at >= ?`,
      )
      .bind(MAX_SIGNUP_BONUSES_PER_IP_24H, ipHash, ipWindowStart(nowIsoStr)),
    db.prepare('DELETE FROM credit_guard'),
  ]
}

// 单条原子查询：在同一个 SQLite 快照里同时覆盖 users.bonus_email_hash、deleted_accounts.bonus_email_hash
// 和存量未写入 bonus_email_hash 的历史领分账号（按同一规则规范化邮箱并核对 signup_bonus 流水）。
// 与 DELETE /api/account 原子事务（匿名化 users + 写入 deleted_accounts）配合，注销前后任意时刻快照必命中其一
export async function bonusAliasClaimed(db: D1Database, email: string, emailHash: string): Promise<boolean> {
  const canonical = canonicalBonusEmail(email)
  const at = canonical.lastIndexOf('@')
  const local = at > 0 ? canonical.slice(0, at) : ''
  const domain = at > 0 ? canonical.slice(at + 1) : ''
  const domains = domain === 'gmail.com' ? ['gmail.com', 'googlemail.com'] : [domain]
  const row = await db
    .prepare(
      `WITH legacy AS (
         SELECT id,
           lower(substr(email, 1, instr(email, '@') - 1)) AS l,
           rtrim(lower(substr(email, instr(email, '@') + 1)), '.') AS d
         FROM users
         WHERE bonus_email_hash IS NULL AND instr(email, '@') > 1
           AND rtrim(lower(substr(email, instr(email, '@') + 1)), '.') IN (?2, ?3)
       )
       SELECT (
         EXISTS (SELECT 1 FROM users WHERE bonus_email_hash = ?1)
         OR EXISTS (SELECT 1 FROM deleted_accounts WHERE bonus_email_hash = ?1)
         OR (?4 != '' AND EXISTS (
           SELECT 1 FROM legacy c
           WHERE (CASE WHEN c.d IN ('gmail.com', 'googlemail.com')
                    THEN replace(CASE WHEN instr(c.l, '+') > 0 THEN substr(c.l, 1, instr(c.l, '+') - 1) ELSE c.l END, '.', '')
                    ELSE CASE WHEN instr(c.l, '+') > 0 THEN substr(c.l, 1, instr(c.l, '+') - 1) ELSE c.l END
                  END) = ?4
             AND EXISTS (SELECT 1 FROM credit_ledger WHERE user_id = c.id AND reason = 'signup_bonus')
         ))
       ) AS claimed`,
    )
    .bind(emailHash, domains[0] ?? '', domains[1] ?? domains[0] ?? '', local)
    .first<{ claimed: number }>()
  return Boolean(row?.claimed)
}

// 升级前已经领过注册赠送的老用户没有 bonus_email_hash（迁移拿不到加盐用的 SESSION_SECRET，没法回填）。
// 这里按同一规则把存量 users.email 在 SQL 里规范化（小写、去 +tag、Gmail/Googlemail 去点）再比对，
// 只看同域名、bonus_email_hash 为空、且流水里确实有 signup_bonus 的账户，防止老用户换别名再领一次
export async function legacyBonusAliasExists(db: D1Database, email: string): Promise<boolean> {
  const canonical = canonicalBonusEmail(email)
  const at = canonical.lastIndexOf('@')
  if (at <= 0) return false
  const local = canonical.slice(0, at)
  const domain = canonical.slice(at + 1)
  const domains = domain === 'gmail.com' ? ['gmail.com', 'googlemail.com'] : [domain]
  const hit = await db
    .prepare(
      `WITH c AS (
         SELECT id,
           lower(substr(email, 1, instr(email, '@') - 1)) AS l,
           rtrim(lower(substr(email, instr(email, '@') + 1)), '.') AS d
         FROM users
         WHERE bonus_email_hash IS NULL AND instr(email, '@') > 1
           AND rtrim(lower(substr(email, instr(email, '@') + 1)), '.') IN (?1, ?2)
       )
       SELECT 1 AS hit FROM c
       WHERE (CASE WHEN c.d IN ('gmail.com', 'googlemail.com')
                THEN replace(CASE WHEN instr(c.l, '+') > 0 THEN substr(c.l, 1, instr(c.l, '+') - 1) ELSE c.l END, '.', '')
                ELSE CASE WHEN instr(c.l, '+') > 0 THEN substr(c.l, 1, instr(c.l, '+') - 1) ELSE c.l END
              END) = ?3
         AND EXISTS (SELECT 1 FROM credit_ledger WHERE user_id = c.id AND reason = 'signup_bonus')
       LIMIT 1`,
    )
    .bind(domains[0], domains[1] ?? domains[0], local)
    .first<{ hit: number }>()
  return Boolean(hit)
}

// KV 只是加速与兜底，读写失败（限额、短暂故障）都不能让登录失败：读失败按“没有记录”处理，D1 计数和事务守卫照常生效
async function readSignupIpStamps(kv: KVNamespace | undefined, ipHash: string): Promise<string | null> {
  if (!kv) return null
  try {
    return await kv.get(`signup-ip:${ipHash}`)
  } catch (error) {
    console.warn('[anti-abuse] signup ip KV read failed, falling back to D1', error instanceof Error ? error.name : 'error')
    return null
  }
}

// 发放成功后记一笔 KV 时间戳：D1 计数之外的第二份记录。写失败只记日志，不影响已经完成的注册
export async function recordSignupIpBonus(kv: KVNamespace | undefined, ipHash: string | null, nowIsoStr: string): Promise<void> {
  if (!kv || !ipHash) return
  const key = `signup-ip:${ipHash}`
  const nowMs = Date.parse(nowIsoStr)
  try {
    const existing = parseRecentTimestamps(await kv.get(key), nowMs - IP_WINDOW_MS)
    existing.push(nowMs)
    await kv.put(key, JSON.stringify(existing.slice(-16)), { expirationTtl: IP_WINDOW_TTL_SECONDS })
  } catch (error) {
    console.warn('[anti-abuse] signup ip KV write failed', error instanceof Error ? error.name : 'error')
  }
}

function parseRecentTimestamps(raw: string | null, minMs: number): number[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= minMs)
  } catch {
    return []
  }
}

// 有过已付订单的用户视为付费用户（退款后不再算）
export async function userHasPaidOrder(db: D1Database, userId: string): Promise<boolean> {
  const hit = await db
    .prepare("SELECT 1 AS hit FROM orders WHERE user_id = ? AND status = 'paid' LIMIT 1")
    .bind(userId)
    .first<{ hit: number }>()
  return Boolean(hit)
}
