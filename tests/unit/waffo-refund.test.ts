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
  waffoRefundLegacyIdempotencySource,
} from '#/server/payments/waffo-refund'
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

  it('不同 attemptKey 生成新的幂等键与外部单号；相同 attemptKey 复用同一组键值', async () => {
    const { privateKey } = keyPair('pkcs8')
    const calls = stubFetch(() => new Response(JSON.stringify({ data: { ticket: { id: 'TKT_1' } } }), { status: 200 }))
    await submitWaffoMerchantRefund(MERCHANT, privateKey, { ...input, attemptKey: 'rfa_1' })
    await submitWaffoMerchantRefund(MERCHANT, privateKey, { ...input, attemptKey: 'rfa_1' })
    await submitWaffoMerchantRefund(MERCHANT, privateKey, { ...input, attemptKey: 'rfa_2' })
    expect(calls[0]!.headers.get('x-idempotency-key')).toBe(calls[1]!.headers.get('x-idempotency-key'))
    expect(calls[2]!.headers.get('x-idempotency-key')).not.toBe(calls[0]!.headers.get('x-idempotency-key'))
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

  it('旧站在已有在途退款工单时升级 0023 迁移：历史行回退旧幂等哈希避免双退，新工单继续使用 0023 新键', async () => {
    const sqlite = new DatabaseSync(':memory:')
    sqlite.exec('PRAGMA foreign_keys = ON')
    // 1) 模拟旧站处于 0022 版本（尚未执行 0023_refund_attempt_key.sql）
    migrate(sqlite, 1, 22)
    const now = '2026-11-28T08:00:00.000Z'
    sqlite.prepare(`INSERT INTO users (id, email, credits, status, created_at) VALUES ('usr_leg', 'leg@example.com', 10, 'active', ?)`).run(now)
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, provider_payment_id, paid_amount_cents, paid_currency, paid_at, created_at, updated_at)
         VALUES ('ord_leg', 'usr_leg', 'waffo', 'starter', 10, 990, 'USD', 'paid', 'PAY_LEG', 990, 'USD', ?, ?, ?)`,
      )
      .run(now, now, now)
    // 在途历史退款工单（0022 结构无 attempt_key 列）
    sqlite
      .prepare(
        `INSERT INTO refund_attempts (id, order_id, provider, amount_cents, currency, status, created_at, updated_at)
         VALUES ('rfa_legacy_1', 'ord_leg', 'waffo', 330, 'USD', 'pending', ?, ?)`,
      )
      .run(now, now)

    // 2) 原地执行 0023 迁移，历史行 attempt_key 为 NULL
    migrate(sqlite, 23)
    expect(sqlite.prepare(`SELECT attempt_key FROM refund_attempts WHERE id = 'rfa_legacy_1'`).get()).toEqual({ attempt_key: null })

    const db = d1Shim(sqlite) as unknown as D1Database
    const { privateKey } = keyPair('pkcs8')
    const env = { DB: db, KV: kvShim(), WAFFO_MERCHANT_ID: MERCHANT, WAFFO_PRIVATE_KEY: privateKey } as unknown as Env
    const provider = createWaffoProvider(env)
    const order = { id: 'ord_leg', package_id: 'starter' }
    const req = { providerPaymentId: 'PAY_LEG', amountCents: 330, fullAmount: false, currency: 'USD', reason: 'retry across 0023' }

    const calls: Call[] = []
    let seq = 0
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, headers: new Headers(init.headers), body: String(init.body) })
      seq += 1
      return new Response(JSON.stringify({ data: { ticket: { id: `TKT_LEG_${seq}`, status: 'pending' } } }), { status: 200 })
    })

    // 3) 重试历史在途工单：X-Idempotency-Key 必须严格等于 0023 之前的旧哈希算法，外部单号保持 ord_leg:330:rfa_legacy_1
    const retriedLegacy = await requestProviderRefund(db, order, provider, req)
    expect(retriedLegacy.attemptId).toBe('rfa_legacy_1')
    const expectedLegacyKey = await sha256Hex(`waffo-refund:${MERCHANT}:ord_leg:PAY_LEG:330:USD:rfa_legacy_1`)
    expect(calls[0]!.headers.get('x-idempotency-key')).toBe(expectedLegacyKey)
    expect(JSON.parse(calls[0]!.body).refundTicketMerchantExternalId).toBe('ord_leg:330:rfa_legacy_1')
    expect(waffoRefundLegacyIdempotencySource(MERCHANT, { ...req, orderId: 'ord_leg', attemptKey: 'ord_leg:330:rfa_legacy_1' })).toBe(
      `waffo-refund:${MERCHANT}:ord_leg:PAY_LEG:330:USD:rfa_legacy_1`,
    )

    // 4) 沿用未带前缀旧格式 attempt_key 的行同样回退旧哈希
    sqlite
      .prepare(
        `INSERT INTO refund_attempts (id, order_id, provider, amount_cents, currency, status, attempt_key, created_at, updated_at)
         VALUES ('rfa_legacy_2', 'ord_leg', 'waffo', 400, 'USD', 'pending', 'rfa_legacy_2', ?, ?)`,
      )
      .run(now, now)
    await requestProviderRefund(db, order, provider, { ...req, amountCents: 400 })
    const expectedLegacyKey2 = await sha256Hex(`waffo-refund:${MERCHANT}:ord_leg:PAY_LEG:400:USD:rfa_legacy_2`)
    expect(calls[1]!.headers.get('x-idempotency-key')).toBe(expectedLegacyKey2)
    expect(JSON.parse(calls[1]!.body).refundTicketMerchantExternalId).toBe('ord_leg:400:rfa_legacy_2')

    // 5) 历史工单（attempt_key IS NULL）收到带 refundTicketMerchantExternalId 的失败回调时仍能精确匹配关闭
    const legacyFail = normalizeWaffoEvent({
      eventId: 'evt_leg_fail',
      eventType: 'refund.failed',
      data: { refundTicketMerchantExternalId: 'ord_leg:330:rfa_legacy_1', failureReason: 'declined' },
    })
    expect(await processPaymentEvent(env, 'waffo', legacyFail, '{}')).toMatchObject({ status: 'processed', orderId: 'ord_leg' })
    expect((sqlite.prepare(`SELECT status FROM refund_attempts WHERE id = 'rfa_legacy_1'`).get() as { status: string }).status).toBe('failed')

    // 6) 之后新发起同金额 $3.30 工单：写入新 attempt_key 并使用 0023 新版幂等哈希
    const freshAttempt = await requestProviderRefund(db, order, provider, req)
    expect(freshAttempt.attemptId).not.toBe('rfa_legacy_1')
    expect(freshAttempt.attemptKey).toBe(`ord_leg:330:${freshAttempt.attemptId}`)
    const expectedNewKey = await sha256Hex(
      waffoRefundIdempotencySource(MERCHANT, { ...req, orderId: 'ord_leg', attemptKey: freshAttempt.attemptKey }),
    )
    expect(calls[2]!.headers.get('x-idempotency-key')).toBe(expectedNewKey)
    expect(calls[2]!.headers.get('x-idempotency-key')).not.toBe(expectedLegacyKey)
  })

  it('Waffo 退款失败回调缺失外部单号与工单 ID、仅携带 REF_ 事件 ID 时：取消模糊匹配，保留唯一 pending 尝试并记告警与待人工对账状态', async () => {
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

      // payment_events 落库为 review 状态，并被健康检查 payment_review 告警捕获
      const pe = sqlite.prepare(`SELECT status, error FROM payment_events WHERE event_id = 'REF_orphan_fail_1'`).get() as {
        status: string
        error: string
      }
      expect(pe.status).toBe('review')
      expect(pe.error).toContain('REF_orphan_fail_1')

      const stats = await collectHealthStats(env, Date.now())
      expect(stats.paymentReview.count).toBe(1)
      expect(evaluateHealth(stats)).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'payment_review', count: 1 })]),
      )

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
})
