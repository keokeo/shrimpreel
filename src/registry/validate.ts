// Presentation Consistency Gate：validateRegistry 检查 manifest 本身（结构、长度、引用、孤儿页、红线词），
// 传入 artifacts 时再核对生成物（sitemap、llms.txt、可见 FAQ 与 JSON-LD、页面上渲染的工具数）与 registry 是否一致。
// error 让 npm test / npm run registry:check 失败；warning 只提示（标题过长、描述长度不在建议区间等）。
import { buildLlmsToolLines, llmsPageEntries } from './artifacts.ts'
import { pageShapeProblems, toolShapeProblems } from './define.ts'
import { entryPath, findTool, getDirectoryGroups, getDirectoryTools, getHubTools, getLiveEntries, getLiveHubs, getLiveTools, isLive, resolveRelatedTools } from './queries.ts'
import type { FaqItem, RegistryEntry, ToolManifest, ToolRegistry, ToolText } from './types.ts'

export type IssueLevel = 'error' | 'warning'

export interface RegistryIssue {
  level: IssueLevel
  code: string
  slug?: string
  message: string
}

export type ClaimPattern = RegExp | string

// 带作用域的红线规则：allow 只用来放行这一条规则的命中，不会放过其他规则的命中
export interface ScopedClaimRule {
  pattern: ClaimPattern
  allow?: readonly ClaimPattern[]
}

export type ClaimRule = ClaimPattern | ScopedClaimRule

export interface ClaimGuard {
  // 站点红线：不能出现的能力或付费宣称，例如非 AI 站的 /\bAI[- ]powered\b/i、未开售时的 /\bpremium plan\b/i。
  // 需要放行否定说法的规则写成 { pattern, allow }，例如 { pattern: /\bAI\b/, allow: [/\bno AI\b(?![- ]powered)/i] }
  forbiddenClaimPatterns?: readonly ClaimRule[]
  // 对所有规则生效的放行表述。优先用规则自己的 allow；这里只放短语级、不跨行（用 [ \t] 不用 \s）的否定说法
  allowNegatedContexts?: readonly ClaimPattern[]
}

export interface RegistryArtifacts {
  siteUrl?: string
  // 实际 sitemap.xml 里默认语言的路径（'/'、'/pricing'…）；sitemapLastmod 可选，键为路径
  sitemapPaths?: readonly string[]
  sitemapLastmod?: Readonly<Record<string, string>>
  // 实际 /llms.txt 的全文（需要同时传 siteUrl）
  llmsText?: string
  // 页面上显示的工具总数、各 hub 显示的工具数
  renderedToolCount?: number
  // 首页卡片墙标题下显示的工具数（应等于卡片张数）
  renderedDirectoryCount?: number
  renderedHubCounts?: Readonly<Record<string, number>>
  // 页面可见 FAQ 与该页 FAQPage JSON-LD；slug 是工具时还会和 manifest 的 faqs 逐字比对
  faqPairs?: ReadonlyArray<{ slug: string; visible: readonly FaqItem[]; jsonLd: unknown }>
}

export interface ValidateOptions extends ClaimGuard {
  // 孤儿页豁免（法务页 kind: 'legal' 和首页自动豁免）
  exemptSlugs?: readonly string[]
  // 首页卡片墙链接了哪些条目：'all'（默认，与 src/components/ToolPage.tsx 的 ToolDirectory 一致：getDirectoryGroups 的子工具卡片
  // 和每个分类标题链接的 hub）、'none' 或 slug 列表
  homeCards?: 'all' | 'none' | readonly string[]
  // 非默认语言：工具模板渲染的上线条目必须有这些语言的 translations；llms.txt 里这些语言前缀的链接按默认语言路径核对
  locales?: readonly string[]
  // 站内已占用的路由（不能被工具或内容页的 slug 占用）
  reservedSlugs?: readonly string[]
  titleMax?: number
  descriptionMin?: number
  descriptionMax?: number
  minFaqs?: number
  artifacts?: RegistryArtifacts
}

export interface RegistryReport {
  ok: boolean
  errors: RegistryIssue[]
  warnings: RegistryIssue[]
  issues: RegistryIssue[]
}

