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

// 各语言首页单独用 __root.html：文章 slug 只允许小写字母、数字和连字符（seo-check 校验），永远不会叫 __root，
// 所以 /index 这样的合法页面不会和首页落到同一个文件上互相覆盖。
// / → /__prerender/__root.html，/zh → /__prerender/zh/__root.html，/pricing → /__prerender/pricing.html，/index → /__prerender/index.html
const HOME_ASSETS = new Map(LOCALES.map((locale) => [localePath(locale, '/'), `${localePath(locale, '/').replace(/\/$/, '')}/__root`]))
export function prerenderAssetPath(pathname: string) {
  return `${PRERENDER_PREFIX}${(HOME_ASSETS.get(pathname) ?? pathname).replace(/^\//, '')}.html`
}

const NONCE_META = /<meta property="csp-nonce" content="([^"]+)"/
const HTML_CONSENT = /^(<!DOCTYPE html>\s*<html\b[^>]*?\sdata-consent-default=")(?:granted|denied)(")/i

// 构建时：把一次 SSR 输出变成模板。nonce 是 16 字节随机数的 base64，整页替换不会误伤其他内容
// 占位符只出现在受控的属性位上：<tag ... nonce="…">、<meta property="csp-nonce" content="…">、<html ... data-consent-default="…">。
// 正文文本里的引号会被 React 转义成 &quot;，所以正文就算出现同样的字面文本也不会匹配这些属性形式，填充时不会误改正文。
const NONCE_ATTR = (value: string) => ` nonce="${value}"`
const NONCE_META_ATTR = (value: string) => `<meta property="csp-nonce" content="${value}"`
const HTML_CONSENT_PLACEHOLDER = /^(<!DOCTYPE html>\s*<html\b[^>]*?\sdata-consent-default=")__SR_CONSENT_DEFAULT__(")/i
// createNonce 输出 base64；不是这个字符集的值不能写进属性（防止属性逃逸）
const NONCE_VALUE = /^[A-Za-z0-9+/=_-]{1,128}$/

// 构建时：把一次 SSR 输出变成模板。只替换属性位上的 nonce，替换后正文里不能再残留 nonce
export function toTemplate(html: string) {
  const nonce = html.match(NONCE_META)?.[1]
  if (!nonce) throw new Error('prerender: SSR 输出里没有 csp-nonce')
  if (html.includes(NONCE_ATTR(NONCE_PLACEHOLDER)) || HTML_CONSENT_PLACEHOLDER.test(html)) {
    throw new Error('prerender: SSR 输出的属性位里已经有占位符，模板无法区分')
  }
  let template = html.split(NONCE_ATTR(nonce)).join(NONCE_ATTR(NONCE_PLACEHOLDER)).split(NONCE_META_ATTR(nonce)).join(NONCE_META_ATTR(NONCE_PLACEHOLDER))
  // 只看 <html> 开始标签本身：站点没配 GA4/Clarity 时没有这个属性，正文里出现同名文本也不算
  if (/^<!DOCTYPE html>\s*<html\b[^>]*\sdata-consent-default="/i.test(html)) {
    if (!HTML_CONSENT.test(template)) throw new Error('prerender: <html> 上的 data-consent-default 位置不符合预期')
    template = template.replace(HTML_CONSENT, `$1${CONSENT_PLACEHOLDER}$2`)
  }
  // nonce 出现在属性以外的位置（例如序列化进脚本数据）时模板填不全，宁可构建失败
  if (template.includes(nonce)) throw new Error('prerender: nonce 出现在属性以外的位置，未替换干净')
  return template
}

// 请求时：只在属性位上填入本次的 nonce 和同意默认值，正文里的同名字面文本保持原样
export function fillTemplate(template: string, nonce: string, consentDefault: Consent) {
  return fillCompiledTemplate(compileTemplate(template), nonce, consentDefault)
}

// 编译后的模板：按 nonce 属性位切开的片段，填充时 parts.join(nonce) 一次拼完。
// 原实现每次请求对 74 KB 的首页 HTML 做两轮 split/join（实测约 66 µs）；编译结果按资源路径缓存在 isolate 内存里，
// 填充约 22 µs，且省掉每次请求的 ASSETS.fetch 与文本解码（servePrerendered）。
// 两种属性形式都以 `${NONCE_PLACEHOLDER}"` 结尾，切点就是占位符本身；正文里的字面量占位符不在属性形式里，不会被切开。
// nonce 字符集不含 `>`、同意默认值是枚举，所以先填 nonce 还是先填同意默认值结果相同（与原实现逐字节一致，见 prerender-compiled.test.ts）
export interface CompiledTemplate {
  readonly parts: readonly string[]
}

