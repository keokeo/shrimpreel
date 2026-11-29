import { findPlan, site } from '#/config/site'
import { normalizeHostname } from './config-health'
import { alignSubscriptionGrantStatement, clawbackStatements, ledgerStatements } from './credits'
import { notifyDispute, notifyOrderPaid } from './notifications'
import { getOrderProvider } from './payments'
import { referralClawbackStatements, referralRewardStatements } from './referrals'
import { getSettings } from './settings'
import { addInterval, grantWindow, nextGrantAt } from './subscriptions'
import type {
  DisputeEvent,
  PaidEvent,
  PaymentEvent,
  PaymentProvider,
  PaymentProviderId,
  RefundRequestResult,
  SubscriptionCharge,
  SubscriptionEvent,
} from './payments/types'
import type { OrderRow, SubscriptionRow } from './types'
import { ApiError, cleanSecret, createId, isCheckConstraintError, isUniqueConstraintError, nowIso, parseJsonRecord, sha256Hex } from './util'

// orphan：paid 事件找不到本站订单；mismatch：paid 事件和订单的金额、币种或商品对不上，没有入账；
// review：退款失败回调缺失外部单号/工单 ID 无法精确关联到退款尝试，保留现有尝试原状并转入待人工对账。
// 这些异常都返回 200（多个站可能共用一个商户号，返回 5xx 会让支付商无限重试），由健康检查告警后人工处理
export type FulfillmentResult = {
  status: 'processed' | 'duplicate' | 'ignored' | 'orphan' | 'mismatch' | 'review'
  orderId: string | null
  note?: string
  credits?: number // 争议：本次回收（opened）或补回（won、closed）的积分
}
type EventStatus = 'processed' | 'ignored' | 'failed' | 'orphan' | 'mismatch' | 'review'

// 处理归一化后的支付事件。幂等性两层保证：
// 1) payment_events(provider, event_id) 唯一：同一事件重放直接返回 duplicate
// 2) credit_ledger.idempotency_key：order:<id> / order_refund:<id>，即使事件 id 不同也不会重复加/扣积分
export async function processPaymentEvent(
  env: Env,
  provider: PaymentProviderId,
  event: PaymentEvent,
  rawPayload: string,
): Promise<FulfillmentResult> {
  const db = env.DB
  const seen = await db
    .prepare('SELECT status FROM payment_events WHERE provider = ? AND event_id = ?')
    .bind(provider, event.eventId)
    .first<{ status: string }>()
  if (seen && seen.status !== 'failed') return { status: 'duplicate', orderId: null }

  let result: FulfillmentResult
  try {
    result = await applyEvent(env, provider, event)
  } catch (error) {
    await recordEvent(db, provider, event, null, 'failed', error instanceof Error ? error.message : String(error), rawPayload)
    throw error
  }
  const status: EventStatus = result.status === 'duplicate' ? 'processed' : result.status
  await recordEvent(db, provider, event, result.orderId, status, result.note ?? null, rawPayload)
  if (result.status === 'processed' && result.orderId) {
    if (event.kind === 'paid') await notifyOrderPaid(env, result.orderId)
    else if (event.kind === 'disputed') {
      await notifyDispute(env, {
        orderId: result.orderId,
        stage: event.stage,
        key: event.disputeId,
        credits: result.credits ?? 0,
        amountCents: event.amountCents,
        reason: event.reason,
        detail: result.note ?? null,
      })
    } else if (event.kind === 'fraud_warning') {
      await notifyDispute(env, {
        orderId: result.orderId,
        stage: 'fraud_warning',
        key: event.providerPaymentId ?? event.eventId,
        credits: 0,
        amountCents: null,
        reason: null,
        detail: result.note ?? null,
      })
    }
  }
  return result
}

async function applyEvent(env: Env, provider: PaymentProviderId, event: PaymentEvent): Promise<FulfillmentResult> {
  const db = env.DB
  if (event.kind === 'ignored') return { status: 'ignored', orderId: null, note: 'unhandled event type' }
  if (event.kind === 'subscription') return applySubscriptionState(env, provider, event)
  if (event.kind === 'paid' && event.subscription) return applySubscriptionPayment(env, provider, event, event.subscription)

  const order = await findOrder(db, provider, event)
  if (!order) {
    // metadata 标明是别的站下的单就忽略
    if ('site' in event && event.site && normalizeHostname(event.site) !== normalizeHostname(site.domain)) {
      return { status: 'ignored', orderId: null, note: `order of another site: ${event.site}` }
    }
    if (event.kind === 'refund_failed') {
      const configuredStoreId = provider === 'waffo' ? cleanSecret(env.WAFFO_STORE_ID) || null : null
      if (configuredStoreId && event.storeId && event.storeId !== configuredStoreId) {
        return { status: 'ignored', orderId: null, note: `order of another store: ${event.storeId}` }
      }
      // 已验签且属于当前店铺（或缺失订单号与支付单号的未关联退款失败回调，如纯 REF_ 事件）：
      // 不能静默忽略，持久化为 review（orderId: null）并触发退款待人工对账告警
      const storeScoped = Boolean(configuredStoreId && event.storeId === configuredStoreId)
      const unlinkedRefundFailure = !event.orderId && !event.providerPaymentId
      if (storeScoped || unlinkedRefundFailure) {
        const detail = [
          'unmatched refund_failed: order not found, manual reconciliation required',
          event.refundId ? `refundId=${event.refundId}` : null,
          event.ticketId ? `ticketId=${event.ticketId}` : null,
          event.attemptKey ? `attemptKey=${event.attemptKey}` : null,
          event.storeId ? `storeId=${event.storeId}` : null,
          event.reason ? `reason=${event.reason}` : null,
        ]
          .filter(Boolean)
          .join('; ')
        console.warn('[orders] unmatched refund_failed callback without order, manual reconciliation required', {
          provider,
          orderId: null,
          eventId: event.eventId,
          eventType: event.eventType,
          storeId: event.storeId ?? null,
          refundId: event.refundId,
          ticketId: event.ticketId,
          attemptKey: event.attemptKey ?? null,
        })
        return { status: 'review', orderId: null, note: detail }
      }
      return { status: 'ignored', orderId: null, note: 'order not found' }
    }
    // 其它退款、失败事件找不到订单不影响用户；付了款却找不到订单要人工核对
    if (event.kind !== 'paid') return { status: 'ignored', orderId: null, note: 'order not found' }
    return { status: 'orphan', orderId: null, note: 'order not found' }
  }

  if (event.kind === 'disputed') return applyDispute(env, order, event)
  if (event.kind === 'fraud_warning') return applyFraudWarning(env, order)
  if (event.kind === 'refund_failed') {
    const settled = await settleRefundAttempt(db, {
      orderId: order.id,
      provider,
      status: event.status,
      attemptKey: event.attemptKey,
      ticketId: event.ticketId,
      refundId: event.refundId,
      error: event.reason,
    })
    if (settled.outcome === 'unmatched') {
      const detail = [
        settled.reason === 'missing_identifiers'
          ? 'unmatched refund_failed: missing attemptKey and ticketId, manual reconciliation required'
          : 'unmatched refund_failed: no matching refund attempt, manual reconciliation required',
        event.refundId ? `refundId=${event.refundId}` : null,
        event.ticketId ? `ticketId=${event.ticketId}` : null,
        event.attemptKey ? `attemptKey=${event.attemptKey}` : null,
        event.reason ? `reason=${event.reason}` : null,
      ]
        .filter(Boolean)
        .join('; ')
      console.warn('[orders] unmatched refund_failed callback, manual reconciliation required', {
        provider,
        orderId: order.id,
        eventId: event.eventId,
        eventType: event.eventType,
        refundId: event.refundId,
        ticketId: event.ticketId,
        attemptKey: event.attemptKey,
        reason: settled.reason,
      })
      return { status: 'review', orderId: order.id, note: detail }
    }
    return { status: 'processed', orderId: order.id, note: event.reason ?? `refund ${event.status}` }
  }

  if (event.kind === 'paid') {
    if (order.status === 'paid' || order.status === 'refunded') return { status: 'duplicate', orderId: order.id }
    const now = nowIso()
    // 订阅套餐的订单只能按订阅扣款入账（每月积分要带到期时间）；付款事件没带订阅信息说明支付商那边建的不是订阅商品
    const mismatch = findPlan(order.package_id)
      ? `plan ${order.package_id} paid without subscription`
      : checkPaidEvent(order, event, expectedProductId(env, provider, order.package_id))
    if (mismatch) {
      await markMismatch(db, order.id, event, now)
      return { status: 'mismatch', orderId: order.id, note: mismatch }
    }
    // 被邀请人的第一笔付款：同一个 batch 里给邀请人发奖励（见 referrals.ts）
    const referral = await referralRewardStatements(db, order, (await getSettings(env)).referralRewardCredits, now)
    const fulfill = [
      ...ledgerStatements(db, {
        userId: order.user_id,
        delta: order.credits,
        reason: 'purchase',
        refId: order.id,
        idempotencyKey: `order:${order.id}`,
      }),
      db
        .prepare(
          `UPDATE orders SET status = 'paid', paid_at = ?, updated_at = ?,
           provider_order_id = COALESCE(?, provider_order_id), provider_payment_id = COALESCE(?, provider_payment_id),
           paid_amount = ?, paid_currency = ?, paid_amount_cents = ? WHERE id = ?`,
        )
        .bind(
          now,
          now,
          event.providerOrderId,
          event.providerPaymentId,
          event.paidAmount,
          event.paidCurrency,
          event.paidAmountCents,
          order.id,
        ),
    ]
    try {
      await batchWithOptional(db, fulfill, referral)
    } catch (error) {
      if (isUniqueConstraintError(error)) return { status: 'duplicate', orderId: order.id }
      throw error
    }
    return { status: 'processed', orderId: order.id }
  }

  if (event.kind === 'refunded') {
    if (order.status !== 'paid' && order.status !== 'refunded') {
      // 金额/商品不符没有入账的付款，站长在支付商后台退款后结案：不动积分，只把订单标为已退款
      const unfulfilled = await db
        .prepare(`SELECT 1 FROM payment_events WHERE order_id = ? AND status = 'mismatch' LIMIT 1`)
        .bind(order.id)
        .first()
      if (unfulfilled) {
        const now = nowIso()
        await db
          .prepare(
            `UPDATE orders SET status = 'refunded', refunded_amount_cents = ?, refunded_at = ?, updated_at = ?
             WHERE id = ? AND status NOT IN ('paid', 'refunded')`,
          )
          .bind(event.refundAmountCents ?? event.originalAmountCents ?? 0, now, now, order.id)
          .run()
        return { status: 'processed', orderId: order.id, note: 'refund of unfulfilled mismatch payment' }
      }
      // 退款事件先于付款事件到达（付款回调失败重试中）：记为 failed 并返回 5xx，让支付商稍后重试，
      // 否则付款入账后这笔退款就不会再回收积分
      throw new Error(`refund before payment: order ${order.id} is ${order.status}`)
    }
    const refunded = await refundOrder(db, order, {
      refundKey: event.refundId ?? event.eventId,
      amountCents: event.refundAmountCents,
      originalAmountCents: event.originalAmountCents,
      note: 'provider refund',
    })
    await settleRefundAttempt(db, {
      orderId: order.id,
      provider,
      status: 'succeeded',
      attemptKey: event.attemptKey,
      ticketId: event.ticketId,
      refundId: event.refundId,
    })
    return { status: refunded ? 'processed' : 'duplicate', orderId: order.id }
  }

  // failed：只把仍在 pending 的订单标记失败
  await db
    .prepare(`UPDATE orders SET status = 'failed', updated_at = ? WHERE id = ? AND status = 'pending'`)
    .bind(nowIso(), order.id)
    .run()
  return { status: 'processed', orderId: order.id }
}

