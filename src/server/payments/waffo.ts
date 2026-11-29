// Waffo Pancake：结账、查单、订阅与 webhook 使用官方 SDK；仅在服务端导入。
import { WaffoPancake, WaffoPancakeError, verifyWebhook } from '@waffo/pancake-ts'
import { findPlan, site } from '#/config/site'
import { ApiError, cleanSecret, parseJsonRecord, sha256Hex } from '../util'
import { displayToMinor } from './amount'
import { submitWaffoMerchantRefund } from './waffo-refund'
import type {
  CheckoutInput,
  CheckoutResult,
  PaidEvent,
  PaidLookup,
  PaymentEvent,
  PaymentProvider,
  RefundAttemptLookupInput,
  RefundAttemptStatus,
  SubscriptionStatus,
} from './types'
import { WebhookVerificationError } from './types'

// GraphQL 必须显式检查 errors；HTTP 200 也可能查询失败。
const PAYMENTS_QUERY = `query ($ref: String!) {
  payments(filter: { orderMerchantExternalId: { eq: $ref } }, limit: 10) {
    id orderId status orderMerchantExternalId snapshotAmountDetails { total currency }
  }
}`

// 精确查询遗留退款尝试在 Waffo 侧的真实状态：同时核对带尝试后缀与不带后缀的外部单号，避免遗漏任何历史版本的提交
const REFUND_ATTEMPT_QUERY = `query ($ref: String!, $baseRef: String!) {
  ticketsByAttempt: refundTickets(filter: { refundTicketMerchantExternalId: { eq: $ref } }, limit: 10) {
    id status refundTicketMerchantExternalId
  }
  refundsByAttempt: refunds(filter: { refundTicketMerchantExternalId: { eq: $ref } }, limit: 10) {
    id status orderMerchantExternalId refundTicketMerchantExternalId
  }
  ticketsByBase: refundTickets(filter: { refundTicketMerchantExternalId: { eq: $baseRef } }, limit: 10) {
    id status refundTicketMerchantExternalId
  }
  refundsByBase: refunds(filter: { refundTicketMerchantExternalId: { eq: $baseRef } }, limit: 10) {
    id status orderMerchantExternalId refundTicketMerchantExternalId
  }
}`

