#!/usr/bin/env node
// SEO 自检：抓取正在运行的站点（默认本地 dev），检查 SSR 输出的基础 SEO 是否齐全。
// 用法：
//   npm run seo:check                                   # 检查 http://127.0.0.1:3000
//   npm run seo:check -- --base https://your-domain.com --production   # 上线后检查正式站
// 页面列表取自 /sitemap.xml，规则取自 src/config/site.ts。有 error 时退出码为 1。
// JSON-LD 逐节点检查：inLanguage 只允许出现在 CreativeWork 类节点；定价页必须是 WebPage → Service → OfferCatalog → Offer，
// 不得出现 Product / availability / eligibleQuantity 等实体零售字段；FAQPage 的问答必须都能在 SSR 可见正文里找到。
// 报告写入 .tmp/seo-check/report.md 与 report.json（--out 可改目录）。
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ARTICLES, DEFAULT_LOCALE, LOCALE_META, LOCALES, site } from '../src/config/site.ts'
import { canonicalSiteOrigin, normalizeHostname } from '../src/server/config-health.ts'

const REQUIRED_JSONLD = {
  home: ['Organization', 'WebSite', 'SoftwareApplication', 'FAQPage'],
  pricing: ['WebPage', 'BreadcrumbList'],
  article: ['Article', 'BreadcrumbList'],
  guides: ['BreadcrumbList'],
}
// Schema.org 里能带 inLanguage 的是 CreativeWork 及其子类（WebSite、WebPage、Article…）；Service、Offer、Organization 等不能带
const IN_LANGUAGE_ALLOWED_TYPES = new Set(['CreativeWork', 'WebSite', 'WebPage', 'AboutPage', 'CollectionPage', 'Article', 'BlogPosting', 'SoftwareApplication', 'WebApplication', 'VideoObject', 'ImageObject', 'FAQPage', 'Question', 'Answer'])
// 积分包是数字服务：定价页不用实体零售语义（Product、库存、发货、退货政策），Offer 也不写 eligibleQuantity
const PRICING_FORBIDDEN_TYPES = new Set(['Product', 'SoftwareApplication'])
const PRICING_FORBIDDEN_KEYS = new Set(['availability', 'eligibleQuantity', 'aggregateRating', 'review', 'shippingDetails', 'hasMerchantReturnPolicy'])
// Google 结果页标题约 600px、描述约 920px；按"半角=1、全角=2"估算宽度
const TITLE_MAX = 60
const TITLE_MIN = 15
const DESC_MAX = 160
const DESC_MIN = 70

function displayWidth(text) {
  let width = 0
  for (const ch of text) width += /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(ch) ? 2 : 1
  return width
}

function decode(text) {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
}

function attr(tag, name) {
  const match = tag.match(new RegExp(`\\s${name}="([^"]*)"`, 'i'))
  return match ? decode(match[1]) : null
}

function metaContent(html, key, value) {
  for (const [tag] of html.matchAll(/<meta\s[^>]*>/gi)) {
    if (attr(tag, key) === value) return attr(tag, 'content')
  }
  return null
}

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])
const NON_VISIBLE_TAGS = new Set(['head', 'script', 'style', 'template', 'noscript'])
const RESPONSIVE_SHOW_CLASS = /^(?:sm|md|lg|xl|2xl):(?:block|inline|inline-block|flex|inline-flex|grid|inline-grid|table|contents|list-item)$/
const RESPONSIVE_VISIBLE_CLASS = /^(?:sm|md|lg|xl|2xl):visible$/

