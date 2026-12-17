import { describe, expect, it } from 'vitest'
import {
  RegistryDefinitionError,
  buildBreadcrumbJsonLd,
  buildFaqPageJsonLd,
  buildHubCollectionJsonLd,
  buildLlmsPageLines,
  buildLlmsToolLines,
  buildSearchIndex,
  buildSitemapEntries,
  buildToolMeta,
  buildWebApplicationJsonLd,
  checkFaqConsistency,
  checkLlmsConsistency,
  checkSitemapConsistency,
  checkToolCounts,
  defineContentPage,
  defineRegistry,
  defineTool,
  entryPath,
  findForbiddenClaims,
  findParentHub,
  findRenderableTool,
  getDirectoryGroups,
  getDirectoryTools,
  getHubTools,
  getLiveEntries,
  getLiveHubs,
  getLivePages,
  getLiveTools,
  getRegistryCounts,
  getToolsByCategory,
  isIsoDate,
  localizeTool,
  registryTemplateVars,
  renderTemplateVars,
  resolveRelatedTools,
  validateRegistry,
  type ToolInput,
  type ToolRegistry,
} from '#/registry/index'
import { FIXTURE_CATEGORIES, NON_AI_GUARD, fixtureRegistry, home, imageHub, imageResizer, jpgToPng, mergePdf, pages, pngToJpg } from '../fixtures/registry/tool-suite'

const SITE = 'https://toolbox.example'
const slugs = (list: ReadonlyArray<{ slug: string }>) => list.map((item) => item.slug)

const baseTool: ToolInput = {
  slug: 'demo-tool',
  kind: 'tool',
  name: 'Demo tool',
  title: 'Demo Tool',
  tagline: 'Does a thing.',
  description: 'Demo.',
  answer: 'Demo.',
  category: 'image',
  keywords: [],
  faqs: [],
  status: 'draft',
  updatedAt: '2026-12-01',
}

// 在 fixture 的基础上替换 / 追加工具或页面，构造反例
function variant(patch: {
  categories?: readonly string[]
  tools?: ToolRegistry['tools']
  pages?: ToolRegistry['pages']
  navLinks?: readonly string[]
}): ToolRegistry {
  return defineRegistry({
    categories: patch.categories ?? FIXTURE_CATEGORIES,
    navLinks: patch.navLinks ?? fixtureRegistry.navLinks,
    tools: patch.tools ?? fixtureRegistry.tools,
    pages: patch.pages ?? fixtureRegistry.pages,
  })
}
const codes = (registry: ToolRegistry, options = {}) => validateRegistry(registry, options).errors.map((issue) => issue.code)

describe('defineTool / defineContentPage', () => {
  it('合法 manifest 返回冻结对象，pricing 缺省为 0 USD', () => {
    const tool = defineTool(baseTool)
    expect(tool.entry).toBe('tool')
    expect(tool.pricing).toEqual({ price: '0', priceCurrency: 'USD' })
    expect(Object.isFrozen(tool)).toBe(true)
    expect(defineTool({ ...baseTool, pricing: { price: '9.99' } }).pricing).toEqual({ price: '9.99', priceCurrency: 'USD' })
  })

  it.each([
    ['slug 不是 kebab-case', { slug: 'Demo_Tool' }],
    ['slug 有连续连字符', { slug: 'demo--tool' }],
    ["'' 只能给首页", { slug: '' }],
    ['首页 slug 必须为空', { home: true }],
    ['hub 不能当首页', { slug: '', home: true, kind: 'hub', hubCategories: ['image'] }],
    ['kind 非法', { kind: 'page' }],
    ['status 非法', { status: 'published' }],
    ['工具不能写 hubCategories', { hubCategories: ['image'] }],
    ['hub 必须写 hubCategories', { kind: 'hub' }],
    ['name 为空', { name: '  ' }],
    ['FAQ 条目为空', { faqs: [{ q: 'Q', a: '' }] }],
    ['不存在的日期', { updatedAt: '2026-02-30' }],
    ['日期格式不对', { updatedAt: '2026/12/01' }],
    ['addedAt 格式不对', { addedAt: '12-01-2026' }],
    ['价格不是数字', { pricing: { price: 'free' } }],
    ['pricing 为 null', { pricing: null }],
    ['pricing 为数组', { pricing: [] }],
    ['货币不是三位代码', { pricing: { price: '1', priceCurrency: 'usd' } }],
    ['翻译缺字段', { translations: { zh: { name: '演示' } } }],
    ['translations 为数组', { translations: [] }],
    ['translations 为 null', { translations: null }],
    ['translations 子项为 null', { translations: { zh: null } }],
    ['limits 为空串', { limits: '' }],
  ])('结构错误直接抛 RegistryDefinitionError：%s', (_, patch) => {
    expect(() => defineTool({ ...baseTool, ...patch } as ToolInput)).toThrow(RegistryDefinitionError)
  })

  it('defineTool / defineContentPage 传入 null 或非对象时抛 RegistryDefinitionError 而非 TypeError', () => {
    for (const bad of [null, undefined, [], 'demo', 42]) {
      expect(() => defineTool(bad as unknown as ToolInput)).toThrow(RegistryDefinitionError)
      expect(() => defineContentPage(bad as unknown as Parameters<typeof defineContentPage>[0])).toThrow(RegistryDefinitionError)
    }
  })

  it('内容页：slug、status、kind、日期都校验', () => {
    const page = { slug: 'about', title: 'About', description: 'About us.', status: 'live', updatedAt: '2026-12-01' } as const
    expect(defineContentPage(page).entry).toBe('page')
    expect(() => defineContentPage({ ...page, slug: 'About Us' })).toThrow(RegistryDefinitionError)
    expect(() => defineContentPage({ ...page, status: 'deprecated' as 'live' })).toThrow(/status/)
    expect(() => defineContentPage({ ...page, kind: 'blog' as 'guide' })).toThrow(/kind/)
    expect(() => defineContentPage({ ...page, updatedAt: '2026-13-01' })).toThrow(/updatedAt/)
  })

  it('isIsoDate 只认真实存在的 YYYY-MM-DD', () => {
    expect(isIsoDate('2024-02-29')).toBe(true)
    expect(isIsoDate('2025-02-29')).toBe(false)
    expect(isIsoDate('2026-1-01')).toBe(false)
    expect(isIsoDate(20261201)).toBe(false)
  })
})