export function createWaffoProvider(env: Env): PaymentProvider {
  const merchantId = cleanSecret(env.WAFFO_MERCHANT_ID)
  const privateKey = cleanSecret(env.WAFFO_PRIVATE_KEY)
  const products = parseJsonRecord(env.WAFFO_PRODUCTS)
  // 延迟初始化：没配置的套餐先返回 503，不能在构造时泄漏密钥解析错误。
  const client = () => {
    if (!merchantId || !privateKey) throw new ApiError(503, 'payment_not_configured', 'Waffo credentials missing')
    try {
      return new WaffoPancake({
        merchantId,
        privateKey,
        environment: waffoEnvironment(env),
        fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(20_000) }),
      })
    } catch {
      throw new ApiError(503, 'payment_not_configured', 'Invalid Waffo credentials')
    }
  }
  return {
    id: 'waffo',
    async createCheckout(input: CheckoutInput): Promise<CheckoutResult> {
      const productId = products[input.order.packageId]
      if (!productId) throw new ApiError(503, 'payment_not_configured', `No Waffo product for ${input.order.packageId}`)
      const sdk = client()
      // 同一订单一分钟内重试复用收银台；新窗口允许重新取到有效 token。
      const key = `checkout:${input.order.id}:${Math.floor(Date.now() / 60_000)}`
      const tokenKey = await sha256Hex(`${key}:token`)
      const sessionKey = await sha256Hex(`${key}:session`)
      const [token, session] = await sdkCall(() => Promise.all([
        sdk.auth.issueSessionToken({ productId, buyerIdentity: input.user.id }, { idempotencyKey: tokenKey }),
        sdk.checkout.createSession({
          productId,
          currency: input.order.currency,
          buyerEmail: input.user.email,
          successUrl: input.successUrl,
          expiresInSeconds: 30 * 60,
          orderMerchantExternalId: input.order.id,
          metadata: { orderId: input.order.id, userId: input.user.id, packageId: input.order.packageId, site: site.domain },
        }, { idempotencyKey: sessionKey }),
      ]))
      if (!token.token || !session.checkoutUrl) throw new ApiError(502, 'payment_provider_error', 'Invalid Waffo response')
      return { url: `${session.checkoutUrl}#token=${encodeURIComponent(token.token)}`, sessionId: session.sessionId ?? null }
    },
    async refund(input) {
      if (!merchantId || !privateKey) throw new ApiError(503, 'payment_not_configured', 'Waffo credentials missing')
      return submitWaffoMerchantRefund(merchantId, privateKey, input)
    },
    async fetchRefundAttemptStatus(input: RefundAttemptLookupInput): Promise<RefundAttemptStatus> {
      const baseRef = `${input.orderId}:${input.amountCents}`
      const result = await sdkCall(() =>
        client().graphql.query<{
          ticketsByAttempt?: unknown
          refundsByAttempt?: unknown
          ticketsByBase?: unknown
          refundsByBase?: unknown
        }>({
          query: REFUND_ATTEMPT_QUERY,
          variables: { ref: input.attemptKey, baseRef },
        }),
      )
      if (result.errors?.length || !result.data || typeof result.data !== 'object' || Array.isArray(result.data)) {
        throw new ApiError(502, 'payment_provider_error', 'Waffo refund lookup failed')
      }
      return classifyWaffoRefundAttemptStatus(result.data, input)
    },
    async fetchPaidEvent(order): Promise<PaidLookup | null> {
      const result = await sdkCall(() => client().graphql.query<{ payments?: unknown }>({ query: PAYMENTS_QUERY, variables: { ref: order.id } }))
      if (result.errors?.length || !result.data) throw new ApiError(502, 'payment_provider_error', 'Waffo payment lookup failed')
      const payments = Array.isArray(result.data.payments) ? result.data.payments as Array<Record<string, unknown>> : []
      const paid = payments.find((pay) => pay.status === 'succeeded' && pay.orderMerchantExternalId === order.id)
      if (!paid) return null
      const event = waffoPaidEventFromPayment(paid, order.id)
      if (findPlan(order.packageId) && event.providerOrderId) event.subscription = { providerSubscriptionId: event.providerOrderId }
      return { event, raw: paid }
    },
    async cancelSubscription(subscription) {
      const idempotencyKey = await sha256Hex(`cancel:${subscription.providerSubscriptionId}:${Math.floor(Date.now() / 60_000)}`)
      await sdkCall(() => client().orders.cancelSubscription({ orderId: subscription.providerSubscriptionId }, {
        idempotencyKey,
      }))
    },
    // 撤销取消仍由买家在门户操作，商户 API Key 不能扩大为买家权限。
    async portalUrl(subscription) {
      const storeId = cleanSecret(env.WAFFO_STORE_ID)
      if (!storeId) throw new ApiError(503, 'payment_not_configured', 'WAFFO_STORE_ID missing')
      const { portalUrl } = await sdkCall(() => client().auth.createCustomerPortalLink({ storeId, buyerIdentity: subscription.user.id }))
      if (!portalUrl) throw new ApiError(502, 'payment_provider_error', 'Invalid Waffo portal response')
      return portalUrl
    },
  }
}

async function sdkCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (error) {
    if (error instanceof ApiError) throw error
    // SDK 错误可能包含请求数据，不能直接输出到日志或接口响应。
    if (error instanceof WaffoPancakeError && error.status === 409) {
      throw new ApiError(409, 'payment_provider_conflict', 'Waffo request conflicts with an existing operation')
    }
    throw new ApiError(502, 'payment_provider_error', 'Waffo request failed')
  }
}

