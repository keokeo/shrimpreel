import { createHash, createVerify, generateKeyPairSync } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { collectHealthStats, evaluateHealth } from '#/server/alerts'
import { processPaymentEvent, requestProviderRefund } from '#/server/orders'
import { createWaffoProvider, normalizeWaffoEvent } from '#/server/payments/waffo'
import {
  WAFFO_REFUND_TIMEOUT_MS,
  submitWaffoMerchantRefund,
  waffoRefundIdempotencySource,
} from '#/server/payments/waffo-refund'
import type { PaymentProvider } from '#/server/payments/types'
import { sha256Hex } from '#/server/util'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

// 商户退款：SDK 0.27 没有商户退款资源，保留原有的签名请求（refund-ticket/create-ticket）。
// 不能改用买家退款 API：那边要走买家申请 + 审批，会改变“商户发起即提交”的语义
const PATH = '/v1/actions/refund-ticket/create-ticket'
const MERCHANT = 'MER_aaaaaaaaaaaaaaaaaaaaaa'

function keyPair(type: 'pkcs1' | 'pkcs8') {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type, format: 'pem' },
  })
}

type Call = { url: string; headers: Headers; body: string }
function stubFetch(reply: () => Response) {
  const calls: Call[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, headers: new Headers(init.headers), body: String(init.body) })
    return reply()
  })
  return calls
}

const input = { orderId: 'ord_1', packageId: 'starter', providerPaymentId: 'PAY_1', amountCents: 330, fullAmount: false, currency: 'USD', reason: 'customer request' }