// 争议（拒付）。积分：opened 时立即回收订单剩余未退的积分（幂等键 dispute:<争议号>，最多扣到 0），实际回收量记在
// dispute_credits 并计入 refunded_credits（之后的退款不会再回收同一批积分）；
// won / closed（资金留在商户）补回 dispute_credits（幂等键 dispute_won:<争议号>）并从 refunded_credits 减去；
// lost 订单记为全额退款，积分在 opened 时已回收，不再二次回收。
// 事件乱序：lost 先于 opened 到达时，在同一个 batch 里先回收再记为败诉；opened 晚于 won / lost 到达时当作重复。
async function applyDispute(env: Env, order: OrderRow, event: DisputeEvent): Promise<FulfillmentResult> {
  const db = env.DB
  if (order.status !== 'paid' && order.status !== 'refunded') {
    // 金额、商品不符没有入账的付款：积分本来就没发，不处理
    const unfulfilled = await db
      .prepare(`SELECT 1 FROM payment_events WHERE order_id = ? AND status = 'mismatch' LIMIT 1`)
      .bind(order.id)
      .first()
    if (unfulfilled) return { status: 'ignored', orderId: order.id, note: 'dispute of unfulfilled mismatch payment' }
    // 争议事件先于付款事件到达：同退款，记为 failed 返回 5xx，等支付商重试
    throw new Error(`dispute before payment: order ${order.id} is ${order.status}`)
  }
  const same = order.dispute_id === event.disputeId
  if (same && (event.stage === 'opened' || order.dispute_status === event.stage || (event.stage === 'closed' && order.dispute_status === 'won'))) {
    return { status: 'duplicate', orderId: order.id }
  }
  // 一张订单只跟踪一个争议：别的争议还在处理中，或订单已因败诉全额退款时，这个事件只留记录和告警
  if (!same && (order.dispute_status === 'open' || order.dispute_status === 'lost')) {
    return { status: 'ignored', orderId: order.id, note: `order has dispute ${order.dispute_id} (${order.dispute_status})` }
  }
  const now = nowIso()
  try {
    if (event.stage === 'opened') {
      await db.batch(disputeOpenStatements(db, order, event, now))
      return { status: 'processed', orderId: order.id, credits: await disputeCredits(db, event.disputeId) }
    }
    if (event.stage === 'lost') {
      if (same && order.dispute_status === 'won') return { status: 'ignored', orderId: order.id, note: 'dispute already won' }
      const referral = await referralClawbackStatements(db, order, now)
      await batchWithOptional(
        db,
        [
          ...(same ? [] : disputeOpenStatements(db, order, event, now)),
          // 订单记为全额退款；之前部分退过款的，退款金额补到实收
          db
            .prepare(
              `UPDATE orders SET status = 'refunded', refunded_amount_cents = COALESCE(paid_amount_cents, amount_cents),
               refunded_at = ?1, updated_at = ?1 WHERE id = ?2 AND status = 'paid'`,
            )
            .bind(now, order.id),
          db.prepare(`UPDATE orders SET dispute_status = 'lost', updated_at = ? WHERE id = ?`).bind(now, order.id),
        ],
        referral,
      )
      return { status: 'processed', orderId: order.id }
    }
    // won / closed：补回积分。只在订单仍是 paid 且没退过款时补（已退款的钱已经给了买家，不能再给积分）；
    // 订阅积分按期作废，补回的积分沿用原批次的到期时间，已过期就不补
    if (order.dispute_status === 'lost') return { status: 'ignored', orderId: order.id, note: 'dispute already lost' }
    let restore = same && order.dispute_status === 'open' && order.dispute_credits > 0 && order.status === 'paid' && order.refunded_amount_cents === 0 ? order.dispute_credits : 0
    let expiresAt: string | null = null
    if (restore > 0 && order.subscription_id) {
      expiresAt = await db
        .prepare(`SELECT MAX(expires_at) AS expires_at FROM credit_grants WHERE ref_id = ? AND source = 'subscription'`)
        .bind(order.id)
        .first<string>('expires_at')
      if (!expiresAt || expiresAt <= now) restore = 0
    }
    await db.batch([
      ...(restore > 0
        ? ledgerStatements(db, {
            userId: order.user_id,
            delta: restore,
            reason: 'dispute_won',
            refId: order.id,
            idempotencyKey: `dispute_won:${event.disputeId}`,
            note: `dispute ${event.stage} ${event.disputeId}`,
            expiresAt,
          })
        : []),
      // 没见过 opened 事件（丢失或乱序）时直接记下争议，没有积分可补
      db
        .prepare(
          `UPDATE orders SET refunded_credits = refunded_credits - ?1, dispute_id = ?2, dispute_status = 'won',
           disputed_at = COALESCE(disputed_at, ?3), updated_at = ?3
           WHERE id = ?4 AND (dispute_status IS NULL OR dispute_status != 'lost') AND (dispute_status != 'open' OR dispute_id = ?2 OR dispute_id IS NULL)`,
        )
        .bind(restore, event.disputeId, now, order.id),
      db.prepare('INSERT INTO credit_guard (ok) SELECT changes() = 1'),
      db.prepare('DELETE FROM credit_guard'),
    ])
    return { status: 'processed', orderId: order.id, credits: restore }
  } catch (error) {
    // 幂等键冲突：同一争议的积分变动已经落库（并发重复投递）
    if (isUniqueConstraintError(error) || isCheckConstraintError(error)) return { status: 'duplicate', orderId: order.id }
    throw error
  }
}