// GraphQL Payment → paid 事件。商品和站点在下单时由服务端绑定到 orderMerchantExternalId，这里只能核对金额和币种
export function waffoPaidEventFromPayment(pay: Record<string, unknown>, orderId: string): PaidEvent {
  const amounts = record(pay.snapshotAmountDetails)
  const currency = str(amounts.currency)
  return {
    kind: 'paid',
    eventId: `reconcile:${str(pay.id) ?? orderId}`,
    eventType: 'reconcile',
    orderId,
    providerOrderId: str(pay.orderId),
    providerPaymentId: str(pay.id),
    paidAmount: str(amounts.total),
    paidCurrency: currency,
    paidAmountCents: displayToMinor(amounts.total, currency),
  }
}

// SDK 内置 test/prod 平台公钥；保留 45 分钟重试窗口和 1 分钟未来时钟容差。
export type WaffoEnvironment = 'test' | 'prod'

export async function verifyWaffoWebhook(
  rawBody: string,
  signatureHeader: string | null | undefined,
  environment: WaffoEnvironment,
  options: { publicKey?: string } = {},
): Promise<Record<string, unknown>> {
  let payload
  try {
    payload = verifyWebhook(rawBody, signatureHeader, {
      environment,
      toleranceMs: 45 * 60 * 1000,
      futureToleranceMs: 60 * 1000,
      ...options,
    })
  } catch {
    throw new WebhookVerificationError('invalid Waffo signature or timestamp')
  }
  if (payload.mode !== environment) throw new WebhookVerificationError('mode mismatch')
  return { ...payload }
}

export function waffoEnvironment(env: Env): WaffoEnvironment {
  return env.WAFFO_ENVIRONMENT === 'prod' || env.WAFFO_ENVIRONMENT === 'production' ? 'prod' : 'test'
}