// 词法扫描开始标签属性，严格区分属性名与双引号/单引号/无引号属性值，
// 避免 title="Are there any hidden fees?" 等属性值里的单词被误判为 HTML 布尔属性 hidden
function parseTagAttributes(attrs) {
  const map = new Map()
  if (!attrs) return map
  const len = attrs.length
  let i = 0
  while (i < len) {
    while (i < len && /[\s/]/.test(attrs[i])) i += 1
    if (i >= len) break
    const nameStart = i
    while (i < len && !/[\s=/>"']/.test(attrs[i])) i += 1
    const name = attrs.slice(nameStart, i).toLowerCase()
    if (!name) {
      i += 1
      continue
    }
    while (i < len && /\s/.test(attrs[i])) i += 1
    let value = ''
    if (i < len && attrs[i] === '=') {
      i += 1
      while (i < len && /\s/.test(attrs[i])) i += 1
      if (i < len && (attrs[i] === '"' || attrs[i] === "'")) {
        const quote = attrs[i]
        i += 1
        const valStart = i
        while (i < len && attrs[i] !== quote) i += 1
        value = decode(attrs.slice(valStart, i))
        if (i < len && attrs[i] === quote) i += 1
      } else {
        const valStart = i
        while (i < len && !/[\s>]/.test(attrs[i])) i += 1
        value = decode(attrs.slice(valStart, i))
      }
    }
    if (!map.has(name)) map.set(name, value)
  }
  return map
}

function isHiddenElement(tag, attrs) {
  if (NON_VISIBLE_TAGS.has(tag)) return true
  if (!attrs) return false
  const parsed = parseTagAttributes(attrs)
  // HTML hidden 属性（仅按真实属性名判定，不误伤属性值里的 "hidden" 单词）
  if (parsed.has('hidden')) return true
  // aria-hidden="true" 或裸写 aria-hidden（不误伤 aria-hidden="false"）
  if (parsed.has('aria-hidden')) {
    const ariaVal = parsed.get('aria-hidden').trim().toLowerCase()
    if (ariaVal === '' || ariaVal === 'true') return true
  }
  // 内联样式：display: none 或 visibility: hidden / collapse
  const style = parsed.get('style')
  if (style && /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\b/i.test(style)) return true
  // 无条件隐藏的 CSS 类（sr-only、d-none，或没有响应式显示类覆盖的 hidden / invisible）
  const className = parsed.get('class')
  if (className) {
    const tokens = className.trim().split(/\s+/).filter(Boolean)
    if (tokens.includes('sr-only') || tokens.includes('d-none')) return true
    if (tokens.includes('hidden') && !tokens.some((token) => RESPONSIVE_SHOW_CLASS.test(token))) return true
    if (tokens.includes('invisible') && !tokens.some((token) => RESPONSIVE_VISIBLE_CLASS.test(token))) return true
  }
  return false
}

// 提取 SSR 可见正文：剥离注释、脚本、样式、head/template/noscript，并用栈排除所有隐藏节点及其子树
export function visibleText(html) {
  const cleaned = String(html ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
  const tagPattern = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)(?:(\s(?:"[^"]*"|'[^']*'|[^>"'])*)|(\/))?>/g
  const stack = []
  let hiddenDepth = 0
  let cursor = 0
  const parts = []
  for (const match of cleaned.matchAll(tagPattern)) {
    const index = match.index ?? 0
    if (hiddenDepth === 0 && index > cursor) parts.push(cleaned.slice(cursor, index))
    cursor = index + match[0].length
    const closing = match[1] === '/'
    const tag = match[2].toLowerCase()
    const rawAttrs = match[3] ?? ''
    const selfClosing = match[4] === '/' || /\/\s*$/.test(rawAttrs) || VOID_TAGS.has(tag)
    const attrs = selfClosing ? rawAttrs.replace(/\/\s*$/, '') : rawAttrs
    if (closing) {
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].tag === tag) {
          for (let j = stack.length - 1; j >= i; j -= 1) {
            if (stack[j].hidden) hiddenDepth -= 1
          }
          stack.length = i
          break
        }
      }
      continue
    }
    if (!selfClosing) {
      const hidden = isHiddenElement(tag, attrs)
      stack.push({ tag, hidden })
      if (hidden) hiddenDepth += 1
    }
  }
  if (hiddenDepth === 0 && cursor < cleaned.length) parts.push(cleaned.slice(cursor))
  return decode(parts.join(' ')).replace(/\s+/g, ' ').trim()
}

function innerText(fragment) {
  return decode(fragment.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim()
}

// "https://schema.org/Offer"、"schema:Offer" 这类完全限定写法归一成 "Offer"
function normalizeSchemaTerm(value) {
  return typeof value === 'string' ? value.trim().replace(/^https?:\/\/schema\.org\//i, '').replace(/^schema:/i, '') : ''
}

function schemaTypesOf(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return []
  const raw = node['@type']
  return (Array.isArray(raw) ? raw : [raw]).map(normalizeSchemaTerm).filter(Boolean)
}

// 同时展开外层 @type 与 @graph，外层节点同时带 @type 和 @graph 时也不漏检
function topLevelNodes(data) {
  if (!data || typeof data !== 'object') return []
  if (Array.isArray(data)) return data.flatMap(topLevelNodes)
  const nodes = []
  if ('@type' in data) nodes.push(data)
  if (Array.isArray(data['@graph'])) nodes.push(...data['@graph'].flatMap(topLevelNodes))
  return nodes
}

function localeOfPath(path) {
  for (const locale of LOCALES) {
    if (locale !== DEFAULT_LOCALE && (path === `/${locale}` || path.startsWith(`/${locale}/`))) return locale
  }
  return DEFAULT_LOCALE
}

function normalizeText(text) {
  return decode(String(text ?? '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

function checkJsonLdNode(node, ctx, report) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) checkJsonLdNode(item, ctx, report)
    return
  }
  const types = schemaTypesOf(node)
  if (ctx.kind === 'pricing') {
    for (const type of types) if (PRICING_FORBIDDEN_TYPES.has(type)) report('error', '定价页不应输出 Product 或 SoftwareApplication JSON-LD', type)
  }
  // 属性键也归一化，https://schema.org/availability 这类完全限定键同样拦截
  for (const [rawKey, value] of Object.entries(node)) {
    const key = normalizeSchemaTerm(rawKey)
    if (key === 'inLanguage') {
      if (!types.some((type) => IN_LANGUAGE_ALLOWED_TYPES.has(type))) report('error', 'JSON-LD 节点不允许携带 inLanguage', `${types.join(',') || '(无 @type)'} (${rawKey})`)
      if (ctx.kind === 'pricing' && !types.includes('WebPage')) report('error', '定价页只允许 WebPage 节点携带 inLanguage', `${types.join(',')} (${rawKey})`)
      if (value !== ctx.expectedLang) report('error', 'JSON-LD inLanguage 与页面语言不符', `${String(value)} ≠ ${ctx.expectedLang}`)
    }
    if (ctx.kind === 'pricing' && PRICING_FORBIDDEN_KEYS.has(key)) report('error', `定价页 JSON-LD 不允许包含 ${key}`, `${types.join(',')} (${rawKey})`)
    // 指向本站的地址（url、@id、item、mainEntityOfPage）必须是正式域名：漏写 SITE_URL 或用了预发地址时会把实体指到别处
    if (['url', '@id', 'item', 'mainEntityOfPage'].includes(key) && typeof value === 'string' && /^https?:\/\//i.test(value)) {
      const host = (() => {
        try {
          return normalizeHostname(new URL(value).hostname)
        } catch {
          return ''
        }
      })()
      const siteHost = normalizeHostname(site.domain)
      if (/(^|\.)localhost$|^127\.|\.workers\.dev$/i.test(host) || ((host === siteHost || host === `www.${siteHost}`) && !value.startsWith(`${ctx.origin}/`) && value !== ctx.origin)) {
        report('error', 'JSON-LD 的站内地址不在正式 origin 下', `${rawKey}: ${value}`)
      }
    }
    checkJsonLdNode(value, ctx, report)
  }
}

// 定价页结构：恰好一个 WebPage（@id/url 与 canonical 一致、name/description 与 <title>/meta 一致），
// mainEntity 是 Service（provider 指向站点 Organization），hasOfferCatalog 的 Offer 与 site.packages 逐个对应（价格、币种、积分数）
function validatePricingJsonLd(blocks, ctx, report) {
  const webPages = blocks.flatMap(topLevelNodes).filter((node) => schemaTypesOf(node).includes('WebPage'))
  if (webPages.length !== 1) return report('error', '定价页应恰好输出 1 个 WebPage JSON-LD 节点', `实际 ${webPages.length}`)
  const webPage = webPages[0]
  if (webPage['@id'] !== `${ctx.expectedCanonical}#webpage`) report('error', '定价页 WebPage @id 与 canonical 不一致', `${String(webPage['@id'])} ≠ ${ctx.expectedCanonical}#webpage`)
  if (webPage.url !== ctx.expectedCanonical) report('error', '定价页 WebPage url 与 canonical 不一致', `${String(webPage.url)} ≠ ${ctx.expectedCanonical}`)
  if (ctx.title && webPage.name !== ctx.title) report('error', '定价页 WebPage name 与 <title> 不一致', `${String(webPage.name)} ≠ ${ctx.title}`)
  if (ctx.description && webPage.description !== ctx.description) report('error', '定价页 WebPage description 与 meta description 不一致', String(webPage.description ?? ''))
  if (webPage.inLanguage !== ctx.expectedLang) report('error', '定价页 WebPage 缺少或错误设置 inLanguage', `${String(webPage.inLanguage)} ≠ ${ctx.expectedLang}`)
  if (webPage.isPartOf?.['@id'] !== `${ctx.origin}/#website`) report('error', '定价页 WebPage isPartOf.@id 不正确', String(webPage.isPartOf?.['@id'] ?? ''))

  const service = webPage.mainEntity
  if (!schemaTypesOf(service).includes('Service')) return report('error', '定价页 WebPage 缺少 mainEntity Service', String(service?.['@type'] ?? ''))
  if (service.url !== ctx.expectedCanonical) report('error', '定价页 Service url 与 canonical 不一致', String(service.url ?? ''))
  for (const key of ['name', 'description', 'serviceType']) {
    if (typeof service[key] !== 'string' || !service[key].trim()) report('error', `定价页 Service 缺少 ${key}`)
  }
  const provider = service.provider
  if (!schemaTypesOf(provider).includes('Organization') || provider['@id'] !== `${ctx.origin}/#organization` || provider.name !== site.brandName) {
    report('error', '定价页 Service provider 与站点 Organization 不一致', JSON.stringify(provider ?? null))
  }
  const catalog = service.hasOfferCatalog
  if (!schemaTypesOf(catalog).includes('OfferCatalog')) return report('error', '定价页 Service 缺少 hasOfferCatalog OfferCatalog', String(catalog?.['@type'] ?? ''))
  if (typeof catalog.name !== 'string' || !catalog.name.trim()) report('error', '定价页 OfferCatalog 缺少 name')
  const offers = Array.isArray(catalog.itemListElement) ? catalog.itemListElement : []
  if (offers.length !== site.packages.length) return report('error', '定价页 OfferCatalog 条目数与积分包数量不符', `期望 ${site.packages.length}，实际 ${offers.length}`)
  site.packages.forEach((pack, index) => {
    const offer = offers[index]
    if (!schemaTypesOf(offer).includes('Offer')) return report('error', `定价页 Offer[${index}] 类型不是 Offer`, String(offer?.['@type'] ?? ''))
    const expectedPrice = (pack.priceCents / 100).toFixed(2)
    if (offer.price !== expectedPrice) report('error', `定价页 Offer[${index}] price 与 site.packages 不符`, `${String(offer.price)} ≠ ${expectedPrice}`)
    if (offer.priceCurrency !== pack.currency) report('error', `定价页 Offer[${index}] priceCurrency 不符`, `${String(offer.priceCurrency)} ≠ ${pack.currency}`)
    if (offer.url !== ctx.expectedCanonical) report('error', `定价页 Offer[${index}] url 与 canonical 不一致`, String(offer.url ?? ''))
    if (typeof offer.name !== 'string' || !offer.name.includes(String(pack.credits))) report('error', `定价页 Offer[${index}] name 未写明积分数`, `${String(offer.name)} ∌ ${pack.credits}`)
    if (typeof offer.description !== 'string' || !offer.description.trim()) report('error', `定价页 Offer[${index}] 缺少 description`)
  })
}

// FAQPage 必须与页面上可见的问答一致（Google 要求结构化数据内容对用户可见）：每个问题和答案都能在 SSR 正文里找到
function validateFaqJsonLd(blocks, ctx, report) {
  const faqs = blocks.flatMap(topLevelNodes).filter((node) => schemaTypesOf(node).includes('FAQPage'))
  if (faqs.length > 1) report('error', '页面输出了多个 FAQPage JSON-LD', `实际 ${faqs.length}`)
  const visible = ctx.visibleText
  for (const faq of faqs) {
    const questions = (Array.isArray(faq.mainEntity) ? faq.mainEntity : [faq.mainEntity]).filter(Boolean)
    if (!questions.length) report('error', 'FAQPage 没有问题')
    for (const question of questions) {
      const name = normalizeText(question?.name)
      const answer = normalizeText(question?.acceptedAnswer?.text)
      if (!schemaTypesOf(question).includes('Question') || !name || !answer) {
        report('error', 'FAQPage 的问题缺少 Question/name/acceptedAnswer.text', JSON.stringify(question ?? null).slice(0, 120))
        continue
      }
      if (!visible.includes(name)) report('error', 'FAQPage 问题在 SSR 可见正文里找不到', name)
      if (!visible.includes(answer)) report('error', 'FAQPage 答案在 SSR 可见正文里找不到', `${name} → ${answer.slice(0, 80)}`)
    }
  }
}

// 页面上全部 JSON-LD：解析、逐节点规则、定价页结构、FAQ 一致性；返回出现过的顶层类型
export function checkPageJsonLd(html, { path, kind = pageKind(path), origin = canonicalSiteOrigin(site.domain), title = '', description = '' }, report) {
  const locale = localeOfPath(path)
  const ctx = {
    path,
    kind,
    origin,
    title,
    description,
    expectedCanonical: `${origin}${path === '/' ? '' : path}`,
    expectedLang: LOCALE_META[locale].tag,
    visibleText: visibleText(html),
  }
  const types = []
  const blocks = []
  // 页面上的 script 都带 CSP nonce 等属性，不能按固定写法匹配
  for (const [, body] of html.matchAll(/<script\b[^>]*\btype="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const data = JSON.parse(body)
      blocks.push(data)
      checkJsonLdNode(data, ctx, report)
      for (const node of topLevelNodes(data)) types.push(...schemaTypesOf(node))
    } catch (error) {
      report('error', 'JSON-LD 无法解析', String(error))
    }
  }
  if (kind === 'pricing') validatePricingJsonLd(blocks, ctx, report)
  validateFaqJsonLd(blocks, ctx, report)
  return types
}

function pageKind(path) {
  const rest = LOCALES.filter((l) => l !== DEFAULT_LOCALE).reduce((p, l) => (p === `/${l}` ? '/' : p.replace(new RegExp(`^/${l}/`), '/')), path)
  if (rest === '/') return 'home'
  if (rest === '/pricing') return 'pricing'
  if (rest === '/guides') return 'guides'
  if (ARTICLES.some((article) => rest === `/${article.slug}`)) return 'article'
  return 'page'
}

async function fetchText(url, init) {
  const response = await fetch(url, { redirect: 'manual', ...init })
  return { response, text: await response.text() }
}

export async function runSeoCheck({ base = 'http://127.0.0.1:3000', production = false } = {}) {
  base = base.replace(/\/+$/, '')
  const findings = []
  const pages = []
  const add = (where) => (level, check, detail = '') => findings.push({ level, where, check, detail })

  // 1. 配置
  const cfg = add('config')
  const siteHost = normalizeHostname(site.domain)
  if (!siteHost || siteHost === 'example.com' || siteHost.includes('localhost')) {
    cfg(production ? 'error' : 'warn', 'site.domain 仍是占位域名', `当前为 "${site.domain}"，canonical/sitemap/hreflang 都会指向它`)
  }
  const today = new Date().toISOString().slice(0, 10)
  const checkDates = (label, dates) => {
    for (const key of ['publishedAt', 'updatedAt']) {
      const value = dates[key]
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) cfg('error', `${label}.${key} 不是 YYYY-MM-DD`, value)
      else if (value > today) cfg('warn', `${label}.${key} 晚于今天`, value)
    }
    if (dates.updatedAt < dates.publishedAt) cfg('error', `${label}.updatedAt 早于 publishedAt`)
  }
  checkDates('site.seo', site.seo)
  const reservedSlugs = new Set(['guides', 'pricing', 'contact', 'report', 'verify', 'privacy-policy', 'terms-of-service', 'refund-policy', 'sign-in', 'dashboard', 'account', 'checkout', 'admin', 'api', ...LOCALES])
  const seenSlugs = new Set()
  for (const article of ARTICLES) {
    const label = `site.articles[${article.key}]`
    checkDates(label, article)
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(article.slug)) cfg('error', `${label}.slug 只能用小写字母、数字和连字符`, article.slug)
    if (reservedSlugs.has(article.slug)) cfg('error', `${label}.slug 与站内路由冲突`, article.slug)
    if (seenSlugs.has(article.slug)) cfg('error', `${label}.slug 重复`, article.slug)
    seenSlugs.add(article.slug)
  }
  if (production && !site.seo.googleVerification) cfg('warn', '未配置 site.seo.googleVerification', '也可以用 DNS 方式在 Search Console 验证')

  // 2. sitemap → 页面列表
  const sm = add('/sitemap.xml')
  const sitemap = await fetchText(`${base}/sitemap.xml`)
  const origin = canonicalSiteOrigin(site.domain)
  let paths = []
  if (sitemap.response.status !== 200) {
    sm('error', 'sitemap.xml 不可访问', `HTTP ${sitemap.response.status}`)
  } else {
    const urls = [...sitemap.text.matchAll(/<url>([\s\S]*?)<\/url>/g)].map((m) => m[1])
    for (const url of urls) {
      const loc = decode(url.match(/<loc>([^<]*)<\/loc>/)?.[1] ?? '')
      if (!loc.startsWith(origin)) sm('error', 'sitemap 的 loc 不在 site.domain 下', loc)
      if (!/<lastmod>\d{4}-\d{2}-\d{2}/.test(url)) sm('warn', 'sitemap 条目缺少 lastmod', loc)
      paths.push(loc.slice(origin.length) || '/')
    }
    for (const locale of LOCALES) {
      const home = locale === DEFAULT_LOCALE ? '/' : `/${locale}`
      if (!paths.includes(home)) sm('error', 'sitemap 缺少首页', home)
    }
    for (const article of ARTICLES) {
      if (!paths.includes(`/${article.slug}`)) sm('error', 'sitemap 缺少文章', `/${article.slug}`)
    }
    if (!paths.includes('/guides')) sm('error', 'sitemap 缺少文章列表页', '/guides')
  }

  // 3. 逐页检查 SSR 输出（不执行 JS，等同搜索引擎首次抓取看到的 HTML）
  const seenDescriptions = new Map()
  const seenTitles = new Map()
  for (const path of paths) {
    const report = add(path)
    const { response, text: html } = await fetchText(`${base}${path}`)
    if (response.status !== 200) {
      report('error', '页面状态码不是 200', `HTTP ${response.status}`)
      continue
    }
    const kind = pageKind(path)
    const expectedCanonical = `${origin}${path === '/' ? '' : path}`
    const title = decode(html.match(/<title>([^<]*)<\/title>/i)?.[1] ?? '')
    const description = metaContent(html, 'name', 'description') ?? ''
    const h1s = [...html.matchAll(/<h1[\s>][\s\S]*?<\/h1>/gi)].map((m) => innerText(m[0]))
    const h2s = [...html.matchAll(/<h2[\s>][\s\S]*?<\/h2>/gi)].map((m) => innerText(m[0]))
    const linkTags = [...html.matchAll(/<link\s[^>]*>/gi)].map((m) => m[0])
    const canonical = linkTags.filter((tag) => attr(tag, 'rel') === 'canonical').map((tag) => attr(tag, 'href'))
    const alternates = linkTags.filter((tag) => attr(tag, 'rel') === 'alternate' && attr(tag, 'hreflang')).map((tag) => ({ hreflang: attr(tag, 'hreflang'), href: attr(tag, 'href') }))
    const hreflangs = alternates.map((item) => item.hreflang)
    const robots = metaContent(html, 'name', 'robots') ?? ''
    const types = checkPageJsonLd(html, { path, kind, origin, title, description }, report)
    const text = visibleText(html)
    const keyword = site.keyword.toLowerCase()
    // 主关键词（英文）只在默认语言页面校验；其他语言页面用地道的本地说法，不强塞英文词组
    const locale = localeOfPath(path)
    const isDefaultLocale = locale === DEFAULT_LOCALE

    pages.push({ path, kind, title, titleWidth: displayWidth(title), descriptionWidth: displayWidth(description), h1: h1s, h2: h2s, canonical: canonical[0] ?? null, hreflang: hreflangs, jsonLd: types })

    const htmlLang = html.match(/<html\b[^>]*\slang="([^"]+)"/i)?.[1]
    if (!htmlLang) report('error', '<html> 缺少 lang')
    else if (htmlLang !== LOCALE_META[locale].tag) report('error', '<html lang> 与页面语言不符', `${htmlLang} ≠ ${LOCALE_META[locale].tag}`)
    if (title) {
      if (seenTitles.has(title)) report('warn', '<title> 与其他页面重复', `${seenTitles.get(title)} → ${title}`)
      else seenTitles.set(title, path)
    }
    if (!title) report('error', '缺少 <title>')
    else if (displayWidth(title) > TITLE_MAX) report('warn', `标题过长（>${TITLE_MAX}），搜索结果会被截断`, `${displayWidth(title)}: ${title}`)
    else if (displayWidth(title) < TITLE_MIN) report('warn', '标题过短', title)
    if (isDefaultLocale && kind === 'home' && !title.toLowerCase().includes(keyword)) report('error', '首页标题不含主关键词', title)
    if (isDefaultLocale && kind === 'article' && !title.toLowerCase().includes(keyword)) report('warn', '文章标题不含主关键词', title)
    if (!description) report('error', '缺少 meta description')
    else {
      if (seenDescriptions.has(description)) report('warn', 'meta description 与其他页面重复', `${seenDescriptions.get(description)} → ${description}`)
      else seenDescriptions.set(description, path)
      if (displayWidth(description) > DESC_MAX) report('warn', `描述过长（>${DESC_MAX}）`, `${displayWidth(description)}`)
      else if (displayWidth(description) < DESC_MIN) report('warn', `描述过短（<${DESC_MIN}）`, `${displayWidth(description)}: ${description}`)
    }
    if (isDefaultLocale && kind === 'home' && !description.toLowerCase().includes(keyword)) report('warn', '首页描述不含主关键词')
    if (h1s.length !== 1) report('error', `H1 数量应为 1，实际 ${h1s.length}`, h1s.join(' | '))
    if (isDefaultLocale && kind === 'home' && h1s[0] && !h1s[0].toLowerCase().includes(keyword)) report('error', '首页 H1 不含主关键词', h1s[0])
    if (isDefaultLocale && kind === 'home' && h2s.filter((h) => h.toLowerCase().includes(keyword)).length < 2) report('warn', '首页含关键词的 H2 少于 2 个', h2s.join(' | '))
    if (canonical.length !== 1) report('error', `canonical 数量应为 1，实际 ${canonical.length}`)
    else if (canonical[0] !== expectedCanonical) report('error', 'canonical 与页面 URL 不一致', `${canonical[0]} ≠ ${expectedCanonical}`)
    // hreflang：每种语言恰好一条，href 指向该语言版本的 canonical
    const rest = locale === DEFAULT_LOCALE ? path : path.slice(locale.length + 1) || '/'
    for (const lang of [...LOCALES, 'x-default']) {
      const matches = alternates.filter((item) => item.hreflang === lang)
      if (!matches.length) {
        report('error', `缺少 hreflang=${lang}`)
        continue
      }
      if (matches.length > 1) report('error', `重复的 hreflang=${lang}`, matches.map((m) => m.href).join(' | '))
      const target = lang === 'x-default' ? DEFAULT_LOCALE : lang
      const targetPath = target === DEFAULT_LOCALE ? rest : rest === '/' ? `/${target}` : `/${target}${rest}`
      const expectedHref = `${origin}${targetPath === '/' ? '' : targetPath}`
      if (matches[0].href !== expectedHref) report('error', 'hreflang href 与对应语言的 canonical 不一致', `hreflang=${lang}: ${matches[0].href ?? '(空)'} ≠ ${expectedHref}`)
    }
    for (const [key, value] of [
      ['property', 'og:title'],
      ['property', 'og:description'],
      ['property', 'og:image'],
      ['property', 'og:url'],
      ['name', 'twitter:card'],
    ]) {
      if (!metaContent(html, key, value)) report('error', `缺少 ${value}`)
    }
    const ogUrl = metaContent(html, 'property', 'og:url')
    if (ogUrl && canonical[0] && ogUrl !== canonical[0]) report('error', 'og:url 与 canonical 不一致', `${ogUrl} ≠ ${canonical[0]}`)
    // noindex 有三处来源：meta robots、meta googlebot（none 等同 noindex,nofollow）和响应头 X-Robots-Tag
    const googlebot = metaContent(html, 'name', 'googlebot') ?? ''
    for (const [source, value] of [['meta robots', robots], ['meta googlebot', googlebot]]) {
      if (/\b(noindex|none)\b/i.test(value)) report('error', `公开页面带 noindex（${source}）`, value)
    }
    const xRobots = response.headers.get('x-robots-tag') ?? ''
    // 非正式环境（本地、预发）整体 noindex 是预期行为；正式站的 sitemap 页面带这个头就等于不收录
    if (production && /\b(noindex|none)\b/i.test(xRobots)) report('error', '公开页面响应头带 X-Robots-Tag: noindex', xRobots)
    for (const type of REQUIRED_JSONLD[kind] ?? []) {
      if (!types.includes(type)) report('error', `缺少 JSON-LD ${type}`)
    }
    const imgs = [...html.matchAll(/<img\s[^>]*>/gi)].map((m) => m[0])
    // alt="" 是装饰图的正确写法（旁边已有同样的文字），只报完全没写 alt 的
    const noAlt = imgs.filter((tag) => attr(tag, 'alt') === null)
    if (noAlt.length) report('warn', `${noAlt.length} 张图片缺少 alt`)
    // 内链：/guides 是文章枢纽，必须链到每一篇；首页至少链到 /guides
    if (kind === 'guides') {
      for (const article of ARTICLES) {
        if (!html.includes(`/${article.slug}"`)) report('error', '文章列表页没有链接到文章', article.slug)
      }
    }
    if (kind === 'home') {
      if (!html.includes('/guides"')) report('warn', '首页没有链接到 /guides')
      // 长尾词只在默认语言首页检查（其他语言的写法不同）
      if (path === '/') {
        for (const phrase of site.seo.secondaryKeywords) {
          if (!text.toLowerCase().includes(phrase.toLowerCase())) report('warn', '首页正文未覆盖长尾词', phrase)
        }
      }
    }
  }

  // 4. 站点级行为
  const sitewide = add('site')
  const sample = paths.find((p) => p !== '/') ?? '/pricing'
  const slash = await fetch(`${base}${sample}/?utm_source=seo-check`, { redirect: 'manual' })
  const location = slash.headers.get('location') ?? ''
  if (slash.status !== 301) sitewide('error', '尾斜杠 URL 应 301 到无斜杠版本', `${sample}/ → HTTP ${slash.status}`)
  else if (!location.includes(`${sample}?utm_source=seo-check`)) sitewide('error', '尾斜杠 301 目标不对或丢失查询参数', location)
  // 带查询参数的公开页：canonical 不能残留查询串
  const queryPage = await fetchText(`${base}${sample}?utm_source=seo-check&ref=canonical`)
  if (queryPage.response.status !== 200) sitewide('error', '带查询参数的公开页状态码不是 200', `${sample}?… → HTTP ${queryPage.response.status}`)
  else {
    const queryCanonicals = [...queryPage.text.matchAll(/<link\s[^>]*>/gi)].map((m) => m[0]).filter((tag) => attr(tag, 'rel') === 'canonical').map((tag) => attr(tag, 'href'))
    const expectedSample = `${origin}${sample === '/' ? '' : sample}`
    if (queryCanonicals.length !== 1 || queryCanonicals[0] !== expectedSample) sitewide('error', '带查询参数页面的 canonical 含查询串或与主 URL 不一致', `${queryCanonicals.join(' | ')} ≠ ${expectedSample}`)
  }
  const missing = await fetch(`${base}/seo-check-missing-page-${Date.now()}`, { redirect: 'manual' })
  if (missing.status !== 404) sitewide('warn', '不存在的页面没有返回 404（soft 404）', `HTTP ${missing.status}`)
  const robotsTxt = await fetchText(`${base}/robots.txt`)
  if (robotsTxt.response.status !== 200) sitewide('error', 'robots.txt 不可访问', `HTTP ${robotsTxt.response.status}`)
  else if (/^Disallow:\s*\/\s*$/m.test(robotsTxt.text)) sitewide(production ? 'error' : 'info', 'robots.txt 禁止全部抓取', production ? '正式站必须设置 APP_ENV=production' : '非生产环境的预期行为')
  else if (!robotsTxt.text.includes(`${origin}/sitemap.xml`)) sitewide('warn', 'robots.txt 未声明 sitemap')
  const llmsTxt = await fetchText(`${base}/llms.txt`)
  if (llmsTxt.response.status !== 200) sitewide('error', 'llms.txt 不可访问', `HTTP ${llmsTxt.response.status}`)
  else if (!llmsTxt.text.startsWith('# ')) sitewide('error', 'llms.txt 不是以 "# 站点名" 开头', llmsTxt.text.slice(0, 40))
  if (production) {
    const home = await fetch(`${base}/`, { redirect: 'manual' })
    if (!home.headers.get('strict-transport-security')) sitewide('warn', '正式站缺少 Strict-Transport-Security')
    if (home.headers.get('x-robots-tag')?.includes('noindex')) sitewide('error', '正式站首页带 X-Robots-Tag: noindex', '检查 APP_ENV=production 且 SITE_URL=https://<site.domain>')
    // www 与 http 应一步 301 到 https://<site.domain>，且跳转响应不能带 noindex（否则搜索引擎可能把跳转源和目标一起降权）
    if (normalizeHostname(new URL(base).hostname) === siteHost) {
      for (const from of [`https://www.${siteHost}${sample}`, `http://${siteHost}${sample}`]) {
        try {
          const res = await fetch(from, { redirect: 'manual' })
          const target = res.headers.get('location') ?? ''
          if (res.status !== 301 || target !== `${origin}${sample}`) sitewide('warn', '规范化跳转不是一步 301 到正式域名', `${from} → HTTP ${res.status} ${target}`)
          if (res.headers.get('x-robots-tag')?.includes('noindex')) sitewide('error', '公开页的规范化 301 误带 X-Robots-Tag: noindex', from)
        } catch (error) {
          sitewide('info', '规范化跳转无法检查（域名未解析或未接入）', `${from}: ${error instanceof Error ? error.message : error}`)
        }
      }
    }
  }
  if (site.seo.indexNowKey) {
    const key = await fetchText(`${base}/${site.seo.indexNowKey}.txt`)
    if (key.response.status !== 200 || key.text.trim() !== site.seo.indexNowKey) sitewide('error', 'IndexNow key 文件不可访问或内容不符')
  }

  return { base, production, checkedAt: new Date().toISOString(), pages, findings, errors: findings.filter((f) => f.level === 'error').length, warnings: findings.filter((f) => f.level === 'warn').length }
}