// 争议开启：回收订单剩余未退的积分，记下争议。没有可回收的积分（已退光）时只记争议
function disputeOpenStatements(db: D1Database, order: OrderRow, event: DisputeEvent, now: string): D1PreparedStatement[] {
  const key = `dispute:${event.disputeId}`
  const remaining = Math.max(0, order.credits - order.refunded_credits)
  const clawed = `COALESCE((SELECT -delta FROM credit_ledger WHERE idempotency_key = ?1), 0)`
  return [
    ...(remaining > 0
      ? clawbackStatements(db, {
          userId: order.user_id,
          maxAmount: remaining,
          reason: 'dispute',
          refId: order.id,
          idempotencyKey: key,
          preferRefId: order.id,
          // 订阅积分按期作废，只回收这张订单发的批次，不扣用户另买的积分包
          onlyPreferred: !!order.subscription_id,
          note: `dispute ${event.disputeId}`,
        })
      : []),
    db
      .prepare(
        `UPDATE orders SET dispute_id = ?2, dispute_status = 'open', disputed_at = ?3, dispute_credits = ${clawed},
         refunded_credits = refunded_credits + ${clawed}, updated_at = ?3 WHERE id = ?4`,
      )
      .bind(key, event.disputeId, now, order.id),
  ]
}

async function disputeCredits(db: D1Database, disputeId: string) {
  const delta = await db.prepare('SELECT delta FROM credit_ledger WHERE idempotency_key = ?').bind(`dispute:${disputeId}`).first<number>('delta')
  return delta ? -delta : 0
}