describe('查询与计数', () => {
  it('getLiveTools 只算上线的 kind: tool，排除 hub、draft、deprecated，按 order 排序', () => {
    expect(slugs(getLiveTools(fixtureRegistry))).toEqual(['', 'png-to-jpg', 'jpg-to-png', 'image-resizer', 'merge-pdf'])
    expect(slugs(getLiveHubs(fixtureRegistry))).toEqual(['image-tools', 'pdf-tools'])
    expect(slugs(getLivePages(fixtureRegistry))).toEqual(['about', 'png-vs-jpg', 'privacy'])
    expect(getRegistryCounts(fixtureRegistry)).toEqual({ tools: 5, hubs: 2, pages: 3, categories: 2 })
  })

  it('getToolsByCategory 按 registry.categories 的顺序分组，空分类不返回', () => {
    const groups = getToolsByCategory(fixtureRegistry)
    expect(groups.map((g) => [g.category, slugs(g.tools)])).toEqual([
      ['image', ['', 'png-to-jpg', 'jpg-to-png', 'image-resizer']],
      ['pdf', ['merge-pdf']],
    ])
    const onlyPdf = variant({ tools: [mergePdf] })
    expect(getToolsByCategory(onlyPdf).map((g) => g.category)).toEqual(['pdf'])
  })

  it('getHubTools 按 hubCategories 聚合上线工具，不含 hub 自己和首页工具；不是 hub 时为空', () => {
    expect(slugs(getHubTools(fixtureRegistry, 'image-tools'))).toEqual(['png-to-jpg', 'jpg-to-png', 'image-resizer'])
    expect(slugs(getHubTools(fixtureRegistry, 'pdf-tools'))).toEqual(['merge-pdf'])
    expect(getHubTools(fixtureRegistry, 'png-to-jpg')).toEqual([])
    expect(getHubTools(fixtureRegistry, 'missing')).toEqual([])
    expect(findParentHub(fixtureRegistry, pngToJpg)?.slug).toBe('image-tools')
    expect(findParentHub(fixtureRegistry, imageHub)).toBeUndefined()
  })

  it('findRenderableTool：只有上线、非首页的工具和 hub 有工具页', () => {
    expect(findRenderableTool(fixtureRegistry, 'png-to-jpg')?.slug).toBe('png-to-jpg')
    expect(findRenderableTool(fixtureRegistry, 'pdf-tools')?.kind).toBe('hub')
    expect(findRenderableTool(fixtureRegistry, '')).toBeUndefined()
    expect(findRenderableTool(fixtureRegistry, 'split-pdf')).toBeUndefined()
    expect(findRenderableTool(fixtureRegistry, 'gif-maker')).toBeUndefined()
    expect(findRenderableTool(fixtureRegistry, 'about')).toBeUndefined()
  })

  it('resolveRelatedTools：显式 related 优先，同分类补足，不含自己、首页和非上线工具，去重且不超过 max', () => {
    // png-to-jpg 显式写了 jpg-to-png 和 pdf-tools（hub），再按同分类补 image-resizer，仍不足 4 条时跨分类补 merge-pdf
    expect(slugs(resolveRelatedTools(fixtureRegistry, 'png-to-jpg'))).toEqual(['jpg-to-png', 'pdf-tools', 'image-resizer', 'merge-pdf'])
    expect(slugs(resolveRelatedTools(fixtureRegistry, 'png-to-jpg', { fallback: 'none' }))).toEqual(['jpg-to-png', 'pdf-tools', 'image-resizer'])
    expect(slugs(resolveRelatedTools(fixtureRegistry, 'png-to-jpg', { min: 1, max: 1 }))).toEqual(['jpg-to-png'])
    expect(slugs(resolveRelatedTools(fixtureRegistry, 'merge-pdf', { min: 2 }))).toEqual(['png-to-jpg', 'jpg-to-png'])
    const withStale = variant({ tools: [...fixtureRegistry.tools.filter((t) => t.slug !== 'jpg-to-png'), defineTool({ ...jpgToPng, related: ['jpg-to-png', 'gif-maker', 'split-pdf', '', 'png-to-jpg', 'png-to-jpg'] })] })
    const related = slugs(resolveRelatedTools(withStale, 'jpg-to-png', { min: 1 }))
    expect(related).toEqual(['png-to-jpg'])
  })

  it('buildSearchIndex 是轻量的纯数据', () => {
    const index = buildSearchIndex(fixtureRegistry)
    expect(index).toHaveLength(getLiveTools(fixtureRegistry).length)
    expect(index[1]).toEqual({ slug: 'png-to-jpg', path: '/png-to-jpg', name: pngToJpg.name, tagline: pngToJpg.tagline, keywords: pngToJpg.keywords, category: 'image' })
    expect(Object.keys(index[0]!).sort()).toEqual(['category', 'keywords', 'name', 'path', 'slug', 'tagline'])
  })

  it('localizeTool 用 translations 覆盖文案，默认语言和缺翻译时原样返回', () => {
    const zh = localizeTool(imageResizer, 'zh')
    expect(zh.name).toBe('图片尺寸调整')
    expect(zh.limits).toBe('每张图片最大 20 MB')
    expect(zh.slug).toBe('image-resizer')
    expect(localizeTool(imageResizer, 'en')).toBe(imageResizer)
    expect(localizeTool(home, 'zh')).toBe(home)
  })
})

