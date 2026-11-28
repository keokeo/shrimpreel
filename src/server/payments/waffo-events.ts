// Waffo webhook 需要订阅的事件（scripts/waffo-setup.mjs 注册、tests/unit/waffo-events.test.ts 与 normalizeWaffoEvent 核对）。
// 不带 import：setup 脚本用 Node 直接加载本文件。https://docs.waffo.ai/api-reference/webhooks
export const WAFFO_ORDER_EVENTS = ['order.completed', 'refund.succeeded', 'refund.failed'] as const

// 订阅生命周期与续费扣款。始终注册，与 site.subscriptionsEnabled（是否还在卖新订阅）无关：
// 暂停售卖后已有订阅仍会续费，漏掉 subscription.payment_succeeded 会让续费扣了款却不发积分，漏掉状态事件会让到期、逾期不同步
export const WAFFO_SUBSCRIPTION_EVENTS = [
  'subscription.activated',
  'subscription.payment_succeeded',
  'subscription.renewed',
  'subscription.recovered',
  'subscription.canceling',
  'subscription.uncanceled',
  'subscription.canceled',
  'subscription.past_due',
] as const

export const WAFFO_WEBHOOK_EVENTS: readonly string[] = [...WAFFO_ORDER_EVENTS, ...WAFFO_SUBSCRIPTION_EVENTS]
