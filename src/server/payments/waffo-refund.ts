// SDK 0.27 尚无商户退款方法。保留已有商户退款传输；不能改用买家退款 API，否则审批语义会改变。
import { ApiError, base64Decode, base64Encode, sha256Hex } from '../util'
import { minorToDisplay } from './amount'
import type { RefundRequest, RefundRequestResult } from './types'

const BASE_URL = 'https://api.waffo.ai'
const REFUND_PATH = '/v1/actions/refund-ticket/create-ticket'
// 与 SDK 调用一致的 20 秒超时：服务商卡住时不让后台退款请求一直挂着
export const WAFFO_REFUND_TIMEOUT_MS = 20_000

// Waffo 商户退款工单外部单号：带本次尝试标识，webhook 回调带回 refundTicketMerchantExternalId 供精确关联
export function waffoRefundExternalId(orderId: string, amountCents: number, attemptKey?: string | number | null) {
  const attempt = attemptKey != null && String(attemptKey).trim() !== '' ? String(attemptKey).trim() : null
  const base = `${orderId}:${amountCents}`
  if (!attempt || attempt === base) return base
  const prefix = `${base}:`
  return attempt.startsWith(prefix) ? attempt : `${prefix}${attempt}`
}

// 0023 迁移前的旧幂等哈希明文格式：旧站在已有在途退款工单时升级 0023，历史行未填新 attempt_key 或沿用旧格式键，
// 重试时必须回退到此哈希算法，保证发往 Waffo 的 X-Idempotency-Key 与升级前完全一致，避免幂等键漂移引发双退
export function waffoRefundLegacyIdempotencySource(
  merchantId: string,
  input: Pick<RefundRequest, 'orderId' | 'providerPaymentId' | 'amountCents' | 'currency' | 'attemptKey'>,
) {
  const raw = input.attemptKey != null && String(input.attemptKey).trim() !== '' ? String(input.attemptKey).trim() : null
  const base = `${input.orderId}:${input.amountCents}`
  const prefix = `${base}:`
  const attempt = !raw || raw === base ? null : raw.startsWith(prefix) ? raw.slice(prefix.length) : raw
  return `waffo-refund:${merchantId}:${input.orderId}:${input.providerPaymentId}:${input.amountCents}:${input.currency}${attempt ? `:${attempt}` : ''}`
}

// 0023 新版幂等哈希明文格式：新工单直接使用带 <orderId>:<amountCents>:<attemptId> 前缀的外部单号推导
export function waffoRefundIdempotencySource(
  merchantId: string,
  input: Pick<RefundRequest, 'orderId' | 'providerPaymentId' | 'amountCents' | 'currency' | 'attemptKey'>,
) {
  const externalId = waffoRefundExternalId(input.orderId, input.amountCents, input.attemptKey)
  return `waffo-refund:${merchantId}:${input.providerPaymentId}:${input.currency}:${externalId}`
}

export async function submitWaffoMerchantRefund(merchantId: string, privateKey: string, input: RefundRequest): Promise<RefundRequestResult> {
  // 幂等键和外部单号由订单、支付、金额与本次退款尝试标识共同推出：
  // - 同一笔进行中退款的网络超时、跨分钟重试复用同一 attemptKey，命中同一个键，不会建出第二张退款单；
  // - 已受理的退款工单若异步终结为失败/被拒，新一次同金额尝试携带新的 attemptKey，避免 Waffo 重放旧工单的 2xx 响应而锁死；
  // - 兼容 0023 迁移前的历史在途工单：当 legacyIdempotency=true 或 attemptKey 为空/未带新前缀时回退旧幂等哈希算法
  const rawAttempt = input.attemptKey != null && String(input.attemptKey).trim() !== '' ? String(input.attemptKey).trim() : null
  const prefix = `${input.orderId}:${input.amountCents}:`
  const externalId = waffoRefundExternalId(input.orderId, input.amountCents, rawAttempt)
  const useLegacyHash = input.legacyIdempotency ?? (!rawAttempt || !rawAttempt.startsWith(prefix))
  const idempotencyKey = await sha256Hex(
    useLegacyHash ? waffoRefundLegacyIdempotencySource(merchantId, input) : waffoRefundIdempotencySource(merchantId, input),
  )
  const { ticket } = await signedPost<{ ticket?: { id?: string; status?: string } }>(merchantId, importSigningKey(privateKey), REFUND_PATH, {
    paymentId: input.providerPaymentId,
    reason: input.reason,
    requestedAmount: { amount: minorToDisplay(input.amountCents, input.currency), currency: input.currency },
    refundTicketMerchantExternalId: externalId,
  }, { idempotencyKey })
  return { refundId: null, ticketId: ticket?.id ?? null, status: ticket?.status ?? 'processing' }
}