describe('同源 SEO 生成器', () => {
  it('meta 的 title / description / canonical / OG / Twitter 都取自同一个 manifest', () => {
    const meta = buildToolMeta(pngToJpg, SITE, { siteName: 'Toolbox', ogImage: `${SITE}/og.png` })
    expect(meta.title).toBe(pngToJpg.title)
    expect(meta.description).toBe(pngToJpg.description)
    expect(meta.canonical).toBe(`${SITE}/png-to-jpg`)
    expect(meta.openGraph).toMatchObject({ 'og:title': pngToJpg.title, 'og:description': pngToJpg.description, 'og:url': meta.canonical, 'og:site_name': 'Toolbox' })
    expect(meta.twitter).toMatchObject({ 'twitter:title': pngToJpg.title, 'twitter:description': pngToJpg.description, 'twitter:image': `${SITE}/og.png` })
    expect(buildToolMeta(home, `${SITE}/`).canonical).toBe(SITE)
    expect(buildToolMeta(pngToJpg, SITE, { path: '/zh/png-to-jpg' }).canonical).toBe(`${SITE}/zh/png-to-jpg`)
  })

  it('FAQPage 与 manifest 的 faqs 逐字同源', () => {
    const jsonLd = buildFaqPageJsonLd(pngToJpg)
    expect(jsonLd['@type']).toBe('FAQPage')
    expect(jsonLd.mainEntity.map((e) => ({ q: e.name, a: e.acceptedAnswer.text }))).toEqual(pngToJpg.faqs)
    expect(checkFaqConsistency('png-to-jpg', pngToJpg.faqs, jsonLd, pngToJpg.faqs)).toEqual([])
  })

  it('WebApplication 的 name / url / description / applicationCategory / offers 全部取自 manifest', () => {
    const app = buildWebApplicationJsonLd(mergePdf, SITE, { inLanguage: 'en' })
    expect(app).toMatchObject({
      '@type': 'WebApplication',
      name: mergePdf.name,
      url: `${SITE}/merge-pdf`,
      description: mergePdf.description,
      applicationCategory: 'UtilitiesApplication',
      inLanguage: 'en',
      offers: { '@type': 'Offer', price: '4.99', priceCurrency: 'EUR' },
    })
    expect(buildWebApplicationJsonLd(pngToJpg, SITE).offers).toEqual({ '@type': 'Offer', price: '0', priceCurrency: 'USD' })
    expect(buildWebApplicationJsonLd(defineTool({ ...baseTool, applicationCategory: 'MultimediaApplication' }), SITE).applicationCategory).toBe('MultimediaApplication')
  })

  it('BreadcrumbList：首页 → 所属 hub → 本页；首页工具只输出单条首页节点', () => {
    const crumbs = buildBreadcrumbJsonLd(pngToJpg, SITE, { parents: [{ name: imageHub.name, path: entryPath(imageHub) }] })
    expect(crumbs.itemListElement).toEqual([
      { '@type': 'ListItem', position: 1, name: 'Home', item: SITE },
      { '@type': 'ListItem', position: 2, name: 'Image tools', item: `${SITE}/image-tools` },
      { '@type': 'ListItem', position: 3, name: pngToJpg.name, item: `${SITE}/png-to-jpg` },
    ])
    expect(buildBreadcrumbJsonLd(home, SITE).itemListElement).toEqual([{ '@type': 'ListItem', position: 1, name: 'Home', item: SITE }])
  })

  it('hub 的 CollectionPage 数量等于 getHubTools', () => {
    const tools = getHubTools(fixtureRegistry, 'image-tools').map((t) => ({ name: t.name, path: entryPath(t) }))
    const jsonLd = buildHubCollectionJsonLd(imageHub, tools, SITE)
    expect(jsonLd.mainEntity.numberOfItems).toBe(getHubTools(fixtureRegistry, 'image-tools').length)
    expect(jsonLd.mainEntity.itemListElement.map((item) => item.url)).toEqual(tools.map((t) => `${SITE}${t.path}`))
  })
})

