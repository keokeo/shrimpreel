const analyticsDomains = ['pvuv.ai', 'google-analytics.com', 'googletagmanager.com', 'clarity.ms', 'cloudflareinsights.com']

export function isBlockedAnalyticsUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false
    const host = url.hostname.toLowerCase()
    return analyticsDomains.some((domain) => host === domain || host.endsWith('.' + domain))
  } catch {
    return false
  }
}
