import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { clawbackStatements, expireStatements, generationRefundStatements, ledgerStatements } from '#/server/credits'
import { isCheckConstraintError, isUniqueConstraintError } from '#/server/util'
import { type Stmt, d1Shim, migrate } from './d1-sqlite'

// 积分账务的属性测试：固定种子的伪随机操作序列（入账、扣费、重复扣费、回收、生成失败退款、到期作废）在真实迁移的
// SQLite 上执行，每一步之后核对不变式，并用“扣费前的可用余额”作为预言机核对扣费 / 回收结果。
// 不变式（AGENTS.md「积分与支付」）：流水之和 = 缓存余额 = 批次剩余之和；0 ≤ remaining ≤ amount；
// 失败的 batch 整体回滚（余额、流水条数、批次都不变）；扣费明细之和 = 扣费额。
const HOUR = 3600_000
const SEEDS = 40
const STEPS = 60

// mulberry32：固定种子可复现，失败时按 seed 重放
function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function setup() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON')
  migrate(sqlite)
  const db = d1Shim(sqlite)
  sqlite.prepare(`INSERT INTO users (id, email, credits, created_at) VALUES ('u1', 'u1@example.com', 0, ?)`).run(new Date().toISOString())
  return { sqlite, d1: db as unknown as D1Database, run: (s: D1PreparedStatement[]) => db.batch(s as unknown as Stmt[]) }
}

type Snapshot = { cached: number; ledger: number; grants: number; ledgerRows: number; grantRows: number }

function snapshot(sqlite: DatabaseSync): Snapshot {
  return sqlite
    .prepare(
      `SELECT (SELECT credits FROM users WHERE id = 'u1') AS cached,
              (SELECT COALESCE(SUM(delta), 0) FROM credit_ledger WHERE user_id = 'u1') AS ledger,
              (SELECT COALESCE(SUM(remaining), 0) FROM credit_grants WHERE user_id = 'u1') AS grants,
              (SELECT COUNT(*) FROM credit_ledger) AS ledgerRows,
              (SELECT COUNT(*) FROM credit_grants) AS grantRows`,
    )
    .get() as Snapshot
}

// 扣费时可用的积分：未到期批次的剩余（只看某个来源时加 ref_id 条件）
function available(sqlite: DatabaseSync, refId?: string | null) {
  return (
    sqlite
      .prepare(
        `SELECT COALESCE(SUM(remaining), 0) AS n FROM credit_grants
         WHERE user_id = 'u1' AND remaining > 0 AND (expires_at IS NULL OR expires_at > ?) AND (?2 IS NULL OR ref_id = ?2)`,
      )
      .get(new Date().toISOString(), refId ?? null) as { n: number }
  ).n
}

function expectInvariants(sqlite: DatabaseSync, context: string) {
  const s = snapshot(sqlite)
  expect(s.cached, `${context}: 缓存余额 = 流水之和`).toBe(s.ledger)
  expect(s.grants, `${context}: 批次剩余之和 = 流水之和`).toBe(s.ledger)
  expect(s.cached, `${context}: 余额非负`).toBeGreaterThanOrEqual(0)
  const bad = sqlite.prepare('SELECT COUNT(*) AS n FROM credit_grants WHERE remaining < 0 OR remaining > amount').get() as { n: number }
  expect(bad.n, `${context}: 0 ≤ remaining ≤ amount`).toBe(0)
  // 扣费类流水：明细之和 = 扣费额（回收类最多扣到 0，流水记的就是实际明细之和，同样相等）
  const drift = sqlite
    .prepare(
      `SELECT COUNT(*) AS n FROM credit_ledger l
       WHERE l.reason IN ('generation', 'order_refund')
         AND -l.delta != (SELECT COALESCE(SUM(amount), 0) FROM credit_allocations a WHERE a.ledger_key = l.idempotency_key)`,
    )
    .get() as { n: number }
  expect(drift.n, `${context}: 扣费明细之和 = 扣费额`).toBe(0)
}

async function expectRolledBack(sqlite: DatabaseSync, before: Snapshot, attempt: Promise<unknown>, kind: 'check' | 'unique', context: string) {
  const error = await attempt.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error, `${context}: 应失败`).not.toBeNull()
  expect(kind === 'check' ? isCheckConstraintError(error) : isUniqueConstraintError(error), `${context}: ${String(error)}`).toBe(true)
  expect(snapshot(sqlite), `${context}: 整体回滚`).toEqual(before)
}