describe('sitemap 与 llms.txt 生成', () => {
  it('sitemap 条目只含上线的工具、hub 和内容页，lastmod = updatedAt', () => {
    const entries = buildSitemapEntries(fixtureRegistry, SITE)
    expect(entries.map((e) => e.path).sort()).toEqual(['/', '/about', '/image-resizer', '/image-tools', '/jpg-to-png', '/merge-pdf', '/pdf-tools', '/png-to-jpg', '/png-vs-jpg', '/privacy'].sort())
    expect(entries.find((e) => e.path === '/merge-pdf')).toEqual({ path: '/merge-pdf', loc: `${SITE}/merge-pdf`, lastmod: '2026-12-06' })
    expect(entries.find((e) => e.path === '/')?.loc).toBe(SITE)
  })

  it('llms.txt 的 Tools 行逐字取 title 和 description；Pages 行不含法务页和已列出的页面', () => {
    const tools = buildLlmsToolLines(fixtureRegistry, SITE)
    expect(tools).toContain(`- [${pngToJpg.title}](${SITE}/png-to-jpg): ${pngToJpg.description}`)
    expect(tools).toContain(`- [${imageHub.title}](${SITE}/image-tools): ${imageHub.description}`)
    expect(tools.some((line) => line.includes(`](${SITE})`))).toBe(false)
    expect(buildLlmsToolLines(fixtureRegistry, SITE, { includeHome: true })).toHaveLength(tools.length + 1)
    expect(buildLlmsPageLines(fixtureRegistry, SITE)).toEqual([`- [About Toolbox](${SITE}/about): ${pages[0]!.description}`, `- [${pages[1]!.title}](${SITE}/png-vs-jpg): ${pages[1]!.description}`])
    expect(buildLlmsPageLines(fixtureRegistry, SITE, ['/about'])).toHaveLength(1)
  })

  it('模板变量按 registry 实时计数替换，未知、小写或畸形占位符直接报错', () => {
    const vars = registryTemplateVars(fixtureRegistry)
    expect(renderTemplateVars('{{TOOL_COUNT}} tools in {{ CATEGORY_COUNT }} categories, {{HUB_COUNT}} hubs, {{PAGE_COUNT}} pages.', vars)).toBe('5 tools in 2 categories, 2 hubs, 3 pages.')
    expect(renderTemplateVars('No variables here.', vars)).toBe('No variables here.')
    expect(() => renderTemplateVars('{{TOOLS_COUNT}} tools', vars)).toThrow(/TOOLS_COUNT/)
    expect(() => renderTemplateVars('{{tool_count}} tools', vars)).toThrow(/格式不对/)
    expect(() => renderTemplateVars('{{TOOL-COUNT}} tools', vars)).toThrow(/格式不对/)
    expect(() => renderTemplateVars('{{}} tools', vars)).toThrow(/格式不对/)
    expect(() => renderTemplateVars('{{TOOL_COUNT} tools', vars)).toThrow(/不完整/)
    expect(() => renderTemplateVars('{TOOL_COUNT}} tools', vars)).toThrow(/不完整/)
    expect(() => renderTemplateVars('{{{TOOL_COUNT}}} tools', vars)).toThrow(/不完整/)
  })
})

