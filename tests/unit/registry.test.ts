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
  getHubTools,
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
function variant(patch: { tools?: ToolRegistry['tools']; pages?: ToolRegistry['pages']; navLinks?: readonly string[] }): ToolRegistry {
  return defineRegistry({
    categories: FIXTURE_CATEGORIES,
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
    ['货币不是三位代码', { pricing: { price: '1', priceCurrency: 'usd' } }],
    ['翻译缺字段', { translations: { zh: { name: '演示' } } }],
    ['limits 为空串', { limits: '' }],
  ])('结构错误直接抛 RegistryDefinitionError：%s', (_, patch) => {
    expect(() => defineTool({ ...baseTool, ...patch } as ToolInput)).toThrow(RegistryDefinitionError)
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

  it('BreadcrumbList：首页 → 所属 hub → 本页', () => {
    const crumbs = buildBreadcrumbJsonLd(pngToJpg, SITE, { parents: [{ name: imageHub.name, path: entryPath(imageHub) }] })
    expect(crumbs.itemListElement).toEqual([
      { '@type': 'ListItem', position: 1, name: 'Home', item: SITE },
      { '@type': 'ListItem', position: 2, name: 'Image tools', item: `${SITE}/image-tools` },
      { '@type': 'ListItem', position: 3, name: pngToJpg.name, item: `${SITE}/png-to-jpg` },
    ])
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

  it('模板变量按 registry 实时计数替换，未知变量直接报错', () => {
    const vars = registryTemplateVars(fixtureRegistry)
    expect(renderTemplateVars('{{TOOL_COUNT}} tools in {{ CATEGORY_COUNT }} categories, {{HUB_COUNT}} hubs, {{PAGE_COUNT}} pages.', vars)).toBe('5 tools in 2 categories, 2 hubs, 3 pages.')
    expect(renderTemplateVars('No variables here.', vars)).toBe('No variables here.')
    expect(() => renderTemplateVars('{{TOOLS_COUNT}} tools', vars)).toThrow(/TOOLS_COUNT/)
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

  it('hubCategories 必须是已声明且有上线工具的分类', () => {
    const swap = (hubCategories: string[]) => variant({ tools: fixtureRegistry.tools.map((t) => (t.slug === 'pdf-tools' ? { ...t, hubCategories } : t)) })
    expect(codes(swap(['video']))).toContain('unknown-category')
    const noLivePdf = variant({ tools: fixtureRegistry.tools.filter((t) => t.slug !== 'merge-pdf') })
    expect(codes(noLivePdf)).toContain('hub-category-empty')
    expect(codes(variant({ tools: [...fixtureRegistry.tools, defineTool({ ...baseTool, slug: 'odd', category: 'audio' })] }))).toContain('unknown-category')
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

  it('多语言：工具模板渲染的上线条目缺少翻译（含 limits）报错，首页工具不要求', () => {
    const noZh = defineTool({ ...pngToJpg, translations: undefined })
    expect(codes(variant({ tools: fixtureRegistry.tools.map((t) => (t.slug === 'png-to-jpg' ? noZh : t)) }), { locales: ['zh'] })).toEqual(['translation-missing'])
    const noLimits = defineTool({ ...imageResizer, translations: { zh: { ...imageResizer.translations!.zh!, limits: undefined } } })
    expect(codes(variant({ tools: fixtureRegistry.tools.map((t) => (t.slug === 'image-resizer' ? noLimits : t)) }), { locales: ['zh'] })).toEqual(['translation-missing'])
    expect(codes(fixtureRegistry, { locales: ['zh', 'ja'] }).filter((c) => c === 'translation-missing')).toHaveLength(6)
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
  ])('拦截能力或付费宣称：%s', (text) => {
    expect(findForbiddenClaims(text, guard).length).toBeGreaterThan(0)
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
  })
})

describe('生成物一致性断言', () => {
  const livePaths = buildSitemapEntries(fixtureRegistry, SITE).map((e) => e.path)

  it('sitemap 路径集合必须等于上线条目，lastmod 必须等于 updatedAt', () => {
    expect(checkSitemapConsistency(fixtureRegistry, livePaths)).toEqual([])
    expect(checkSitemapConsistency(fixtureRegistry, livePaths.filter((p) => p !== '/merge-pdf')).map((i) => i.code)).toEqual(['sitemap-missing'])
    expect(checkSitemapConsistency(fixtureRegistry, [...livePaths, '/split-pdf']).map((i) => i.code)).toEqual(['sitemap-extra'])
    expect(checkSitemapConsistency(fixtureRegistry, livePaths, { '/merge-pdf': '2026-01-01' }).map((i) => i.code)).toEqual(['sitemap-lastmod'])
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

  it('其他语言前缀的链接按默认语言路径核对，外站链接忽略', () => {
    const text = llms(undefined, [`- [Home (zh)](${SITE}/zh)`, `- [About (zh)](${SITE}/zh/about)`, '- [Elsewhere](https://other.example/x): y'])
    expect(checkLlmsConsistency(fixtureRegistry, text, SITE, ['zh'])).toEqual([])
    expect(checkLlmsConsistency(fixtureRegistry, text, SITE).map((i) => i.code)).toEqual(['llms-stray-link', 'llms-stray-link'])
  })

  it('可见 FAQ 与 JSON-LD 不逐字一致时报错', () => {
    const jsonLd = buildFaqPageJsonLd(pngToJpg)
    const edited = pngToJpg.faqs.map((f, i) => (i === 0 ? { ...f, a: `${f.a} ` } : f))
    expect(checkFaqConsistency('png-to-jpg', edited, jsonLd).map((i) => i.code)).toEqual(['faq-jsonld-mismatch'])
    expect(checkFaqConsistency('png-to-jpg', edited, buildFaqPageJsonLd({ faqs: edited }), pngToJpg.faqs).map((i) => i.code)).toEqual(['faq-manifest-mismatch'])
    expect(checkFaqConsistency('png-to-jpg', pngToJpg.faqs.slice(0, 2), jsonLd).map((i) => i.code)).toEqual(['faq-jsonld-mismatch'])
  })

  it('页面显示的工具数必须等于上线工具数，hub 数必须等于 getHubTools', () => {
    expect(checkToolCounts(fixtureRegistry, 5, { 'image-tools': 3, 'pdf-tools': 1 })).toEqual([])
    expect(checkToolCounts(fixtureRegistry, 7).map((i) => i.code)).toEqual(['tool-count-mismatch'])
    expect(checkToolCounts(fixtureRegistry, undefined, { 'image-tools': 5 }).map((i) => i.code)).toEqual(['hub-count-mismatch'])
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
