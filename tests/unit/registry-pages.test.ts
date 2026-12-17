// 站点上线一批工具后的端到端门禁（单元测试里完成）：把示例工具套装并进站点 registry，
// 核对工具页 / hub 页 / 首页卡片墙的实际渲染结果、head 里的 JSON-LD、sitemap、llms.txt 和预渲染列表都与 manifest 一致。
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement, type ReactNode } from 'react'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { DEFAULT_LOCALE, LOCALES, localePath, type Locale } from '#/config/site'
import { absoluteUrl, getContent, loadContent } from '#/lib/i18n'
import {
  buildLlmsToolLines,
  defineRegistry,
  defineTool,
  entryPath,
  getDirectoryTools,
  getHubTools,
  getLiveHubs,
  getLiveTools,
  getRenderableTools,
  localizeTool,
  validateRegistry,
  type FaqItem,
  type ToolManifest,
  type ToolRegistry,
} from '#/registry/index'
import { buildSiteRegistry, registryGate } from '#/site/tool-registry'
import { checkPageJsonLd } from '../../scripts/seo-check.mjs'
import { SUITE_TOOLS, imageHub, imageResizer, mergePdf, pngToJpg } from '../fixtures/registry/tool-suite'

// 允许单个用例临时追加工具（如测试 'constructor' 原型属性名）或覆盖内容页日期，用完清理不影响其他用例
const { extraTools, mockedSitePageDates } = vi.hoisted(() => ({
  extraTools: [] as ToolManifest<string>[],
  mockedSitePageDates: {} as Record<string, string>,
}))

vi.mock('#/site/tool-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#/site/tool-registry')>()
  const fixture = await import('../fixtures/registry/tool-suite')
  const categories = [...actual.TOOL_CATEGORIES, ...fixture.FIXTURE_CATEGORIES]
  Object.assign(mockedSitePageDates, actual.sitePageDates)
  const merge = (base: ToolRegistry) =>
    defineRegistry<string>({
      categories: extraTools.length ? [...categories, ...extraTools.map((t) => t.category)] : categories,
      navLinks: base.navLinks,
      tools: [...base.tools, ...fixture.SUITE_TOOLS, ...extraTools],
      pages: base.pages,
    })
  return {
    ...actual,
    sitePageDates: mockedSitePageDates,
    siteTools: [...actual.siteTools, ...fixture.SUITE_TOOLS],
    siteToolRegistry: merge(actual.siteToolRegistry),
    buildSiteRegistry: (copy: Parameters<typeof actual.buildSiteRegistry>[0]) => merge(actual.buildSiteRegistry(copy)),
  }
})

// 组件依赖路由状态取当前语言；这里直接指定语言，链接渲染成普通 <a>
let currentLocale: Locale = DEFAULT_LOCALE
vi.mock('#/lib/i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#/lib/i18n')>()
  return {
    ...actual,
    useLocale: () => currentLocale,
    useContent: () => actual.getContent(currentLocale),
    useLocalePath: () => (path: string) => localePath(currentLocale, path),
  }
})
vi.mock('#/components/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#/components/ui')>()
  const LocalLink = ({ to, children, ...rest }: { to: string; children: ReactNode }) => createElement('a', { ...rest, href: localePath(currentLocale, to) }, children)
  const Breadcrumbs = ({ items }: { items: Array<{ name: string; path: string }> }) =>
    createElement('nav', { 'data-testid': 'breadcrumbs' }, items.map((item) => createElement('a', { key: item.path, href: localePath(currentLocale, item.path) }, item.name)))
  return { ...actual, LocalLink, Breadcrumbs }
})

const { ToolDirectory, ToolPageView, toolPageHead } = await import('#/components/ToolPage')
const { PUBLIC_PATHS, seoRoutes } = await import('#/server/seo')
const { PRERENDER_PATHS } = await import('#/server/prerender')

const env = {} as Env
const origin = absoluteUrl('/')
const gate = { ...registryGate, forbiddenClaimPatterns: [] }

// 服务端的完整 registry（默认语言文案 + 示例工具套装）
let registry: ToolRegistry
beforeAll(async () => {
  for (const locale of LOCALES) await loadContent(locale)
  registry = buildSiteRegistry(getContent(DEFAULT_LOCALE))
})