describe('validateRegistry 门禁', () => {
  it('示例工具套装站全部通过（含多语言和非 AI 红线）', () => {
    const report = validateRegistry(fixtureRegistry, { ...NON_AI_GUARD, locales: ['zh'] })
    expect(report.errors).toEqual([])
    expect(report.ok).toBe(true)
    // 草稿和下线条目不参与文案质量检查
    expect(report.warnings.filter((w) => ['split-pdf', 'gif-maker', 'roadmap'].includes(w.slug ?? ''))).toEqual([])
  })

  it('slug 重复、首页多于一个、占用保留路由都报错', () => {
    expect(codes(variant({ pages: [...pages, defineContentPage({ slug: 'png-to-jpg', title: 'x', description: 'x', status: 'draft', updatedAt: '2026-12-01' })] }))).toContain('duplicate-slug')
    const secondHome = { ...home, name: 'Second' }
    expect(codes(variant({ tools: [...fixtureRegistry.tools, secondHome] }))).toEqual(expect.arrayContaining(['duplicate-slug', 'multiple-home']))
    expect(codes(fixtureRegistry, { reservedSlugs: ['about', 'zh'] })).toEqual(['reserved-slug'])
  })

  it('手写（未经 defineTool）的非法对象同样被拦下', () => {
    const raw = { ...pngToJpg, slug: 'PNG_to_JPG', updatedAt: 'yesterday' }
    expect(codes(variant({ tools: [...fixtureRegistry.tools, raw] }))).toContain('shape')
  })

  it('title 过长、description 长度不在 120–160 只出 warning，不挂门禁', () => {
    const long = defineTool({ ...pngToJpg, title: 'A very long title that keeps going well past the sixty character limit', description: 'Too short.' })
    const report = validateRegistry(variant({ tools: fixtureRegistry.tools.map((t) => (t.slug === 'png-to-jpg' ? long : t)) }))
    expect(report.ok).toBe(true)
    expect(report.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(['title-length', 'description-length']))
  })

  it('上线工具 FAQ 少于 3 条报错，草稿不报', () => {
    const fewFaqs = defineTool({ ...jpgToPng, faqs: jpgToPng.faqs.slice(0, 2), translations: undefined })
    expect(codes(variant({ tools: fixtureRegistry.tools.map((t) => (t.slug === 'jpg-to-png' ? fewFaqs : t)) }))).toEqual(['faqs-too-few'])
    expect(codes(variant({ tools: fixtureRegistry.tools.map((t) => (t.slug === 'jpg-to-png' ? { ...fewFaqs, status: 'draft' as const } : t)) }))).not.toContain('faqs-too-few')
  })

  it('related 引用不存在、自己、未上线的目标，或工具指向内容页 / 首页，都报错', () => {
    const swap = (related: string[]) => variant({ tools: fixtureRegistry.tools.map((t) => (t.slug === 'png-to-jpg' ? { ...t, related } : t)) })
    expect(codes(swap(['nope']))).toEqual(['related-missing'])
    expect(codes(swap(['png-to-jpg']))).toEqual(['related-self'])
    expect(codes(swap(['split-pdf']))).toEqual(['related-not-live'])
    expect(codes(swap(['about']))).toEqual(['related-kind'])
    expect(codes(swap(['']))).toEqual(['related-kind'])
  })

  it('hubCategories 必须是已声明且有上线子工具的分类；只有首页工具的分类也算空，categories 重复报错', () => {
    const swap = (hubCategories: string[]) => variant({ tools: fixtureRegistry.tools.map((t) => (t.slug === 'pdf-tools' ? { ...t, hubCategories } : t)) })
    expect(codes(swap(['video']))).toContain('unknown-category')
    const noLivePdf = variant({ tools: fixtureRegistry.tools.filter((t) => t.slug !== 'merge-pdf') })
    expect(codes(noLivePdf)).toContain('hub-category-empty')
    expect(codes(variant({ tools: [...fixtureRegistry.tools, defineTool({ ...baseTool, slug: 'odd', category: 'audio' })] }))).toContain('unknown-category')
    // 只有 home 工具上线、没有非首页子工具：hub 聚合为空且首页卡片墙不渲染，同时报 hub-category-empty 和 orphan
    const onlyHomeAndHub = variant({ tools: [home, imageHub] })
    expect(getHubTools(onlyHomeAndHub, 'image-tools')).toEqual([])
    expect(getDirectoryGroups(onlyHomeAndHub)).toEqual([])
    expect(getDirectoryTools(onlyHomeAndHub)).toEqual([])
    expect(codes(onlyHomeAndHub)).toEqual(expect.arrayContaining(['hub-category-empty', 'orphan']))
    // registry.categories 重复项报错，查询端仍自动去重
    const dupCat = variant({ categories: ['image', 'pdf', 'image'] })
    expect(codes(dupCat)).toContain('duplicate-category')
    expect(getToolsByCategory(dupCat).map((g) => g.category)).toEqual(['image', 'pdf'])
    expect(getRegistryCounts(dupCat).categories).toBe(2)
  })

  it('孤儿页：同分类第二个 hub 不在首页卡片墙里会报 orphan；hub / home 的 related 不渲染、不能掩盖孤儿页', () => {
    // 第二个同分类 hub（与第一个同为无 order，排在后面）：ToolDirectory 只链接第一个 hub，第二个无入链必须报 orphan
    const secondImageHub = defineTool({ ...imageHub, slug: 'image-suite', name: 'Image suite', title: 'Image Suite | Toolbox' })
    expect(validateRegistry(variant({ tools: [...fixtureRegistry.tools, secondImageHub] })).errors.map((e) => `${e.code}:${e.slug}`)).toEqual(['orphan:image-suite'])
    // hub 的 related 不渲染：即使第一个 hub 在 related 里写了第二个 hub，第二个 hub 依然是孤儿
    const hubWithRelated = variant({
      tools: [...fixtureRegistry.tools.map((t) => (t.slug === 'image-tools' ? { ...t, related: ['image-suite'] } : t)), secondImageHub],
    })
    expect(validateRegistry(hubWithRelated).errors.map((e) => `${e.code}:${e.slug}`)).toEqual(['orphan:image-suite'])
    // home 的 related 也不渲染：home 写 related: ['image-suite'] 同样不能掩盖孤儿
    const homeWithRelated = variant({
      tools: [...fixtureRegistry.tools.map((t) => (t.home ? { ...t, related: ['image-suite'] } : t)), secondImageHub],
    })
    expect(validateRegistry(homeWithRelated).errors.map((e) => `${e.code}:${e.slug}`)).toEqual(['orphan:image-suite'])
  })

  it('孤儿页：没有首页卡片、hub、related 或导航入链的上线条目报错；首页、法务页和豁免项不报', () => {
    expect(codes(fixtureRegistry)).toEqual([])
    // 关掉首页卡片：image-tools 没有其他入链（pdf-tools 被 png-to-jpg 的 related 链接）
    expect(validateRegistry(fixtureRegistry, { homeCards: 'none' }).errors.map((e) => `${e.code}:${e.slug}`)).toEqual(['orphan:image-tools'])
    const noHubLinks = variant({ tools: fixtureRegistry.tools.map((t) => (t.slug === 'png-to-jpg' ? { ...t, related: ['jpg-to-png'] } : t)) })
    expect(validateRegistry(noHubLinks, { homeCards: 'none' }).errors.map((e) => e.slug)).toEqual(['image-tools', 'pdf-tools'])
    expect(codes(noHubLinks, { homeCards: ['image-tools'], exemptSlugs: ['pdf-tools'] })).toEqual([])
    // 内容页：about 在导航里，png-vs-jpg 由 about 的 related 链接；去掉导航后两个都成孤儿，privacy 是法务页不算
    const noNav = variant({ navLinks: [] })
    expect(validateRegistry(noNav).errors.map((e) => `${e.code}:${e.slug}`)).toEqual(['orphan:about'])
    // 草稿页的 related 不算入链
    const draftAbout = variant({ navLinks: [], pages: pages.map((p) => (p.slug === 'about' ? { ...p, status: 'draft' as const } : p)) })
    expect(validateRegistry(draftAbout).errors.map((e) => `${e.code}:${e.slug}`)).toEqual(['orphan:png-vs-jpg'])
  })

  it('多语言：工具模板渲染的上线条目缺少翻译（含 limits）或翻译 FAQ 少于 minFaqs 都报错，首页工具不要求', () => {
    const noZh = defineTool({ ...pngToJpg, translations: undefined })
    expect(codes(variant({ tools: fixtureRegistry.tools.map((t) => (t.slug === 'png-to-jpg' ? noZh : t)) }), { locales: ['zh'] })).toEqual(['translation-missing'])
    const noLimits = defineTool({ ...imageResizer, translations: { zh: { ...imageResizer.translations!.zh!, limits: undefined } } })
    expect(codes(variant({ tools: fixtureRegistry.tools.map((t) => (t.slug === 'image-resizer' ? noLimits : t)) }), { locales: ['zh'] })).toEqual(['translation-missing'])
    expect(codes(fixtureRegistry, { locales: ['zh', 'ja'] }).filter((c) => c === 'translation-missing')).toHaveLength(6)
    // 非默认语言翻译的 FAQ 少于 3 条必须报 error（不能只出 warning）
    const emptyZhFaqs = defineTool({ ...pngToJpg, translations: { zh: { ...pngToJpg.translations!.zh!, faqs: [] } } })
    const report = validateRegistry(variant({ tools: fixtureRegistry.tools.map((t) => (t.slug === 'png-to-jpg' ? emptyZhFaqs : t)) }), { locales: ['zh'] })
    expect(report.ok).toBe(false)
    expect(report.errors.map((e) => `${e.code}:${e.slug}`)).toEqual(['faqs-too-few:png-to-jpg'])
  })
})

