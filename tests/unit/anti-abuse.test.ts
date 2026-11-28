import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  MAX_SIGNUP_BONUSES_PER_IP_24H,
  bonusEmailHash,
  canonicalBonusEmail,
  evaluateSignupBonus,
  isDisposableEmail,
  normalizeIpSubnet,
  recordSignupIpBonus,
  signupIpHash,
  userHasPaidOrder,
} from '#/server/anti-abuse'
import { app } from '#/server/app'
import { upsertUser, type SignInProfile } from '#/server/auth'
import { sha256Hex } from '#/server/util'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

const SECRET = 'unit-test-session-secret-0123456789abcdef'
const NOW = '2026-11-20T08:00:00.000Z'

function setup() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON')
  migrate(sqlite)
  const kv = kvShim()
  // 注册赠送 5 积分，便于观察是否发放
  kv.store.set('settings:v1', JSON.stringify({ signupBonusCredits: 5 }))
  const env = { DB: d1Shim(sqlite), KV: kv, SESSION_SECRET: SECRET, ADMIN_EMAILS: '' } as unknown as Env
  return { sqlite, kv, env }
}

const profile = (email: string, signupIp: string | null, extra: Partial<SignInProfile> = {}): SignInProfile => ({
  email,
  name: null,
  picture: null,
  googleSub: `sub-${email}`,
  country: null,
  locale: null,
  signupIp,
  ...extra,
})

describe('第 1 层：一次性邮箱域名', () => {
  it('命中黑名单域名及其子域，忽略大小写与结尾的点；正常邮箱不受影响', () => {
    expect(isDisposableEmail('a@mailinator.com')).toBe(true)
    expect(isDisposableEmail('A@MX.Mailinator.COM.')).toBe(true)
    expect(isDisposableEmail('b@yopmail.fr')).toBe(true)
    expect(isDisposableEmail('c@gmail.com')).toBe(false)
    expect(isDisposableEmail('d@notmailinator.com')).toBe(false)
    expect(isDisposableEmail('no-at-sign')).toBe(false)
  })
})

describe('第 2 层：规范化邮箱去重', () => {
  it('去掉 +tag；Gmail 忽略点号，googlemail.com 视同 gmail.com；其他域名保留点号', () => {
    expect(canonicalBonusEmail(' John.Doe+promo@GMail.com ')).toBe('johndoe@gmail.com')
    expect(canonicalBonusEmail('john.doe@googlemail.com')).toBe('johndoe@gmail.com')
    expect(canonicalBonusEmail('john.doe+x@example.com')).toBe('john.doe@example.com')
    expect(canonicalBonusEmail('weird')).toBe('weird')
  })

  it('哈希加盐：同一邮箱的别名哈希相同，换 SESSION_SECRET 后不同，且不含明文', async () => {
    const a = await bonusEmailHash({ SESSION_SECRET: SECRET }, 'j.doe+1@gmail.com')
    const b = await bonusEmailHash({ SESSION_SECRET: SECRET }, 'jdoe@googlemail.com')
    const c = await bonusEmailHash({ SESSION_SECRET: 'another-secret-0123456789abcdef0123' }, 'jdoe@gmail.com')
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a).toMatch(/^[a-f0-9]{64}$/)
  })
})