describe('积分账务属性测试（固定种子随机序列）', () => {
  it(`${SEEDS} 个种子 × ${STEPS} 步：不变式始终成立，扣费成败与可用余额一致`, async () => {
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const random = rng(seed)
      const int = (min: number, max: number) => min + Math.floor(random() * (max - min + 1))
      const pick = <T,>(items: readonly T[]) => items[int(0, items.length - 1)]!
      const { sqlite, d1, run } = setup()
      const spentKeys: string[] = []
      const spentGenerations: Array<{ id: string; cost: number }> = []
      let counter = 0

      for (let step = 0; step < STEPS; step += 1) {
        const context = `seed ${seed} step ${step}`
        const op = int(0, 9)
        const before = snapshot(sqlite)
        const expiredBefore = expiredSum(sqlite)
        if (op <= 2) {
          // 入账：到期时间离现在至少 1 小时，避免测试执行期间跨过到期边界
          const expiresAt = pick([null, -48, -2, 2, 24, 120] as const)
          await run(
            ledgerStatements(d1, {
              userId: 'u1',
              delta: int(1, 50),
              reason: pick(['purchase', 'admin_adjust', 'signup_bonus'] as const),
              refId: pick(['ord_a', 'ord_b', null] as const),
              idempotencyKey: `credit:${seed}:${(counter += 1)}`,
              expiresAt: expiresAt === null ? null : new Date(Date.now() + expiresAt * HOUR).toISOString(),
            }),
          )
        } else if (op <= 5) {
          // 扣费（生成）：成功当且仅当扣费额 ≤ 可用余额
          const amount = int(1, 40)
          const id = `gen_${seed}_${(counter += 1)}`
          const key = `generation:${id}`
          const canAfford = amount <= available(sqlite)
          const attempt = run(ledgerStatements(d1, { userId: 'u1', delta: -amount, reason: 'generation', refId: id, idempotencyKey: key }))
          if (canAfford) {
            await attempt
            spentKeys.push(key)
            spentGenerations.push({ id, cost: amount })
            sqlite
              .prepare(
                `INSERT INTO generations (id, user_id, template_id, duration_id, duration_seconds, credits_cost, upload_id, status, provider, created_at, updated_at)
                 VALUES (?, 'u1', 't', 'short', 6, ?, 'upl', 'processing', 'mock', ?, ?)`,
              )
              .run(id, amount, new Date().toISOString(), new Date().toISOString())
            const row = sqlite.prepare('SELECT delta FROM credit_ledger WHERE idempotency_key = ?').get(key) as { delta: number }
            expect(row.delta, `${context}: 扣费流水 = 扣费额`).toBe(-amount)
            // 流水变化 = 扣费额 + 本次 batch 里先作废的到期批次
            expect(snapshot(sqlite).ledger, context).toBe(before.ledger - amount + expiredSum(sqlite) - expiredBefore)
          } else {
            // 余额不足时整个 batch 回滚：连扣费前的“作废到期批次”一起撤销
            await expectRolledBack(sqlite, before, attempt, 'check', context)
          }
        } else if (op === 6 && spentKeys.length) {
          // 同一个幂等键重复扣费：唯一键冲突，整体回滚
          const key = pick(spentKeys)
          await expectRolledBack(
            sqlite,
            before,
            run(ledgerStatements(d1, { userId: 'u1', delta: -1, reason: 'generation', idempotencyKey: key })),
            'unique',
            context,
          )
        } else if (op === 7) {
          // 回收（订单退款）：最多扣到 0；onlyPreferred 时只扣该订单的批次
          const preferRefId = pick(['ord_a', 'ord_b', null] as const)
          const onlyPreferred = random() < 0.5
          const maxAmount = int(0, 60)
          const pool = available(sqlite, onlyPreferred && preferRefId ? preferRefId : null)
          const key = `order_refund:${seed}:${(counter += 1)}`
          await run(clawbackStatements(d1, { userId: 'u1', maxAmount, reason: 'order_refund', idempotencyKey: key, preferRefId, onlyPreferred }))
          const row = sqlite.prepare('SELECT delta FROM credit_ledger WHERE idempotency_key = ?').get(key) as { delta: number }
          expect(0 - row.delta || 0, `${context}: 回收量 = min(上限, 可用)`).toBe(Math.min(maxAmount, pool))
        } else if (op === 8 && spentGenerations.length) {
          // 生成失败退款：第一次按明细原路退回，第二次幂等键冲突整体回滚
          const generation = spentGenerations.splice(int(0, spentGenerations.length - 1), 1)[0]!
          sqlite.prepare(`UPDATE generations SET status = 'failed', refunded = 1 WHERE id = ?`).run(generation.id)
          await run(generationRefundStatements(d1, generation.id, 'property test'))
          expect(snapshot(sqlite).ledger, `${context}: 退回扣费额`).toBe(before.ledger + generation.cost)
          expectInvariants(sqlite, `${context} (首次退款后)`)
          const afterFirst = snapshot(sqlite)
          await expectRolledBack(sqlite, afterFirst, run(generationRefundStatements(d1, generation.id, 'again')), 'unique', `${context} 重复退款`)
        } else {
          // Cron 作废到期批次：重复执行不重复作废
          const now = new Date().toISOString()
          await run(expireStatements(d1, now))
          const once = snapshot(sqlite)
          await run(expireStatements(d1, now))
          expect(snapshot(sqlite), `${context}: 作废幂等`).toEqual(once)
        }
        expectInvariants(sqlite, context)
      }
      sqlite.close()
    }
  })
})

// expire 流水之和（负数）：扣费 batch 会先作废到期批次
function expiredSum(sqlite: DatabaseSync) {
  return (sqlite.prepare(`SELECT COALESCE(SUM(delta), 0) AS n FROM credit_ledger WHERE reason = 'expire'`).get() as { n: number }).n
}