// ---------- 红线词 ----------

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function toGlobalRegExp(pattern: ClaimPattern): RegExp {
  if (typeof pattern === 'string') {
    const start = /^\w/.test(pattern) ? '\\b' : ''
    const end = /\w$/.test(pattern) ? '\\b' : ''
    return new RegExp(`${start}${escapeRegExp(pattern)}${end}`, 'gi')
  }
  return new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)
}

function spans(text: string, pattern: ClaimPattern) {
  const out: Array<{ start: number; end: number; match: string }> = []
  const re = toGlobalRegExp(pattern)
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[0] === '') {
      re.lastIndex++
      continue
    }
    out.push({ start: m.index, end: m.index + m[0].length, match: m[0] })
  }
  return out
}

export interface ClaimHit {
  pattern: string
  match: string
  index: number
}

const isScopedRule = (rule: ClaimRule): rule is ScopedClaimRule => typeof rule === 'object' && rule !== null && !(rule instanceof RegExp)

type Span = { start: number; end: number }
const contains = (outer: Span, inner: Span) => outer.start <= inner.start && inner.end <= outer.end
const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end

// 找出文本里的红线宣称。一处命中只有同时满足下面两条才算否定语境、被放行：
// 1. 某个放行表述（这条规则自己的 allow，或全局 allowNegatedContexts）的匹配范围完整包含这处命中（部分重叠不算，
//    所以 "no AI" 放不过 "no AI-powered limits" 里的 "AI-powered"）；
// 2. 这个放行范围里没有其他规则的命中（宽泛的放行句式，例如 "Does … use AI?"，不能顺带放过同一句里的 "pro plan"）。
export function findForbiddenClaims(text: string, guard: ClaimGuard): ClaimHit[] {
  const rules = (guard.forbiddenClaimPatterns ?? []).map((rule) => (isScopedRule(rule) ? { pattern: rule.pattern, allow: rule.allow ?? [] } : { pattern: rule, allow: [] }))
  const ruleHits = rules.map((rule) => spans(text, rule.pattern))
  const globalAllowed = (guard.allowNegatedContexts ?? []).flatMap((pattern) => spans(text, pattern))
  const hits: ClaimHit[] = []
  rules.forEach((rule, i) => {
    const allowed = [...rule.allow.flatMap((pattern) => spans(text, pattern)), ...globalAllowed]
    const otherHits = ruleHits.flatMap((list, j) => (j === i ? [] : list))
    for (const hit of ruleHits[i]!) {
      if (allowed.some((allow) => contains(allow, hit) && !otherHits.some((other) => overlaps(allow, other)))) continue
      hits.push({ pattern: String(rule.pattern), match: hit.match, index: hit.start })
    }
  })
  return hits
}

function entryTexts(entry: RegistryEntry): Array<{ field: string; text: string }> {
  if (entry.entry === 'page') return [{ field: 'title', text: entry.title }, { field: 'description', text: entry.description }]
  const texts: Array<{ field: string; text: string }> = []
  const addText = (prefix: string, t: ToolText) => {
    for (const field of ['name', 'title', 'tagline', 'description', 'answer'] as const) texts.push({ field: `${prefix}${field}`, text: t[field] })
    if (t.limits) texts.push({ field: `${prefix}limits`, text: t.limits })
    t.faqs.forEach((faq, i) => texts.push({ field: `${prefix}faqs[${i}].q`, text: faq.q }, { field: `${prefix}faqs[${i}].a`, text: faq.a }))
  }
  addText('', entry)
  entry.keywords.forEach((keyword, i) => texts.push({ field: `keywords[${i}]`, text: keyword }))
  for (const [locale, text] of Object.entries(entry.translations ?? {})) addText(`translations.${locale}.`, text)
  return texts
}

// ---------- 生成物一致性（也可单独调用） ----------

export function checkSitemapConsistency(registry: ToolRegistry, sitemapPaths: readonly string[], lastmod?: Readonly<Record<string, string>>): RegistryIssue[] {
  const issues: RegistryIssue[] = []
  const expected = new Map(getLiveEntries(registry).map((entry) => [entryPath(entry), entry]))
  const actual = new Set(sitemapPaths)
  for (const [path, entry] of expected) {
    if (!actual.has(path)) issues.push({ level: 'error', code: 'sitemap-missing', slug: entry.slug, message: `sitemap 缺少上线条目 ${path}` })
    else if (lastmod && !Object.hasOwn(lastmod, path)) {
      issues.push({ level: 'error', code: 'sitemap-lastmod', slug: entry.slug, message: `sitemap 里 ${path} 没有 lastmod（应为 updatedAt ${entry.updatedAt}）` })
    } else if (lastmod && lastmod[path] !== entry.updatedAt) {
      issues.push({ level: 'error', code: 'sitemap-lastmod', slug: entry.slug, message: `${path} 的 lastmod ${lastmod[path]} ≠ updatedAt ${entry.updatedAt}` })
    }
  }
  for (const path of actual) {
    if (!expected.has(path)) issues.push({ level: 'error', code: 'sitemap-extra', message: `sitemap 里的 ${path} 不是 registry 的上线条目` })
  }
  return issues
}

