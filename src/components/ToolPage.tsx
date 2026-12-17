// Tool Registry 的页面模板：工具页、hub 页、首页卡片墙。所有文字来自 manifest（按语言取 translations），
// 界面标签来自 content 的 tools 段；工具数一律用 getLiveTools / getHubTools 实时计算，源码里不写死数字。
// 可见 FAQ 与 FAQPage JSON-LD 用同一个 faqs 数组（buildFaqPageJsonLd），tests/unit/registry-site.test.ts 核对两者逐字一致。
import { ArrowRight } from 'lucide-react'
import { DEFAULT_LOCALE, formatPrice, localePath, type Locale } from '#/config/site'
import { absoluteUrl, getContent, htmlLang, pageHead, useContent, useLocale } from '#/lib/i18n'
import { jsonLdScript } from '#/lib/seo'
import {
  buildBreadcrumbJsonLd,
  buildFaqPageJsonLd,
  buildHubCollectionJsonLd,
  buildToolMeta,
  buildWebApplicationJsonLd,
  entryPath,
  findParentHub,
  findRenderableTool,
  getDirectoryGroups,
  getHubTools,
  localizeTool,
  resolveRelatedTools,
  type ToolManifest,
} from '#/registry/index'
import { buildSiteRegistry } from '#/site/tool-registry'
import { toolComponents } from '#/site/tool-components'
import { FaqList } from './Faq'
import { Breadcrumbs, LocalLink } from './ui'

const origin = () => absoluteUrl('/')
// 浏览器里只用 registry 的结构和计数：用当前语言已加载的文案组装，不额外加载英文文案（见 src/site/tool-registry.ts）
const registryFor = (locale: Locale) => buildSiteRegistry(getContent(locale))
const localized = (tool: ToolManifest, locale: Locale) => localizeTool(tool, locale, DEFAULT_LOCALE)

function priceLabel(tool: ToolManifest, free: string) {
  const amount = Number(tool.pricing.price)
  return amount === 0 ? free : formatPrice(Math.round(amount * 100), tool.pricing.priceCurrency)
}

// 工具页 / hub 页的 head：meta 与 JSON-LD 都从同一个（本地化后的）manifest 生成
export function toolPageHead(locale: Locale, slug: string) {
  const siteRegistry = registryFor(locale)
  const base = findRenderableTool(siteRegistry, slug)
  if (!base) return {}
  const tool = localized(base, locale)
  const c = getContent(locale)
  const path = localePath(locale, entryPath(tool))
  const meta = buildToolMeta(tool, origin(), { path })
  const head = pageHead(locale, entryPath(tool), meta.title, meta.description)
  const hub = findParentHub(siteRegistry, base)
  const parents = hub ? [{ name: localized(hub, locale).name, path: localePath(locale, entryPath(hub)) }] : []
  const scripts = [
    tool.kind === 'hub'
      ? buildHubCollectionJsonLd(
          tool,
          getHubTools(siteRegistry, tool.slug).map((t) => ({ name: localized(t, locale).name, path: localePath(locale, entryPath(t)) })),
          origin(),
          { path, inLanguage: htmlLang(locale) },
        )
      : buildWebApplicationJsonLd(tool, origin(), { path, inLanguage: htmlLang(locale), publisherId: absoluteUrl('/#organization') }),
    buildBreadcrumbJsonLd(tool, origin(), { homeName: c.meta.breadcrumbHome, homePath: localePath(locale, '/'), path, parents }),
    ...(tool.faqs.length ? [buildFaqPageJsonLd(tool)] : []),
  ]
  return { ...head, meta: [...head.meta, { property: 'og:type', content: 'website' }], scripts: scripts.map(jsonLdScript) }
}

export function ToolCard({ tool }: { tool: ToolManifest }) {
  const locale = useLocale()
  const t = localized(tool, locale)
  return (
    <LocalLink to={entryPath(tool)} className="card group flex h-full flex-col gap-2 p-5 transition hover:border-fg/40" data-testid="tool-card">
      <span className="font-semibold group-hover:text-accent-text">{t.name}</span>
      <span className="text-sm leading-6 text-muted">{t.tagline}</span>
    </LocalLink>
  )
}

export function ToolCardGrid({ tools }: { tools: readonly ToolManifest[] }) {
  return (
    <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {tools.map((tool) => (
        <li key={tool.slug}>
          <ToolCard tool={tool} />
        </li>
      ))}
    </ul>
  )
}