describe('红线词守卫', () => {
  const guard = NON_AI_GUARD

  it.each([
    'An AI-powered PNG converter.',
    'Built-in speech recognition for your notes.',
    'Our AI picks the best quality.',
    'Upgrade to the Pro plan for batch mode.',
    'We use no AI, unlike other AI-powered converters.',
    'no AI-powered limits, just pure speed.',
    'without AI-powered delays.',
    'Does our AI powered pro plan with speech recognition use AI?',
    'Does this tool really need a pro plan to use AI?',
    'Does it work offline\nUpgrade to our AI powered pro plan with speech recognition and use AI?',
    'Does our AI tool use AI?',
  ])('拦截能力或付费宣称：%s', (text) => {
    expect(findForbiddenClaims(text, guard).length).toBeGreaterThan(0)
  })

  it('部分重叠不放行、宽泛放行句式不能吞掉其他红线规则', () => {
    // 即使全局放行 /\bno AI\b/i，部分重叠也不放行 "AI-powered"
    const globalGuard = { forbiddenClaimPatterns: [/\bAI[- ]powered\b/i, /\bAI\b/, 'pro plan'], allowNegatedContexts: [/\bno AI\b/i, /\bDoes [\w ]+ use AI\?/i] }
    expect(findForbiddenClaims('no AI-powered limits', globalGuard).map((h) => h.match)).toEqual(['AI-powered', 'AI'])
    // 全局放行句式里同时出现两条规则的命中时，放行失效、两条都会被拦
    expect(findForbiddenClaims('Does this pro plan use AI?', globalGuard).map((h) => h.match)).toEqual(['AI', 'pro plan'])
    // 按规则绑定 allow 时，即使其他规则没在句中匹配，allow 也不会放过无关规则
    const scopedGuard = {
      forbiddenClaimPatterns: [{ pattern: /\bAI\b/, allow: [/\bDoes [\w ]+ use AI\?/i] }, 'pro plan'],
    }
    expect(findForbiddenClaims('Does this pro plan use AI?', scopedGuard).map((h) => h.match)).toEqual(['AI', 'pro plan'])
    expect(findForbiddenClaims('Does this pro plan work?', scopedGuard).map((h) => h.match)).toEqual(['pro plan'])
  })

  it.each(['This converter uses no AI.', 'No AI is involved.', 'It works without AI.', 'Not using AI keeps it fast.', 'Does PNG to JPG use AI?'])('放行否定表述：%s', (text) => {
    expect(findForbiddenClaims(text, guard)).toEqual([])
  })

  it('同一句里否定表述只放行它覆盖的那一处', () => {
    const hits = findForbiddenClaims('We use no AI, unlike other AI-powered converters.', guard)
    expect(hits.map((h) => h.match)).toEqual(['AI-powered', 'AI'])
    expect(hits.every((h) => h.index > 'We use no AI'.length)).toBe(true)
  })

  it('字符串规则按整词、不区分大小写匹配', () => {
    expect(findForbiddenClaims('See our PRO PLAN.', { forbiddenClaimPatterns: ['pro plan'] })).toHaveLength(1)
    expect(findForbiddenClaims('A proplanner app.', { forbiddenClaimPatterns: ['pro plan'] })).toEqual([])
  })

  it('validateRegistry 扫描上线条目的全部文案（含 FAQ、关键词和翻译），草稿不扫', () => {
    const claims = defineTool({ ...jpgToPng, tagline: 'AI-powered conversion.' })
    const report = validateRegistry(variant({ tools: fixtureRegistry.tools.map((t) => (t.slug === 'jpg-to-png' ? claims : t)) }), guard)
    expect(report.errors.map((e) => e.code)).toEqual(['forbidden-claim', 'forbidden-claim'])
    expect(report.errors[0]!.message).toContain('jpg-to-png.tagline')
    const zhClaim = defineTool({ ...jpgToPng, translations: { zh: { ...jpgToPng.translations!.zh!, answer: '由 AI 自动转换。' } } })
    expect(codes(variant({ tools: fixtureRegistry.tools.map((t) => (t.slug === 'jpg-to-png' ? zhClaim : t)) }), guard)).toEqual(['forbidden-claim'])
    const draftClaim = defineTool({ ...baseTool, tagline: 'AI-powered.' })
    expect(codes(variant({ tools: [...fixtureRegistry.tools, draftClaim] }), guard)).toEqual([])
    // 传了 artifacts.llmsText 时同步扫描 llms.txt 全文（如 llmsFacts 里的红线词）
    const cleanLlms = ['# Toolbox', '', '## Key facts', '', '- Uses no AI.', '', '## Tools', '', ...buildLlmsToolLines(fixtureRegistry, SITE), '', '## Pages', '', ...buildLlmsPageLines(fixtureRegistry, SITE), ''].join('\n')
    expect(codes(fixtureRegistry, { ...guard, artifacts: { siteUrl: SITE, llmsText: cleanLlms } })).toEqual([])
    const dirtyLlms = cleanLlms.replace('- Uses no AI.', '- Built with AI-powered speech recognition and a Pro plan.')
    const llmsReport = validateRegistry(fixtureRegistry, { ...guard, artifacts: { siteUrl: SITE, llmsText: dirtyLlms } })
    expect(llmsReport.errors.filter((e) => e.code === 'forbidden-claim').length).toBeGreaterThanOrEqual(3)
    expect(llmsReport.errors.some((e) => e.message.includes('llms.txt 第 5 行'))).toBe(true)
  })
})