async function signedPost<T>(
  merchantId: string,
  key: Promise<CryptoKey>,
  path: string,
  body: unknown,
  options: { idempotencyKey: string },
): Promise<T> {
  const bodyText = JSON.stringify(body)
  const timestamp = String(Math.floor(Date.now() / 1000))
  const bodyHash = base64Encode(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(bodyText)))
  const signature = base64Encode(
    await crypto.subtle.sign(
      { name: 'RSASSA-PKCS1-v1_5' },
      await key,
      new TextEncoder().encode(`POST\n${path}\n${timestamp}\n${bodyHash}`),
    ),
  )
  const response = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Merchant-Id': merchantId,
      'X-Timestamp': timestamp,
      'X-Signature': signature,
      'X-Idempotency-Key': options.idempotencyKey,
    },
    body: bodyText,
    signal: AbortSignal.timeout(WAFFO_REFUND_TIMEOUT_MS),
  }).catch((error: unknown) => {
    // 超时或网络中断：服务商可能已经建单，用同一个幂等键重试是安全的；不把底层错误（可能含请求信息）透出去
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
    throw new ApiError(timedOut ? 504 : 502, timedOut ? 'payment_provider_timeout' : 'payment_provider_error', `Waffo ${path} ${timedOut ? 'timed out' : 'request failed'}`)
  })
  let envelope: { data?: unknown; errors?: Array<{ message?: string }> }
  try {
    envelope = (await response.json()) as typeof envelope
  } catch {
    throw new ApiError(502, 'payment_provider_error', `Waffo ${path} returned non-JSON (${response.status})`)
  }
  if (!response.ok || envelope.errors?.length || !envelope.data || typeof envelope.data !== 'object') {
    const message = envelope.errors?.[0]?.message ?? `HTTP ${response.status}`
    // 409 是业务冲突（如该支付已有退款单在处理），原样透传，便于后台看懂
    if (response.status === 409) throw new ApiError(409, 'payment_provider_conflict', `Waffo ${path}: ${message}`)
    throw new ApiError(502, 'payment_provider_error', `Waffo ${path}: ${message}`)
  }
  return envelope.data as T
}

function importSigningKey(raw: string) {
  const normalized = raw.replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trim()
  const isPkcs1 = normalized.includes('BEGIN RSA PRIVATE KEY')
  const der = base64Decode(normalized.replace(/-----(BEGIN|END) (RSA )?PRIVATE KEY-----/g, '').replace(/\s+/g, ''))
  return crypto.subtle.importKey(
    'pkcs8',
    (isPkcs1 ? pkcs1ToPkcs8(der) : der).buffer as ArrayBuffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  )
}

function derLength(length: number) {
  if (length < 128) return [length]
  const bytes: number[] = []
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest & 0xff)
  return [0x80 | bytes.length, ...bytes]
}

function der(tag: number, content: Uint8Array) {
  return Uint8Array.from([tag, ...derLength(content.length), ...content])
}

function concat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function pkcs1ToPkcs8(pkcs1: Uint8Array) {
  const rsaOid = Uint8Array.of(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01)
  const algorithm = der(0x30, concat(der(0x06, rsaOid), der(0x05, new Uint8Array())))
  return der(0x30, concat(der(0x02, Uint8Array.of(0)), algorithm, der(0x04, pkcs1)))
}
