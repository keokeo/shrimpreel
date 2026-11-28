import { createHash, createVerify, generateKeyPairSync } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWaffoProvider } from '#/server/payments/waffo'
import { submitWaffoMerchantRefund } from '#/server/payments/waffo-refund'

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
    // 幂等键由请求内容 + 分钟窗口推出，网络重试时保持不变
    expect(call.headers.get('x-idempotency-key')).toMatch(/^[a-f0-9]{64}$/)
  })

  it('同一分钟内重复提交使用相同幂等键（重试不会建两张退款单）', async () => {
    const { privateKey } = keyPair('pkcs8')
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 20, 8, 0, 10))
    const calls = stubFetch(() => new Response(JSON.stringify({ data: { ticket: { id: 'TKT_1' } } }), { status: 200 }))
    await submitWaffoMerchantRefund(MERCHANT, privateKey, input)
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 20, 8, 0, 50))
    await submitWaffoMerchantRefund(MERCHANT, privateKey, input)
    expect(calls[0]!.headers.get('x-idempotency-key')).toBe(calls[1]!.headers.get('x-idempotency-key'))
    vi.restoreAllMocks()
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
})
