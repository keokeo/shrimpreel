import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { site } from '#/config/site'
import { en } from '#/content/en'
import { zh } from '#/content/zh'
import { alertBucket, evaluateHealth, notifyAlertChat, type Alert, type HealthStats } from '#/server/alerts'
import { alertChatText, renderEmail } from '#/server/email-templates'
import { kvShim } from './d1-sqlite'

function stats(overrides: Partial<HealthStats> = {}): HealthStats {
  return {
    generations: { finished: 40, failed: 1, topErrors: 'provider_error ×1' },
    deadLetters: 0,
    providerAccount: { count: 0, detail: null },
    backlog: 0,
    webhookFailures: { count: 0, latest: null },
    paymentReview: { count: 0, latest: null },
    refundReview: { count: 0, latest: null },
    emailFailures: 2,
    providerBalance: null,
    ...overrides,
  }
}

const kinds = (s: HealthStats) => evaluateHealth(s).map((a) => a.kind)

describe('evaluateHealth', () => {
  it('零星失败、少量邮件失败不告警', () => {
    expect(evaluateHealth(stats())).toEqual([])
  })

  it('生成失败：至少 3 个且占比 ≥ 30% 才告警', () => {
    for (const [failed, finished, expected] of [
      [2, 2, false],
      [3, 10, true],
      [3, 11, false],
      [0, 0, false],
    ] as const) {
      expect(kinds(stats({ generations: { finished, failed, topErrors: null } })).includes('generation_failures'), `${failed}/${finished}`).toBe(
        expected,
      )
    }
    const [alert] = evaluateHealth(stats({ generations: { finished: 4, failed: 4, topErrors: 'mock_failure ×4' } }))
    expect(alert).toEqual({ kind: 'generation_failures', count: 4, total: 4, windowMinutes: 60, detail: 'mock_failure ×4' })
  })

  it('死信、积压、支付回调失败出现 1 个就告警；邮件失败 3 封才告警', () => {
    expect(
      kinds(stats({ deadLetters: 1, backlog: 1, webhookFailures: { count: 1, latest: 'waffo order.paid: boom' }, emailFailures: 3 })),
    ).toEqual(['dead_letter', 'job_backlog', 'payment_webhook', 'email_failures'])
    const review = evaluateHealth(stats({ paymentReview: { count: 1, latest: 'dodo payment.succeeded mismatch ord_1: paid 1 < price 990 USD' } }))[0]
    expect(review).toMatchObject({ kind: 'payment_review', count: 1, windowMinutes: 1440 })
    // 服务商余额不足：1 个就告警，不等失败率（40 个里只失败 1 个也报）
    const account = evaluateHealth(stats({ providerAccount: { count: 1, detail: 'YIR_INSUFFICIENT_BALANCE ×1' } }))
    expect(account).toEqual([{ kind: 'provider_account', count: 1, total: null, windowMinutes: 60, detail: 'YIR_INSUFFICIENT_BALANCE ×1' }])
    const webhook = evaluateHealth(stats({ webhookFailures: { count: 2, latest: 'dodo payment.succeeded: boom' } }))[0]
    expect(webhook).toMatchObject({ kind: 'payment_webhook', count: 2, detail: 'dodo payment.succeeded: boom' })
  })
})

describe('alertBucket', () => {
  it('6 小时一个桶（UTC）：桶内不变，跨桶变化', () => {
    expect(alertBucket(Date.parse('2026-10-20T06:00:00Z'))).toBe('2026-10-20T06')
    expect(alertBucket(Date.parse('2026-10-20T11:59:59Z'))).toBe('2026-10-20T06')
    expect(alertBucket(Date.parse('2026-10-20T12:00:00Z'))).toBe('2026-10-20T12')
    expect(alertBucket(Date.parse('2026-10-20T23:59:59Z'))).toBe('2026-10-20T18')
  })
})