// 标题里可以有 ]（贪婪匹配到最后一个 "](")；URL 不含空格和右括号
const LLMS_LINK = /^- \[(.*)\]\(([^)\s]+)\)(?:: (.*))?$/

export function checkLlmsConsistency(registry: ToolRegistry, llmsText: string, siteUrl: string, locales: readonly string[] = []): RegistryIssue[] {
  const issues: RegistryIssue[] = []
  const lines = llmsText.split('\n')
  const lineSet = new Set(lines)
  // Tools 段：每个上线工具和 hub 的行必须逐字等于 manifest 生成的行（标题 = title，描述 = description）
  const expectedToolLines = buildLlmsToolLines(registry, siteUrl)
  const toolSlugs = [...getLiveTools(registry), ...getLiveHubs(registry)].filter((tool) => !tool.home).map((tool) => tool.slug)
  expectedToolLines.forEach((line, i) => {
    if (!lineSet.has(line)) issues.push({ level: 'error', code: 'llms-tool-mismatch', slug: toolSlugs[i], message: `llms.txt 缺少与 manifest 逐字一致的条目：${line}` })
  })
  if (expectedToolLines.length > 0 && !lines.includes('## Tools')) issues.push({ level: 'error', code: 'llms-tools-section', message: 'llms.txt 缺少 ## Tools 段' })
  // 所有链接：本站链接必须指向上线条目；链到内容页且带描述时，描述必须等于 manifest
  const origin = siteUrl.replace(/\/+$/, '')
  const live = new Map(getLiveEntries(registry).map((entry) => [entryPath(entry), entry]))
  const linked = new Set<string>()
  for (const line of lines) {
    const m = LLMS_LINK.exec(line)
    if (!m) continue
    const url = m[2]!
    if (url !== origin && !url.startsWith(`${origin}/`)) continue
    let path = url.slice(origin.length) || '/'
    // 只去掉一层语言前缀：/zh/ja/about 不是合法页面，不能被剥两次后当成 /about
    for (const locale of locales) {
      if (path === `/${locale}`) {
        path = '/'
        break
      }
      if (path.startsWith(`/${locale}/`)) {
        path = path.slice(locale.length + 1)
        break
      }
    }
    const entry = live.get(path)
    if (!entry) {
      issues.push({ level: 'error', code: 'llms-stray-link', message: `llms.txt 链接了不是上线条目的页面：${url}` })
      continue
    }
    linked.add(path)
    if (m[3] !== undefined && m[3] !== entry.description) {
      issues.push({ level: 'error', code: 'llms-description-mismatch', slug: entry.slug, message: `llms.txt 中 ${path} 的描述与 manifest.description 不一致` })
    }
  }
  for (const page of llmsPageEntries(registry)) {
    if (!linked.has(entryPath(page))) issues.push({ level: 'error', code: 'llms-page-missing', slug: page.slug, message: `llms.txt 没有列出上线内容页 ${entryPath(page)}` })
  }
  return issues
}

type JsonLdFaq = { mainEntity?: Array<{ name?: unknown; acceptedAnswer?: { text?: unknown } }> }

export function checkFaqConsistency(slug: string, visible: readonly FaqItem[], jsonLd: unknown, manifestFaqs?: readonly FaqItem[]): RegistryIssue[] {
  const issues: RegistryIssue[] = []
  const entities = (jsonLd as JsonLdFaq | null)?.mainEntity ?? []
  const fromJsonLd = entities.map((e) => ({ q: e.name, a: e.acceptedAnswer?.text }))
  const same = (a: ReadonlyArray<{ q: unknown; a: unknown }>, b: ReadonlyArray<{ q: unknown; a: unknown }>) => a.length === b.length && a.every((item, i) => item.q === b[i]!.q && item.a === b[i]!.a)
  if (!same(visible, fromJsonLd)) issues.push({ level: 'error', code: 'faq-jsonld-mismatch', slug, message: `${slug || '/'} 的可见 FAQ 与 FAQPage JSON-LD 不逐字一致` })
  if (manifestFaqs && !same(visible, manifestFaqs)) issues.push({ level: 'error', code: 'faq-manifest-mismatch', slug, message: `${slug || '/'} 的可见 FAQ 与 manifest.faqs 不逐字一致` })
  return issues
}