const decode = (html: string) =>
  html
    .replace(/<[^>]+>/g, '')
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim()

function render(node: ReactNode, locale: Locale = DEFAULT_LOCALE) {
  currentLocale = locale
  return renderToStaticMarkup(node)
}

function visibleFaqs(html: string): FaqItem[] {
  return [...html.matchAll(/<details[^>]*>[\s\S]*?<summary[^>]*>([\s\S]*?)<svg[\s\S]*?<\/summary>\s*<p[^>]*>([\s\S]*?)<\/p>/g)].map((m) => ({ q: decode(m[1]!), a: decode(m[2]!) }))
}

function testIdText(html: string, id: string) {
  const m = new RegExp(`data-testid="${id}"[^>]*>([\\s\\S]*?)</`).exec(html)
  return m ? decode(m[1]!) : null
}

function jsonLd(head: ReturnType<typeof toolPageHead>, type: string) {
  const scripts = (head as { scripts?: Array<{ children: string }> }).scripts ?? []
  return scripts.map((s) => JSON.parse(s.children)).find((data) => data['@type'] === type)
}

describe('上线工具后的页面与生成物', () => {
  it('工具页：H1、直接答案、可见 FAQ 都来自 manifest，可见 FAQ 与 FAQPage JSON-LD 逐字一致', () => {
    for (const locale of LOCALES) {
      const tool = localizeTool(pngToJpg, locale, DEFAULT_LOCALE)
      const html = render(createElement(ToolPageView, { slug: 'png-to-jpg' }), locale)
      expect(decode(/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html)![1]!)).toBe(tool.name)
      expect(testIdText(html, 'tool-answer')).toBe(tool.answer)
      const faqs = visibleFaqs(html)
      expect(faqs).toEqual(tool.faqs)
      const head = toolPageHead(locale, 'png-to-jpg')
      const faqLd = jsonLd(head, 'FAQPage')
      expect(faqLd.mainEntity.map((e: { name: string; acceptedAnswer: { text: string } }) => ({ q: e.name, a: e.acceptedAnswer.text }))).toEqual(faqs)
    }
  })

  it('工具页 head：title / description / canonical / hreflang 与 WebApplication、BreadcrumbList 同源', () => {
    const head = toolPageHead('en', 'merge-pdf') as { meta: Array<Record<string, string>>; links: Array<Record<string, string>> }
    expect(head.meta).toContainEqual({ title: mergePdf.title })
    expect(head.meta).toContainEqual({ name: 'description', content: mergePdf.description })
    expect(head.links).toContainEqual({ rel: 'canonical', href: `${origin}/merge-pdf` })
    for (const locale of LOCALES) expect(head.links).toContainEqual({ rel: 'alternate', hrefLang: locale, href: absoluteUrl(localePath(locale, '/merge-pdf')) })
    const app = jsonLd(head, 'WebApplication')
    expect(app).toMatchObject({ name: mergePdf.name, url: `${origin}/merge-pdf`, description: mergePdf.description, offers: { price: '4.99', priceCurrency: 'EUR' } })
    const crumbs = jsonLd(head, 'BreadcrumbList')
    expect(crumbs.itemListElement.map((i: { name: string }) => i.name)).toEqual(['Home', 'PDF tools', 'Merge PDF'])

    const zh = toolPageHead('zh', 'merge-pdf') as { meta: Array<Record<string, string>>; links: Array<Record<string, string>> }
    expect(zh.meta).toContainEqual({ title: mergePdf.translations!.zh!.title })
    expect(zh.links).toContainEqual({ rel: 'canonical', href: `${origin}/zh/merge-pdf` })
    expect(jsonLd(zh, 'WebApplication')).toMatchObject({ name: '合并 PDF', url: `${origin}/zh/merge-pdf`, inLanguage: 'zh-CN' })
    expect(toolPageHead('en', 'split-pdf')).toEqual({})
  })

  it('规格区按 manifest 显示输入、输出、限制和价格；中文页显示翻译后的限制', () => {
    const html = render(createElement(ToolPageView, { slug: 'image-resizer' }))
    for (const value of [imageResizer.inputFormats!.join(', '), imageResizer.limits!, 'Free']) expect(decode(html)).toContain(value)
    expect(decode(render(createElement(ToolPageView, { slug: 'image-resizer' }), 'zh'))).toContain('每张图片最大 20 MB')
    expect(decode(render(createElement(ToolPageView, { slug: 'merge-pdf' })))).toContain('€4.99')
  })

  it('相关工具链接到 resolveRelatedTools 的结果，不链接草稿和下线工具', () => {
    const html = render(createElement(ToolPageView, { slug: 'png-to-jpg' }))
    const related = html.slice(html.indexOf('Related tools'))
    const hrefs = [...related.matchAll(/href="([^"]+)"/g)].map((m) => m[1])
    expect(hrefs).toEqual(['/jpg-to-png', '/pdf-tools', '/image-resizer', '/merge-pdf'])
    expect(html).not.toContain('/split-pdf')
    expect(html).not.toContain('/gif-maker')
  })

  it('hub 页与首页卡片墙：显示的数量等于 getHubTools / 卡片张数，卡片与上线子工具一一对应', async () => {
    const hubHtml = render(createElement(ToolPageView, { slug: 'image-tools' }))
    const hubCount = getHubTools(registry, 'image-tools').length
    expect(testIdText(hubHtml, 'hub-count')).toBe(getContent('en').tools.count(hubCount))
    expect(hubHtml.match(/data-testid="tool-card"/g)).toHaveLength(hubCount)
    expect(jsonLd(toolPageHead('en', 'image-tools'), 'CollectionPage').mainEntity.numberOfItems).toBe(hubCount)

    const homeHtml = render(createElement(ToolDirectory))
    const cards = [...homeHtml.matchAll(/<a[^>]*data-testid="tool-card"[^>]*>/g)].map((m) => /href="([^"]+)"/.exec(m[0])![1])
    // 卡片墙标题下的数字就是下面卡片的张数（不含首页工具），不会出现“5 tools”下面只有 4 张卡片
    expect(testIdText(homeHtml, 'tool-count')).toBe(getContent('en').tools.count(cards.length))
    expect(cards.length).toBe(getDirectoryTools(registry).length)
    expect(cards.length).toBe(getLiveTools(registry).length - 1)
    expect(new Set(cards)).toEqual(new Set(getLiveTools(registry).filter((t) => !t.home).map(entryPath)))
    // 分类标题链接到对应的 hub
    for (const hub of getLiveHubs(registry)) expect(homeHtml).toContain(`href="${entryPath(hub)}"`)

    const rendered = {
      renderedDirectoryCount: Number(/\d+/.exec(testIdText(homeHtml, 'tool-count')!)![0]),
      renderedHubCounts: { 'image-tools': Number(/\d+/.exec(testIdText(hubHtml, 'hub-count')!)![0]) },
    }
    expect(validateRegistry(registry, { ...gate, artifacts: rendered }).errors).toEqual([])
    // 门禁能发现卡片墙数字与卡片张数不符
    expect(validateRegistry(registry, { ...gate, artifacts: { renderedDirectoryCount: getLiveTools(registry).length } }).errors.map((i) => i.code)).toEqual(['directory-count-mismatch'])
  })

  it('工具页和 hub 页的 JSON-LD 通过 seo-check 的结构化数据规则（各语言）', () => {
    for (const tool of getRenderableTools(registry)) {
      for (const locale of LOCALES) {
        const head = toolPageHead(locale, tool.slug) as { meta: Array<Record<string, string>>; scripts: Array<{ children: string }> }
        const body = render(createElement(ToolPageView, { slug: tool.slug }), locale)
        const html = `<!DOCTYPE html><html><head>${head.scripts.map((s) => `<script type="application/ld+json">${s.children}</script>`).join('')}</head><body>${body}</body></html>`
        const findings: Array<{ level: string; check: string; detail?: string }> = []
        const title = head.meta.find((m) => 'title' in m)!.title!
        const description = head.meta.find((m) => m.name === 'description')!.content!
        const types = checkPageJsonLd(html, { path: localePath(locale, entryPath(tool)), kind: 'page', origin, title, description }, (level, check, detail) => findings.push({ level, check, detail }))
        expect(findings.filter((f) => f.level === 'error'), `${locale} ${tool.slug}`).toEqual([])
        expect(types).toEqual(expect.arrayContaining([tool.kind === 'hub' ? 'CollectionPage' : 'WebApplication', 'BreadcrumbList']))
      }
    }
  })

  it('浏览器端（当前语言文案）组装的 registry 与服务端计数一致', () => {
    expect(getLiveTools(buildSiteRegistry(getContent('zh'))).length).toBe(getLiveTools(registry).length)
  })

  it('原型链属性名（如 constructor）作为 slug 或 category 时 SSR 正常渲染、不取到 Object.prototype', () => {
    const protoTool = defineTool({
      ...pngToJpg,
      slug: 'constructor',
      name: 'Constructor tool',
      title: 'Constructor Tool | Toolbox',
      category: 'constructor',
    })
    extraTools.push(protoTool)
    try {
      const pageHtml = render(createElement(ToolPageView, { slug: 'constructor' }))
      expect(decode(/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(pageHtml)![1]!)).toBe('Constructor tool')
      const dirHtml = render(createElement(ToolDirectory))
      expect(dirHtml).toContain('>constructor</h3>')
      expect(dirHtml).not.toContain('function Object()')
    } finally {
      extraTools.length = 0
    }
  })

  it('sitemap 的内容页 lastmod 随 sitePageDates 实时更新（不加载文案）', async () => {
    const prev = mockedSitePageDates.contact
    mockedSitePageDates.contact = '2026-11-11'
    try {
      const xml = await (await seoRoutes.request('/sitemap.xml', {}, env)).text()
      expect(xml).toContain(`<url><loc>${absoluteUrl('/contact')}</loc><lastmod>2026-11-11</lastmod>`)
    } finally {
      mockedSitePageDates.contact = prev!
    }
  })

  it('sitemap（各语言 + hreflang）、llms.txt 的 ## Tools 段、收录白名单和预渲染列表都包含新工具，门禁全绿', async () => {
    const renderable = getRenderableTools(registry)
    expect(renderable.map((t) => t.slug).sort()).toEqual(SUITE_TOOLS.filter((t) => t.status === 'live').map((t) => t.slug).sort())

    const xml = await (await seoRoutes.request('/sitemap.xml', {}, env)).text()
    for (const tool of renderable) {
      for (const locale of LOCALES) {
        const path = localePath(locale, entryPath(tool))
        expect(xml).toContain(`<url><loc>${absoluteUrl(path)}</loc><lastmod>${tool.updatedAt}</lastmod>`)
        expect(PRERENDER_PATHS).toContain(path)
      }
      expect(PUBLIC_PATHS).toContain(entryPath(tool))
    }

    const llmsText = await (await seoRoutes.request('/llms.txt', {}, env)).text()
    expect(llmsText).toContain(`\n## Tools\n\n${buildLlmsToolLines(registry, origin).join('\n')}\n\n## Pages\n`)
    expect(llmsText).toContain(`- [${imageHub.title}](${origin}/image-tools): ${imageHub.description}`)

    const origins = [...xml.matchAll(/<url><loc>([^<]+)<\/loc><lastmod>([^<]+)<\/lastmod>/g)]
      .map((m) => ({ path: m[1]!.slice(origin.length) || '/', lastmod: m[2]! }))
      .filter((row) => !LOCALES.some((l) => l !== DEFAULT_LOCALE && (row.path === `/${l}` || row.path.startsWith(`/${l}/`))))
    const report = validateRegistry(registry, {
      ...gate,
      artifacts: {
        siteUrl: origin,
        sitemapPaths: origins.map((r) => r.path),
        sitemapLastmod: Object.fromEntries(origins.map((r) => [r.path, r.lastmod])),
        llmsText,
        faqPairs: renderable
          .filter((t) => t.faqs.length)
          .map((t) => ({ slug: t.slug, visible: visibleFaqs(render(createElement(ToolPageView, { slug: t.slug }))), jsonLd: jsonLd(toolPageHead('en', t.slug), 'FAQPage') })),
      },
    })
    expect(report.errors).toEqual([])
  })
})
