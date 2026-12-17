// 同源的页面元数据与 JSON-LD：都从同一个 tool manifest 生成，页面上可见的 FAQ 和 FAQPage 用的是同一个数组，不手写两份。
// siteUrl 是站点源（如 https://example.com），path 默认是 manifest 的路径；非默认语言页面传入带语言前缀的 path。
import { entryPath } from './queries.ts'
import type { FaqItem, ToolManifest } from './types.ts'

// 与 src/lib/i18n.ts 的 absoluteUrl 一致：首页不带尾斜杠
export function joinUrl(siteUrl: string, path: string) {
  const origin = siteUrl.replace(/\/+$/, '')
  return `${origin}${path === '/' ? '' : path}`
}

export interface ToolMetaOptions {
  path?: string
  siteName?: string
  ogImage?: string // 绝对 URL
  ogLocale?: string
}

export interface ToolMeta {
  title: string
  description: string
  canonical: string
  openGraph: Record<string, string>
  twitter: Record<string, string>
}

export function buildToolMeta(tool: ToolManifest, siteUrl: string, options: ToolMetaOptions = {}): ToolMeta {
  const canonical = joinUrl(siteUrl, options.path ?? entryPath(tool))
  const openGraph: Record<string, string> = { 'og:type': 'website', 'og:title': tool.title, 'og:description': tool.description, 'og:url': canonical }
  if (options.siteName) openGraph['og:site_name'] = options.siteName
  if (options.ogImage) openGraph['og:image'] = options.ogImage
  if (options.ogLocale) openGraph['og:locale'] = options.ogLocale
  const twitter: Record<string, string> = { 'twitter:card': 'summary_large_image', 'twitter:title': tool.title, 'twitter:description': tool.description }
  if (options.ogImage) twitter['twitter:image'] = options.ogImage
  return { title: tool.title, description: tool.description, canonical, openGraph, twitter }
}

export function buildFaqPageJsonLd(tool: { faqs: readonly FaqItem[] }) {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: tool.faqs.map((item) => ({ '@type': 'Question', name: item.q, acceptedAnswer: { '@type': 'Answer', text: item.a } })),
  }
}

export interface WebApplicationOptions {
  path?: string
  inLanguage?: string
  publisherId?: string // Organization 的 @id
}

export function buildWebApplicationJsonLd(tool: ToolManifest, siteUrl: string, options: WebApplicationOptions = {}) {
  return {
    '@context': 'https://schema.org',
    '@type': 'WebApplication',
    name: tool.name,
    url: joinUrl(siteUrl, options.path ?? entryPath(tool)),
    description: tool.description,
    applicationCategory: tool.applicationCategory ?? 'UtilitiesApplication',
    operatingSystem: 'Web',
    ...(options.inLanguage ? { inLanguage: options.inLanguage } : {}),
    ...(tool.keywords.length ? { keywords: tool.keywords.join(', ') } : {}),
    ...(tool.updatedAt ? { dateModified: tool.updatedAt } : {}),
    offers: { '@type': 'Offer', price: tool.pricing.price, priceCurrency: tool.pricing.priceCurrency },
    ...(options.publisherId ? { publisher: { '@id': options.publisherId } } : {}),
  }
}

export interface BreadcrumbOptions {
  homeName?: string
  homePath?: string
  path?: string
  // 首页和本页之间的层级（例如所属 hub）
  parents?: ReadonlyArray<{ name: string; path: string }>
}

export function buildBreadcrumbJsonLd(tool: { name: string; slug: string }, siteUrl: string, options: BreadcrumbOptions = {}) {
  const home = { name: options.homeName ?? 'Home', path: options.homePath ?? '/' }
  // 首页工具（slug ''）本身就是首页：只输出一个首页节点，不重复两个指向 / 的 ListItem
  const trail = tool.slug === '' ? [home] : [home, ...(options.parents ?? []), { name: tool.name, path: options.path ?? entryPath(tool) }]
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: trail.map((item, index) => ({ '@type': 'ListItem', position: index + 1, name: item.name, item: joinUrl(siteUrl, item.path) })),
  }
}

// hub 页：CollectionPage + ItemList，列出它聚合的工具（数量即 getHubTools().length）
export function buildHubCollectionJsonLd(
  hub: ToolManifest,
  tools: ReadonlyArray<{ name: string; path: string }>,
  siteUrl: string,
  options: { path?: string; inLanguage?: string } = {},
) {
  const url = joinUrl(siteUrl, options.path ?? entryPath(hub))
  return {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: hub.name,
    url,
    description: hub.description,
    ...(options.inLanguage ? { inLanguage: options.inLanguage } : {}),
    mainEntity: {
      '@type': 'ItemList',
      numberOfItems: tools.length,
      itemListElement: tools.map((tool, index) => ({ '@type': 'ListItem', position: index + 1, name: tool.name, url: joinUrl(siteUrl, tool.path) })),
    },
  }
}
