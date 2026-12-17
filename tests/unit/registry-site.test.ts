import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { faqJsonLd } from '#/components/Faq'
import { ARTICLES, DEFAULT_LOCALE, LOCALES, site } from '#/config/site'
import { en } from '#/content/en'
import { absoluteUrl } from '#/lib/i18n'
import { defineContentPage, defineRegistry, entryPath, findRenderableTool, getLiveEntries, getRegistryCounts, getRenderableTools, validateRegistry } from '#/registry/index'
import { PRERENDER_PATHS } from '#/server/prerender'
import { zh } from '#/content/zh'
import { PUBLIC_PATHS, seoRoutes } from '#/server/seo'
import { buildSiteRegistry, registryGate, sitePageDates, siteToolRegistry } from '#/site/tool-registry'

// 模板（及每个站点）自己的 registry 门禁：registry 如实描述站上的公开页，sitemap、llms.txt、FAQ 与它逐字一致。
// 站点改了 src/site/tool-registry.ts、文案或页面后这里失败，说明有一处没有同步
const env = {} as Env
const otherLocales = LOCALES.filter((locale) => locale !== DEFAULT_LOCALE)
// 与服务端（sitemap、llms.txt）相同：首页工具和内容页的文案取默认语言
const siteRegistry = buildSiteRegistry(en(site))

async function sitemap() {
  const xml = await (await seoRoutes.request('/sitemap.xml', {}, env)).text()
  const origin = absoluteUrl('/')
  const rows = [...xml.matchAll(/<url><loc>([^<]+)<\/loc><lastmod>([^<]+)<\/lastmod>/g)].map((m) => ({ path: m[1]!.slice(origin.length) || '/', lastmod: m[2]! }))
  const isDefault = (path: string) => !otherLocales.some((locale) => path === `/${locale}` || path.startsWith(`/${locale}/`))
  return rows.filter((row) => isDefault(row.path))
}