export function normalizeWaffoEvent(payload: Record<string, unknown>): PaymentEvent {
  const eventType = String(payload.eventType ?? '')
  const eventId = String(payload.eventId ?? payload.id ?? '')
  if (!eventId) throw new WebhookVerificationError('missing eventId')
  const data = (payload.data ?? {}) as Record<string, unknown>
  const metadata = (data.orderMetadata ?? data.metadata ?? {}) as Record<string, unknown>
  const orderId = str(data.orderMerchantExternalId) ?? str(metadata.orderId)
  const currency = str(data.currency)
  // 金额是展示格式字符串（"29.00"、JPY "4500"）。amount/total 等字段已弃用（不早于 2027-09-20 移除），
  // 优先读 chargedAmount（实收）/ refundedAmount / originalChargedAmount，旧字段只作回退
  switch (eventType) {
    case 'order.completed': {
      const charged = data.chargedAmount ?? record(data.listPrice).total ?? data.total ?? data.amount
      return {
        kind: 'paid',
        eventId,
        eventType,
        orderId,
        providerOrderId: str(data.orderId),
        providerPaymentId: str(data.paymentId),
        paidAmount: str(charged),
        paidCurrency: currency,
        paidAmountCents: displayToMinor(charged, currency),
        // Waffo 不支持优惠券，productMetadata 由 waffo-setup.mjs 建商品时写入
        packageId: str(record(data.productMetadata).packageId),
        site: str(metadata.site) ?? str(record(data.productMetadata).site),
      }
    }
    // 订阅的首付和每次续费（不会发 order.completed）。eventId 是 PAY_ 支付号；不带周期，周期按付款时间推算，
    // 之后的 subscription.renewed 再校正。orderMerchantExternalId 始终是首单号，续费按 data.orderId（订阅 ORD_）找订阅
    case 'subscription.payment_succeeded': {
      const charged = data.chargedAmount ?? data.total ?? data.amount
      const subscriptionId = str(data.orderId)
      return {
        kind: 'paid',
        eventId,
        eventType,
        orderId,
        providerOrderId: subscriptionId,
        providerPaymentId: str(data.paymentId) ?? eventId,
        paidAmount: str(charged),
        paidCurrency: currency,
        paidAmountCents: displayToMinor(charged, currency),
        packageId: str(record(data.productMetadata).packageId),
        site: str(metadata.site) ?? str(record(data.productMetadata).site),
        subscription: subscriptionId ? { providerSubscriptionId: subscriptionId } : null,
      }
    }
    case 'refund.succeeded':
      return {
        kind: 'refunded',
        eventId,
        eventType,
        orderId,
        providerPaymentId: str(data.paymentId),
        refundId: str(data.refundId) ?? eventId,
        refundAmountCents: displayToMinor(data.refundedAmount ?? data.amount, currency),
        originalAmountCents: displayToMinor(data.originalChargedAmount ?? record(data.originalPayment).total, currency),
        ticketId: str(data.ticketId) ?? str(data.refundTicketId) ?? str(record(data.ticket).id) ?? str(record(data.refundTicket).id),
        attemptKey: refundAttemptKey(data),
      }
    case 'refund.failed':
    case 'refund.rejected':
    case 'refund_ticket.failed':
    case 'refund_ticket.rejected': {
      const status: 'failed' | 'rejected' =
        eventType.endsWith('.rejected') || str(data.status)?.toLowerCase() === 'rejected' ? 'rejected' : 'failed'
      return {
        kind: 'refund_failed',
        eventId,
        eventType,
        orderId,
        providerPaymentId: str(data.paymentId),
        // Waffo 退款失败回调缺失 data.refundId 时可能仅携带 REF_ 事件 ID：保留为 refundId 便于追踪对账，但下游绝不据此模糊关闭尝试
        refundId: str(data.refundId) ?? (eventId.startsWith('REF_') ? eventId : null),
        ticketId: str(data.ticketId) ?? str(data.refundTicketId) ?? str(record(data.ticket).id) ?? str(record(data.refundTicket).id),
        attemptKey: refundAttemptKey(data),
        status,
        reason: str(data.reason) ?? str(data.failureReason) ?? str(data.message),
        site: str(metadata.site) ?? str(record(data.productMetadata).site),
        storeId: str(payload.storeId)?.trim() || null,
      }
    }
    default: {
      const subscriptionId = str(data.orderId)
      if (eventType.startsWith('subscription.') && subscriptionId) {
        const orderStatus = str(data.orderStatus)
        const mapped = (orderStatus && WAFFO_ORDER_STATUS[orderStatus]) || WAFFO_EVENT_STATUS[eventType]
        return {
          kind: 'subscription',
          // activated、canceled、plan_changed 的 eventId 都是订单号：带上类型和事件时间，免得被当成同一事件去重
          eventId: [eventType, eventId, str(payload.timestamp)].filter(Boolean).join(':'),
          eventType,
          orderId,
          providerSubscriptionId: subscriptionId,
          status: mapped?.status ?? null,
          cancelAtPeriodEnd: eventType === 'subscription.uncanceled' ? false : (mapped?.cancelAtPeriodEnd ?? null),
          periodStart: isoDate(data.currentPeriodStart),
          periodEnd: isoDate(data.currentPeriodEnd),
          providerCustomerId: null,
          // Waffo 的事件不带商品 ID，用 waffo-setup.mjs 写进商品元数据的套餐 ID
          productId: null,
          planId: str(record(data.productMetadata).packageId),
          occurredAt: str(payload.timestamp),
          site: str(metadata.site) ?? str(record(data.productMetadata).site),
        }
      }
      return { kind: 'ignored', eventId, eventType }
    }
  }
}