// 发卡行欺诈预警：还没有拒付，主动全额退剩余金额可以避免拒付（并且不计入拒付率）。
async function tryCancelProviderSubscription(
  db: D1Database,
  provider: PaymentProvider | null,
  userId: string,
  ref: { providerSubscriptionId: string; providerCustomerId: string | null },
  context: string,
) {
  if (!provider?.cancelSubscription) return
  try {
    const user = await db.prepare('SELECT email FROM users WHERE id = ?').bind(userId).first<{ email: string }>()
    await provider.cancelSubscription({
      providerSubscriptionId: ref.providerSubscriptionId,
      providerCustomerId: ref.providerCustomerId,
      user: { id: userId, email: user?.email ?? '' },
    })
  } catch (error) {
    console.warn(context, {
      userId,
      providerSubscriptionId: ref.providerSubscriptionId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

// 默认开启自动全额退款并立即回收剩余积分，避免欺诈用户继续消费或后续升级成拒付；关闭时仅通知管理员。
// 若关联活跃订阅则同步取消并停发后续分期积分；退不了（已退、已拒付、超出期限、没有 API）时告警
async function applyFraudWarning(env: Env, order: OrderRow): Promise<FulfillmentResult> {
  if (order.status !== 'paid') return { status: 'ignored', orderId: order.id, note: `order is ${order.status}` }
  if (order.dispute_status === 'open') return { status: 'ignored', orderId: order.id, note: 'dispute already open' }
  const remaining = Math.max(0, (order.paid_amount_cents ?? order.amount_cents) - order.refunded_amount_cents)
  if (remaining <= 0) return { status: 'ignored', orderId: order.id, note: 'nothing left to refund' }
  if (!site.fraudWarningAutoRefund) return { status: 'processed', orderId: order.id, note: '未自动退款，请到后台核对后退款' }
  const provider = getOrderProvider(env, order.provider)
  if (!provider?.refund) return { status: 'processed', orderId: order.id, note: '该支付商没有退款 API，请到支付商后台手动退款' }
  try {
    if (!order.provider_payment_id) throw new ApiError(409, 'missing_provider_payment')
    assertProviderRefundAllowed(order)
    const result = await requestProviderRefund(env.DB, order, provider, {
      providerPaymentId: order.provider_payment_id,
      amountCents: remaining,
      fullAmount: true,
      currency: order.paid_currency ?? order.currency,
      reason: 'early fraud warning',
    })
    if (order.subscription_id) {
      const sub = await env.DB.prepare('SELECT * FROM subscriptions WHERE id = ?').bind(order.subscription_id).first<SubscriptionRow>()
      if (sub && sub.status !== 'canceled' && sub.status !== 'expired') {
        const now = nowIso()
        await env.DB
          .prepare('UPDATE subscriptions SET cancel_at_period_end = 1, next_grant_at = NULL, state_at = ?, updated_at = ? WHERE id = ?')
          .bind(now, now, sub.id)
          .run()
        await tryCancelProviderSubscription(
          env.DB,
          provider,
          order.user_id,
          { providerSubscriptionId: sub.provider_subscription_id, providerCustomerId: sub.provider_customer_id },
          'cancel subscription after fraud warning failed',
        )
      }
    }
    await refundOrder(env.DB, order, {
      refundKey: result.refundId ?? `efw:${order.id}`,
      amountCents: remaining,
      note: 'early fraud warning',
    })
    return {
      status: 'processed',
      orderId: order.id,
      note: `已自动提交全额退款${result.refundId ? ` ${result.refundId}` : ''}（${result.status}）并立即回收剩余积分`,
    }
  } catch (error) {
    // 业务冲突不重试（重试也一样），原因写进告警；其他错误（网络、支付商 5xx）抛出，让支付商重试 webhook
    if (error instanceof ApiError && error.status === 409) {
      return { status: 'processed', orderId: order.id, note: `自动退款失败（${error.message}），请到支付商后台处理` }
    }
    throw error
  }
}

// 入账前核对 paid 事件和订单，返回不一致的原因，null 表示通过。只拦“买错商品”和“少付”：
// - 含税定价时实收 = 标价，不含税定价时实收 = 标价 + 税，所以同币种下实收（含税）不应低于标价；
// - 币种不同（Dodo Adaptive Currency 按买家本地货币收款）或用了折扣码时金额没法比，只核对商品
export function checkPaidEvent(
  order: Pick<OrderRow, 'package_id' | 'amount_cents' | 'currency'>,
  event: PaidEvent,
  expectedProductId: string | null,
): string | null {
  if (event.productId && expectedProductId && event.productId !== expectedProductId) {
    return `product ${event.productId} is not ${expectedProductId} (${order.package_id})`
  }
  if (event.packageId && event.packageId !== order.package_id) return `package ${event.packageId} is not ${order.package_id}`
  if (event.discounted || event.paidAmountCents === null || !event.paidCurrency) return null
  if (event.paidCurrency.toUpperCase() !== order.currency.toUpperCase()) return null
  if (event.paidAmountCents < order.amount_cents) {
    return `paid ${event.paidAmountCents} < price ${order.amount_cents} ${order.currency}`
  }
  return null
}

function providerProducts(env: Env, provider: PaymentProviderId) {
  return parseJsonRecord(provider === 'dodo' ? env.DODO_PRODUCTS : provider === 'waffo' ? env.WAFFO_PRODUCTS : provider === 'stripe' ? env.STRIPE_PRODUCTS : undefined)
}

function expectedProductId(env: Env, provider: PaymentProviderId, packageId: string) {
  return providerProducts(env, provider)[packageId] ?? null
}

// 不入账，订单保持原状态；记下支付商单号，方便后台按流水号搜到订单，核实后补单或退款
async function markMismatch(db: D1Database, orderId: string, event: PaidEvent, now: string) {
  await db
    .prepare(
      `UPDATE orders SET provider_order_id = COALESCE(?, provider_order_id),
       provider_payment_id = COALESCE(?, provider_payment_id), updated_at = ? WHERE id = ?`,
    )
    .bind(event.providerOrderId, event.providerPaymentId, now, orderId)
    .run()
}

function findSubscription(db: D1Database, provider: PaymentProviderId, providerSubscriptionId: string) {
  return db
    .prepare('SELECT * FROM subscriptions WHERE provider = ? AND provider_subscription_id = ?')
    .bind(provider, providerSubscriptionId)
    .first<SubscriptionRow>()
}

// 订阅扣款。首付：按 checkout 时的订单入账并建订阅；续费：每次扣款新建一张订单（订单号由支付号派生，重放不会重复建单），
// 金额按订阅锁定的价格核对。积分当期结束作废；年付首付先发第一个月，其余由 Cron 每月补发（subscriptions.ts）
async function applySubscriptionPayment(
  env: Env,
  provider: PaymentProviderId,
  event: PaidEvent,
  charge: SubscriptionCharge,
): Promise<FulfillmentResult> {
  const db = env.DB
  const sub = await findSubscription(db, provider, charge.providerSubscriptionId)
  if (event.providerPaymentId) {
    const paid = await db
      .prepare(`SELECT id FROM orders WHERE provider = ? AND provider_payment_id = ? AND status IN ('paid', 'refunded')`)
      .bind(provider, event.providerPaymentId)
      .first<{ id: string }>()
    if (paid) return { status: 'duplicate', orderId: paid.id }
  }
  return sub ? applySubscriptionRenewal(env, provider, event, charge, sub) : applySubscriptionStart(env, provider, event, charge)
}

async function applySubscriptionStart(
  env: Env,
  provider: PaymentProviderId,
  event: PaidEvent,
  charge: SubscriptionCharge,
): Promise<FulfillmentResult> {
  const db = env.DB
  const order = await findOrder(db, provider, event)
  if (!order) {
    if (event.site && normalizeHostname(event.site) !== normalizeHostname(site.domain)) {
      return { status: 'ignored', orderId: null, note: `order of another site: ${event.site}` }
    }
    return { status: 'orphan', orderId: null, note: 'subscription order not found' }
  }
  if (order.status === 'paid' || order.status === 'refunded') return { status: 'duplicate', orderId: order.id }
  const now = nowIso()
  const plan = findPlan(order.package_id)
  const mismatch = plan
    ? checkPaidEvent(order, event, expectedProductId(env, provider, order.package_id))
    : `package ${order.package_id} is not a subscription plan`
  if (mismatch || !plan) {
    await markMismatch(db, order.id, event, now)
    return { status: 'mismatch', orderId: order.id, note: mismatch ?? undefined }
  }
  const periodStart = charge.periodStart ?? now
  const period = {
    interval: plan.interval,
    current_period_start: periodStart,
    current_period_end: charge.periodEnd ?? addInterval(periodStart, plan.interval),
  }
  const subscriptionId = createId('sub')
  const referral = await referralRewardStatements(db, order, (await getSettings(env)).referralRewardCredits, now)
  const statements = [
    // 终止 webhook 丢失时，先将已到期结束的取消态旧订阅置为 expired，避免 idx_subscriptions_one_live 阻塞正常重订
    db
      .prepare(
        `UPDATE subscriptions
         SET status = 'expired', ended_at = COALESCE(ended_at, current_period_end), next_grant_at = NULL, updated_at = ?
         WHERE user_id = ? AND status IN ('active', 'past_due') AND cancel_at_period_end = 1 AND current_period_end IS NOT NULL AND current_period_end <= ?`,
      )
      .bind(now, order.user_id, now),
    ...ledgerStatements(db, {
      userId: order.user_id,
      delta: order.credits,
      reason: 'subscription',
      refId: order.id,
      idempotencyKey: `order:${order.id}`,
      expiresAt: grantWindow(period, 0).expiresAt,
    }),
    db
      .prepare(
        `INSERT INTO subscriptions (id, user_id, provider, provider_subscription_id, provider_customer_id, plan_id, interval,
         credits_per_month, amount_cents, currency, status, cancel_at_period_end, current_period_start, current_period_end,
         current_order_id, grants_done, next_grant_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?, ?, 1, ?, ?, ?)`,
      )
      .bind(
        subscriptionId,
        order.user_id,
        provider,
        charge.providerSubscriptionId,
        charge.providerCustomerId ?? null,
        plan.id,
        plan.interval,
        order.credits,
        order.amount_cents,
        order.currency,
        period.current_period_start,
        period.current_period_end,
        order.id,
        nextGrantAt(period, 1),
        now,
        now,
      ),
    db
      .prepare(
        `UPDATE orders SET status = 'paid', paid_at = ?, updated_at = ?, subscription_id = ?,
         provider_order_id = COALESCE(?, provider_order_id), provider_payment_id = COALESCE(?, provider_payment_id),
         paid_amount = ?, paid_currency = ?, paid_amount_cents = ? WHERE id = ?`,
      )
      .bind(
        now,
        now,
        subscriptionId,
        event.providerOrderId,
        event.providerPaymentId,
        event.paidAmount,
        event.paidCurrency,
        event.paidAmountCents,
        order.id,
      ),
  ]
  try {
    await batchWithOptional(db, statements, referral)
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error
    // 区分幂等重放（同单已入账或同 provider_subscription_id 已入库）与同用户并发双开冲突（idx_subscriptions_one_live）
    const freshOrder = await db.prepare('SELECT status FROM orders WHERE id = ?').bind(order.id).first<{ status: string }>()
    const existingSub = await findSubscription(db, provider, charge.providerSubscriptionId)
    if (existingSub || freshOrder?.status === 'paid' || freshOrder?.status === 'refunded') {
      return { status: 'duplicate', orderId: order.id }
    }
    await markMismatch(db, order.id, event, now)
    const providerClient = getOrderProvider(env, provider)
    await tryCancelProviderSubscription(
      db,
      providerClient,
      order.user_id,
      { providerSubscriptionId: charge.providerSubscriptionId, providerCustomerId: charge.providerCustomerId ?? null },
      'cancel duplicate subscription failed',
    )
    if (providerClient?.refund && event.providerPaymentId) {
      try {
        await requestProviderRefund(db, order, providerClient, {
          providerPaymentId: event.providerPaymentId,
          amountCents: event.paidAmountCents ?? order.amount_cents,
          fullAmount: true,
          currency: event.paidCurrency ?? order.currency,
          reason: 'duplicate live subscription',
        })
      } catch (refundError) {
        console.warn('refund duplicate subscription failed', {
          orderId: order.id,
          providerPaymentId: event.providerPaymentId,
          error: refundError instanceof Error ? refundError.message : String(refundError),
        })
      }
    }
    return { status: 'mismatch', orderId: order.id, note: 'duplicate live subscription for user' }
  }
  return { status: 'processed', orderId: order.id }
}

async function applySubscriptionRenewal(
  env: Env,
  provider: PaymentProviderId,
  event: PaidEvent,
  charge: SubscriptionCharge,
  sub: SubscriptionRow,
): Promise<FulfillmentResult> {
  const db = env.DB
  if (!event.providerPaymentId) return { status: 'mismatch', orderId: sub.current_order_id, note: 'subscription charge without payment id' }
  const now = nowIso()
  const orderId = `ord_${(await sha256Hex(`${provider}:${event.providerPaymentId}`)).slice(0, 24)}`
  const mismatch = checkPaidEvent(
    { package_id: sub.plan_id, amount_cents: sub.amount_cents, currency: sub.currency },
    event,
    expectedProductId(env, provider, sub.plan_id),
  )
  // 周期：支付商给了就用；没给（Waffo）时，若状态事件已先把订阅推进到新的一期就沿用，否则从付款时间起算一期
  const keepPeriod =
    !charge.periodStart && sub.current_period_start && sub.current_period_end && Date.parse(sub.current_period_end) > Date.now() + 86400_000
  const periodStart = charge.periodStart ?? (keepPeriod ? sub.current_period_start! : now)
  const period = {
    interval: sub.interval,
    current_period_start: periodStart,
    current_period_end: charge.periodEnd ?? (keepPeriod ? sub.current_period_end! : addInterval(periodStart, sub.interval)),
  }
  // 续费订单沿用当期订单的归因字段，按渠道统计的收入包含续费
  const insertOrder = (status: 'paid' | 'pending') =>
    db
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, provider_order_id,
         provider_payment_id, paid_amount, paid_currency, paid_amount_cents, subscription_id, source, medium, campaign, country,
         device, attribution, created_at, paid_at, updated_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, o.source, o.medium, o.campaign, o.country,
         o.device, o.attribution, ?15, ?16, ?15
         FROM (SELECT 1) LEFT JOIN orders o ON o.id = ?17`,
      )
      .bind(
        orderId,
        sub.user_id,
        provider,
        sub.plan_id,
        sub.credits_per_month,
        sub.amount_cents,
        sub.currency,
        status,
        charge.providerSubscriptionId,
        event.providerPaymentId,
        event.paidAmount,
        event.paidCurrency,
        event.paidAmountCents,
        sub.id,
        now,
        status === 'paid' ? now : null,
        sub.current_order_id,
      )
  if (mismatch) {
    try {
      await insertOrder('pending').run()
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error
    }
    return { status: 'mismatch', orderId, note: mismatch }
  }
  try {
    await db.batch([
      insertOrder('paid'),
      ...ledgerStatements(db, {
        userId: sub.user_id,
        delta: sub.credits_per_month,
        reason: 'subscription',
        refId: orderId,
        idempotencyKey: `order:${orderId}`,
        expiresAt: grantWindow(period, 0).expiresAt,
      }),
      // 续费成功说明没有取消（或已在门户恢复）；逾期补扣成功回到 active，已终止的订阅只补积分不改状态
      db
        .prepare(
          `UPDATE subscriptions SET current_order_id = ?, current_period_start = ?, current_period_end = ?, grants_done = 1,
           next_grant_at = ?, provider_customer_id = COALESCE(?, provider_customer_id),
           status = CASE WHEN status IN ('active', 'past_due') THEN 'active' ELSE status END,
           cancel_at_period_end = CASE WHEN status IN ('active', 'past_due') THEN 0 ELSE cancel_at_period_end END,
           updated_at = ? WHERE id = ?`,
        )
        .bind(orderId, period.current_period_start, period.current_period_end, nextGrantAt(period, 1), charge.providerCustomerId ?? null, now, sub.id),
    ])
  } catch (error) {
    if (isUniqueConstraintError(error)) return { status: 'duplicate', orderId }
    throw error
  }
  return { status: 'processed', orderId }
}

// 订阅状态事件：只更新事件里给出的字段；事件时间早于已应用的状态时丢弃（webhook 可能乱序，本地取消也会推进 state_at）。
// 支付商发起的换套餐按新套餐更新每月积分和价格，下次续费按新价格核对
async function applySubscriptionState(env: Env, provider: PaymentProviderId, event: SubscriptionEvent): Promise<FulfillmentResult> {
  const db = env.DB
  const sub = await findSubscription(db, provider, event.providerSubscriptionId)
  if (!sub) {
    if (event.site && normalizeHostname(event.site) !== normalizeHostname(site.domain)) {
      return { status: 'ignored', orderId: null, note: `subscription of another site: ${event.site}` }
    }
    // 首付的付款事件还没到（或首付核对不符没建订阅）：状态以之后的扣款为准
    return { status: 'ignored', orderId: null, note: 'subscription not found' }
  }
  const occurredAt = event.occurredAt && !Number.isNaN(Date.parse(event.occurredAt)) ? new Date(event.occurredAt).toISOString() : null
  if (occurredAt && sub.state_at && occurredAt < sub.state_at) {
    return { status: 'ignored', orderId: sub.current_order_id, note: 'stale subscription event' }
  }
  const now = nowIso()
  const products = providerProducts(env, provider)
  const planId = event.planId ?? Object.keys(products).find((id) => event.productId && products[id] === event.productId) ?? null
  const plan = planId && planId !== sub.plan_id ? findPlan(planId) : undefined
  const next = {
    ...sub,
    status: event.status ?? sub.status,
    cancel_at_period_end: event.cancelAtPeriodEnd === null ? sub.cancel_at_period_end : event.cancelAtPeriodEnd ? 1 : 0,
    current_period_start: event.periodStart ?? sub.current_period_start,
    current_period_end: event.periodEnd ?? sub.current_period_end,
    provider_customer_id: event.providerCustomerId ?? sub.provider_customer_id,
    ...(plan ? { plan_id: plan.id, interval: plan.interval, credits_per_month: plan.credits, amount_cents: plan.priceCents, currency: plan.currency } : {}),
  }
  const ended = next.status === 'canceled' || next.status === 'expired'
  // 年付补发和当期积分的到期时间跟着周期走：同一期内的校正（付款时推算的周期与支付商相差几小时，
  // Waffo 的周期还只到日期）重算下次补发、对齐当期批次的到期时间；已经是新的一期（续费扣款还没到）先停发，等扣款入账时重新开始
  let nextGrant = sub.next_grant_at
  let align: D1PreparedStatement | null = null
  if (ended) nextGrant = null
  else if (
    (next.current_period_start !== sub.current_period_start || next.current_period_end !== sub.current_period_end) &&
    next.current_period_start &&
    next.current_period_end
  ) {
    const sameCycle = sub.current_period_start && Math.abs(Date.parse(next.current_period_start) - Date.parse(sub.current_period_start)) < 2 * 86400_000
    nextGrant = sameCycle ? nextGrantAt(next, sub.grants_done) : null
    if (sameCycle && sub.current_order_id && sub.grants_done > 0) {
      align = alignSubscriptionGrantStatement(db, {
        subscriptionId: sub.id,
        orderId: sub.current_order_id,
        periodStart: next.current_period_start,
        periodEnd: next.current_period_end,
        expiresAt: grantWindow(next, sub.grants_done - 1).expiresAt,
      })
    }
  }
  const update = db
    .prepare(
      `UPDATE subscriptions SET status = ?, cancel_at_period_end = ?, current_period_start = ?, current_period_end = ?,
       provider_customer_id = ?, plan_id = ?, interval = ?, credits_per_month = ?, amount_cents = ?, currency = ?,
       next_grant_at = ?, ended_at = ?, state_at = COALESCE(?, state_at), updated_at = ?
       WHERE id = ? AND (state_at IS NULL OR ? IS NULL OR state_at <= ?)`,
    )
    .bind(
      next.status,
      next.cancel_at_period_end,
      next.current_period_start,
      next.current_period_end,
      next.provider_customer_id,
      next.plan_id,
      next.interval,
      next.credits_per_month,
      next.amount_cents,
      next.currency,
      nextGrant,
      ended ? (sub.ended_at ?? now) : null,
      occurredAt,
      now,
      sub.id,
      occurredAt,
      occurredAt,
    )
  const [result] = await db.batch(align ? [update, align] : [update])
  if (!result!.meta.changes) return { status: 'ignored', orderId: sub.current_order_id, note: 'stale subscription event' }
  return { status: 'processed', orderId: sub.current_order_id }
}

export interface RefundInput {
  refundKey: string // 同一笔退款重试时不变（支付商 refund id）
  amountCents: number | null // null = 全额退剩余部分
  originalAmountCents?: number | null
  note: string
}

// 按退款金额占实收金额的比例回收积分（最多扣到 0），累计退满后订单置为 refunded，否则保持 paid。
// 返回 false 表示订单不可退或这笔退款已处理过。
export async function refundOrder(db: D1Database, order: OrderRow, refund: RefundInput) {
  const plan = planRefund(order, refund)
  if (!plan) return false
  const now = nowIso()
  const referral = await referralClawbackStatements(db, order, now)
  try {
    await batchWithOptional(db, [
      ...clawbackStatements(db, {
        userId: order.user_id,
        maxAmount: plan.credits,
        reason: 'order_refund',
        refId: order.id,
        idempotencyKey: `order_refund:${order.id}:${refund.refundKey}`,
        preferRefId: order.id,
        // 订阅积分按期作废，只回收这张订单发的批次，不扣用户另买的积分包
        onlyPreferred: !!order.subscription_id,
        note: plan.full ? refund.note : `${refund.note} (partial ${plan.amountCents}/${plan.paidCents})`,
      }),
      db
        .prepare(
          `UPDATE orders SET refunded_credits = refunded_credits + ?, refunded_amount_cents = refunded_amount_cents + ?,
           status = ?, refunded_at = ?, updated_at = ? WHERE id = ? AND status = 'paid'`,
        )
        .bind(plan.credits, plan.amountCents, plan.full ? 'refunded' : 'paid', now, now, order.id),
      db
        .prepare(
          `UPDATE refund_attempts SET error = NULL, updated_at = ?
           WHERE order_id = ? AND provider_refund_id = ? AND status = 'succeeded' AND error LIKE 'review:%'`,
        )
        .bind(now, order.id, refund.refundKey),
    ], referral)
  } catch (error) {
    if (isUniqueConstraintError(error)) return false
    throw error
  }
  return true
}

// 先带上可选语句（邀请奖励的发放或回收）执行；可选语句里的断言失败（并发下已被别的订单或退款处理）时去掉它们重试
async function batchWithOptional(db: D1Database, statements: D1PreparedStatement[], optional: D1PreparedStatement[]) {
  if (!optional.length) return db.batch(statements)
  try {
    return await db.batch([...statements, ...optional])
  } catch (error) {
    if (!isCheckConstraintError(error)) throw error
    return db.batch(statements)
  }
}

const REFUND_REVIEW_HOLD_PREFIX = 'review:'

// 向支付商发起退款并持久化本次尝试：
// - 进行中（pending）的规范 0023 同金额退款在网络超时/5xx 重试时复用同一 attempt.attemptKey（相同幂等键与外部单号）；
// - 0023 迁移前已存在且 attempt_key 为 NULL（或未带规范前缀）的遗留在途尝试存在幂等头版本歧义，
//   绝不盲目切换/重算幂等头重发 POST：先向支付商做精确状态查询（如支持），仅在明确完整确认 failed / rejected / not_found 后才关闭旧行并新建 0023 尝试，
//   在途（under_review / pending / processing 等）直接返回现工单，已成功或查单失败/响应不完整/状态不明/不支持查询时持久化 review 挂起态并返回 409，
//   人工核销前持久化阻断后续一切重复 POST；
// - 一旦同步返回或异步 webhook 按 attempt_key / ticket_id 精确终结为 failed/rejected，该尝试关闭，
//   下次同金额退款新建 attempt 与新 attemptKey，避免重放旧 2xx，也不误伤同订单其他进行中的退款尝试
export async function requestProviderRefund(
  db: D1Database,
  order: Pick<OrderRow, 'id' | 'package_id'>,
  provider: PaymentProvider,
  input: { providerPaymentId: string; amountCents: number; fullAmount: boolean; currency: string; reason: string },
): Promise<RefundRequestResult & { attemptId: string; attemptKey: string }> {
  if (!provider.refund) throw new ApiError(409, 'refund_unsupported')
  await assertNoRefundReviewHold(db, {
    orderId: order.id,
    provider: provider.id,
    amountCents: input.amountCents,
    currency: input.currency,
  })
  let attempt = await acquireRefundAttempt(db, {
    orderId: order.id,
    provider: provider.id,
    amountCents: input.amountCents,
    currency: input.currency,
  })
  if (attempt.ambiguousLegacy) {
    const resolved = await resolveLegacyRefundAttempt(db, order, provider, input, attempt)
    if (resolved.kind === 'in_flight') return resolved.result
    await assertNoRefundReviewHold(db, {
      orderId: order.id,
      provider: provider.id,
      amountCents: input.amountCents,
      currency: input.currency,
    })
    attempt = await acquireRefundAttempt(db, {
      orderId: order.id,
      provider: provider.id,
      amountCents: input.amountCents,
      currency: input.currency,
    })
    if (attempt.ambiguousLegacy) {
      await recordLegacyRefundReview(
        db,
        provider.id,
        order.id,
        attempt,
        'ambiguous_after_close',
        '遗留退款尝试仍存在歧义，请前往支付商后台核查后再决定是否重试',
      )
    }
  }
  const result = await provider.refund({
    orderId: order.id,
    packageId: order.package_id,
    providerPaymentId: input.providerPaymentId,
    amountCents: input.amountCents,
    fullAmount: input.fullAmount,
    currency: input.currency,
    reason: input.reason,
    attemptKey: attempt.attemptKey,
  })
  const normalizedStatus = result.status.trim().toLowerCase()
  const finalStatus =
    normalizedStatus === 'failed' || normalizedStatus === 'rejected' || normalizedStatus === 'succeeded' ? normalizedStatus : 'pending'
  await db
    .prepare(
      `UPDATE refund_attempts
       SET status = ?, provider_ticket_id = COALESCE(?, provider_ticket_id),
           provider_refund_id = COALESCE(?, provider_refund_id), updated_at = ?
       WHERE id = ? AND status = 'pending'`,
    )
    .bind(finalStatus, result.ticketId ?? null, result.refundId ?? null, nowIso(), attempt.id)
    .run()
  return { ...result, attemptId: attempt.id, attemptKey: attempt.attemptKey }
}

type AcquiredRefundAttempt = {
  id: string
  attemptKey: string
  ticketId: string | null
  refundId: string | null
  ambiguousLegacy: boolean
}

async function assertNoRefundReviewHold(
  db: D1Database,
  input: { orderId: string; provider: PaymentProviderId; amountCents: number; currency: string },
) {
  const held = await db
    .prepare(
      `SELECT id, attempt_key, status, provider_ticket_id, provider_refund_id, error
       FROM refund_attempts
       WHERE order_id = ? AND provider = ? AND amount_cents = ? AND currency = ?
         AND status IN ('pending', 'succeeded') AND error LIKE 'review:%'
       ORDER BY updated_at DESC, created_at DESC LIMIT 1`,
    )
    .bind(input.orderId, input.provider, input.amountCents, input.currency)
    .first<{
      id: string
      attempt_key: string | null
      status: string
      provider_ticket_id: string | null
      provider_refund_id: string | null
      error: string
    }>()
  if (!held) return
  console.warn('[orders] blocked refund retry while manual reconciliation hold is active', {
    provider: input.provider,
    orderId: input.orderId,
    attemptId: held.id,
    attemptKey: held.attempt_key,
    status: held.status,
    hold: held.error,
  })
  throw new ApiError(
    409,
    'refund_reconciliation_required',
    `该笔退款尝试（${held.id}）已挂起等待人工核查（${held.error}），人工核销前已阻止重复提交退款；请先前往支付商后台核查原始退款工单状态`,
  )
}

async function resolveLegacyRefundAttempt(
  db: D1Database,
  order: Pick<OrderRow, 'id' | 'package_id'>,
  provider: PaymentProvider,
  input: { providerPaymentId: string; amountCents: number; currency: string },
  attempt: AcquiredRefundAttempt,
): Promise<{ kind: 'in_flight'; result: RefundRequestResult & { attemptId: string; attemptKey: string } } | { kind: 'closed' }> {
  if (!provider.fetchRefundAttemptStatus) {
    return await recordLegacyRefundReview(
      db,
      provider.id,
      order.id,
      attempt,
      'lookup_unsupported',
      `存在 0023 迁移前遗留在途退款尝试（${attempt.attemptKey}），且支付商不支持精确查单；请先前往支付商后台核查原始退款工单状态后再决定是否重试`,
    )
  }
  let lookup: Awaited<ReturnType<NonNullable<PaymentProvider['fetchRefundAttemptStatus']>>>
  try {
    lookup = await provider.fetchRefundAttemptStatus({
      orderId: order.id,
      providerPaymentId: input.providerPaymentId,
      amountCents: input.amountCents,
      attemptKey: attempt.attemptKey,
      ticketId: attempt.ticketId,
    })
  } catch (error) {
    const errorCode = error instanceof ApiError ? error.code : 'lookup_error'
    return await recordLegacyRefundReview(
      db,
      provider.id,
      order.id,
      attempt,
      'lookup_failed',
      `查询遗留退款尝试（${attempt.attemptKey}）在支付商侧的状态失败（${errorCode}），系统已挂起并阻止重复提交；请先前往支付商后台核查原始退款工单状态后再决定是否重试`,
      { state: 'ambiguous', ticketId: attempt.ticketId, refundId: attempt.refundId, rawStatus: errorCode },
    )
  }
  const now = nowIso()
  if (lookup.state === 'pending') {
    // 支付商确认原始工单仍在处理中（pending / under_review / processing 等）：同步回写工单/退款号（保持 attempt_key 原状，确保后续误点重试仍走查单而不漂移 POST）
    await db
      .prepare(
        `UPDATE refund_attempts
         SET provider_ticket_id = COALESCE(?, provider_ticket_id),
             provider_refund_id = COALESCE(?, provider_refund_id),
             updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .bind(lookup.ticketId ?? null, lookup.refundId ?? null, now, attempt.id)
      .run()
    return {
      kind: 'in_flight',
      result: {
        refundId: lookup.refundId ?? attempt.refundId,
        ticketId: lookup.ticketId ?? attempt.ticketId,
        status: lookup.rawStatus ?? 'pending',
        attemptId: attempt.id,
        attemptKey: attempt.attemptKey,
      },
    }
  }
  if (lookup.state === 'succeeded') {
    const refs = [lookup.refundId ? `refundId=${lookup.refundId}` : null, lookup.ticketId ? `ticketId=${lookup.ticketId}` : null]
      .filter(Boolean)
      .join(', ')
    return await recordLegacyRefundReview(
      db,
      provider.id,
      order.id,
      attempt,
      'succeeded',
      `支付商后台显示遗留退款尝试（${attempt.attemptKey}${refs ? `, ${refs}` : ''}）已退款成功，系统已阻止重复提交；请前往支付商后台核查，如回调遗漏请改用“仅记账”补登`,
      lookup,
      { markSucceeded: true },
    )
  }
  if (lookup.state === 'failed' || lookup.state === 'rejected') {
    await db
      .prepare(
        `UPDATE refund_attempts
         SET status = ?,
             provider_ticket_id = COALESCE(?, provider_ticket_id),
             provider_refund_id = COALESCE(?, provider_refund_id),
             error = COALESCE(error, ?),
             updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .bind(lookup.state, lookup.ticketId ?? null, lookup.refundId ?? null, `legacy_attempt_${lookup.state}_at_provider`, now, attempt.id)
      .run()
    return { kind: 'closed' }
  }
  if (lookup.state === 'not_found') {
    // 支付商精确查询返回完整结构并确认带后缀与不带后缀的外部单号均无工单或退款记录：关闭遗留行，改用全新 0023 尝试与规范幂等键发起
    await db
      .prepare(
        `UPDATE refund_attempts
         SET status = 'failed', error = COALESCE(error, 'legacy_attempt_not_found_at_provider'), updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .bind(now, attempt.id)
      .run()
    return { kind: 'closed' }
  }
  const reason = lookup.rawStatus === 'incomplete_lookup_response' ? 'incomplete_response' : 'ambiguous'
  return await recordLegacyRefundReview(
    db,
    provider.id,
    order.id,
    attempt,
    reason,
    `遗留退款尝试（${attempt.attemptKey}）在支付商侧状态不明确（${lookup.rawStatus ?? 'unknown'}），系统已挂起并阻止重复提交；请先前往支付商（如 Waffo）后台核查原始退款工单状态后再决定是否重试`,
    lookup,
  )
}

async function recordLegacyRefundReview(
  db: D1Database,
  provider: PaymentProviderId,
  orderId: string,
  attempt: AcquiredRefundAttempt,
  reason: string,
  message: string,
  lookup?: { state: string; ticketId: string | null; refundId: string | null; rawStatus: string | null },
  options: { markSucceeded?: boolean } = {},
): Promise<never> {
  const now = nowIso()
  const holdCode = `${REFUND_REVIEW_HOLD_PREFIX}${reason}`
  const detail = [
    `ambiguous legacy refund attempt (${reason}): manual reconciliation required`,
    `attemptId=${attempt.id}`,
    `attemptKey=${attempt.attemptKey}`,
    lookup?.ticketId ?? attempt.ticketId ? `ticketId=${lookup?.ticketId ?? attempt.ticketId}` : null,
    lookup?.refundId ?? attempt.refundId ? `refundId=${lookup?.refundId ?? attempt.refundId}` : null,
    lookup?.rawStatus ? `providerStatus=${lookup.rawStatus}` : null,
  ]
    .filter(Boolean)
    .join('; ')
  console.warn('[orders] ambiguous legacy refund attempt requires manual reconciliation', {
    provider,
    orderId,
    attemptId: attempt.id,
    attemptKey: attempt.attemptKey,
    reason,
    lookup: lookup ?? null,
  })
  const holdStatement = options.markSucceeded
    ? db
        .prepare(
          `UPDATE refund_attempts
           SET status = 'succeeded',
               provider_ticket_id = COALESCE(?, provider_ticket_id),
               provider_refund_id = COALESCE(?, provider_refund_id),
               error = ?,
               updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .bind(lookup?.ticketId ?? null, lookup?.refundId ?? null, holdCode, now, attempt.id)
    : db
        .prepare(
          `UPDATE refund_attempts
           SET provider_ticket_id = COALESCE(?, provider_ticket_id),
               provider_refund_id = COALESCE(?, provider_refund_id),
               error = ?,
               updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .bind(lookup?.ticketId ?? null, lookup?.refundId ?? null, holdCode, now, attempt.id)
  await db.batch([
    holdStatement,
    recordEventStatement(
      db,
      provider,
      { eventId: `legacy_refund_reconcile:${attempt.id}:${reason}`, eventType: 'refund.reconcile' },
      orderId,
      'review',
      detail,
      JSON.stringify({ orderId, attemptId: attempt.id, attemptKey: attempt.attemptKey, reason, lookup: lookup ?? null }),
    ),
  ])
  throw new ApiError(409, 'refund_reconciliation_required', message)
}

async function acquireRefundAttempt(
  db: D1Database,
  input: { orderId: string; provider: string; amountCents: number; currency: string },
): Promise<AcquiredRefundAttempt> {
  const prefix = `${input.orderId}:${input.amountCents}:`
  const findPending = async () => {
    const row = await db
      .prepare(
        `SELECT id, attempt_key, provider_ticket_id, provider_refund_id FROM refund_attempts
         WHERE order_id = ? AND provider = ? AND amount_cents = ? AND currency = ? AND status = 'pending'
         ORDER BY created_at DESC LIMIT 1`,
      )
      .bind(input.orderId, input.provider, input.amountCents, input.currency)
      .first<{ id: string; attempt_key: string | null; provider_ticket_id: string | null; provider_refund_id: string | null }>()
    if (!row) return null
    const storedKey = row.attempt_key?.trim() || null
    // 0023 迁移前已入库的在途退款工单（attempt_key 为 NULL 或沿用未带 <orderId>:<amountCents>: 前缀的旧格式）
    // 可能曾由旧版或主干以不同幂等头提交过，标记为 ambiguousLegacy，交由上层先查支付商状态或转人工对账，绝不盲目重发 POST
    const ambiguousLegacy = !storedKey || !storedKey.startsWith(prefix)
    const attemptKey = storedKey ? (storedKey.startsWith(prefix) ? storedKey : `${prefix}${storedKey}`) : `${prefix}${row.id}`
    return { id: row.id, attemptKey, ticketId: row.provider_ticket_id, refundId: row.provider_refund_id, ambiguousLegacy }
  }
  const existing = await findPending()
  if (existing) return existing
  const id = createId('rfa')
  const attemptKey = `${prefix}${id}`
  const now = nowIso()
  try {
    await db
      .prepare(
        `INSERT INTO refund_attempts (id, order_id, provider, amount_cents, currency, status, attempt_key, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .bind(id, input.orderId, input.provider, input.amountCents, input.currency, attemptKey, now, now)
      .run()
    return { id, attemptKey, ticketId: null, refundId: null, ambiguousLegacy: false }
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error
    const raced = await findPending()
    if (raced) return raced
    throw error
  }
}

type SettleRefundAttemptResult =
  | { outcome: 'matched'; via: 'attempt_key' | 'ticket_id' | 'refund_id' }
  | { outcome: 'already_settled' }
  | { outcome: 'unmatched'; reason: 'missing_identifiers' | 'attempt_not_found' }

async function settleRefundAttempt(
  db: D1Database,
  input: {
    orderId: string
    provider: PaymentProviderId
    status: 'succeeded' | 'failed' | 'rejected'
    attemptKey?: string | null
    ticketId?: string | null
    refundId?: string | null
    error?: string | null
  },
): Promise<SettleRefundAttemptResult> {
  const now = nowIso()
  // 1) 优先按支付商回传的外部单号（Waffo refundTicketMerchantExternalId = attempt_key）精确匹配唯一尝试；
  //    兼容 0023 迁移前未填充 attempt_key（或沿用未带前缀旧键）的历史在途行
  if (input.attemptKey) {
    const byKey = await db
      .prepare(
        `UPDATE refund_attempts
         SET status = ?, provider_ticket_id = COALESCE(?, provider_ticket_id),
             provider_refund_id = COALESCE(?, provider_refund_id),
             error = CASE WHEN ? = 'succeeded' THEN NULL WHEN error LIKE 'review:%' THEN ? ELSE COALESCE(?, error) END,
             updated_at = ?
         WHERE order_id = ? AND provider = ?
           AND (status = 'pending' OR (? = 'succeeded' AND status = 'succeeded' AND error LIKE 'review:%'))
           AND (attempt_key = ? OR id = ? OR (order_id || ':' || amount_cents || ':' || COALESCE(attempt_key, id)) = ?)`,
      )
      .bind(
        input.status,
        input.ticketId ?? null,
        input.refundId ?? null,
        input.status,
        input.error ?? null,
        input.error ?? null,
        now,
        input.orderId,
        input.provider,
        input.status,
        input.attemptKey,
        input.attemptKey,
        input.attemptKey,
      )
      .run()
    if (byKey.meta.changes) return { outcome: 'matched', via: 'attempt_key' }
  }
  // 2) 其次按 provider_ticket_id 精确匹配
  if (input.ticketId) {
    const byTicket = await db
      .prepare(
        `UPDATE refund_attempts
         SET status = ?, provider_refund_id = COALESCE(?, provider_refund_id),
             error = CASE WHEN ? = 'succeeded' THEN NULL WHEN error LIKE 'review:%' THEN ? ELSE COALESCE(?, error) END,
             updated_at = ?
         WHERE order_id = ? AND provider = ? AND provider_ticket_id = ?
           AND (status = 'pending' OR (? = 'succeeded' AND status = 'succeeded' AND error LIKE 'review:%'))`,
      )
      .bind(
        input.status,
        input.refundId ?? null,
        input.status,
        input.error ?? null,
        input.error ?? null,
        now,
        input.orderId,
        input.provider,
        input.ticketId,
        input.status,
      )
      .run()
    if (byTicket.meta.changes) return { outcome: 'matched', via: 'ticket_id' }
  }
  // 3) 再次按 provider_refund_id 精确匹配
  if (input.refundId) {
    const byRefund = await db
      .prepare(
        `UPDATE refund_attempts
         SET status = ?,
             error = CASE WHEN ? = 'succeeded' THEN NULL WHEN error LIKE 'review:%' THEN ? ELSE COALESCE(?, error) END,
             updated_at = ?
         WHERE order_id = ? AND provider = ? AND provider_refund_id = ?
           AND (status = 'pending' OR (? = 'succeeded' AND status = 'succeeded' AND error LIKE 'review:%'))`,
      )
      .bind(
        input.status,
        input.status,
        input.error ?? null,
        input.error ?? null,
        now,
        input.orderId,
        input.provider,
        input.refundId,
        input.status,
      )
      .run()
    if (byRefund.meta.changes) return { outcome: 'matched', via: 'refund_id' }
  }
  // 绝不模糊猜测同订单下的 pending 尝试（即使只剩 1 条也可能属于另一笔新尝试，误关会导致重开双退）。
  // 先区分是否为已终结尝试的重复/迟到回调；否则返回 unmatched，交给上层记告警与待人工对账状态
  if (input.attemptKey || input.ticketId || input.refundId) {
    const settled = await db
      .prepare(
        `SELECT 1 FROM refund_attempts
         WHERE order_id = ? AND provider = ? AND status != 'pending'
           AND (
             (? IS NOT NULL AND (attempt_key = ? OR id = ? OR (order_id || ':' || amount_cents || ':' || COALESCE(attempt_key, id)) = ?))
             OR (? IS NOT NULL AND provider_ticket_id = ?)
             OR (? IS NOT NULL AND provider_refund_id = ?)
           )
         LIMIT 1`,
      )
      .bind(
        input.orderId,
        input.provider,
        input.attemptKey ?? null,
        input.attemptKey ?? null,
        input.attemptKey ?? null,
        input.attemptKey ?? null,
        input.ticketId ?? null,
        input.ticketId ?? null,
        input.refundId ?? null,
        input.refundId ?? null,
      )
      .first()
    if (settled) return { outcome: 'already_settled' }
  }
  return {
    outcome: 'unmatched',
    reason: !input.attemptKey && !input.ticketId ? 'missing_identifiers' : 'attempt_not_found',
  }
}

// 后台"仅记账"退款的幂等键（与退款 webhook 共用 order_refund:<orderId>:<key>）：
// - mock 订单没有退款单号，由当前已退金额派生：并发连点拿到同一个键不会重复扣，下一笔部分退款又能拿到新键
// - 真实支付商订单必须填支付商退款单号（Dodo refund_id / Waffo REF_ / Stripe re_），webhook 迟到时不会重复回收积分
// - Waffo 的 webhook 用 REF_ 退款单号；误填 TKT_ 工单号会和迟到的 webhook 各扣一次
export function localRefundKey(order: Pick<OrderRow, 'provider' | 'refunded_amount_cents'>, refundId: string | undefined, amountCents: number) {
  const id = refundId?.trim()
  if (order.provider === 'mock') return id || `admin:${order.refunded_amount_cents}:${amountCents}`
  if (!id) throw new ApiError(400, 'refund_id_required')
  if (order.provider === 'waffo' && !id.startsWith('REF_')) throw new ApiError(400, 'invalid_refund_id')
  if (order.provider === 'stripe' && !id.startsWith('re_')) throw new ApiError(400, 'invalid_refund_id')
  return id
}

// 支付商退款规则，超出后 API 直接拒绝；提前拦截给出明确错误码：
// - Waffo：支付后 14 天内，每笔支付只能有一次退款（可部分），第二次返回 409。已退过还要再退只能线下处理，再用"仅记账"补登
// - Dodo：支付后 30 天内，可多次部分退款（同一时间只能有一笔处理中）https://docs.dodopayments.com/features/transactions/refunds
// - Stripe：没有固定期限，可多次部分退款；从 Stripe 余额扣，余额不足时挂起为 pending，等 succeeded 的 webhook 再回收积分 https://docs.stripe.com/refunds
const REFUND_WINDOW_DAYS: Record<string, number> = { waffo: 14, dodo: 30 }
export function assertProviderRefundAllowed(order: Pick<OrderRow, 'provider' | 'refunded_amount_cents' | 'paid_at'>, now = Date.now()) {
  if (order.provider === 'waffo' && order.refunded_amount_cents > 0) throw new ApiError(409, 'waffo_refund_exists')
  const days = REFUND_WINDOW_DAYS[order.provider]
  if (days && order.paid_at && now - Date.parse(order.paid_at) > days * 86400_000) throw new ApiError(409, 'refund_window_expired')
}

type RefundableOrder = Pick<
  OrderRow,
  'status' | 'credits' | 'amount_cents' | 'paid_amount_cents' | 'refunded_amount_cents' | 'refunded_credits'
>

export function planRefund(order: RefundableOrder, refund: Pick<RefundInput, 'amountCents' | 'originalAmountCents'>) {
  if (order.status !== 'paid') return null
  const paidCents = refund.originalAmountCents || order.paid_amount_cents || order.amount_cents
  const remainingCredits = order.credits - order.refunded_credits
  const remainingCents = Math.max(0, paidCents - order.refunded_amount_cents)
  const full = refund.amountCents === null || refund.amountCents >= remainingCents || paidCents <= 0
  // 全额时退款金额封顶到剩余实收，避免净收入被记成负数
  if (full) return { full, paidCents, credits: remainingCredits, amountCents: remainingCents }
  const credits = Math.min(remainingCredits, Math.round((order.credits * refund.amountCents!) / paidCents))
  return { full, paidCents, credits, amountCents: refund.amountCents! }
}

async function findOrder(db: D1Database, provider: PaymentProviderId, event: Exclude<PaymentEvent, { kind: 'ignored' | 'subscription' }>) {
  // 退款回调带了外部尝试单号（refundTicketMerchantExternalId）时，优先走 idx_refund_attempts_key 精确反查，
  // 未命中时兼容 0023 迁移前 attempt_key 为空或沿用未带前缀旧键的历史行
  if ((event.kind === 'refunded' || event.kind === 'refund_failed') && event.attemptKey) {
    const order =
      (await db
        .prepare(
          `SELECT o.* FROM refund_attempts a JOIN orders o ON o.id = a.order_id
           WHERE a.provider = ? AND a.attempt_key = ? LIMIT 1`,
        )
        .bind(provider, event.attemptKey)
        .first<OrderRow>()) ??
      (await db
        .prepare(
          `SELECT o.* FROM refund_attempts a JOIN orders o ON o.id = a.order_id
           WHERE a.provider = ? AND (a.id = ? OR (a.order_id || ':' || a.amount_cents || ':' || COALESCE(a.attempt_key, a.id)) = ?)
           LIMIT 1`,
        )
        .bind(provider, event.attemptKey, event.attemptKey)
        .first<OrderRow>())
    if (order) return order
  }
  // 订阅续费的退款事件里 orderId 仍是首单号（checkout 元数据跟着订阅走），先按支付号找到具体那一期的订单
  if ((event.kind === 'refunded' || event.kind === 'refund_failed' || event.kind === 'disputed' || event.kind === 'fraud_warning') && event.providerPaymentId) {
    const order = await db
      .prepare('SELECT * FROM orders WHERE provider = ? AND provider_payment_id = ?')
      .bind(provider, event.providerPaymentId)
      .first<OrderRow>()
    if (order) return order
  }
  if (event.orderId) {
    const order = await db
      .prepare('SELECT * FROM orders WHERE id = ? AND provider = ?')
      .bind(event.orderId, provider)
      .first<OrderRow>()
    if (order) return order
  }
  if ('providerPaymentId' in event && event.providerPaymentId) {
    const order = await db
      .prepare('SELECT * FROM orders WHERE provider = ? AND provider_payment_id = ?')
      .bind(provider, event.providerPaymentId)
      .first<OrderRow>()
    if (order) return order
  }
  if (event.kind === 'paid' && event.providerOrderId) {
    // 拆成两条等价分支并用 UNION ALL 合并：分别命中 (provider, provider_session_id) 与 (provider, provider_order_id) 部分索引，避免 OR 回退全扫描
    return db
      .prepare(
        `SELECT * FROM orders WHERE provider = ? AND provider_session_id = ?
         UNION ALL
         SELECT * FROM orders WHERE provider = ? AND provider_order_id = ? AND COALESCE(provider_session_id, '') != ?
         LIMIT 1`,
      )
      .bind(provider, event.providerOrderId, provider, event.providerOrderId, event.providerOrderId)
      .first<OrderRow>()
  }
  return null
}

function recordEventStatement(
  db: D1Database,
  provider: PaymentProviderId,
  event: Pick<PaymentEvent, 'eventId' | 'eventType'>,
  orderId: string | null,
  status: EventStatus,
  error: string | null,
  payload: string,
) {
  return db
    .prepare(
      `INSERT INTO payment_events (id, provider, event_id, event_type, order_id, status, error, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (provider, event_id) DO UPDATE SET status = excluded.status, error = excluded.error, order_id = excluded.order_id`,
    )
    .bind(createId('pev'), provider, event.eventId, event.eventType, orderId, status, error, payload.slice(0, 20000), nowIso())
}

async function recordEvent(
  db: D1Database,
  provider: PaymentProviderId,
  event: Pick<PaymentEvent, 'eventId' | 'eventType'>,
  orderId: string | null,
  status: EventStatus,
  error: string | null,
  payload: string,
) {
  await recordEventStatement(db, provider, event, orderId, status, error, payload).run()
}
