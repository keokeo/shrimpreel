import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { WAFFO_SUBSCRIPTION_EVENTS, WAFFO_WEBHOOK_EVENTS } from '#/server/payments/waffo-events'
import { normalizeWaffoEvent } from '#/server/payments/waffo'
import { processPaymentEvent } from '#/server/orders'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

// 模拟“暂停售卖新订阅”：订阅开关关掉、在售套餐为空，但 site.plans 仍在（已有订阅照常续费）
vi.mock('#/config/site', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#/config/site')>()
  return { ...actual, site: { ...actual.site, subscriptionsEnabled: false }, sellingPlans: [] }
})
vi.mock('#/server/notifications', () => ({ notifyOrderPaid: async () => {} }))

const { findPlan, sellingPlans } = await import('#/config/site')

describe('Waffo webhook 事件列表', () => {
  it('订阅生命周期与续费事件始终注册，不随在售套餐变化', () => {
    expect(sellingPlans).toEqual([])
    for (const event of ['order.completed', 'refund.succeeded', 'subscription.payment_succeeded', 'subscription.renewed', 'subscription.canceled', 'subscription.past_due']) {
      expect(WAFFO_WEBHOOK_EVENTS).toContain(event)
    }
    expect(new Set(WAFFO_WEBHOOK_EVENTS).size).toBe(WAFFO_WEBHOOK_EVENTS.length)
  })

  it('setup 脚本注册的就是这份完整列表，没有按 sellingPlans 裁掉订阅事件', () => {
    const source = readFileSync('scripts/waffo-setup.mjs', 'utf8')
    expect(source).toContain('const WEBHOOK_EVENTS = WAFFO_WEBHOOK_EVENTS')
    expect(source).not.toMatch(/sellingPlans\.length\s*\?\s*SUBSCRIPTION_EVENTS/)
    expect(source.match(/events: WEBHOOK_EVENTS/g)).toHaveLength(2)
  })

  it('每个订阅事件都被 normalizeWaffoEvent 处理（不会落到 ignored）', () => {
    for (const eventType of WAFFO_SUBSCRIPTION_EVENTS) {
      const event = normalizeWaffoEvent({ eventId: `evt_${eventType}`, eventType, timestamp: '2026-11-20T08:00:00Z', data: { orderId: 'ORD_sub', paymentId: 'PAY_1', chargedAmount: '14.90', currency: 'USD' } })
      expect(event.kind, eventType).not.toBe('ignored')
    }
  })
})

describe('暂停售卖新订阅后，已有订阅的续费照常入账', () => {
  it('首付建订阅后续费 subscription.payment_succeeded 发放当月积分', async () => {
    const sqlite = new DatabaseSync(':memory:')
    sqlite.exec('PRAGMA foreign_keys = ON')
    migrate(sqlite)
    const env = { DB: d1Shim(sqlite), KV: kvShim() } as unknown as Env
    const now = new Date().toISOString()
    const monthly = findPlan('monthly')!
    sqlite.prepare('INSERT INTO users (id, email, credits, status, created_at) VALUES (?, ?, 0, ?, ?)').run('u1', 'u1@example.com', 'active', now)
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, created_at, updated_at)
         VALUES ('ord_first', 'u1', 'waffo', 'monthly', ?, ?, 'USD', 'pending', ?, ?)`,
      )
      .run(monthly.credits, monthly.priceCents, now, now)
    const payment = (eventId: string, paymentId: string) => ({
      eventId,
      eventType: 'subscription.payment_succeeded',
      mode: 'test',
      data: {
        orderMerchantExternalId: 'ord_first',
        orderId: 'ORD_sub_1',
        paymentId,
        chargedAmount: (monthly.priceCents / 100).toFixed(2),
        currency: monthly.currency,
        productMetadata: { packageId: 'monthly' },
      },
    })
    const credits = () => (sqlite.prepare(`SELECT credits FROM users WHERE id = 'u1'`).get() as { credits: number }).credits

    expect((await processPaymentEvent(env, 'waffo', normalizeWaffoEvent(payment('PAY_1', 'PAY_1')), '{}')).status).toBe('processed')
    expect(credits()).toBe(monthly.credits)
    const renewal = await processPaymentEvent(env, 'waffo', normalizeWaffoEvent(payment('PAY_2', 'PAY_2')), '{}')
    expect(renewal.status).toBe('processed')
    expect(credits()).toBe(monthly.credits * 2)
  })
})