// https://docs.waffo.ai/api-reference/webhooks：canceling = 当期结束后终止（这期仍可用，可以恢复）
type MappedStatus = { status: SubscriptionStatus | null; cancelAtPeriodEnd: boolean | null }
const WAFFO_ORDER_STATUS: Record<string, MappedStatus> = {
  active: { status: 'active', cancelAtPeriodEnd: false },
  canceling: { status: 'active', cancelAtPeriodEnd: true },
  canceled: { status: 'canceled', cancelAtPeriodEnd: null },
  past_due: { status: 'past_due', cancelAtPeriodEnd: null },
  expired: { status: 'expired', cancelAtPeriodEnd: null },
  closed: { status: 'expired', cancelAtPeriodEnd: null },
}
const WAFFO_EVENT_STATUS: Record<string, MappedStatus> = {
  'subscription.activated': WAFFO_ORDER_STATUS.active!,
  'subscription.renewed': WAFFO_ORDER_STATUS.active!,
  'subscription.recovered': WAFFO_ORDER_STATUS.active!,
  'subscription.uncanceled': WAFFO_ORDER_STATUS.active!,
  'subscription.canceling': WAFFO_ORDER_STATUS.canceling!,
  'subscription.canceled': WAFFO_ORDER_STATUS.canceled!,
  'subscription.past_due': WAFFO_ORDER_STATUS.past_due!,
}

// 周期字段是日期（2026-04-10）或完整时间，统一成 ISO
function isoDate(value: unknown) {
  const text = str(value)
  if (!text) return null
  const ms = Date.parse(text)
  return Number.isNaN(ms) ? null : new Date(ms).toISOString()
}

function str(value: unknown) {
  return typeof value === 'string' && value ? value : typeof value === 'number' ? String(value) : null
}

function refundAttemptKey(data: Record<string, unknown>) {
  return (
    str(data.refundTicketMerchantExternalId) ??
    str(data.merchantRefundOrderId) ??
    str(record(data.ticket).refundTicketMerchantExternalId) ??
    str(record(data.ticket).merchantRefundOrderId) ??
    str(record(data.refundTicket).refundTicketMerchantExternalId) ??
    str(record(data.refundTicket).merchantRefundOrderId)
  )
}