describe('第 3 层：同网段 24 小时上限', () => {
  it('IPv4 按单个地址；IPv6 归一到 /64（含 :: 缩写与 zone）；本机地址不计', () => {
    expect(normalizeIpSubnet('203.0.113.7')).toBe('203.0.113.7')
    expect(normalizeIpSubnet('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:0db8:0001:0002')
    expect(normalizeIpSubnet('2001:DB8:1:2::1')).toBe('2001:0db8:0001:0002')
    expect(normalizeIpSubnet('2001:db8::1%eth0')).toBe('2001:0db8:0000:0000')
    for (const local of [null, undefined, '', 'local', '127.0.0.1', '::1']) expect(normalizeIpSubnet(local)).toBeNull()
  })

  it('同一 /64 内轮换接口标识得到同一个哈希', async () => {
    const env = { SESSION_SECRET: SECRET }
    expect(await signupIpHash(env, '2001:db8:1:2::a')).toBe(await signupIpHash(env, '2001:db8:1:2:ffff::b'))
    expect(await signupIpHash(env, '2001:db8:1:3::a')).not.toBe(await signupIpHash(env, '2001:db8:1:2::a'))
    expect(await signupIpHash(env, '127.0.0.1')).toBeNull()
  })

  it('KV 记录的时间戳只保留 24 小时内的，超过上限后拒绝；D1 计数与 KV 取较大值', async () => {
    const { env, kv } = setup()
    const ipHash = (await signupIpHash(env, '198.51.100.9'))!
    for (let i = 0; i < MAX_SIGNUP_BONUSES_PER_IP_24H; i++) await recordSignupIpBonus(env.KV, ipHash, NOW)
    const stored = JSON.parse(kv.store.get(`signup-ip:${ipHash}`)!) as number[]
    expect(stored).toHaveLength(MAX_SIGNUP_BONUSES_PER_IP_24H)
    expect(await evaluateSignupBonus(env, 'fresh@example.com', '198.51.100.9', NOW)).toMatchObject({ grantBonus: false, reason: 'ip_cap', ipHash })
    // 25 小时后窗口滚出
    const later = new Date(Date.parse(NOW) + 25 * 3600_000).toISOString()
    expect(await evaluateSignupBonus(env, 'fresh@example.com', '198.51.100.9', later)).toMatchObject({ grantBonus: true })
  })
})

describe('upsertUser 接入：只影响送不送分，不拦注册', () => {
  let ctx: ReturnType<typeof setup>
  beforeEach(() => {
    ctx = setup()
  })
  const row = (id: string) =>
    ctx.sqlite.prepare('SELECT credits, signup_ip_hash, bonus_email_hash FROM users WHERE id = ?').get(id) as {
      credits: number
      signup_ip_hash: string | null
      bonus_email_hash: string | null
    }

  it('临时邮箱照常注册但 0 赠送积分，也不占用规范化邮箱', async () => {
    const user = await upsertUser(ctx.env, profile('privacy@mailinator.com', '203.0.113.1'))
    expect(row(user.id)).toMatchObject({ credits: 0, bonus_email_hash: null })
    expect(row(user.id).signup_ip_hash).toMatch(/^[a-f0-9]{64}$/)
  })

  it('同一邮箱的 +tag / Gmail 点号别名只有第一个领到赠送', async () => {
    const first = await upsertUser(ctx.env, profile('jane.doe@gmail.com', '203.0.113.2'))
    const alias = await upsertUser(ctx.env, profile('janedoe+again@gmail.com', '203.0.113.3'))
    expect(row(first.id).credits).toBe(5)
    expect(row(first.id).bonus_email_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(row(alias.id)).toMatchObject({ credits: 0, bonus_email_hash: null })
  })

  it(`同一 IPv4 24 小时内只有前 ${MAX_SIGNUP_BONUSES_PER_IP_24H} 个新账号领到赠送；IPv6 按 /64 计`, async () => {
    const credits: number[] = []
    for (let i = 0; i < MAX_SIGNUP_BONUSES_PER_IP_24H + 1; i++) {
      credits.push(row((await upsertUser(ctx.env, profile(`v4-${i}@example.com`, '198.51.100.20'))).id).credits)
    }
    expect(credits).toEqual([...Array(MAX_SIGNUP_BONUSES_PER_IP_24H).fill(5), 0])

    const v6: number[] = []
    for (let i = 0; i < MAX_SIGNUP_BONUSES_PER_IP_24H + 1; i++) {
      v6.push(row((await upsertUser(ctx.env, profile(`v6-${i}@example.com`, `2001:db8:aa:bb::${i + 1}`))).id).credits)
    }
    expect(v6).toEqual([...Array(MAX_SIGNUP_BONUSES_PER_IP_24H).fill(5), 0])
    // 另一个网段不受影响
    expect(row((await upsertUser(ctx.env, profile('other-net@example.com', '198.51.100.21'))).id).credits).toBe(5)
  })

  it('没有 IP（dev 登录、本机）时只做邮箱两层检查；老用户再登录不受影响', async () => {
    const a = await upsertUser(ctx.env, profile('no-ip-a@example.com', null))
    const b = await upsertUser(ctx.env, profile('no-ip-b@example.com', null))
    const c = await upsertUser(ctx.env, profile('no-ip-c@example.com', null))
    expect([a, b, c].map((u) => row(u.id).credits)).toEqual([5, 5, 5])
    expect(row(a.id).signup_ip_hash).toBeNull()
    expect((await upsertUser(ctx.env, profile('no-ip-a@example.com', '198.51.100.30'))).id).toBe(a.id)
    expect(row(a.id).credits).toBe(5)
  })

  it('注册赠送为 0 时不做检查、不写哈希', async () => {
    ctx.kv.store.set('settings:v1', JSON.stringify({ signupBonusCredits: 0 }))
    const user = await upsertUser(ctx.env, profile('zero@example.com', '198.51.100.40'))
    expect(row(user.id)).toEqual({ credits: 0, signup_ip_hash: null, bonus_email_hash: null })
  })

  it('同一规范化邮箱并发注册抢到唯一索引时，后到的降级为不送分建号', async () => {
    const first = await upsertUser(ctx.env, profile('race@example.com', null))
    // 模拟并发：评估时还没看到对方，插入时才撞上 bonus_email_hash 唯一索引
    const emailHash = await bonusEmailHash(ctx.env, 'race+2@example.com')
    expect(row(first.id).bonus_email_hash).toBe(emailHash)
    ctx.sqlite.exec(`UPDATE users SET bonus_email_hash = NULL WHERE id = '${first.id}'`)
    const realPrepare = ctx.env.DB.prepare.bind(ctx.env.DB)
    let restored = false
    ;(ctx.env.DB as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
      // 评估查询之后、插入之前把对方的哈希写回去
      if (!restored && sql.startsWith('INSERT INTO users')) {
        restored = true
        ctx.sqlite.prepare('UPDATE users SET bonus_email_hash = ? WHERE id = ?').run(emailHash, first.id)
      }
      return realPrepare(sql)
    }
    const second = await upsertUser(ctx.env, profile('race+2@example.com', null))
    expect(row(second.id)).toMatchObject({ credits: 0, bonus_email_hash: null })
  })
})

describe('并发与故障降级', () => {
  let ctx: ReturnType<typeof setup>
  beforeEach(() => {
    ctx = setup()
  })
  const credits = (id: string) => (ctx.sqlite.prepare('SELECT credits FROM users WHERE id = ?').get(id) as { credits: number }).credits

  it('并发注册都通过了先读判定时，事务内的 credit_guard 复核让超出上限的那个降级为不送分（D1 原子兜底）', async () => {
    const ip = '198.51.100.77'
    for (let i = 0; i < MAX_SIGNUP_BONUSES_PER_IP_24H - 1; i++) await upsertUser(ctx.env, profile(`race-ip-${i}@example.com`, ip))
    // 模拟并发：先读判定之后、写入之前，另一个同网段注册抢先领到了最后一个名额
    const ipHash = (await signupIpHash(ctx.env, ip))!
    const realPrepare = ctx.env.DB.prepare.bind(ctx.env.DB)
    let injected = false
    ;(ctx.env.DB as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
      if (!injected && sql.startsWith('INSERT INTO users')) {
        injected = true
        ctx.sqlite
          .prepare(`INSERT INTO users (id, email, credits, status, created_at, signup_ip_hash, bonus_email_hash) VALUES ('usr_racer', 'racer@example.com', 0, 'active', ?, ?, 'racer-hash')`)
          .run(new Date().toISOString(), ipHash)
      }
      return realPrepare(sql)
    }
    // KV 里没有记录（模拟另一个请求的 KV 写入还没到），只能靠事务守卫
    ctx.kv.store.clear()
    ctx.kv.store.set('settings:v1', JSON.stringify({ signupBonusCredits: 5 }))
    const late = await upsertUser(ctx.env, profile('race-ip-late@example.com', ip))
    expect(credits(late.id)).toBe(0)
    const winners = ctx.sqlite.prepare('SELECT COUNT(*) AS n FROM users WHERE signup_ip_hash = ? AND bonus_email_hash IS NOT NULL').get(ipHash) as { n: number }
    expect(winners.n).toBe(MAX_SIGNUP_BONUSES_PER_IP_24H)
    expect(ctx.sqlite.prepare('SELECT COUNT(*) AS n FROM credit_guard').get()).toEqual({ n: 0 })
  })

  it('共享 KV 全部读写抛错（含 settings:v1 与 signup-ip:*）时完整注册入口照常成功，不返回 500', async () => {
    // 把配置写进 D1（不依赖 KV 缓存），模拟整个 KV 命名空间故障
    ctx.sqlite.prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('signupBonusCredits', '5', '2026-01-01')`).run()
    const kv = ctx.env.KV as unknown as { get: () => Promise<unknown>; put: () => Promise<void> }
    kv.get = async () => {
      throw new Error('KV GET failed: 429 Too Many Requests')
    }
    kv.put = async () => {
      throw new Error('KV PUT failed: 429 Too Many Requests')
    }
    const appEnv = { ...ctx.env, APP_ENV: 'development', SITE_URL: 'http://localhost' } as unknown as Env
    // 走完整 HTTP 注册入口（/api/auth/dev-login）
    const res = await app.fetch(
      new Request('http://localhost/api/auth/dev-login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost' },
        body: JSON.stringify({ email: 'kv-full-outage@example.com', name: 'Outage' }),
      }),
      appEnv,
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { user: { id: string; credits: number } }
    expect(body.user.credits).toBe(5)

    // 同网段 24 小时上限在 KV 全挂时仍按 D1 计数生效
    const ip = '198.51.100.88'
    const results: number[] = []
    for (let i = 0; i < MAX_SIGNUP_BONUSES_PER_IP_24H + 1; i++) results.push(credits((await upsertUser(ctx.env, profile(`kv-down-${i}@example.com`, ip))).id))
    expect(results).toEqual([...Array(MAX_SIGNUP_BONUSES_PER_IP_24H).fill(5), 0])
  })

  it('防刷判定本身抛错时安全跳过赠送，不阻断注册', async () => {
    const realPrepare = ctx.env.DB.prepare.bind(ctx.env.DB)
    ;(ctx.env.DB as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
      if (sql.includes('bonus_email_hash = ?')) throw new Error('D1_ERROR: transient')
      return realPrepare(sql)
    }
    const user = await upsertUser(ctx.env, profile('d1-flaky@example.com', '198.51.100.99'))
    expect(credits(user.id)).toBe(0)
  })
})

describe('升级前的老用户（bonus_email_hash 为空）', () => {
  let ctx: ReturnType<typeof setup>
  beforeEach(() => {
    ctx = setup()
  })
  // 模拟迁移前注册并领过赠送的账户：只有明文邮箱和 signup_bonus 流水，没有 bonus_email_hash
  function legacyUser(id: string, email: string, gotBonus: boolean) {
    ctx.sqlite.prepare(`INSERT INTO users (id, email, credits, status, created_at) VALUES (?, ?, 0, 'active', '2026-01-01T00:00:00.000Z')`).run(id, email)
    if (gotBonus) {
      ctx.sqlite
        .prepare(`INSERT INTO credit_ledger (id, user_id, delta, reason, ref_id, idempotency_key, created_at) VALUES (?, ?, 5, 'signup_bonus', NULL, ?, '2026-01-01T00:00:00.000Z')`)
        .run(`led_${id}`, id, `signup:${id}`)
    }
  }
  const credits = (id: string) => (ctx.sqlite.prepare('SELECT credits FROM users WHERE id = ?').get(id) as { credits: number }).credits

  it('老用户换 +tag、Gmail 点号或 googlemail 别名领不到第二次赠送', async () => {
    legacyUser('usr_old_gmail', 'Old.Timer@gmail.com', true)
    legacyUser('usr_old_corp', 'founder+news@corp.example', true)
    for (const alias of ['oldtimer+2@gmail.com', 'o.l.d.timer@googlemail.com', 'OLDTIMER@GMAIL.COM.']) {
      expect(credits((await upsertUser(ctx.env, profile(alias, null))).id), alias).toBe(0)
    }
    expect(credits((await upsertUser(ctx.env, profile('founder+promo@corp.example', null))).id)).toBe(0)
  })

  it('没领过赠送的老用户、非 Gmail 域名的点号差异、其他域名同名都不算别名', async () => {
    legacyUser('usr_old_nobonus', 'nobonus@gmail.com', false)
    legacyUser('usr_old_dots', 'first.last@corp.example', true)
    expect(credits((await upsertUser(ctx.env, profile('no.bonus+x@gmail.com', null))).id)).toBe(5)
    expect(credits((await upsertUser(ctx.env, profile('firstlast@corp.example', null))).id)).toBe(5)
    expect(credits((await upsertUser(ctx.env, profile('first.last@other.example', null))).id)).toBe(5)
  })

  it('历史领分用户（无 bonus_email_hash）注销账号后，用 +tag 或 Gmail 去点别名重新注册只能拿到 0 免费积分', async () => {
    legacyUser('usr_legacy_del', 'Old.User@gmail.com', true)
    // 建立会话并走真实 DELETE /api/account 注销路径
    const token = 'legacy-session-token-123'
    const future = new Date(Date.now() + 86400_000).toISOString()
    ctx.sqlite
      .prepare(`INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, 'usr_legacy_del', ?, ?)`)
      .run(await sha256Hex(token), future, NOW)
    const media = {
      list: async () => ({ objects: [], truncated: false }),
      delete: async () => {},
    }
    const appEnv = { ...ctx.env, APP_ENV: 'development', SITE_URL: 'http://localhost', MEDIA: media } as unknown as Env
    const delRes = await app.fetch(
      new Request('http://localhost/api/account', {
        method: 'DELETE',
        headers: { origin: 'http://localhost', cookie: `sid=${token}` },
      }),
      appEnv,
    )
    expect(delRes.status).toBe(200)
    // users.email 已被匿名化，但 deleted_accounts 留存了规范化邮箱哈希
    const anonymized = ctx.sqlite.prepare('SELECT email, status FROM users WHERE id = ?').get('usr_legacy_del') as { email: string; status: string }
    expect(anonymized).toEqual({ email: 'deleted+usr_legacy_del@deleted.invalid', status: 'deleted' })
    const expectedHash = await bonusEmailHash(ctx.env, 'Old.User@gmail.com')
    const saved = ctx.sqlite.prepare('SELECT bonus_email_hash FROM deleted_accounts WHERE bonus_email_hash = ?').get(expectedHash)
    expect(saved).toEqual({ bonus_email_hash: expectedHash })

    // 用 +tag、Gmail 去点、googlemail 别名重新注册，全部得 0 免费积分
    for (const alias of ['olduser+promo@gmail.com', 'o.l.d.user@gmail.com', 'olduser@googlemail.com', 'Old.User@gmail.com']) {
      expect(credits((await upsertUser(ctx.env, profile(alias, null))).id), alias).toBe(0)
    }

    // 同规范邮箱的另一个历史账号也注销时不会因唯一索引冲突失败
    legacyUser('usr_legacy_del_2', 'olduser+old@gmail.com', true)
    const token2 = 'legacy-session-token-456'
    ctx.sqlite
      .prepare(`INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, 'usr_legacy_del_2', ?, ?)`)
      .run(await sha256Hex(token2), future, NOW)
    const delRes2 = await app.fetch(
      new Request('http://localhost/api/account', {
        method: 'DELETE',
        headers: { origin: 'http://localhost', cookie: `sid=${token2}` },
      }),
      appEnv,
    )
    expect(delRes2.status).toBe(200)
  })

  it('别名去重合并为单条原子 SQL 查询：无两次查询间的 TOCTOU 窗口，注销前后任意快照都严格得 0 积分', async () => {
    legacyUser('usr_atomic', 'Race.Old@gmail.com', true)
    const token = 'atomic-session-token'
    const future = new Date(Date.now() + 86400_000).toISOString()
    ctx.sqlite
      .prepare(`INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, 'usr_atomic', ?, ?)`)
      .run(await sha256Hex(token), future, NOW)

    // 记录 evaluateSignupBonus 期间实际执行的 D1 SQL 语句数，确认 users + deleted_accounts + 存量归一化查重只发 1 条 SQL
    const executedSql: string[] = []
    const realPrepare = ctx.env.DB.prepare.bind(ctx.env.DB)
    const countingDb = {
      ...ctx.env.DB,
      prepare: (sql: string) => {
        executedSql.push(sql)
        return realPrepare(sql)
      },
    } as unknown as D1Database

    // 1) 注销前：单条查询命中存量 users，拒绝发分（只执行 1 条 SQL，中间不可能插入注销）
    const before = await evaluateSignupBonus({ ...ctx.env, DB: countingDb }, 'raceold+alias@gmail.com', null, NOW)
    expect(before).toMatchObject({ grantBonus: false, reason: 'alias_claimed' })
    expect(executedSql).toHaveLength(1)
    expect(executedSql[0]).toContain('users')
    expect(executedSql[0]).toContain('deleted_accounts')

    // 2) 走真实 DELETE /api/account（同 batch 内原子匿名化 users 并写入 deleted_accounts.bonus_email_hash）
    const appEnv = {
      ...ctx.env,
      APP_ENV: 'development',
      SITE_URL: 'http://localhost',
      MEDIA: { list: async () => ({ objects: [], truncated: false }), delete: async () => {} },
    } as unknown as Env
    const delRes = await app.fetch(
      new Request('http://localhost/api/account', {
        method: 'DELETE',
        headers: { origin: 'http://localhost', cookie: `sid=${token}` },
      }),
      appEnv,
    )
    expect(delRes.status).toBe(200)

    // 3) 注销后：同一条原子查询命中 deleted_accounts，重新用别名注册严格得 0 积分
    executedSql.length = 0
    const after = await evaluateSignupBonus({ ...ctx.env, DB: countingDb }, 'r.a.c.e.old+2@googlemail.com', null, NOW)
    expect(after).toMatchObject({ grantBonus: false, reason: 'alias_claimed' })
    expect(executedSql).toHaveLength(1)
    expect(credits((await upsertUser(ctx.env, profile('r.a.c.e.old+2@googlemail.com', null))).id)).toBe(0)
  })
})

describe('第 4 层：付费用户识别', () => {
  it('只有存在 paid 订单才算付费用户；pending、refunded 不算', async () => {
    const { env, sqlite } = setup()
    const user = await upsertUser(env, profile('buyer@example.com', null))
    expect(await userHasPaidOrder(env.DB, user.id)).toBe(false)
    const insert = (id: string, status: string) =>
      sqlite
        .prepare(
          `INSERT INTO orders (id, user_id, package_id, credits, amount_cents, currency, provider, status, created_at, updated_at)
           VALUES (?, ?, 'starter', 10, 500, 'USD', 'mock', ?, ?, ?)`,
        )
        .run(id, user.id, status, NOW, NOW)
    insert('ord_pending', 'pending')
    insert('ord_refunded', 'refunded')
    expect(await userHasPaidOrder(env.DB, user.id)).toBe(false)
    insert('ord_paid', 'paid')
    expect(await userHasPaidOrder(env.DB, user.id)).toBe(true)
  })
})