describe('站点 Tool Registry 门禁', () => {
  it('registry 本身通过门禁（结构、引用、孤儿页、多语言、红线词）', () => {
    const report = validateRegistry(siteRegistry, registryGate)
    expect(report.errors).toEqual([])
  })

  it('模板自带草稿 hub 单独上线（无上线子工具）时会被门禁拦下（hub-category-empty + orphan）', () => {
    const onlyHubLive = defineRegistry({
      categories: siteRegistry.categories,
      navLinks: siteRegistry.navLinks,
      tools: siteRegistry.tools.map((t) => (t.slug === 'ai-video-tools' ? { ...t, status: 'live' as const } : t)),
      pages: siteRegistry.pages,
    })
    const codes = validateRegistry(onlyHubLive, registryGate).errors.map((e) => `${e.code}:${e.slug}`)
    expect(codes).toEqual(expect.arrayContaining(['hub-category-empty:ai-video-tools', 'orphan:ai-video-tools']))
  })

  it('account 在 reservedSlugs 里（与 PRIVATE_PAGE 的 noindex 对齐），sitePageDates 与所有内容页一致', () => {
    expect(registryGate.reservedSlugs).toContain('account')
    const withAccount = defineRegistry({
      categories: siteRegistry.categories,
      navLinks: [...(siteRegistry.navLinks ?? []), 'account'],
      tools: siteRegistry.tools,
      pages: [...siteRegistry.pages, defineContentPage({ slug: 'account', title: 'Account', description: 'Account page.', status: 'live', updatedAt: site.seo.updatedAt, kind: 'about' })],
    })
    expect(validateRegistry(withAccount, registryGate).errors.map((e) => `${e.code}:${e.slug}`)).toContain('reserved-slug:account')
    for (const page of siteRegistry.pages) {
      expect(sitePageDates[page.slug]).toBe(page.updatedAt)
    }
  })

  it('sitemap、llms.txt、首页 FAQ 与 registry 一致', async () => {
    const rows = await sitemap()
    const llmsText = await (await seoRoutes.request('/llms.txt', {}, env)).text()
    const c = en(site)
    const report = validateRegistry(siteRegistry, {
      ...registryGate,
      artifacts: {
        siteUrl: absoluteUrl('/'),
        sitemapPaths: rows.map((row) => row.path),
        sitemapLastmod: Object.fromEntries(rows.map((row) => [row.path, row.lastmod])),
        llmsText,
        // 首页的可见 FAQ 与 FAQPage 都来自 content 的 faq.items，registry 首页工具的 faqs 也取自它
        faqPairs: [{ slug: '', visible: c.faq.items.map(({ q, a }) => ({ q, a })), jsonLd: faqJsonLd(c.faq.items) }],
      },
    })
    expect(report.errors).toEqual([])
  })

  it('PUBLIC_PATHS（收录白名单）= registry 上线条目；预渲染包含全部工具页', () => {
    expect(new Set(PUBLIC_PATHS)).toEqual(new Set(getLiveEntries(siteRegistry).map(entryPath)))
    for (const tool of getRenderableTools(siteRegistry)) for (const locale of LOCALES) expect(PRERENDER_PATHS).toContain(locale === DEFAULT_LOCALE ? entryPath(tool) : `/${locale}${entryPath(tool)}`)
  })

  it('每个上线内容页都有自己的路由（文章走 $slug），工具和 hub 由工具模板渲染', () => {
    const articleSlugs = new Set(ARTICLES.map((article) => article.slug))
    for (const page of siteRegistry.pages.filter((p) => p.status === 'live')) {
      if (articleSlugs.has(page.slug)) continue
      expect(existsSync(`src/routes/{-$locale}/${page.slug}.tsx`), page.slug).toBe(true)
    }
    for (const tool of getRenderableTools(siteRegistry)) expect(findRenderableTool(siteRegistry, tool.slug)).toBe(tool)
  })

  it('浏览器里用当前语言文案组装的 registry 与服务端结构一致；路由用的 siteToolRegistry 就是除首页外的工具', () => {
    // 工具页和首页卡片墙在浏览器里用已加载的语言组装 registry（不额外加载英文文案），slug、状态和计数必须与服务端相同
    const shape = (registry: typeof siteRegistry) => [...registry.tools, ...registry.pages].map((e) => `${e.entry}:${e.slug}:${e.status}`)
    const zhRegistry = buildSiteRegistry(zh(site))
    expect(shape(zhRegistry)).toEqual(shape(siteRegistry))
    expect(getRegistryCounts(zhRegistry)).toEqual(getRegistryCounts(siteRegistry))
    expect(siteToolRegistry.tools).toEqual(siteRegistry.tools.filter((tool) => !tool.home))
    // 站点 registry 只能 import type 文案：运行时 import 会把英文文案打进每种语言的首页包
    for (const file of ['src/site/tool-registry.ts', ...['types', 'define', 'queries', 'seo', 'artifacts', 'validate', 'index'].map((name) => `src/registry/${name}.ts`)]) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/^import (?!type )[^\n]*from '[^']*content\//m)
    }
  })

  it('llms.txt 只在有上线的子工具或 hub 时出现 ## Tools 段（模板默认没有）', async () => {
    const llmsText = await (await seoRoutes.request('/llms.txt', {}, env)).text()
    expect(llmsText.includes('\n## Tools\n')).toBe(getRenderableTools(siteRegistry).length > 0)
  })

  it('npm run registry:check 能用 Node 直接加载 registry（只用带扩展名的相对 import）并通过', () => {
    const result = spawnSync(process.execPath, ['scripts/registry-check.mjs', '--json'], { encoding: 'utf8' })
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    const output = JSON.parse(result.stdout) as { ok: boolean; counts: { tools: number } }
    expect(output.ok).toBe(true)
    expect(output.counts.tools).toBeGreaterThan(0)
  })
})