function record(value: unknown) {
  return (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
}

const WAFFO_REFUND_SUCCEEDED = new Set(['succeeded', 'completed'])
const WAFFO_REFUND_IN_FLIGHT = new Set(['pending', 'under_review', 'processing', 'approved', 'submitted', 'in_progress', 'created'])
const WAFFO_REFUND_REJECTED = new Set(['rejected', 'declined'])
const WAFFO_REFUND_FAILED = new Set(['failed', 'canceled', 'cancelled', 'expired'])

export function classifyWaffoRefundAttemptStatus(
  data: {
    ticketsByAttempt?: unknown
    refundsByAttempt?: unknown
    ticketsByBase?: unknown
    refundsByBase?: unknown
  },
  input: RefundAttemptLookupInput,
): RefundAttemptStatus {
  const baseRef = `${input.orderId}:${input.amountCents}`
  const parseGroup = (raw: unknown, expected: string, checkOrderId: boolean) => {
    if (!Array.isArray(raw)) return { items: [] as Array<Record<string, unknown>>, incomplete: true }
    const items: Array<Record<string, unknown>> = []
    let incomplete = false
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        incomplete = true
        continue
      }
      const item = entry as Record<string, unknown>
      const id = str(item.id)?.trim() ?? null
      const status = str(item.status)?.trim() ?? null
      const extId = str(item.refundTicketMerchantExternalId)?.trim() ?? null
      const orderExtId = str(item.orderMerchantExternalId)?.trim() ?? null
      if (!id || !status || !extId || extId !== expected) {
        incomplete = true
        continue
      }
      if (checkOrderId && orderExtId && orderExtId !== input.orderId) {
        incomplete = true
        continue
      }
      items.push(item)
    }
    return { items, incomplete }
  }

  const ticketsAttempt = parseGroup(data.ticketsByAttempt, input.attemptKey, false)
  const refundsAttempt = parseGroup(data.refundsByAttempt, input.attemptKey, true)
  const ticketsBase = parseGroup(data.ticketsByBase, baseRef, false)
  const refundsBase = parseGroup(data.refundsByBase, baseRef, true)
  const incomplete = ticketsAttempt.incomplete || refundsAttempt.incomplete || ticketsBase.incomplete || refundsBase.incomplete

  const tickets = [...ticketsAttempt.items, ...ticketsBase.items]
  const refunds = [...refundsAttempt.items, ...refundsBase.items]
  const firstTicketId = tickets.map((t) => str(t.id)).find(Boolean) ?? input.ticketId
  const firstRefundId = refunds.map((r) => str(r.id)).find(Boolean) ?? null
  const norm = (value: unknown) => str(value)?.trim().toLowerCase() ?? ''

  // 优先级 1：已成功（即使响应其他字段不完整，只要命中已成功记录也立即阻断重发）
  for (const r of refunds) {
    const st = norm(r.status)
    if (WAFFO_REFUND_SUCCEEDED.has(st)) return { state: 'succeeded', ticketId: firstTicketId, refundId: str(r.id), rawStatus: str(r.status) }
  }
  for (const t of tickets) {
    const st = norm(t.status)
    if (WAFFO_REFUND_SUCCEEDED.has(st)) return { state: 'succeeded', ticketId: str(t.id), refundId: firstRefundId, rawStatus: str(t.status) }
  }

  // 优先级 2：查单响应缺字段/结构不完整/条目缺关键字段时严格 fail-closed，绝不降级成 not_found 或允许重发
  if (incomplete) {
    return { state: 'ambiguous', ticketId: firstTicketId, refundId: firstRefundId, rawStatus: 'incomplete_lookup_response' }
  }

  // 优先级 3：在途（under_review / pending / processing / approved 等）直接返回现工单，不重发
  for (const r of refunds) {
    const st = norm(r.status)
    if (WAFFO_REFUND_IN_FLIGHT.has(st)) return { state: 'pending', ticketId: firstTicketId, refundId: str(r.id), rawStatus: str(r.status) }
  }
  for (const t of tickets) {
    const st = norm(t.status)
    if (WAFFO_REFUND_IN_FLIGHT.has(st)) return { state: 'pending', ticketId: str(t.id), refundId: firstRefundId, rawStatus: str(t.status) }
  }

  const all = [...refunds, ...tickets]
  if (!all.length) {
    // 本地已经记录过 provider_ticket_id 但 GraphQL 按外部单号查不到：不能当作未建单，交人工对账
    if (input.ticketId) return { state: 'ambiguous', ticketId: input.ticketId, refundId: null, rawStatus: 'local_ticket_missing_at_provider' }
    return { state: 'not_found', ticketId: null, refundId: null, rawStatus: null }
  }

  // 本地已记录工单号但返回列表不含该工单：不能凭其他工单的失败记录判定本地工单失败，转人工对账
  if (input.ticketId && !tickets.some((t) => str(t.id) === input.ticketId)) {
    return { state: 'ambiguous', ticketId: input.ticketId, refundId: firstRefundId, rawStatus: 'local_ticket_missing_at_provider' }
  }

  // 存在任何未识别状态时 fail-closed 转人工，绝不盲目判定失败
  for (const item of all) {
    const st = norm(item.status)
    if (!WAFFO_REFUND_FAILED.has(st) && !WAFFO_REFUND_REJECTED.has(st)) {
      return { state: 'ambiguous', ticketId: firstTicketId, refundId: firstRefundId, rawStatus: str(item.status) }
    }
  }
  const hasRejected = all.some((item) => WAFFO_REFUND_REJECTED.has(norm(item.status)))
  const rawStatus = str(all[0]?.status)
  return { state: hasRejected ? 'rejected' : 'failed', ticketId: firstTicketId, refundId: firstRefundId, rawStatus }
}
