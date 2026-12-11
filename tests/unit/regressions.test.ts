import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { app } from '#/server/app'
import { clawbackStatements, ledgerStatements } from '#/server/credits'
import { MAX_PAGE, pageParams } from '#/server/http'
import { refundOrder } from '#/server/orders'
import type { OrderRow } from '#/server/types'
import { isUniqueConstraintError, sha256Hex } from '#/server/util'
import { type Stmt, d1Shim, kvShim, migrate } from './d1-sqlite'

// 2026-12-05 工程体检发现的真实 bug 的回归测试（docs/engineering-audit-2026-12-05.md「已修复的 bug」）。
// 每条都先在修复前的代码上复现失败，再随修复转绿。

let sqlite: DatabaseSync
let db: ReturnType<typeof d1Shim>
const asD1 = () => db as unknown as D1Database
const run = (statements: D1PreparedStatement[]) => db.batch(statements as unknown as Stmt[])
const now = () => new Date().toISOString()

function addUser(id: string, role: 'user' | 'admin' = 'user') {
  sqlite.prepare(`INSERT INTO users (id, email, role, credits, created_at) VALUES (?, ?, ?, 0, ?)`).run(id, `${id}@example.com`, role, now())
}

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON')
  migrate(sqlite)
  db = d1Shim(sqlite)
})

afterEach(() => sqlite.close())

