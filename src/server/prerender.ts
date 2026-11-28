// 营销页预渲染：构建后用同一份 Worker 把这些页面渲染一遍（scripts/build-release.mjs），HTML 存成静态资源
// dist/client/__prerender/*.html。请求进来时 Worker 直接取这份 HTML、填上本次请求的 CSP nonce 和地区同意默认值，
// 不再跑 React SSR（实测 SSR 单次 8–120 ms CPU，免费版上限 10 ms；读静态 HTML 约 1 ms）。
//
// 为什么不让静态资源层直接出 HTML：那样请求不进 Worker，www→根域 301、去尾斜杠 301、正式域以外一律 noindex、
// 安全响应头、每次请求的 nonce 和按国家的同意默认值都会丢。这里仍由 Worker 返回，只是把渲染换成读文件，
// 输出与 SSR 逐字节一致（nonce 和同意默认值除外）。
//
// 只有不带查询参数的 GET/HEAD 走预渲染：页面会把查询串带进语言切换链接和路由状态，带参数的请求照旧 SSR。
// 预渲染文件不存在（本地 vite dev、默认 npm run build、构建时没跑预渲染）时同样回到 SSR，行为与之前一致。
// 发布构建：npm run build:release（scripts/build-release.mjs），wrangler.jsonc 的 assets.run_worker_first 要包含 /__prerender/*。
// 只用相对路径带扩展名的 import：scripts/build-release.mjs 用 Node 直接加载本文件
import { ARTICLES, LOCALES, localePath } from '../config/site.ts'
import type { Consent } from '../lib/consent.ts'

export const PRERENDER_PREFIX = '/__prerender/'
export const NONCE_PLACEHOLDER = '__SR_CSP_NONCE__'
export const CONSENT_PLACEHOLDER = '__SR_CONSENT_DEFAULT__'
export const PRERENDER_HEADER = 'X-Prerendered'

// 首页、定价、指南及文章、三份条款，各语言一份。/contact、/report、/verify 带表单或动态状态，保留运行时 SSR。
// 站点新增纯营销页时加进这里（tests/unit/prerender.test.ts 核对它们都是 sitemap 里的公开页）
const MARKETING_PATHS = ['/', '/pricing', '/guides', ...ARTICLES.map((article) => `/${article.slug}`), '/terms-of-service', '/privacy-policy', '/refund-policy']

export const PRERENDER_PATHS: readonly string[] = [...new Set(MARKETING_PATHS.flatMap((path) => LOCALES.map((locale) => localePath(locale, path))))]
const PRERENDER_SET = new Set(PRERENDER_PATHS)

export function isPrerenderPath(pathname: string) {
  return PRERENDER_SET.has(pathname)
}

// /pricing → /__prerender/pricing.html，/ → /__prerender/index.html，/zh → /__prerender/zh.html
export function prerenderAssetPath(pathname: string) {
  return `${PRERENDER_PREFIX}${pathname === '/' ? 'index' : pathname.slice(1)}.html`
}

const NONCE_META = /<meta property="csp-nonce" content="([^"]+)"/
const HTML_CONSENT = /^(<!DOCTYPE html>\s*<html\b[^>]*?\sdata-consent-default=")(?:granted|denied)(")/i

// 构建时：把一次 SSR 输出变成模板。nonce 是 16 字节随机数的 base64，整页替换不会误伤其他内容
export function toTemplate(html: string) {
  const nonce = html.match(NONCE_META)?.[1]
  if (!nonce) throw new Error('prerender: SSR 输出里没有 csp-nonce')
  let template = html.split(nonce).join(NONCE_PLACEHOLDER)
  // 只看 <html> 开始标签本身：站点没配 GA4/Clarity 时没有这个属性，正文里出现同名文本也不算
  if (/^<!DOCTYPE html>\s*<html\b[^>]*\sdata-consent-default="/i.test(html)) {
    if (!HTML_CONSENT.test(template)) throw new Error('prerender: <html> 上的 data-consent-default 位置不符合预期')
    template = template.replace(HTML_CONSENT, `$1${CONSENT_PLACEHOLDER}$2`)
  }
  if (template.includes(nonce)) throw new Error('prerender: nonce 未替换干净')
  return template
}

// 请求时：填入本次的 nonce 和同意默认值
export function fillTemplate(template: string, nonce: string, consentDefault: Consent) {
  return template.split(NONCE_PLACEHOLDER).join(nonce).replace(CONSENT_PLACEHOLDER, consentDefault)
}

export async function servePrerendered(request: Request, env: Env, url: URL, nonce: string, consentDefault: Consent): Promise<Response | null> {
  if ((request.method !== 'GET' && request.method !== 'HEAD') || url.search || !isPrerenderPath(url.pathname)) return null
  const assets = (env as { ASSETS?: Fetcher }).ASSETS
  if (!assets) return null
  let asset: Response
  try {
    asset = await assets.fetch(new URL(prerenderAssetPath(url.pathname), url.origin))
  } catch {
    return null
  }
  if (!asset.ok) {
    await asset.body?.cancel()
    return null
  }
  const template = await asset.text()
  if (!template.includes(NONCE_PLACEHOLDER)) return null
  const headers = new Headers({ 'Content-Type': 'text/html; charset=utf-8', [PRERENDER_HEADER]: '1' })
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
  return new Response(fillTemplate(template, nonce, consentDefault), { status: 200, headers })
}