// renderedToolCount：页面上的全站工具数（= getLiveTools().length，含首页工具）；
// renderedDirectoryCount：首页卡片墙标题下的数字（= 卡片张数，getDirectoryTools().length）；
// renderedHubCounts：各 hub 页显示的工具数，键必须是上线的 hub
export function checkToolCounts(
  registry: ToolRegistry,
  renderedToolCount?: number,
  renderedHubCounts?: Readonly<Record<string, number>>,
  renderedDirectoryCount?: number,
): RegistryIssue[] {
  const issues: RegistryIssue[] = []
  const actual = getLiveTools(registry).length
  if (renderedToolCount !== undefined && renderedToolCount !== actual) {
    issues.push({ level: 'error', code: 'tool-count-mismatch', message: `页面显示的工具数 ${renderedToolCount} ≠ 上线工具数 ${actual}` })
  }
  const cards = getDirectoryTools(registry).length
  if (renderedDirectoryCount !== undefined && renderedDirectoryCount !== cards) {
    issues.push({ level: 'error', code: 'directory-count-mismatch', message: `首页卡片墙显示 ${renderedDirectoryCount} 个工具，实际卡片 ${cards} 张` })
  }
  for (const [slug, count] of Object.entries(renderedHubCounts ?? {})) {
    const hub = findTool(registry, slug)
    if (!hub || hub.kind !== 'hub' || !isLive(hub)) {
      issues.push({ level: 'error', code: 'hub-count-unknown', slug, message: `renderedHubCounts 里的 "${slug}" 不是上线的 hub` })
      continue
    }
    const expected = getHubTools(registry, slug).length
    if (count !== expected) issues.push({ level: 'error', code: 'hub-count-mismatch', slug, message: `hub ${slug} 显示 ${count} 个工具，实际聚合 ${expected} 个` })
  }
  return issues
}

// ---------- 主校验 ----------