// 首页卡片墙：按分类列出上线的子工具，分类有 hub 时标题链接到 hub。没有子工具（模板默认）时不渲染。
// 分组和 hub 链接来自 getDirectoryGroups（validateRegistry 的孤儿页检查也用它）；标题下的数字就是下面卡片的张数
export function ToolDirectory() {
  const c = useContent()
  const locale = useLocale()
  const groups = getDirectoryGroups(registryFor(locale))
  if (groups.length === 0) return null
  const cardCount = groups.reduce((sum, group) => sum + group.tools.length, 0)
  return (
    <section id="tools" className="scroll-mt-20 border-t border-line py-20" data-testid="tool-directory">
      <div className="container-page space-y-10">
        <div className="space-y-3">
          <p className="eyebrow">{c.tools.directoryEyebrow}</p>
          <h2 className="font-display text-4xl leading-tight">{c.tools.directoryTitle}</h2>
          <p className="text-muted" data-testid="tool-count">
            {c.tools.count(cardCount)}
          </p>
        </div>
        {groups.map(({ category, tools, hub }) => {
          // categories 是普通对象：用 Object.hasOwn，避免 'constructor' 这类分类名取到原型上的属性
          const categoryLabel = Object.hasOwn(c.tools.categories, category) ? c.tools.categories[category] : category
          return (
            <div key={category} className="space-y-4">
              <div className="flex items-baseline justify-between gap-4">
                <h3 className="text-xl font-semibold">{categoryLabel}</h3>
                {hub ? (
                  <LocalLink to={entryPath(hub)} className="inline-flex items-center gap-1.5 text-sm font-semibold hover:text-accent-text">
                    {localized(hub, locale).name} <ArrowRight className="size-4" />
                  </LocalLink>
                ) : null}
              </div>
              <ToolCardGrid tools={tools} />
            </div>
          )
        })}
      </div>
    </section>
  )
}

export function ToolPageView({ slug }: { slug: string }) {
  const c = useContent()
  const locale = useLocale()
  const siteRegistry = registryFor(locale)
  const base = findRenderableTool(siteRegistry, slug)
  if (!base) return null
  const tool = localized(base, locale)
  const hub = findParentHub(siteRegistry, base)
  const hubTools = tool.kind === 'hub' ? getHubTools(siteRegistry, tool.slug) : []
  const related = tool.kind === 'tool' ? resolveRelatedTools(siteRegistry, tool.slug) : []
  // toolComponents 是普通对象：slug 为 'constructor' 等原型属性名时不能取到 Object.prototype 上的函数
  const Widget = Object.hasOwn(toolComponents, tool.slug) ? toolComponents[tool.slug] : undefined
  const specs = [
    ...(tool.inputFormats?.length ? [{ label: c.tools.input, value: tool.inputFormats.join(', ') }] : []),
    ...(tool.outputFormats?.length ? [{ label: c.tools.output, value: tool.outputFormats.join(', ') }] : []),
    ...(tool.limits ? [{ label: c.tools.limits, value: tool.limits }] : []),
    ...(tool.kind === 'tool' ? [{ label: c.tools.price, value: priceLabel(tool, c.tools.free) }] : []),
  ]
  return (
    <article className="container-page max-w-5xl py-16" data-testid={`tool-page-${tool.kind}`}>
      <Breadcrumbs items={[...(hub ? [{ name: localized(hub, locale).name, path: entryPath(hub) }] : []), { name: tool.name, path: entryPath(tool) }]} />
      <h1 className="font-display text-5xl leading-tight">{tool.name}</h1>
      <p className="mt-5 max-w-3xl text-lg leading-8 text-muted" data-testid="tool-answer">
        {tool.answer}
      </p>
      {Widget ? (
        <div className="mt-10">
          <Widget slug={tool.slug} />
        </div>
      ) : null}
      {specs.length ? (
        <section className="mt-12">
          <h2 className="font-display text-3xl">{c.tools.specs}</h2>
          <dl className="mt-5 grid gap-x-8 gap-y-3 sm:grid-cols-[auto_1fr]">
            {specs.map((row) => (
              <div key={row.label} className="contents">
                <dt className="font-semibold">{row.label}</dt>
                <dd className="text-muted">{row.value}</dd>
              </div>
            ))}
          </dl>
        </section>
      ) : null}
      {tool.kind === 'hub' ? (
        <section className="mt-12 space-y-5">
          <p className="text-muted" data-testid="hub-count">
            {c.tools.count(hubTools.length)}
          </p>
          <ToolCardGrid tools={hubTools} />
        </section>
      ) : null}
      {tool.faqs.length ? (
        <section className="mt-12">
          <h2 className="mb-5 font-display text-3xl">{c.tools.faqTitle}</h2>
          <FaqList items={tool.faqs.map(({ q, a }) => ({ q, a }))} />
        </section>
      ) : null}
      {related.length ? (
        <section className="mt-12">
          <h2 className="mb-5 font-display text-3xl">{c.tools.related}</h2>
          <ToolCardGrid tools={related} />
        </section>
      ) : null}
    </article>
  )
}
