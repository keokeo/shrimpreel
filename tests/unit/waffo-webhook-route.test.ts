import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { collectHealthStats, evaluateHealth } from '#/server/alerts'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

const NOW = Date.UTC(2026, 10, 29, 8, 10, 0)

let testPublicKey = ''

vi.mock('#/server/payments/waffo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#/server/payments/waffo')>()
  return {
    ...actual,
    verifyWaffoWebhook: (
      rawBody: string,
      signatureHeader: string | null | undefined,
      environment: 'test' | 'prod',
      options?: { publicKey?: string },
    ) => actual.verifyWaffoWebhook(rawBody, signatureHeader, environment, { publicKey: testPublicKey, ...options }),
  }
})

const { app } = await import('#/server/app')

async function signingPair() {
  const pair = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair
  const sign = async (body: string, timestamp: number = NOW) => {
    const bytes = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(`${timestamp}.${body}`))
    return `t=${timestamp},v1=${Buffer.from(bytes).toString('base64')}`
  }
  const publicKey = `-----BEGIN PUBLIC KEY-----\n${Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64')}\n-----END PUBLIC KEY-----`
  return { publicKey, sign }
}

describe('P2-2: POST /api/webhooks/waffo storeId routing', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('配置 WAFFO_STORE_ID 时：保留异店 storeId 过滤拒绝，但已验签无 storeId（storeless）的纯 REF_ 退款失败回调必须持久化为 review（orderId: null）', async () => {
    const { publicKey, sign } = await signingPair()
    testPublicKey = publicKey

    const sqlite = new DatabaseSync(':memory:')
    sqlite.exec('PRAGMA foreign_keys = ON')
    migrate(sqlite)
    const db = d1Shim(sqlite) as unknown as D1Database
    const env = {
      DB: db,
      KV: kvShim(),
      WAFFO_ENVIRONMENT: 'test',
      WAFFO_STORE_ID: 'STO_CURRENT',
    } as unknown as Env

    const postWebhook = async (payload: Record<string, unknown>, sigOverride?: string | null) => {
      const body = JSON.stringify({ mode: 'test', ...payload })
      const signature = sigOverride === undefined ? await sign(body) : sigOverride
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (signature !== null) headers['x-waffo-signature'] = signature
      return app.fetch(new Request('https://example.test/api/webhooks/waffo', { method: 'POST', headers, body }), env)
    }

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // 1) 已验签但未携带 storeId（storeless）的纯 REF_ 退款失败回调 -> 不得在路由层丢弃，必须持久化为 review（orderId: null）
      const storelessRefRes = await postWebhook({
        eventId: 'REF_storeless_route_1',
        eventType: 'refund.failed',
        data: { reason: 'psp gateway rejected' },
      })
      expect(storelessRefRes.status).toBe(200)
      expect(await storelessRefRes.json()).toMatchObject({
        received: true,
        status: 'review',
        orderId: null,
        note: expect.stringContaining('REF_storeless_route_1'),
      })
      expect(
        sqlite.prepare(`SELECT status, order_id, error FROM payment_events WHERE event_id = 'REF_storeless_route_1'`).get(),
      ).toMatchObject({
        status: 'review',
        order_id: null,
        error: expect.stringContaining('REF_storeless_route_1'),
      })

      // 2) 明确携带异店 storeId（foreign store）的纯 REF_ 退款失败回调 -> 路由层过滤忽略，不写入 payment_events
      const foreignRefRes = await postWebhook({
        eventId: 'REF_foreign_store_2',
        eventType: 'refund.failed',
        storeId: 'STO_FOREIGN',
        data: { reason: 'other store refund failed' },
      })
      expect(foreignRefRes.status).toBe(200)
      expect(await foreignRefRes.json()).toEqual({ received: true, status: 'ignored' })
      expect(
        sqlite.prepare(`SELECT 1 FROM payment_events WHERE event_id = 'REF_foreign_store_2'`).get(),
      ).toBeUndefined()

      // 3) 明确携带异店 storeId 的付款事件 -> 路由层过滤忽略，不写入 payment_events
      const foreignPaidRes = await postWebhook({
        eventId: 'PAY_foreign_store_3',
        eventType: 'order.completed',
        storeId: 'STO_FOREIGN',
        data: { orderMerchantExternalId: 'ord_other', paymentId: 'PAY_foreign_store_3', chargedAmount: '9.90', currency: 'USD' },
      })
      expect(foreignPaidRes.status).toBe(200)
      expect(await foreignPaidRes.json()).toEqual({ received: true, status: 'ignored' })
      expect(
        sqlite.prepare(`SELECT 1 FROM payment_events WHERE event_id = 'PAY_foreign_store_3'`).get(),
      ).toBeUndefined()

      // 4) 未携带 storeId 的非退款失败事件 -> 仍按店铺隔离在路由层忽略，不写入 payment_events
      const storelessPaidRes = await postWebhook({
        eventId: 'PAY_storeless_4',
        eventType: 'order.completed',
        data: { orderMerchantExternalId: 'ord_missing_store', paymentId: 'PAY_storeless_4', chargedAmount: '9.90', currency: 'USD' },
      })
      expect(storelessPaidRes.status).toBe(200)
      expect(await storelessPaidRes.json()).toEqual({ received: true, status: 'ignored' })
      expect(
        sqlite.prepare(`SELECT 1 FROM payment_events WHERE event_id = 'PAY_storeless_4'`).get(),
      ).toBeUndefined()

      // 5) 明确携带本店 storeId 的纯 REF_ 退款失败回调 -> 正常持久化为 review（orderId: null）
      const currentStoreRefRes = await postWebhook({
        eventId: 'REF_current_store_5',
        eventType: 'refund_ticket.rejected',
        storeId: 'STO_CURRENT',
        data: { message: 'risk rejected' },
      })
      expect(currentStoreRefRes.status).toBe(200)
      expect(await currentStoreRefRes.json()).toMatchObject({
        received: true,
        status: 'review',
        orderId: null,
        note: expect.stringContaining('STO_CURRENT'),
      })

      // 6) 未验签/签名错误的无 storeId 纯 REF_ 回调 -> 401 拒绝，绝不落库
      const badSigRes = await postWebhook(
        {
          eventId: 'REF_forged_6',
          eventType: 'refund.failed',
          data: { reason: 'forged' },
        },
        `t=${NOW},v1=invalid`,
      )
      expect(badSigRes.status).toBe(401)
      expect(
        sqlite.prepare(`SELECT 1 FROM payment_events WHERE event_id = 'REF_forged_6'`).get(),
      ).toBeUndefined()

      // 7) 告警统计：仅 2 条 review（storeless + current store），触发 refund_review 且不误报 payment_review
      const stats = await collectHealthStats(env, NOW)
      expect(stats.paymentReview.count).toBe(0)
      expect(stats.refundReview.count).toBe(2)
      expect(evaluateHealth(stats)).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'refund_review', count: 2 })]),
      )
      expect(evaluateHealth(stats).map((a) => a.kind)).not.toContain('payment_review')
    } finally {
      warnSpy.mockRestore()
    }
  })
})
