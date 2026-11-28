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
import { upsertUser, type SignInProfile } from '#/server/auth'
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