// Bug 1：扣费 / 回收的幂等键重复时，若原扣费的批次已被扣到 0，分配语句会挑到别的批次（或什么都不挑），
// 随后的 UPDATE 把旧明细再减一次，先撞上 remaining >= 0 的 CHECK——报成“余额不足”而不是“幂等键冲突”。
// 后果：同一笔部分退款的第二条通知（不同 event id、同一 refund id）让 refundOrder 抛错，事件记 failed、
// webhook 返回 5xx，支付商无限重试并触发告警（积分本身因整体回滚没有错账）。
describe('回归：重复幂等键在原批次已扣光后仍报唯一键冲突', () => {
  it('扣费：原批次扣光后另有余额，重复扣费是 UNIQUE 而不是 CHECK', async () => {
    addUser('u1')
    await run(ledgerStatements(asD1(), { userId: 'u1', delta: 6, reason: 'purchase', idempotencyKey: 'credit:a' }))
    await run(ledgerStatements(asD1(), { userId: 'u1', delta: -6, reason: 'generation', idempotencyKey: 'generation:gen_1' }))
    await run(ledgerStatements(asD1(), { userId: 'u1', delta: 10, reason: 'purchase', idempotencyKey: 'credit:b' }))
    const error = await run(ledgerStatements(asD1(), { userId: 'u1', delta: -6, reason: 'generation', idempotencyKey: 'generation:gen_1' })).catch((e: unknown) => e)
    expect(isUniqueConstraintError(error), String(error)).toBe(true)
    expect(sqlite.prepare(`SELECT credits FROM users WHERE id = 'u1'`).get()).toEqual({ credits: 10 })
  })

  it('回收：原批次已回收到 0，重复回收是 UNIQUE', async () => {
    addUser('u1')
    await run(ledgerStatements(asD1(), { userId: 'u1', delta: 5, reason: 'purchase', refId: 'ord_1', idempotencyKey: 'order:ord_1' }))
    const clawback = () =>
      run(clawbackStatements(asD1(), { userId: 'u1', maxAmount: 5, reason: 'order_refund', refId: 'ord_1', idempotencyKey: 'order_refund:ord_1:re_1', preferRefId: 'ord_1' }))
    await clawback()
    const error = await clawback().catch((e: unknown) => e)
    expect(isUniqueConstraintError(error), String(error)).toBe(true)
  })

  it('refundOrder：同一笔部分退款的第二条通知返回 false（duplicate），不抛错、不重复回收', async () => {
    addUser('u1')
    const t = now()
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, paid_amount_cents, created_at, paid_at, updated_at)
         VALUES ('ord_1', 'u1', 'mock', 'starter', 100, 1000, 'USD', 'paid', 1000, ?, ?, ?)`,
      )
      .run(t, t, t)
    await run(ledgerStatements(asD1(), { userId: 'u1', delta: 100, reason: 'purchase', refId: 'ord_1', idempotencyKey: 'order:ord_1' }))
    // 用户已花掉 95 积分：订单批次只剩 5
    await run(ledgerStatements(asD1(), { userId: 'u1', delta: -95, reason: 'generation', idempotencyKey: 'generation:gen_1' }))
    const order = () => sqlite.prepare(`SELECT * FROM orders WHERE id = 'ord_1'`).get() as unknown as OrderRow
    const refund = { refundKey: 're_1', amountCents: 500, note: 'provider refund' }
    expect(await refundOrder(asD1(), order(), refund)).toBe(true)
    // 部分退款后订单仍是 paid；同一 refund id 的第二条通知（例如 refund.updated）再进来
    expect(await refundOrder(asD1(), order(), refund)).toBe(false)
    const ledger = sqlite.prepare(`SELECT COUNT(*) AS n FROM credit_ledger WHERE reason = 'order_refund'`).get() as { n: number }
    expect(ledger.n).toBe(1)
    expect(sqlite.prepare(`SELECT credits FROM users WHERE id = 'u1'`).get()).toEqual({ credits: 0 })
  })
})

// Bug 2：分页参数没有上限。?page=99999999999999999999 → OFFSET 1e21 超出 SQLite 整数范围，
// D1 报 datatype mismatch，用户侧和后台所有分页接口返回 500
describe('回归：超大分页参数', () => {
  const ctx = (page: string | undefined) => ({ req: { query: () => page } }) as unknown as Parameters<typeof pageParams>[0]

  it('pageParams 把页码钳在 [1, MAX_PAGE]，非法值回到第 1 页', () => {
    expect(pageParams(ctx(undefined))).toEqual({ limit: 50, offset: 0, page: 1 })
    expect(pageParams(ctx('3'), 24)).toEqual({ limit: 24, offset: 48, page: 3 })
    for (const bad of ['0', '-5', 'abc', '', 'NaN', 'Infinity']) expect(pageParams(ctx(bad)).page, bad).toBe(1)
    for (const huge of ['99999999999999999999', '1' + '0'.repeat(30), String(Number.MAX_SAFE_INTEGER)]) {
      const { page, offset } = pageParams(ctx(huge))
      expect(page, huge).toBe(MAX_PAGE)
      expect(Number.isSafeInteger(offset), huge).toBe(true)
    }
  })

  it('GET /api/orders?page=99999999999999999999 返回空列表而不是 500', async () => {
    addUser('u1')
    const token = 'regression-session-token'
    sqlite
      .prepare('INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .run(await sha256Hex(token), 'u1', new Date(Date.now() + 86400_000).toISOString(), now())
    const env = { APP_ENV: 'development', SITE_URL: 'http://localhost:3000', DB: db } as unknown as Env
    const res = await app.request('/api/orders?page=99999999999999999999', { headers: { cookie: `sid=${token}` } }, env)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ orders: [] })
  })

  it('后台邀请排行 ?days=1e12 不再因 Invalid Date 抛 RangeError', async () => {
    addUser('admin1', 'admin')
    const token = 'regression-admin-token'
    sqlite
      .prepare('INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .run(await sha256Hex(token), 'admin1', new Date(Date.now() + 86400_000).toISOString(), now())
    const env = { APP_ENV: 'development', SITE_URL: 'http://localhost:3000', DB: db, KV: kvShim() } as unknown as Env
    for (const days of ['1000000000000', '99999999999999999999']) {
      const res = await app.request(`/api/admin/referrals?days=${days}`, { headers: { cookie: `sid=${token}` } }, env)
      expect(res.status, days).toBe(200)
    }
  })
})

// Bug 3：访问统计接口的请求体是合法 JSON 的 null 时，body.touch 抛 TypeError → 500（本应和坏 JSON 一样静默计数）
describe('回归：POST /api/t/visit 的 null 请求体', () => {
  it('null / 数字 / 坏 JSON 都按无来源计一次访问，返回 204', async () => {
    const env = { APP_ENV: 'development', SITE_URL: 'http://localhost:3000', DB: db } as unknown as Env
    for (const body of ['null', '42', '{bad', '{"touch":null}']) {
      const res = await app.request(
        '/api/t/visit',
        { method: 'POST', body, headers: { origin: 'http://localhost:3000', 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0' } },
        env,
      )
      expect(res.status, body).toBe(204)
    }
    expect((sqlite.prepare('SELECT SUM(visits) AS n FROM visit_stats').get() as { n: number }).n).toBe(4)
  })
})