describe('admin_alert 邮件', () => {
  it('固定中文，带详情和对应的后台页面', () => {
    const ctx = { siteUrl: 'https://example.test/', locale: 'en' }
    const failures = renderEmail(
      'admin_alert',
      { kind: 'generation_failures', count: 3, total: 10, windowMinutes: 60, detail: 'mock_failure ×3' },
      ctx,
    )
    expect(failures.subject).toBe(`[${site.brandName}] 告警：生成失败率 30%`)
    expect(failures.text).toContain('详情：mock_failure ×3')
    expect(failures.text).toContain('https://example.test/admin/generations')

    const webhook = renderEmail('admin_alert', { kind: 'payment_webhook', count: 1, total: null, windowMinutes: 1440, detail: null }, ctx)
    expect(webhook.text).toContain('https://example.test/admin/events')
    expect(webhook.text).not.toContain('详情')
  })

  it('P2-3: 退款待人工对账告警与付款未入账告警文案明确区分，引导先去 Waffo 后台核查原始退款工单状态后再决定是否重试（en/zh 一致）', () => {
    const ctx = { siteUrl: 'https://example.test/', locale: 'en' }
    const refundAlert: Alert = {
      kind: 'refund_review',
      count: 1,
      total: null,
      windowMinutes: 1440,
      detail: 'waffo refund.failed review: unmatched refund_failed; refundId=REF_1',
    }
    const refundMail = renderEmail('admin_alert', refundAlert, ctx)
    expect(refundMail.subject).toBe(`[${site.brandName}] 告警：1 笔退款待人工对账`)
    expect(refundMail.text).toContain('退款待人工对账')
    expect(refundMail.text).not.toContain('付款成功回调没有入账')
    expect(refundMail.text).toContain('Waffo')
    expect(refundMail.text).toContain('核查原始退款工单状态后再决定是否重试')
    expect(refundMail.text).toContain('仅记账')
    expect(refundMail.text).toContain('https://example.test/admin/events')

    const chat = alertChatText(refundAlert)
    expect(chat).toContain('1 笔退款待人工对账')
    expect(chat).not.toContain('付款成功回调没有入账')
    expect(chat).toContain('核查原始退款工单状态后再决定是否重试')

    const payReviewMail = renderEmail(
      'admin_alert',
      { kind: 'payment_review', count: 2, total: null, windowMinutes: 1440, detail: 'dodo payment.succeeded orphan' },
      ctx,
    )
    expect(payReviewMail.subject).toBe(`[${site.brandName}] 告警：2 笔付款待人工核对`)
    expect(payReviewMail.text).toContain('付款成功回调没有入账')

    // 仅存在退款 review 时只产出 refund_review，不产出 payment_review
    expect(kinds(stats({ refundReview: { count: 1, latest: 'waffo refund.failed review' } }))).toEqual(['refund_review'])

    // 管理后台事件页说明明确区分付款异常与退款待人工对账，引导先查 Waffo 原始退款工单状态
    const eventsPage = readFileSync('src/routes/admin/events.tsx', 'utf8')
    expect(eventsPage).toContain('待人工对账')
    expect(eventsPage).toContain('核查原始退款工单状态后再决定是否重试')

    // en / zh 错误提示同步保持一致
    expect(en(site).errors.refund_reconciliation_required).toMatch(/refund ticket status.*Waffo.*retry/i)
    expect(zh(site).errors.refund_reconciliation_required).toContain('Waffo')
    expect(zh(site).errors.refund_reconciliation_required).toContain('核查原始退款工单状态后再决定是否重试')
  })
})

function low(): Alert {
  return { kind: 'provider_balance', count: 1, total: null, windowMinutes: 60, detail: 'yir 余额 3.00 USD' }
}

describe('provider_balance', () => {
  it('余额低于 10 美元告警，等于或高于、没查到（null）不告警', () => {
    const alerts = evaluateHealth(stats({ providerBalance: { provider: 'yir', amount: 9.5, currency: 'USD' } }))
    expect(alerts).toEqual([{ kind: 'provider_balance', count: 1, total: null, windowMinutes: 60, detail: 'yir 余额 9.50 USD' }])
    expect(kinds(stats({ providerBalance: { provider: 'yir', amount: 10, currency: 'USD' } }))).toEqual([])
    expect(kinds(stats({ providerBalance: null }))).toEqual([])
  })

  it('告警邮件带余额详情和后台页面', () => {
    const mail = renderEmail('admin_alert', low(), { siteUrl: 'https://example.test/', locale: 'en' })
    expect(mail.text).toContain('详情：yir 余额 3.00 USD')
    expect(mail.text).toContain('https://example.test/admin/generations')
  })
})

describe('notifyAlertChat', () => {
  const webhook = 'https://open.feishu.cn/open-apis/bot/v2/hook/SECRET-TOKEN'
  const setup = (reply: () => Response = () => new Response('{"code":0}')) => {
    const fetcher = vi.fn(async (..._args: unknown[]) => reply())
    vi.stubGlobal('fetch', fetcher)
    return fetcher
  }
  const envOf = (url?: string) => ({ PAYMENT_NOTIFY_WEBHOOK_URL: url, KV: kvShim() }) as unknown as Env

  afterEach(() => vi.unstubAllGlobals())

  it('同一 kind 同一桶只发一次，换桶或换 kind 再发；文本带品牌前缀和告警内容', async () => {
    const fetcher = setup()
    const env = envOf(webhook)
    await notifyAlertChat(env, low(), '2026-10-20T06')
    await notifyAlertChat(env, low(), '2026-10-20T06')
    expect(fetcher).toHaveBeenCalledTimes(1)
    const body = JSON.parse(String((fetcher.mock.calls[0]![1] as RequestInit).body)) as { content: { text: string } }
    expect(body.content.text).toContain(`【${site.brandName}】`)
    expect(body.content.text).toContain('yir 余额 3.00 USD')
    await notifyAlertChat(env, low(), '2026-10-20T12')
    await notifyAlertChat(env, { ...low(), kind: 'dead_letter' }, '2026-10-20T12')
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it('没配 webhook 不发也不写 KV', async () => {
    const fetcher = setup()
    const env = envOf(undefined)
    await notifyAlertChat(env, low(), '2026-10-20T06')
    expect(fetcher).not.toHaveBeenCalled()
    expect((env.KV as unknown as ReturnType<typeof kvShim>).store.size).toBe(0)
  })

  it('发送失败只记日志（不带地址），不抛出', async () => {
    setup(() => new Response('', { status: 500 }))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(notifyAlertChat(envOf(webhook), low(), '2026-10-20T06')).resolves.toBeUndefined()
    expect(log).toHaveBeenCalled()
    expect(JSON.stringify(log.mock.calls)).not.toContain('SECRET-TOKEN')
    log.mockRestore()
  })
})