function toMarkdown(result) {
  const lines = [
    `# SEO check`,
    '',
    `- 时间：${result.checkedAt}`,
    `- 目标：${result.base}${result.production ? '（production）' : ''}`,
    `- 命令：node scripts/seo-check.mjs --base ${result.base}${result.production ? ' --production' : ''}`,
    `- 结果：${result.errors} error / ${result.warnings} warn / ${result.pages.length} 页`,
    '',
    '## 问题',
    '',
    ...(result.findings.length ? ['| 级别 | 位置 | 检查 | 详情 |', '| --- | --- | --- | --- |', ...result.findings.map((f) => `| ${f.level} | ${f.where} | ${f.check} | ${String(f.detail).replace(/\|/g, '\\|')} |`)] : ['无']),
    '',
    '## 页面',
    '',
    '| 路径 | 标题宽度 | 描述宽度 | H1 | JSON-LD |',
    '| --- | --- | --- | --- | --- |',
    ...result.pages.map((p) => `| ${p.path} | ${p.titleWidth} | ${p.descriptionWidth} | ${p.h1.join(' / ').replace(/\|/g, '\\|')} | ${p.jsonLd.join(', ')} |`),
    '',
  ]
  return lines.join('\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const value = (name, fallback) => {
    const index = args.indexOf(name)
    return index >= 0 && args[index + 1] ? args[index + 1] : fallback
  }
  const result = await runSeoCheck({ base: value('--base', 'http://127.0.0.1:3000'), production: args.includes('--production') })
  const out = value('--out', join('.tmp', 'seo-check'))
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'report.json'), `${JSON.stringify(result, null, 2)}\n`)
  writeFileSync(join(out, 'report.md'), toMarkdown(result))
  for (const f of result.findings) console.log(`${f.level.padEnd(5)} ${f.where.padEnd(28)} ${f.check}${f.detail ? ` — ${f.detail}` : ''}`)
  console.log(`\n${result.errors} error, ${result.warnings} warn, ${result.pages.length} pages → ${join(out, 'report.md')}`)
  process.exit(result.errors ? 1 : 0)
}
