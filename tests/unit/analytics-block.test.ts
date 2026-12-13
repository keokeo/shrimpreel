import { expect, test } from 'vitest'
import { isBlockedAnalyticsUrl } from '../smoke/analytics-block'

test.each(['pvuv.ai', 'google-analytics.com', 'googletagmanager.com', 'clarity.ms', 'cloudflareinsights.com'])(
  '巡检拦截统计域名 %s 及其子域名',
  (domain) => {
    expect(isBlockedAnalyticsUrl(`https://${domain}/`)).toBe(true)
    expect(isBlockedAnalyticsUrl(`http://api.eu.${domain.toUpperCase()}:8080/collect`)).toBe(true)
  },
)

test.each([
  'https://example.com/api/t/visit',
  'https://notpvuv.ai/',
  'https://pvuv.ai.example.com/',
  'https://example.com/?next=https://www.pvuv.ai/',
  'ftp://pvuv.ai/',
  'data:text/plain,pvuv.ai',
  'about:blank',
  'invalid URL',
])('巡检不拦截 %s', (url) => {
  expect(isBlockedAnalyticsUrl(url)).toBe(false)
})