export function validateRegistry(registry: ToolRegistry, options: ValidateOptions = {}): RegistryReport {
  const { titleMax = 60, descriptionMin = 120, descriptionMax = 160, minFaqs = 3 } = options
  const issues: RegistryIssue[] = []
  const error = (code: string, message: string, slug?: string) => issues.push({ level: 'error', code, slug, message })
  const warn = (code: string, message: string, slug?: string) => issues.push({ level: 'warning', code, slug, message })
  const label = (slug: string) => (slug === '' ? '(home)' : slug)

  const entries: RegistryEntry[] = [...registry.tools, ...registry.pages]

  // 1. 结构与 slug
  for (const tool of registry.tools) for (const p of toolShapeProblems(tool as unknown as Record<string, unknown>)) error('shape', `${label(tool.slug)}: ${p}`, tool.slug)
  for (const page of registry.pages) for (const p of pageShapeProblems(page as unknown as Record<string, unknown>)) error('shape', `${label(page.slug)}: ${p}`, page.slug)
  const seen = new Set<string>()
  for (const entry of entries) {
    if (seen.has(entry.slug)) error('duplicate-slug', `slug "${entry.slug}" 重复`, entry.slug)
    seen.add(entry.slug)
  }
  const homes = registry.tools.filter((tool) => tool.home)
  if (homes.length > 1) error('multiple-home', `只能有一个首页工具，实际 ${homes.length} 个`)
  const reserved = new Set(options.reservedSlugs ?? [])
  for (const entry of entries) if (reserved.has(entry.slug)) error('reserved-slug', `slug "${entry.slug}" 与站内路由冲突`, entry.slug)

  // 2. 分类
  const categories = new Set<string>()
  for (const category of registry.categories) {
    if (categories.has(category)) error('duplicate-category', `registry.categories 里的 "${category}" 重复`)
    categories.add(category)
  }
  const liveTools = getLiveTools(registry)
  for (const tool of registry.tools) {
    if (!categories.has(tool.category)) error('unknown-category', `${label(tool.slug)}: category "${tool.category}" 不在 registry.categories 里`, tool.slug)
    for (const category of tool.hubCategories ?? []) {
      if (!categories.has(category)) error('unknown-category', `${tool.slug}: hubCategories 里的 "${category}" 不在 registry.categories 里`, tool.slug)
      // 与 getHubTools 一致：首页工具不会出现在 hub 里，所以只有首页工具的分类也算空
      else if (isLive(tool) && !liveTools.some((t) => !t.home && t.category === category)) {
        error('hub-category-empty', `${tool.slug}: hubCategories 里的 "${category}" 没有上线的子工具（首页工具不算）`, tool.slug)
      }
    }
  }

  // 3. 上线条目的文案质量
  const live = getLiveEntries(registry)
  const titles = new Map<string, string>()
  const descriptions = new Map<string, string>()
  for (const entry of live) {
    if (entry.title.length > titleMax) warn('title-length', `${label(entry.slug)}: title ${entry.title.length} 字符，超过 ${titleMax}`, entry.slug)
    const d = entry.description.length
    if (d < descriptionMin || d > descriptionMax) warn('description-length', `${label(entry.slug)}: description ${d} 字符，建议 ${descriptionMin}–${descriptionMax}`, entry.slug)
    if (titles.has(entry.title)) warn('duplicate-title', `${label(entry.slug)} 与 ${label(titles.get(entry.title)!)} 的 title 相同`, entry.slug)
    else titles.set(entry.title, entry.slug)
    if (descriptions.has(entry.description)) warn('duplicate-description', `${label(entry.slug)} 与 ${label(descriptions.get(entry.description)!)} 的 description 相同`, entry.slug)
    else descriptions.set(entry.description, entry.slug)
    if (entry.entry === 'tool') {
      if (entry.kind === 'tool' && entry.faqs.length < minFaqs) error('faqs-too-few', `${label(entry.slug)}: 上线工具至少要 ${minFaqs} 条 FAQ，实际 ${entry.faqs.length}`, entry.slug)
      if (entry.addedAt && entry.addedAt > entry.updatedAt) warn('dates', `${label(entry.slug)}: addedAt 晚于 updatedAt`, entry.slug)
    }
  }

  // 4. related 引用完整性
  const bySlug = new Map(entries.map((entry) => [entry.slug, entry]))
  for (const entry of entries) {
    for (const ref of entry.related ?? []) {
      const target = bySlug.get(ref)
      if (ref === entry.slug) error('related-self', `${label(entry.slug)}: related 不能引用自己`, entry.slug)
      else if (!target) error('related-missing', `${label(entry.slug)}: related 引用了不存在的 "${ref}"`, entry.slug)
      else if (isLive(entry) && !isLive(target)) error('related-not-live', `${label(entry.slug)}: related 引用的 "${ref}" 不是上线状态`, entry.slug)
      // 工具页只渲染工具和 hub 卡片（带各语言翻译），内容页和首页工具放进工具的 related 不会被显示
      else if (entry.entry === 'tool' && (target.entry === 'page' || (target.entry === 'tool' && target.home))) {
        error('related-kind', `${label(entry.slug)}: 工具的 related 只能指向非首页的工具或 hub，"${ref}" 不是`, entry.slug)
      }
    }
  }

  // 5. 多语言：工具模板渲染的上线条目（非首页的工具和 hub）每种非默认语言都要有翻译
  for (const tool of registry.tools.filter((t) => isLive(t) && !t.home)) {
    for (const locale of options.locales ?? []) {
      const text = tool.translations?.[locale]
      if (!text) error('translation-missing', `${tool.slug}: 缺少 ${locale} 翻译（translations.${locale}）`, tool.slug)
      else {
        if (tool.kind === 'tool' && text.faqs.length < minFaqs) {
          error('faqs-too-few', `${tool.slug}: ${locale} 翻译至少要 ${minFaqs} 条 FAQ，实际 ${text.faqs.length}`, tool.slug)
        } else if (text.faqs.length !== tool.faqs.length) warn('translation-faqs', `${tool.slug}: ${locale} 翻译的 FAQ 条数 ${text.faqs.length} 与默认语言 ${tool.faqs.length} 不同`, tool.slug)
        if (tool.limits && !text.limits) error('translation-missing', `${tool.slug}: 缺少 ${locale} 的 limits 翻译`, tool.slug)
      }
    }
  }

  // 6. 孤儿页：除首页、法务页和豁免项外，每个上线条目都要有至少一个真实渲染出来的入链
  const inbound = new Set<string>(registry.navLinks ?? [])
  const homeCards = options.homeCards ?? 'all'
  // 'all'：与 ToolDirectory 渲染的一致（getDirectoryGroups）——非首页子工具的卡片，加每个分类标题链接的那一个 hub
  if (homeCards === 'all') {
    for (const group of getDirectoryGroups(registry)) {
      for (const tool of group.tools) inbound.add(tool.slug)
      if (group.hub) inbound.add(group.hub.slug)
    }
  } else if (homeCards !== 'none') for (const slug of homeCards) inbound.add(slug)
  for (const hub of getLiveHubs(registry)) for (const tool of getHubTools(registry, hub.slug)) inbound.add(tool.slug)
  // 相关链接只算真正渲染出来的：工具页（非首页的 kind: 'tool'）渲染 resolveRelatedTools 的结果；
  // 内容页的 related 由站点自己的页面渲染；hub 页和首页不渲染 related，写了也不算入链
  for (const entry of live) {
    if (entry.entry === 'page') for (const ref of entry.related ?? []) if (ref !== entry.slug) inbound.add(ref)
    if (entry.entry === 'tool' && entry.kind === 'tool' && !entry.home) for (const tool of resolveRelatedTools(registry, entry.slug)) inbound.add(tool.slug)
  }
  const exempt = new Set(options.exemptSlugs ?? [])
  for (const entry of live) {
    if (entry.slug === '' || (entry.entry === 'tool' && entry.home) || (entry.entry === 'page' && entry.kind === 'legal') || exempt.has(entry.slug)) continue
    if (!inbound.has(entry.slug)) error('orphan', `${label(entry.slug)}: 没有任何上线页面、hub、首页卡片或导航链接到它`, entry.slug)
  }

  // 7. 红线词：上线条目的全部文案，以及传入的 llms.txt 全文（llmsFacts 等不经 registry 的文字也会发布）
  if (options.forbiddenClaimPatterns?.length) {
    for (const entry of live) {
      for (const { field, text } of entryTexts(entry)) {
        for (const hit of findForbiddenClaims(text, options)) error('forbidden-claim', `${label(entry.slug)}.${field}: 命中红线 ${hit.pattern}（"${hit.match}"）`, entry.slug)
      }
    }
    const llmsLines = options.artifacts?.llmsText?.split('\n') ?? []
    llmsLines.forEach((line, i) => {
      for (const hit of findForbiddenClaims(line, options)) error('forbidden-claim', `llms.txt 第 ${i + 1} 行: 命中红线 ${hit.pattern}（"${hit.match}"）`)
    })
  }

  // 8. 生成物一致性
  const a = options.artifacts
  if (a) {
    if (a.sitemapPaths) issues.push(...checkSitemapConsistency(registry, a.sitemapPaths, a.sitemapLastmod))
    if (a.llmsText !== undefined) {
      if (!a.siteUrl) error('artifacts', '核对 llms.txt 需要同时传 artifacts.siteUrl')
      else issues.push(...checkLlmsConsistency(registry, a.llmsText, a.siteUrl, options.locales))
    }
    issues.push(...checkToolCounts(registry, a.renderedToolCount, a.renderedHubCounts, a.renderedDirectoryCount))
    for (const pair of a.faqPairs ?? []) {
      const tool: ToolManifest | undefined = findTool(registry, pair.slug)
      issues.push(...checkFaqConsistency(pair.slug, pair.visible, pair.jsonLd, tool?.faqs))
    }
  }

  const errors = issues.filter((issue) => issue.level === 'error')
  const warnings = issues.filter((issue) => issue.level === 'warning')
  return { ok: errors.length === 0, errors, warnings, issues }
}

export function formatRegistryReport(report: RegistryReport) {
  const lines = report.issues.map((issue) => `${issue.level === 'error' ? '✗' : '!'} [${issue.code}] ${issue.message}`)
  lines.push(`${report.errors.length} error(s), ${report.warnings.length} warning(s)`)
  return lines.join('\n')
}