describe('submitWaffoMerchantRefund', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each(['pkcs1', 'pkcs8'] as const)('%s 私钥签名可被公钥验证；金额按币种转成展示格式，外部单号含订单与金额', async (type) => {
    const { privateKey, publicKey } = keyPair(type)
    const calls = stubFetch(() => new Response(JSON.stringify({ data: { ticket: { id: 'TKT_1', status: 'pending' } } }), { status: 200 }))
    const result = await submitWaffoMerchantRefund(MERCHANT, privateKey.replace(/\n/g, '\\n'), input)
    expect(result).toEqual({ refundId: null, ticketId: 'TKT_1', status: 'pending' })
    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.url).toBe(`https://api.waffo.ai${PATH}`)
    expect(JSON.parse(call.body)).toEqual({
      paymentId: 'PAY_1',
      reason: 'customer request',
      requestedAmount: { amount: '3.30', currency: 'USD' },
      refundTicketMerchantExternalId: 'ord_1:330',
    })
    const bodyHash = createHash('sha256').update(call.body).digest('base64')
    const verifier = createVerify('RSA-SHA256').update(`POST\n${PATH}\n${call.headers.get('x-timestamp')}\n${bodyHash}`)
    expect(verifier.verify(publicKey, call.headers.get('x-signature')!, 'base64')).toBe(true)
    expect(call.headers.get('x-merchant-id')).toBe(MERCHANT)
    // 幂等键由订单、支付、金额推出，网络重试时保持不变
    expect(call.headers.get('x-idempotency-key')).toMatch(/^[a-f0-9]{64}$/)
  })

  it('幂等键只由订单、支付、金额推出：跨分钟、跨小时的重试命中同一个键，换订单或金额才变', async () => {
    const { privateKey } = keyPair('pkcs8')
    const calls = stubFetch(() => new Response(JSON.stringify({ data: { ticket: { id: 'TKT_1' } } }), { status: 200 }))
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 20, 8, 0, 59))
    await submitWaffoMerchantRefund(MERCHANT, privateKey, input)
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 20, 8, 1, 1))
    await submitWaffoMerchantRefund(MERCHANT, privateKey, input)
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 20, 11, 0, 0))
    await submitWaffoMerchantRefund(MERCHANT, privateKey, input)
    await submitWaffoMerchantRefund(MERCHANT, privateKey, { ...input, amountCents: 331 })
    await submitWaffoMerchantRefund(MERCHANT, privateKey, { ...input, orderId: 'ord_2' })
    const keys = calls.map((c) => c.headers.get('x-idempotency-key'))
    expect(keys[1]).toBe(keys[0])
    expect(keys[2]).toBe(keys[0])
    expect(new Set(keys).size).toBe(3)
    vi.restoreAllMocks()
  })

  it('请求带 20 秒超时；超时返回 504 payment_provider_timeout，网络错误返回 502，都不透出底层错误', async () => {
    const { privateKey } = keyPair('pkcs8')
    let signal: AbortSignal | undefined
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      signal = init.signal ?? undefined
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    })
    await expect(submitWaffoMerchantRefund(MERCHANT, privateKey, input)).rejects.toMatchObject({ status: 504, code: 'payment_provider_timeout', message: expect.not.stringContaining('aborted') })
    expect(signal).toBeInstanceOf(AbortSignal)
    expect(WAFFO_REFUND_TIMEOUT_MS).toBe(20_000)
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed: getaddrinfo ENOTFOUND secret-host')
    })
    await expect(submitWaffoMerchantRefund(MERCHANT, privateKey, input)).rejects.toMatchObject({ status: 502, code: 'payment_provider_error', message: expect.not.stringContaining('secret-host') })
  })

  it('409（该支付已有退款单）透传为 payment_provider_conflict；其他错误与非 JSON 为 502', async () => {
    const { privateKey } = keyPair('pkcs8')
    stubFetch(() => new Response(JSON.stringify({ errors: [{ message: 'A refund record already exists for this payment' }] }), { status: 409 }))
    await expect(submitWaffoMerchantRefund(MERCHANT, privateKey, input)).rejects.toMatchObject({ status: 409, code: 'payment_provider_conflict' })
    stubFetch(() => new Response(JSON.stringify({ errors: [{ message: 'boom' }] }), { status: 500 }))
    await expect(submitWaffoMerchantRefund(MERCHANT, privateKey, input)).rejects.toMatchObject({ status: 502, code: 'payment_provider_error' })
    stubFetch(() => new Response('<html>bad gateway</html>', { status: 502 }))
    await expect(submitWaffoMerchantRefund(MERCHANT, privateKey, input)).rejects.toMatchObject({ status: 502, code: 'payment_provider_error' })
  })

  it('provider.refund 走商户退款适配，缺凭据时 503 且不发请求', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    await expect(createWaffoProvider({} as Env).refund!({ ...input })).rejects.toMatchObject({ status: 503, code: 'payment_not_configured' })
    expect(fetchSpy).not.toHaveBeenCalled()

    const { privateKey } = keyPair('pkcs8')
    const calls = stubFetch(() => new Response(JSON.stringify({ data: { ticket: { id: 'TKT_9', status: 'processing' } } }), { status: 200 }))
    const provider = createWaffoProvider({ WAFFO_MERCHANT_ID: MERCHANT, WAFFO_PRIVATE_KEY: privateKey } as unknown as Env)
    expect(await provider.refund!({ ...input })).toEqual({ refundId: null, ticketId: 'TKT_9', status: 'processing' })
    expect(calls[0]!.url.endsWith(PATH)).toBe(true)
  })

  it('不同 attemptKey 生成新的幂等键与外部单号；相同 attemptKey 复用同一组键值且始终使用规范幂等哈希', async () => {
    const { privateKey } = keyPair('pkcs8')
    const calls = stubFetch(() => new Response(JSON.stringify({ data: { ticket: { id: 'TKT_1' } } }), { status: 200 }))
    await submitWaffoMerchantRefund(MERCHANT, privateKey, { ...input, attemptKey: 'rfa_1' })
    await submitWaffoMerchantRefund(MERCHANT, privateKey, { ...input, attemptKey: 'rfa_1' })
    await submitWaffoMerchantRefund(MERCHANT, privateKey, { ...input, attemptKey: 'rfa_2' })
    expect(calls[0]!.headers.get('x-idempotency-key')).toBe(calls[1]!.headers.get('x-idempotency-key'))
    expect(calls[2]!.headers.get('x-idempotency-key')).not.toBe(calls[0]!.headers.get('x-idempotency-key'))
    expect(calls[0]!.headers.get('x-idempotency-key')).toBe(
      await sha256Hex(waffoRefundIdempotencySource(MERCHANT, { ...input, attemptKey: 'rfa_1' })),
    )
    expect(JSON.parse(calls[0]!.body).refundTicketMerchantExternalId).toBe('ord_1:330:rfa_1')
    expect(JSON.parse(calls[2]!.body).refundTicketMerchantExternalId).toBe('ord_1:330:rfa_2')
  })

  it('进行中退款网络超时重试复用同一幂等键；已受理退款异步失败/被拒后，同金额新尝试使用新幂等键', async () => {
    const sqlite = new DatabaseSync(':memory:')
    sqlite.exec('PRAGMA foreign_keys = ON')
    migrate(sqlite)
    const now = '2026-11-20T08:00:00.000Z'
    sqlite.prepare(`INSERT INTO users (id, email, credits, status, created_at) VALUES ('usr_1', 'u@example.com', 10, 'active', ?)`).run(now)
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, provider_payment_id, paid_amount_cents, paid_currency, paid_at, created_at, updated_at)
         VALUES ('ord_1', 'usr_1', 'waffo', 'starter', 10, 990, 'USD', 'paid', 'PAY_1', 990, 'USD', ?, ?, ?)`,
      )
      .run(now, now, now)
    const db = d1Shim(sqlite) as unknown as D1Database
    const { privateKey } = keyPair('pkcs8')
    const env = { DB: db, KV: kvShim(), WAFFO_MERCHANT_ID: MERCHANT, WAFFO_PRIVATE_KEY: privateKey } as unknown as Env
    const provider = createWaffoProvider(env)
    const order = { id: 'ord_1', package_id: 'starter' }
    const req = { providerPaymentId: 'PAY_1', amountCents: 330, fullAmount: false, currency: 'USD', reason: 'customer request' }

    const calls: Call[] = []
    let mode: 'timeout' | 'tkt1' | 'tkt2' | 'tkt3' = 'timeout'
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, headers: new Headers(init.headers), body: String(init.body) })
      if (mode === 'timeout') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      const id = mode === 'tkt1' ? 'TKT_1' : mode === 'tkt2' ? 'TKT_2' : 'TKT_3'
      return new Response(JSON.stringify({ data: { ticket: { id, status: 'pending' } } }), { status: 200 })
    })

    // 路径 1：首次调用网络超时（504），随后同金额重试必须复用同一个 attemptId、幂等键与外部单号
    await expect(requestProviderRefund(db, order, provider, req)).rejects.toMatchObject({ status: 504, code: 'payment_provider_timeout' })
    mode = 'tkt1'
    const firstAccepted = await requestProviderRefund(db, order, provider, req)
    expect(firstAccepted.ticketId).toBe('TKT_1')
    expect(calls).toHaveLength(2)
    expect(calls[1]!.headers.get('x-idempotency-key')).toBe(calls[0]!.headers.get('x-idempotency-key'))
    expect(JSON.parse(calls[1]!.body).refundTicketMerchantExternalId).toBe(JSON.parse(calls[0]!.body).refundTicketMerchantExternalId)

    // 路径 2a：TKT_1 被 Waffo 异步终结为 refund.failed 后，再发起同金额退款必须更换新幂等键与外部单号
    const failEvent = normalizeWaffoEvent({
      eventId: 'evt_rf_fail_1',
      eventType: 'refund.failed',
      data: { paymentId: 'PAY_1', ticketId: 'TKT_1', reason: 'issuer declined' },
    })
    expect(failEvent).toMatchObject({ kind: 'refund_failed', status: 'failed', ticketId: 'TKT_1' })
    expect(await processPaymentEvent(env, 'waffo', failEvent, '{}')).toMatchObject({ status: 'processed', orderId: 'ord_1' })

    mode = 'tkt2'
    const secondAccepted = await requestProviderRefund(db, order, provider, req)
    expect(secondAccepted.ticketId).toBe('TKT_2')
    expect(secondAccepted.attemptId).not.toBe(firstAccepted.attemptId)
    expect(calls[2]!.headers.get('x-idempotency-key')).not.toBe(calls[1]!.headers.get('x-idempotency-key'))
    expect(JSON.parse(calls[2]!.body).refundTicketMerchantExternalId).not.toBe(JSON.parse(calls[1]!.body).refundTicketMerchantExternalId)

    // 路径 2b：TKT_2 异步终结为 refund_ticket.rejected 后，第三次同金额尝试同样获得新幂等键
    const rejectEvent = normalizeWaffoEvent({
      eventId: 'evt_rf_rej_2',
      eventType: 'refund_ticket.rejected',
      data: { paymentId: 'PAY_1', refundTicketId: 'TKT_2', message: 'rejected by risk' },
    })
    expect(rejectEvent).toMatchObject({ kind: 'refund_failed', status: 'rejected', ticketId: 'TKT_2' })
    expect(await processPaymentEvent(env, 'waffo', rejectEvent, '{}')).toMatchObject({ status: 'processed', orderId: 'ord_1' })

    mode = 'tkt3'
    const thirdAccepted = await requestProviderRefund(db, order, provider, req)
    expect(thirdAccepted.ticketId).toBe('TKT_3')
    expect(new Set([calls[1]!.headers.get('x-idempotency-key'), calls[2]!.headers.get('x-idempotency-key'), calls[3]!.headers.get('x-idempotency-key')]).size).toBe(3)
  })

  it('同订单多笔退款尝试时：按 refundTicketMerchantExternalId 精确关闭对应尝试，绝不误伤另一笔尝试且同金额新重试换新 attemptKey', async () => {
    const sqlite = new DatabaseSync(':memory:')
    sqlite.exec('PRAGMA foreign_keys = ON')
    migrate(sqlite)
    const now = '2026-11-28T08:00:00.000Z'
    sqlite.prepare(`INSERT INTO users (id, email, credits, status, created_at) VALUES ('usr_1', 'u@example.com', 10, 'active', ?)`).run(now)
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, provider_payment_id, paid_amount_cents, paid_currency, paid_at, created_at, updated_at)
         VALUES ('ord_multi', 'usr_1', 'waffo', 'starter', 10, 990, 'USD', 'paid', 'PAY_MULTI', 990, 'USD', ?, ?, ?)`,
      )
      .run(now, now, now)
    const db = d1Shim(sqlite) as unknown as D1Database
    const { privateKey } = keyPair('pkcs8')
    const env = { DB: db, KV: kvShim(), WAFFO_MERCHANT_ID: MERCHANT, WAFFO_PRIVATE_KEY: privateKey } as unknown as Env
    const provider = createWaffoProvider(env)
    const order = { id: 'ord_multi', package_id: 'starter' }

    const calls: Call[] = []
    let seq = 0
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, headers: new Headers(init.headers), body: String(init.body) })
      seq += 1
      return new Response(JSON.stringify({ data: { ticket: { id: `TKT_${seq}`, status: 'pending' } } }), { status: 200 })
    })

    // 同一订单先后创建两笔不同金额的退款尝试：$3.30（先）与 $5.00（后）
    const first330 = await requestProviderRefund(db, order, provider, {
      providerPaymentId: 'PAY_MULTI',
      amountCents: 330,
      fullAmount: false,
      currency: 'USD',
      reason: 'partial 3.30',
    })
    const pending500 = await requestProviderRefund(db, order, provider, {
      providerPaymentId: 'PAY_MULTI',
      amountCents: 500,
      fullAmount: false,
      currency: 'USD',
      reason: 'partial 5.00',
    })
    expect(JSON.parse(calls[0]!.body).refundTicketMerchantExternalId).toBe(first330.attemptKey)
    expect(JSON.parse(calls[1]!.body).refundTicketMerchantExternalId).toBe(pending500.attemptKey)

    // Waffo 针对 $3.30 发送 refund.failed，只带 refundTicketMerchantExternalId（不带 ticketId）
    const failEvent = normalizeWaffoEvent({
      eventId: 'evt_fail_330',
      eventType: 'refund.failed',
      data: {
        paymentId: 'PAY_MULTI',
        refundTicketMerchantExternalId: first330.attemptKey,
        failureReason: 'bank rejected',
      },
    })
    expect(failEvent).toMatchObject({ kind: 'refund_failed', attemptKey: first330.attemptKey, ticketId: null, status: 'failed' })
    expect(await processPaymentEvent(env, 'waffo', failEvent, '{}')).toMatchObject({ status: 'processed', orderId: 'ord_multi' })

    // 精确关闭了 $3.30 的尝试；晚建的 $5.00 尝试必须仍为 pending，没有被误关
    const statusOf = (id: string) => (sqlite.prepare('SELECT status FROM refund_attempts WHERE id = ?').get(id) as { status: string }).status
    expect(statusOf(first330.attemptId)).toBe('failed')
    expect(statusOf(pending500.attemptId)).toBe('pending')

    // 再发起同金额 $3.30 退款尝试：必须生成全新的 attemptKey 与新幂等键，不复用已失败的旧工单键
    const retry330 = await requestProviderRefund(db, order, provider, {
      providerPaymentId: 'PAY_MULTI',
      amountCents: 330,
      fullAmount: false,
      currency: 'USD',
      reason: 'retry 3.30',
    })
    expect(retry330.attemptId).not.toBe(first330.attemptId)
    expect(retry330.attemptKey).not.toBe(first330.attemptKey)
    expect(calls[2]!.headers.get('x-idempotency-key')).not.toBe(calls[0]!.headers.get('x-idempotency-key'))
    expect(JSON.parse(calls[2]!.body).refundTicketMerchantExternalId).toBe(retry330.attemptKey)

    // 重复/迟到的旧 $3.30 失败回调（带着已关闭的 first330.attemptKey）绝不会误关新 $3.30 或 $5.00 尝试
    const lateDup = normalizeWaffoEvent({
      eventId: 'evt_fail_330_late',
      eventType: 'refund.failed',
      data: { paymentId: 'PAY_MULTI', refundTicketMerchantExternalId: first330.attemptKey, failureReason: 'late duplicate' },
    })
    await processPaymentEvent(env, 'waffo', lateDup, '{}')
    expect(statusOf(retry330.attemptId)).toBe('pending')
    expect(statusOf(pending500.attemptId)).toBe('pending')

    // 重试仍在进行中的 $5.00 尝试时，继续复用原来的 pending500.attemptKey 与幂等键
    const retry500 = await requestProviderRefund(db, order, provider, {
      providerPaymentId: 'PAY_MULTI',
      amountCents: 500,
      fullAmount: false,
      currency: 'USD',
      reason: 'retry 5.00',
    })
    expect(retry500.attemptKey).toBe(pending500.attemptKey)
    expect(calls[3]!.headers.get('x-idempotency-key')).toBe(calls[1]!.headers.get('x-idempotency-key'))
  })

  it('P2-1: 0023 遗留 NULL-key 在途尝试先查 Waffo GraphQL 状态，绝不盲目切换幂等头重复 POST', async () => {
    const sqlite = new DatabaseSync(':memory:')
    sqlite.exec('PRAGMA foreign_keys = ON')
    // 1) 模拟旧站处于 0022 版本并存在多条在途遗留退款尝试
    migrate(sqlite, 1, 22)
    const now = new Date().toISOString()
    sqlite.prepare(`INSERT INTO users (id, email, credits, status, created_at) VALUES ('usr_leg', 'leg@example.com', 10, 'active', ?)`).run(now)
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, provider_payment_id, paid_amount_cents, paid_currency, paid_at, created_at, updated_at)
         VALUES ('ord_leg', 'usr_leg', 'waffo', 'starter', 10, 990, 'USD', 'paid', 'PAY_LEG', 990, 'USD', ?, ?, ?)`,
      )
      .run(now, now, now)
    sqlite
      .prepare(
        `INSERT INTO refund_attempts (id, order_id, provider, amount_cents, currency, status, created_at, updated_at)
         VALUES ('rfa_leg_pending', 'ord_leg', 'waffo', 330, 'USD', 'pending', ?, ?)`,
      )
      .run(now, now)
    sqlite
      .prepare(
        `INSERT INTO refund_attempts (id, order_id, provider, amount_cents, currency, status, created_at, updated_at)
         VALUES ('rfa_leg_succeeded', 'ord_leg', 'waffo', 400, 'USD', 'pending', ?, ?)`,
      )
      .run(now, now)
    sqlite
      .prepare(
        `INSERT INTO refund_attempts (id, order_id, provider, amount_cents, currency, status, created_at, updated_at)
         VALUES ('rfa_leg_failed', 'ord_leg', 'waffo', 500, 'USD', 'pending', ?, ?)`,
      )
      .run(now, now)
    sqlite
      .prepare(
        `INSERT INTO refund_attempts (id, order_id, provider, amount_cents, currency, status, created_at, updated_at)
         VALUES ('rfa_leg_notfound', 'ord_leg', 'waffo', 600, 'USD', 'pending', ?, ?)`,
      )
      .run(now, now)
    sqlite
      .prepare(
        `INSERT INTO refund_attempts (id, order_id, provider, amount_cents, currency, status, provider_ticket_id, created_at, updated_at)
         VALUES ('rfa_leg_ambig', 'ord_leg', 'waffo', 700, 'USD', 'pending', 'TKT_LOCAL_ONLY', ?, ?)`,
      )
      .run(now, now)

    // 2) 原地执行 0023 迁移，历史行 attempt_key 均为 NULL
    migrate(sqlite, 23)
    expect(sqlite.prepare(`SELECT attempt_key FROM refund_attempts WHERE id = 'rfa_leg_pending'`).get()).toEqual({ attempt_key: null })

    const db = d1Shim(sqlite) as unknown as D1Database
    const { privateKey } = keyPair('pkcs8')
    const env = { DB: db, KV: kvShim(), WAFFO_MERCHANT_ID: MERCHANT, WAFFO_PRIVATE_KEY: privateKey } as unknown as Env
    const provider = createWaffoProvider(env)
    const order = { id: 'ord_leg', package_id: 'starter' }
    const baseReq = { providerPaymentId: 'PAY_LEG', fullAmount: false, currency: 'USD', reason: 'retry across 0023' }

    const gqlCalls: Call[] = []
    const postCalls: Call[] = []
    let postSeq = 0
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const call = { url, headers: new Headers(init.headers), body: String(init.body) }
      if (url.endsWith('/v1/graphql')) {
        gqlCalls.push(call)
        const { variables } = JSON.parse(call.body) as { variables: { ref: string; baseRef: string } }
        if (variables.ref === 'ord_leg:330:rfa_leg_pending') {
          return new Response(
            JSON.stringify({
              data: {
                ticketsByAttempt: [{ id: 'TKT_INFLIGHT_1', status: 'pending', refundTicketMerchantExternalId: variables.ref }],
                refundsByAttempt: [],
                ticketsByBase: [],
                refundsByBase: [],
              },
            }),
            { status: 200 },
          )
        }
        if (variables.ref === 'ord_leg:400:rfa_leg_succeeded') {
          return new Response(
            JSON.stringify({
              data: {
                ticketsByAttempt: [{ id: 'TKT_DONE_1', status: 'approved', refundTicketMerchantExternalId: variables.ref }],
                refundsByAttempt: [
                  { id: 'REF_DONE_1', status: 'succeeded', orderMerchantExternalId: 'ord_leg', refundTicketMerchantExternalId: variables.ref },
                ],
                ticketsByBase: [],
                refundsByBase: [],
              },
            }),
            { status: 200 },
          )
        }
        if (variables.ref === 'ord_leg:500:rfa_leg_failed') {
          return new Response(
            JSON.stringify({
              data: {
                ticketsByAttempt: [{ id: 'TKT_FAIL_1', status: 'rejected', refundTicketMerchantExternalId: variables.ref }],
                refundsByAttempt: [],
                ticketsByBase: [],
                refundsByBase: [],
              },
            }),
            { status: 200 },
          )
        }
        return new Response(
          JSON.stringify({
            data: { ticketsByAttempt: [], refundsByAttempt: [], ticketsByBase: [], refundsByBase: [] },
          }),
          { status: 200 },
        )
      }
      postCalls.push(call)
      postSeq += 1
      return new Response(JSON.stringify({ data: { ticket: { id: `TKT_NEW_${postSeq}`, status: 'pending' } } }), { status: 200 })
    })

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // 场景 A：Waffo 确认仍在处理中 -> 同步 ticketId 并返回，0 次退款 POST；再次点击仍走查单绝不漂移 POST
      const pendingRes1 = await requestProviderRefund(db, order, provider, { ...baseReq, amountCents: 330 })
      expect(pendingRes1).toMatchObject({ attemptId: 'rfa_leg_pending', ticketId: 'TKT_INFLIGHT_1', status: 'pending' })
      expect(postCalls).toHaveLength(0)
      expect(gqlCalls).toHaveLength(1)
      expect(sqlite.prepare(`SELECT provider_ticket_id, attempt_key FROM refund_attempts WHERE id = 'rfa_leg_pending'`).get()).toEqual({
        provider_ticket_id: 'TKT_INFLIGHT_1',
        attempt_key: null,
      })
      const pendingRes2 = await requestProviderRefund(db, order, provider, { ...baseReq, amountCents: 330 })
      expect(pendingRes2.ticketId).toBe('TKT_INFLIGHT_1')
      expect(postCalls).toHaveLength(0)
      expect(gqlCalls).toHaveLength(2)

      // 场景 B：Waffo 确认已经退款成功 -> 标记 succeeded + 持久化 review 挂起、写 review 告警事件并抛 409，0 次 POST；
      // 二次请求在人工核销前仍必须返回 409 且绝不新建尝试或发 POST
      await expect(requestProviderRefund(db, order, provider, { ...baseReq, amountCents: 400 })).rejects.toMatchObject({
        status: 409,
        code: 'refund_reconciliation_required',
      })
      expect(postCalls).toHaveLength(0)
      expect(sqlite.prepare(`SELECT status, provider_refund_id, error FROM refund_attempts WHERE id = 'rfa_leg_succeeded'`).get()).toEqual({
        status: 'succeeded',
        provider_refund_id: 'REF_DONE_1',
        error: 'review:succeeded',
      })
      expect(
        sqlite.prepare(`SELECT status, order_id, error FROM payment_events WHERE event_id = 'legacy_refund_reconcile:rfa_leg_succeeded:succeeded'`).get(),
      ).toMatchObject({ status: 'review', order_id: 'ord_leg', error: expect.stringContaining('REF_DONE_1') })

      const gqlCountAfterSucceeded = gqlCalls.length
      await expect(requestProviderRefund(db, order, provider, { ...baseReq, amountCents: 400 })).rejects.toMatchObject({
        status: 409,
        code: 'refund_reconciliation_required',
      })
      expect(postCalls).toHaveLength(0)
      expect(gqlCalls.length).toBe(gqlCountAfterSucceeded)
      expect(
        (sqlite.prepare(`SELECT COUNT(*) AS n FROM refund_attempts WHERE order_id = 'ord_leg' AND amount_cents = 400`).get() as { n: number }).n,
      ).toBe(1)

      // 场景 C：Waffo 确认旧工单已 rejected -> 关闭遗留行，分配全新 0023 attemptKey 并用规范哈希 POST
      const afterRejected = await requestProviderRefund(db, order, provider, { ...baseReq, amountCents: 500 })
      expect(afterRejected.attemptId).not.toBe('rfa_leg_failed')
      expect(afterRejected.attemptKey).toBe(`ord_leg:500:${afterRejected.attemptId}`)
      expect(afterRejected.ticketId).toBe('TKT_NEW_1')
      expect(postCalls).toHaveLength(1)
      expect(postCalls[0]!.headers.get('x-idempotency-key')).toBe(
        await sha256Hex(waffoRefundIdempotencySource(MERCHANT, { ...baseReq, orderId: 'ord_leg', amountCents: 500, attemptKey: afterRejected.attemptKey })),
      )
      expect((sqlite.prepare(`SELECT status, provider_ticket_id FROM refund_attempts WHERE id = 'rfa_leg_failed'`).get() as { status: string; provider_ticket_id: string })).toEqual({
        status: 'rejected',
        provider_ticket_id: 'TKT_FAIL_1',
      })

      // 场景 D：Waffo 精确查询确认未建单（且本地无 provider_ticket_id）-> 关闭遗留行，新建 0023 尝试 POST
      const afterNotFound = await requestProviderRefund(db, order, provider, { ...baseReq, amountCents: 600 })
      expect(afterNotFound.attemptId).not.toBe('rfa_leg_notfound')
      expect(afterNotFound.ticketId).toBe('TKT_NEW_2')
      expect(postCalls).toHaveLength(2)
      expect(sqlite.prepare(`SELECT status, error FROM refund_attempts WHERE id = 'rfa_leg_notfound'`).get()).toEqual({
        status: 'failed',
        error: 'legacy_attempt_not_found_at_provider',
      })

      // 场景 E：本地有 provider_ticket_id 但 GraphQL 查不到 -> 判为 ambiguous，记 review 告警并抛 409，绝不 POST
      await expect(requestProviderRefund(db, order, provider, { ...baseReq, amountCents: 700 })).rejects.toMatchObject({
        status: 409,
        code: 'refund_reconciliation_required',
      })
      expect(postCalls).toHaveLength(2)
      expect(
        sqlite.prepare(`SELECT status, error FROM payment_events WHERE event_id = 'legacy_refund_reconcile:rfa_leg_ambig:ambiguous'`).get(),
      ).toMatchObject({ status: 'review', error: expect.stringContaining('TKT_LOCAL_ONLY') })

      // 场景 F：不支持 fetchRefundAttemptStatus 的支付商遇到遗留 NULL-key 尝试 -> 转人工对账，绝不调用 refund POST
      sqlite
        .prepare(
          `INSERT INTO refund_attempts (id, order_id, provider, amount_cents, currency, status, created_at, updated_at)
           VALUES ('rfa_leg_nolookup', 'ord_leg', 'dodo', 250, 'USD', 'pending', ?, ?)`,
        )
        .run(now, now)
      const refundSpy = vi.fn()
      const noLookupProvider: PaymentProvider = {
        id: 'dodo',
        createCheckout: async () => ({ url: 'https://example.test', sessionId: null }),
        refund: refundSpy,
      }
      await expect(requestProviderRefund(db, order, noLookupProvider, { ...baseReq, amountCents: 250 })).rejects.toMatchObject({
        status: 409,
        code: 'refund_reconciliation_required',
      })
      expect(refundSpy).not.toHaveBeenCalled()
      expect(
        sqlite.prepare(`SELECT status, error FROM refund_attempts WHERE id = 'rfa_leg_nolookup'`).get(),
      ).toEqual({ status: 'pending', error: 'review:lookup_unsupported' })
      expect(
        sqlite.prepare(`SELECT status, error FROM payment_events WHERE event_id = 'legacy_refund_reconcile:rfa_leg_nolookup:lookup_unsupported'`).get(),
      ).toMatchObject({ status: 'review', error: expect.stringContaining('lookup_unsupported') })
      // 二次请求同样持续 409 阻断且绝不调用 refund POST
      await expect(requestProviderRefund(db, order, noLookupProvider, { ...baseReq, amountCents: 250 })).rejects.toMatchObject({
        status: 409,
        code: 'refund_reconciliation_required',
      })
      expect(refundSpy).not.toHaveBeenCalled()

      // 告警分类验证：这些退款 review 事件仅触发 refund_review，绝不误报为 payment_review
      const stats = await collectHealthStats(env, Date.now())
      expect(stats.paymentReview.count).toBe(0)
      expect(stats.refundReview.count).toBe(3)
      const kinds = evaluateHealth(stats).map((a) => a.kind)
      expect(kinds).toContain('refund_review')
      expect(kinds).not.toContain('payment_review')
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('P2-1 Round 2: 遗留 NULL-key 查单严格 fail-closed（under_review / processing 在途、不完整响应、查单报错、挂起后二次请求持续 409 阻断）', async () => {
    const sqlite = new DatabaseSync(':memory:')
    sqlite.exec('PRAGMA foreign_keys = ON')
    migrate(sqlite, 1, 22)
    const now = new Date().toISOString()
    sqlite.prepare(`INSERT INTO users (id, email, credits, status, created_at) VALUES ('usr_r2', 'r2@example.com', 10, 'active', ?)`).run(now)
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, provider_payment_id, paid_amount_cents, paid_currency, paid_at, created_at, updated_at)
         VALUES ('ord_r2', 'usr_r2', 'waffo', 'starter', 10, 990, 'USD', 'paid', 'PAY_R2', 990, 'USD', ?, ?, ?)`,
      )
      .run(now, now, now)

    const legacyRows = [
      ['rfa_under_review', 110],
      ['rfa_processing', 120],
      ['rfa_missing_field', 130],
      ['rfa_item_no_ext', 140],
      ['rfa_item_no_status', 150],
      ['rfa_net_error', 160],
      ['rfa_gql_error', 170],
      ['rfa_unknown_status', 180],
      ['rfa_ticket_succeeded', 190],
      ['rfa_confirmed_failed', 210],
    ] as const
    for (const [id, amount] of legacyRows) {
      sqlite
        .prepare(
          `INSERT INTO refund_attempts (id, order_id, provider, amount_cents, currency, status, created_at, updated_at)
           VALUES (?, 'ord_r2', 'waffo', ?, 'USD', 'pending', ?, ?)`,
        )
        .run(id, amount, now, now)
    }
    migrate(sqlite, 23)

    const db = d1Shim(sqlite) as unknown as D1Database
    const { privateKey } = keyPair('pkcs8')
    const env = { DB: db, KV: kvShim(), WAFFO_MERCHANT_ID: MERCHANT, WAFFO_PRIVATE_KEY: privateKey } as unknown as Env
    const provider = createWaffoProvider(env)
    const order = { id: 'ord_r2', package_id: 'starter' }
    const baseReq = { providerPaymentId: 'PAY_R2', fullAmount: false, currency: 'USD', reason: 'round 2 fail-closed check' }

    const gqlCalls: Call[] = []
    const postCalls: Call[] = []
    let forceEmptyAfterFirst = false

    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const call = { url, headers: new Headers(init.headers), body: String(init.body) }
      if (url.endsWith('/v1/graphql')) {
        gqlCalls.push(call)
        if (forceEmptyAfterFirst) {
          // 即使后续查单突然恢复并返回空列表，已挂起为 review 的尝试也不得放行重发
          return new Response(
            JSON.stringify({
              data: { ticketsByAttempt: [], refundsByAttempt: [], ticketsByBase: [], refundsByBase: [] },
            }),
            { status: 200 },
          )
        }
        const { variables } = JSON.parse(call.body) as { variables: { ref: string; baseRef: string } }
        switch (variables.ref) {
          case 'ord_r2:110:rfa_under_review':
            return new Response(
              JSON.stringify({
                data: {
                  ticketsByAttempt: [{ id: 'TKT_UR_1', status: 'under_review', refundTicketMerchantExternalId: variables.ref }],
                  refundsByAttempt: [],
                  ticketsByBase: [],
                  refundsByBase: [],
                },
              }),
              { status: 200 },
            )
          case 'ord_r2:120:rfa_processing':
            return new Response(
              JSON.stringify({
                data: {
                  ticketsByAttempt: [{ id: 'TKT_PROC_1', status: 'processing', refundTicketMerchantExternalId: variables.ref }],
                  refundsByAttempt: [],
                  ticketsByBase: [],
                  refundsByBase: [],
                },
              }),
              { status: 200 },
            )
          case 'ord_r2:130:rfa_missing_field':
            // 缺失 refundsByBase 字段：绝不能当作 not_found
            return new Response(
              JSON.stringify({
                data: {
                  ticketsByAttempt: [],
                  refundsByAttempt: [],
                  ticketsByBase: [],
                },
              }),
              { status: 200 },
            )
          case 'ord_r2:140:rfa_item_no_ext':
            // 条目缺失 refundTicketMerchantExternalId：绝不能过滤丢弃后当作 not_found
            return new Response(
              JSON.stringify({
                data: {
                  ticketsByAttempt: [{ id: 'TKT_NO_EXT', status: 'pending' }],
                  refundsByAttempt: [],
                  ticketsByBase: [],
                  refundsByBase: [],
                },
              }),
              { status: 200 },
            )
          case 'ord_r2:150:rfa_item_no_status':
            // 条目缺失 status 字段：绝不能当作 not_found
            return new Response(
              JSON.stringify({
                data: {
                  ticketsByAttempt: [{ id: 'TKT_NO_STATUS', refundTicketMerchantExternalId: variables.ref }],
                  refundsByAttempt: [],
                  ticketsByBase: [],
                  refundsByBase: [],
                },
              }),
              { status: 200 },
            )
          case 'ord_r2:160:rfa_net_error':
            throw new TypeError('fetch failed: network down')
          case 'ord_r2:170:rfa_gql_error':
            return new Response(JSON.stringify({ data: null, errors: [{ message: 'internal graphql error' }] }), { status: 200 })
          case 'ord_r2:180:rfa_unknown_status':
            return new Response(
              JSON.stringify({
                data: {
                  ticketsByAttempt: [{ id: 'TKT_RET_1', status: 'returned', refundTicketMerchantExternalId: variables.ref }],
                  refundsByAttempt: [],
                  ticketsByBase: [],
                  refundsByBase: [],
                },
              }),
              { status: 200 },
            )
          case 'ord_r2:190:rfa_ticket_succeeded':
            return new Response(
              JSON.stringify({
                data: {
                  ticketsByAttempt: [{ id: 'TKT_SUCC_1', status: 'succeeded', refundTicketMerchantExternalId: variables.ref }],
                  refundsByAttempt: [],
                  ticketsByBase: [],
                  refundsByBase: [],
                },
              }),
              { status: 200 },
            )
          case 'ord_r2:210:rfa_confirmed_failed':
            return new Response(
              JSON.stringify({
                data: {
                  ticketsByAttempt: [{ id: 'TKT_CONF_FAIL', status: 'failed', refundTicketMerchantExternalId: variables.ref }],
                  refundsByAttempt: [],
                  ticketsByBase: [],
                  refundsByBase: [],
                },
              }),
              { status: 200 },
            )
          default:
            return new Response(
              JSON.stringify({ data: { ticketsByAttempt: [], refundsByAttempt: [], ticketsByBase: [], refundsByBase: [] } }),
              { status: 200 },
            )
        }
      }
      postCalls.push(call)
      return new Response(JSON.stringify({ data: { ticket: { id: 'TKT_FRESH_0023', status: 'pending' } } }), { status: 200 })
    })

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // 1) under_review 与 processing 均归类为在途（in-flight），返回在途工单且 0 次 POST
      const ur = await requestProviderRefund(db, order, provider, { ...baseReq, amountCents: 110 })
      expect(ur).toMatchObject({ attemptId: 'rfa_under_review', ticketId: 'TKT_UR_1', status: 'under_review' })
      const proc = await requestProviderRefund(db, order, provider, { ...baseReq, amountCents: 120 })
      expect(proc).toMatchObject({ attemptId: 'rfa_processing', ticketId: 'TKT_PROC_1', status: 'processing' })
      expect(postCalls).toHaveLength(0)

      // 2) 响应缺字段 / 条目缺 externalId / 条目缺 status -> 严禁当作 not_found，全部持久化 review 挂起并返回 409
      for (const [amount, id] of [
        [130, 'rfa_missing_field'],
        [140, 'rfa_item_no_ext'],
        [150, 'rfa_item_no_status'],
      ] as const) {
        await expect(requestProviderRefund(db, order, provider, { ...baseReq, amountCents: amount })).rejects.toMatchObject({
          status: 409,
          code: 'refund_reconciliation_required',
        })
        expect(sqlite.prepare(`SELECT status, error FROM refund_attempts WHERE id = ?`).get(id)).toEqual({
          status: 'pending',
          error: 'review:incomplete_response',
        })
        expect(
          sqlite.prepare(`SELECT status, order_id FROM payment_events WHERE event_id = ?`).get(`legacy_refund_reconcile:${id}:incomplete_response`),
        ).toEqual({ status: 'review', order_id: 'ord_r2' })
      }
      expect(postCalls).toHaveLength(0)

      // 3) 网络错误 / GraphQL errors -> 严禁当作 not_found，持久化 review:lookup_failed 挂起并返回 409
      for (const [amount, id] of [
        [160, 'rfa_net_error'],
        [170, 'rfa_gql_error'],
      ] as const) {
        await expect(requestProviderRefund(db, order, provider, { ...baseReq, amountCents: amount })).rejects.toMatchObject({
          status: 409,
          code: 'refund_reconciliation_required',
        })
        expect(sqlite.prepare(`SELECT status, error FROM refund_attempts WHERE id = ?`).get(id)).toEqual({
          status: 'pending',
          error: 'review:lookup_failed',
        })
        expect(
          sqlite.prepare(`SELECT status, order_id FROM payment_events WHERE event_id = ?`).get(`legacy_refund_reconcile:${id}:lookup_failed`),
        ).toEqual({ status: 'review', order_id: 'ord_r2' })
      }
      expect(postCalls).toHaveLength(0)

      // 4) 未识别状态（returned）与工单已成功（succeeded）-> 分别持久化挂起并返回 409
      await expect(requestProviderRefund(db, order, provider, { ...baseReq, amountCents: 180 })).rejects.toMatchObject({
        status: 409,
        code: 'refund_reconciliation_required',
      })
      expect(sqlite.prepare(`SELECT status, error FROM refund_attempts WHERE id = 'rfa_unknown_status'`).get()).toEqual({
        status: 'pending',
        error: 'review:ambiguous',
      })

      await expect(requestProviderRefund(db, order, provider, { ...baseReq, amountCents: 190 })).rejects.toMatchObject({
        status: 409,
        code: 'refund_reconciliation_required',
      })
      expect(sqlite.prepare(`SELECT status, provider_ticket_id, error FROM refund_attempts WHERE id = 'rfa_ticket_succeeded'`).get()).toEqual({
        status: 'succeeded',
        provider_ticket_id: 'TKT_SUCC_1',
        error: 'review:succeeded',
      })
      expect(postCalls).toHaveLength(0)

      // 5) 关键验证：所有已进入 review 挂起态的金额，即使后续查单变成空列表，二次请求也必须持续返回 409 且 0 次 POST、0 次新增尝试
      forceEmptyAfterFirst = true
      const gqlCountBeforeRetries = gqlCalls.length
      for (const amount of [130, 140, 150, 160, 170, 180, 190]) {
        await expect(requestProviderRefund(db, order, provider, { ...baseReq, amountCents: amount })).rejects.toMatchObject({
          status: 409,
          code: 'refund_reconciliation_required',
        })
        expect(
          (sqlite.prepare(`SELECT COUNT(*) AS n FROM refund_attempts WHERE order_id = 'ord_r2' AND amount_cents = ?`).get(amount) as { n: number }).n,
        ).toBe(1)
      }
      expect(postCalls).toHaveLength(0)
      expect(gqlCalls.length).toBe(gqlCountBeforeRetries)

      // 6) 仅当查单返回明确完整且确认 failed 时，才关闭旧行并开新 0023 尝试 POST
      forceEmptyAfterFirst = false
      const afterFailed = await requestProviderRefund(db, order, provider, { ...baseReq, amountCents: 210 })
      expect(afterFailed.attemptId).not.toBe('rfa_confirmed_failed')
      expect(afterFailed.attemptKey).toBe(`ord_r2:210:${afterFailed.attemptId}`)
      expect(afterFailed.ticketId).toBe('TKT_FRESH_0023')
      expect(postCalls).toHaveLength(1)
      expect(sqlite.prepare(`SELECT status, provider_ticket_id FROM refund_attempts WHERE id = 'rfa_confirmed_failed'`).get()).toEqual({
        status: 'failed',
        provider_ticket_id: 'TKT_CONF_FAIL',
      })

      // 7) 告警统计：7 条 review 事件全部归入 refund_review，0 条 payment_review
      const stats = await collectHealthStats(env, Date.now())
      expect(stats.paymentReview.count).toBe(0)
      expect(stats.refundReview.count).toBe(7)
      expect(evaluateHealth(stats)).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'refund_review', count: 7 })]),
      )
      expect(evaluateHealth(stats).map((a) => a.kind)).not.toContain('payment_review')
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('Waffo 退款失败回调缺失外部单号与工单 ID、仅携带 REF_ 事件 ID 时：取消模糊匹配，保留唯一 pending 尝试并记退款对账告警', async () => {
    const sqlite = new DatabaseSync(':memory:')
    sqlite.exec('PRAGMA foreign_keys = ON')
    migrate(sqlite)
    const now = new Date().toISOString()
    sqlite.prepare(`INSERT INTO users (id, email, credits, status, created_at) VALUES ('usr_nf', 'nf@example.com', 10, 'active', ?)`).run(now)
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, provider_payment_id, paid_amount_cents, paid_currency, paid_at, created_at, updated_at)
         VALUES ('ord_nf', 'usr_nf', 'waffo', 'starter', 10, 990, 'USD', 'paid', 'PAY_NF', 990, 'USD', ?, ?, ?)`,
      )
      .run(now, now, now)
    const db = d1Shim(sqlite) as unknown as D1Database
    const { privateKey } = keyPair('pkcs8')
    const env = { DB: db, KV: kvShim(), WAFFO_MERCHANT_ID: MERCHANT, WAFFO_PRIVATE_KEY: privateKey } as unknown as Env
    const provider = createWaffoProvider(env)
    const order = { id: 'ord_nf', package_id: 'starter' }

    stubFetch(() => new Response(JSON.stringify({ data: { ticket: { id: 'TKT_ACTIVE', status: 'pending' } } }), { status: 200 }))
    // 订单当前仅有一条 pending 退款尝试
    const activeAttempt = await requestProviderRefund(db, order, provider, {
      providerPaymentId: 'PAY_NF',
      amountCents: 330,
      fullAmount: false,
      currency: 'USD',
      reason: 'customer request',
    })
    expect((sqlite.prepare('SELECT COUNT(*) AS n FROM refund_attempts WHERE status = ?').get('pending') as { n: number }).n).toBe(1)

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // 故障注入：Waffo 发送 refund.failed，缺失 merchantRefundOrderId / refundTicketMerchantExternalId / ticketId，仅携带 REF_ 事件 ID
      const ambiguousEvent = normalizeWaffoEvent({
        eventId: 'REF_orphan_fail_1',
        eventType: 'refund.failed',
        data: { paymentId: 'PAY_NF', reason: 'bank declined' },
      })
      expect(ambiguousEvent).toMatchObject({
        kind: 'refund_failed',
        eventId: 'REF_orphan_fail_1',
        refundId: 'REF_orphan_fail_1',
        ticketId: null,
        attemptKey: null,
        status: 'failed',
      })

      const result = await processPaymentEvent(env, 'waffo', ambiguousEvent, '{"eventId":"REF_orphan_fail_1"}')
      // 必须返回可观测告警状态 review，不得静默 processed 或模糊关闭唯一 pending 尝试
      expect(result.status).toBe('review')
      expect(result.orderId).toBe('ord_nf')
      expect(result.note).toContain('manual reconciliation required')
      expect(result.note).toContain('REF_orphan_fail_1')

      // 唯一一条 pending 退款尝试必须原封不动，防止错配污染导致重复退款
      expect((sqlite.prepare('SELECT status FROM refund_attempts WHERE id = ?').get(activeAttempt.attemptId) as { status: string }).status).toBe('pending')

      // 告警日志已记录
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('unmatched refund_failed'),
        expect.objectContaining({ orderId: 'ord_nf', eventId: 'REF_orphan_fail_1', refundId: 'REF_orphan_fail_1', reason: 'missing_identifiers' }),
      )

      // payment_events 落库为 review 状态，并被健康检查 refund_review 告警捕获（不误触发 payment_review）
      const pe = sqlite.prepare(`SELECT status, error FROM payment_events WHERE event_id = 'REF_orphan_fail_1'`).get() as {
        status: string
        error: string
      }
      expect(pe.status).toBe('review')
      expect(pe.error).toContain('REF_orphan_fail_1')

      const stats = await collectHealthStats(env, Date.now())
      expect(stats.paymentReview.count).toBe(0)
      expect(stats.refundReview.count).toBe(1)
      expect(evaluateHealth(stats)).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'refund_review', count: 1 })]),
      )
      expect(evaluateHealth(stats).map((a) => a.kind)).not.toContain('payment_review')

      // 同样验证完全无追踪字段（非 REF_ 事件 ID、无 attemptKey/ticketId/refundId）也不会模糊关闭
      const bareEvent = normalizeWaffoEvent({
        eventId: 'evt_bare_fail_2',
        eventType: 'refund.failed',
        data: { paymentId: 'PAY_NF', failureReason: 'unknown error' },
      })
      expect(bareEvent).toMatchObject({ kind: 'refund_failed', refundId: null, ticketId: null, attemptKey: null })
      const bareResult = await processPaymentEvent(env, 'waffo', bareEvent, '{}')
      expect(bareResult.status).toBe('review')
      expect((sqlite.prepare('SELECT status FROM refund_attempts WHERE id = ?').get(activeAttempt.attemptId) as { status: string }).status).toBe('pending')
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('P2-2: 已验签且属于当前店铺（或未关联订单）的纯 REF_ 退款失败回调持久化为 review（orderId: null），绝不静默忽略', async () => {
    const sqlite = new DatabaseSync(':memory:')
    sqlite.exec('PRAGMA foreign_keys = ON')
    migrate(sqlite)
    const db = d1Shim(sqlite) as unknown as D1Database
    const envWithStore = { DB: db, KV: kvShim(), WAFFO_STORE_ID: 'STO_CURRENT' } as unknown as Env
    const envNoStore = { DB: db, KV: kvShim() } as unknown as Env

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // 1) 属于当前店铺（store-scoped）、无 orderId 也无 paymentId 的纯 REF_ 退款失败回调 -> 必须记录 review（orderId: null）
      const storeScopedRefOnly = normalizeWaffoEvent({
        eventId: 'REF_store_only_1',
        eventType: 'refund.failed',
        storeId: 'STO_CURRENT',
        data: { reason: 'psp gateway rejected' },
      })
      expect(storeScopedRefOnly).toMatchObject({
        kind: 'refund_failed',
        eventId: 'REF_store_only_1',
        orderId: null,
        providerPaymentId: null,
        refundId: 'REF_store_only_1',
        storeId: 'STO_CURRENT',
      })
      const r1 = await processPaymentEvent(envWithStore, 'waffo', storeScopedRefOnly, '{"eventId":"REF_store_only_1"}')
      expect(r1.status).toBe('review')
      expect(r1.orderId).toBeNull()
      expect(r1.note).toContain('REF_store_only_1')
      expect(r1.note).toContain('STO_CURRENT')

      const row1 = sqlite.prepare(`SELECT status, order_id, error FROM payment_events WHERE event_id = 'REF_store_only_1'`).get() as {
        status: string
        order_id: string | null
        error: string
      }
      expect(row1.status).toBe('review')
      expect(row1.order_id).toBeNull()
      expect(row1.error).toContain('REF_store_only_1')

      // 2) 未配置 WAFFO_STORE_ID 的单店铺站收到无 orderId/paymentId 的纯 REF_ 退款失败回调 -> 同样持久化为 review（orderId: null）
      const noStoreRefOnly = normalizeWaffoEvent({
        eventId: 'REF_single_store_2',
        eventType: 'refund.failed',
        data: { failureReason: 'issuer timeout' },
      })
      const r2 = await processPaymentEvent(envNoStore, 'waffo', noStoreRefOnly, '{"eventId":"REF_single_store_2"}')
      expect(r2.status).toBe('review')
      expect(r2.orderId).toBeNull()

      // 3) 明确属于别的店铺或别的站点的退款失败回调 -> 仍然安全 ignored，不污染本站告警
      const otherStore = normalizeWaffoEvent({
        eventId: 'REF_other_store_3',
        eventType: 'refund.failed',
        storeId: 'STO_OTHER',
        data: { reason: 'other store' },
      })
      expect(await processPaymentEvent(envWithStore, 'waffo', otherStore, '{}')).toMatchObject({ status: 'ignored', orderId: null })

      const otherSite = normalizeWaffoEvent({
        eventId: 'REF_other_site_4',
        eventType: 'refund.failed',
        data: { orderMetadata: { site: 'other-site.example' } },
      })
      expect(await processPaymentEvent(envNoStore, 'waffo', otherSite, '{}')).toMatchObject({ status: 'ignored', orderId: null })

      // 4) 健康检查触发 refund_review（共 2 条），且 paymentReview 保持为 0
      const stats = await collectHealthStats(envWithStore, Date.now())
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