const NONCE_SLOT = new RegExp(`${escapeRegExp(NONCE_ATTR(NONCE_PLACEHOLDER))}|${escapeRegExp(NONCE_META_ATTR(NONCE_PLACEHOLDER))}`, 'g')

export function compileTemplate(template: string): CompiledTemplate {
  const parts: string[] = []
  let last = 0
  for (const match of template.matchAll(NONCE_SLOT)) {
    const at = match.index + match[0].length - NONCE_PLACEHOLDER.length - 1
    parts.push(template.slice(last, at))
    last = at + NONCE_PLACEHOLDER.length
  }
  parts.push(template.slice(last))
  return { parts }
}

export function fillCompiledTemplate(compiled: CompiledTemplate, nonce: string, consentDefault: Consent) {
  if (!NONCE_VALUE.test(nonce)) throw new Error('prerender: nonce 格式不合法')
  if (consentDefault !== 'granted' && consentDefault !== 'denied') throw new Error('prerender: 同意默认值不合法')
  return compiled.parts.join(nonce).replace(HTML_CONSENT_PLACEHOLDER, `$1${consentDefault}$2`)
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// 模板是否启用了 <html> 上的同意默认值占位符（精确属性位匹配，正文里的字面量占位符不算）
export function hasConsentPlaceholder(template: string) {
  return HTML_CONSENT_PLACEHOLDER.test(template)
}

// 渲染后的 HTML 的 <html> 开始标签上是否带有指定的同意默认值
export function hasHtmlConsentDefault(html: string, value: Consent) {
  return new RegExp(`^<!DOCTYPE html>\\s*<html\\b[^>]*?\\sdata-consent-default="${value}"`, 'i').test(html)
}

// 渲染后的 HTML 在属性位上是否还残留未填充的模板占位符（正文里的字面量占位符是合法内容）
export function hasUnfilledPlaceholders(html: string) {
  return (
    html.includes(NONCE_ATTR(NONCE_PLACEHOLDER)) ||
    html.includes(NONCE_META_ATTR(NONCE_PLACEHOLDER)) ||
    HTML_CONSENT_PLACEHOLDER.test(html)
  )
}

// 模板是否可用：至少有 csp-nonce meta 的占位符（构建时写入）
export function isTemplate(template: string) {
  return template.includes(NONCE_META_ATTR(NONCE_PLACEHOLDER))
}

// 编译好的模板按 ASSETS 绑定 × 资源路径缓存在 isolate 内：一个 isolate 只服务一个部署版本，ASSETS 内容在版本内不变。
// 只缓存成功的结果；资源不存在或读取失败时每次重试（与原行为一致，不会因一次瞬时失败把整个 isolate 降级成 SSR）
const compiledCache = new WeakMap<Fetcher, Map<string, CompiledTemplate>>()

async function loadCompiledTemplate(assets: Fetcher, assetPath: string, origin: string): Promise<CompiledTemplate | null> {
  let byPath = compiledCache.get(assets)
  if (!byPath) compiledCache.set(assets, (byPath = new Map()))
  const cached = byPath.get(assetPath)
  if (cached) return cached
  let asset: Response
  try {
    asset = await assets.fetch(new URL(assetPath, origin))
  } catch {
    return null
  }
  if (!asset.ok) {
    await asset.body?.cancel()
    return null
  }
  const template = await asset.text()
  if (!isTemplate(template)) return null
  const compiled = compileTemplate(template)
  byPath.set(assetPath, compiled)
  return compiled
}

export async function servePrerendered(request: Request, env: Env, url: URL, nonce: string, consentDefault: Consent): Promise<Response | null> {
  if ((request.method !== 'GET' && request.method !== 'HEAD') || url.search || !isPrerenderPath(url.pathname)) return null
  const assets = (env as { ASSETS?: Fetcher }).ASSETS
  if (!assets) return null
  const compiled = await loadCompiledTemplate(assets, prerenderAssetPath(url.pathname), url.origin)
  if (!compiled) return null
  const headers = new Headers({ 'Content-Type': 'text/html; charset=utf-8', [PRERENDER_HEADER]: '1' })
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
  return new Response(fillCompiledTemplate(compiled, nonce, consentDefault), { status: 200, headers })
}