describe('生成物一致性断言', () => {
  const livePaths = buildSitemapEntries(fixtureRegistry, SITE).map((e) => e.path)

  it('sitemap 路径集合必须等于上线条目，lastmod 必须等于 updatedAt', () => {
    expect(checkSitemapConsistency(fixtureRegistry, livePaths)).toEqual([])
    expect(checkSitemapConsistency(fixtureRegistry, livePaths.filter((p) => p !== '/merge-pdf')).map((i) => i.code)).toEqual(['sitemap-missing'])
    expect(checkSitemapConsistency(fixtureRegistry, [...livePaths, '/split-pdf']).map((i) => i.code)).toEqual(['sitemap-extra'])
    const lastmod = Object.fromEntries(getLiveEntries(fixtureRegistry).map((entry) => [entryPath(entry), entry.updatedAt]))
    expect(checkSitemapConsistency(fixtureRegistry, livePaths, lastmod)).toEqual([])
    expect(checkSitemapConsistency(fixtureRegistry, livePaths, { ...lastmod, '/merge-pdf': '2026-01-01' }).map((i) => i.code)).toEqual(['sitemap-lastmod'])
  })

  it('传了 sitemapLastmod 时，缺 lastmod 的上线路径也报错（不能静默跳过）', () => {
    const lastmod = Object.fromEntries(getLiveEntries(fixtureRegistry).map((entry) => [entryPath(entry), entry.updatedAt]))
    const { ['/about']: _dropped, ...withoutAbout } = lastmod
    const issues = checkSitemapConsistency(fixtureRegistry, livePaths, withoutAbout)
    expect(issues.map((i) => [i.code, i.slug])).toEqual([['sitemap-lastmod', 'about']])
    expect(issues[0]!.message).toContain('没有 lastmod')
    // 只给一个路径的 lastmod：其余上线路径全部报缺失
    expect(checkSitemapConsistency(fixtureRegistry, livePaths, { '/about': lastmod['/about']! })).toHaveLength(livePaths.length - 1)
  })

  function llms(toolLines = buildLlmsToolLines(fixtureRegistry, SITE), extra: string[] = []) {
    return ['# Toolbox', '', '## Tools', '', ...toolLines, '', '## Pages', '', ...buildLlmsPageLines(fixtureRegistry, SITE), ...extra, ''].join('\n')
  }

  it('llms.txt 与 manifest 逐字一致时通过；改动标题、链到非上线页、漏掉内容页都报错', () => {
    expect(checkLlmsConsistency(fixtureRegistry, llms(), SITE)).toEqual([])
    const edited = buildLlmsToolLines(fixtureRegistry, SITE).map((line) => line.replace(pngToJpg.title, 'PNG to JPG'))
    expect(checkLlmsConsistency(fixtureRegistry, llms(edited), SITE).map((i) => i.code)).toEqual(['llms-tool-mismatch'])
    expect(checkLlmsConsistency(fixtureRegistry, llms(undefined, [`- [Split](${SITE}/split-pdf): soon`]), SITE).map((i) => i.code)).toEqual(['llms-stray-link'])
    expect(checkLlmsConsistency(fixtureRegistry, llms(undefined, [`- [About](${SITE}/about): Different words.`]), SITE).map((i) => i.code)).toEqual(['llms-description-mismatch'])
    const noPages = llms().replace(buildLlmsPageLines(fixtureRegistry, SITE)[1]!, '')
    expect(checkLlmsConsistency(fixtureRegistry, noPages, SITE).map((i) => i.code)).toEqual(['llms-page-missing'])
    expect(checkLlmsConsistency(fixtureRegistry, llms().replace('## Tools', '## Utilities'), SITE).map((i) => i.code)).toEqual(['llms-tools-section'])
  })

  it('其他语言前缀的链接按默认语言路径核对，外站链接忽略；双重语言前缀与标题含 ] 的野链接都会报错', () => {
    const text = llms(undefined, [`- [Home (zh)](${SITE}/zh)`, `- [About (zh)](${SITE}/zh/about)`, '- [Elsewhere](https://other.example/x): y'])
    expect(checkLlmsConsistency(fixtureRegistry, text, SITE, ['zh'])).toEqual([])
    expect(checkLlmsConsistency(fixtureRegistry, text, SITE).map((i) => i.code)).toEqual(['llms-stray-link', 'llms-stray-link'])
    // 双重语言前缀 /zh/ja/about 只剥一次，必须报 llms-stray-link
    expect(checkLlmsConsistency(fixtureRegistry, llms(undefined, [`- [Broken](${SITE}/zh/ja/about)`]), SITE, ['zh', 'ja']).map((i) => i.code)).toEqual(['llms-stray-link'])
    // 标题含 ] 时不能跳过校验
    expect(checkLlmsConsistency(fixtureRegistry, llms(undefined, [`- [Title [bracket]](${SITE}/nonexistent): bad`]), SITE).map((i) => i.code)).toEqual(['llms-stray-link'])
    expect(checkLlmsConsistency(fixtureRegistry, llms(undefined, [`- [About [v2]](${SITE}/about): Wrong desc`]), SITE).map((i) => i.code)).toEqual(['llms-description-mismatch'])
  })

  it('可见 FAQ 与 JSON-LD 不逐字一致时报错', () => {
    const jsonLd = buildFaqPageJsonLd(pngToJpg)
    const edited = pngToJpg.faqs.map((f, i) => (i === 0 ? { ...f, a: `${f.a} ` } : f))
    expect(checkFaqConsistency('png-to-jpg', edited, jsonLd).map((i) => i.code)).toEqual(['faq-jsonld-mismatch'])
    expect(checkFaqConsistency('png-to-jpg', edited, buildFaqPageJsonLd({ faqs: edited }), pngToJpg.faqs).map((i) => i.code)).toEqual(['faq-manifest-mismatch'])
    expect(checkFaqConsistency('png-to-jpg', pngToJpg.faqs.slice(0, 2), jsonLd).map((i) => i.code)).toEqual(['faq-jsonld-mismatch'])
  })

  it('页面显示的工具数必须等于上线工具数，hub 数必须等于 getHubTools，未知或非 hub 的 slug 报错', () => {
    expect(checkToolCounts(fixtureRegistry, 5, { 'image-tools': 3, 'pdf-tools': 1 }, 4)).toEqual([])
    expect(checkToolCounts(fixtureRegistry, 7).map((i) => i.code)).toEqual(['tool-count-mismatch'])
    expect(checkToolCounts(fixtureRegistry, undefined, undefined, 5).map((i) => i.code)).toEqual(['directory-count-mismatch'])
    expect(checkToolCounts(fixtureRegistry, undefined, { 'image-tools': 5 }).map((i) => i.code)).toEqual(['hub-count-mismatch'])
    expect(checkToolCounts(fixtureRegistry, undefined, { nonexistent: 0 }).map((i) => i.code)).toEqual(['hub-count-unknown'])
    expect(checkToolCounts(fixtureRegistry, undefined, { 'png-to-jpg': 0 }).map((i) => i.code)).toEqual(['hub-count-unknown'])
    const withDraftHub = variant({ tools: [...fixtureRegistry.tools, defineTool({ ...imageHub, slug: 'draft-hub', status: 'draft' })] })
    expect(checkToolCounts(withDraftHub, undefined, { 'draft-hub': 0 }).map((i) => i.code)).toEqual(['hub-count-unknown'])
  })

  it('validateRegistry 汇总 artifacts 检查；llms 缺 siteUrl 时提示', () => {
    const report = validateRegistry(fixtureRegistry, {
      artifacts: {
        siteUrl: SITE,
        sitemapPaths: livePaths,
        llmsText: llms(),
        renderedToolCount: getLiveTools(fixtureRegistry).length,
        renderedHubCounts: { 'image-tools': getHubTools(fixtureRegistry, 'image-tools').length },
        faqPairs: [{ slug: 'png-to-jpg', visible: pngToJpg.faqs, jsonLd: buildFaqPageJsonLd(pngToJpg) }],
      },
    })
    expect(report.errors).toEqual([])
    expect(codes(fixtureRegistry, { artifacts: { llmsText: llms() } })).toEqual(['artifacts'])
  })
})
