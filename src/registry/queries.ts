// 确定性查询与计数：页面上的工具数、hub 里的工具数、相关工具都从这里算，源码里不写死任何数字。
// 排序规则统一：order 升序（没写排在后面），同 order 按 registry 里的登记顺序。
import type { ContentPageManifest, RegistryEntry, ToolManifest, ToolRegistry, ToolText } from './types.ts'

const byOrder = <T extends { order?: number }>(list: readonly T[]) =>
  list
    .map((item, index) => ({ item, index }))
    .sort((a, b) => (a.item.order ?? Number.POSITIVE_INFINITY) - (b.item.order ?? Number.POSITIVE_INFINITY) || a.index - b.index)
    .map(({ item }) => item)

// 页面路径：首页 '' → '/'，其余 '/<slug>'
export function entryPath(entry: { slug: string }) {
  return entry.slug === '' ? '/' : `/${entry.slug}`
}

export function isLive(entry: { status: string }) {
  return entry.status === 'live'
}

// 上线的子工具：严格排除 hub、draft 和 deprecated。全站“工具数”就是它的 length
export function getLiveTools<C extends string>(registry: ToolRegistry<C>): ToolManifest<C>[] {
  return byOrder(registry.tools.filter((tool) => tool.status === 'live' && tool.kind === 'tool'))
}

export function getLiveHubs<C extends string>(registry: ToolRegistry<C>): ToolManifest<C>[] {
  return byOrder(registry.tools.filter((tool) => tool.status === 'live' && tool.kind === 'hub'))
}

export function getLivePages(registry: ToolRegistry): ContentPageManifest[] {
  return registry.pages.filter(isLive)
}

// 所有上线条目（工具、hub、内容页），按 registry 中的位置：工具在前，内容页在后
export function getLiveEntries<C extends string>(registry: ToolRegistry<C>): RegistryEntry<C>[] {
  return [...registry.tools.filter(isLive), ...getLivePages(registry)]
}

export function findEntry<C extends string>(registry: ToolRegistry<C>, slug: string): RegistryEntry<C> | undefined {
  return registry.tools.find((tool) => tool.slug === slug) ?? registry.pages.find((page) => page.slug === slug)
}

export function findTool<C extends string>(registry: ToolRegistry<C>, slug: string): ToolManifest<C> | undefined {
  return registry.tools.find((tool) => tool.slug === slug)
}

// 由工具模板（src/components/ToolPage.tsx）渲染的条目：上线的工具和 hub，首页工具除外（首页有自己的路由）
export function findRenderableTool<C extends string>(registry: ToolRegistry<C>, slug: string): ToolManifest<C> | undefined {
  const tool = findTool(registry, slug)
  return tool && tool.status === 'live' && !tool.home ? tool : undefined
}

export function getRenderableTools<C extends string>(registry: ToolRegistry<C>): ToolManifest<C>[] {
  return registry.tools.filter((tool) => tool.status === 'live' && !tool.home)
}

// 按分类分组的上线工具：分类顺序取 registry.categories（重复的只算一次，validateRegistry 会报 duplicate-category），空分类不返回
export function getToolsByCategory<C extends string>(registry: ToolRegistry<C>): Array<{ category: C; tools: ToolManifest<C>[] }> {
  const live = getLiveTools(registry)
  const declared = [...new Set(registry.categories)]
  for (const tool of live) if (!declared.includes(tool.category)) declared.push(tool.category)
  return declared.map((category) => ({ category, tools: live.filter((tool) => tool.category === category) })).filter((group) => group.tools.length > 0)
}

export interface DirectoryGroup<C extends string = string> {
  category: C
  tools: ToolManifest<C>[]
  // 分类标题链接的 hub：第一个 hubCategories 包含该分类的上线 hub，没有就是 undefined
  hub?: ToolManifest<C>
}

// 首页卡片墙（src/components/ToolPage.tsx 的 ToolDirectory）实际渲染的内容：按分类分组的上线子工具（不含首页工具），
// 每组最多链接一个 hub。卡片墙和 validateRegistry 的孤儿页检查都用它，两边不会各算各的
export function getDirectoryGroups<C extends string>(registry: ToolRegistry<C>): DirectoryGroup<C>[] {
  const hubs = getLiveHubs(registry)
  return getToolsByCategory(registry)
    .map((group) => ({ category: group.category, tools: group.tools.filter((tool) => !tool.home) }))
    .filter((group) => group.tools.length > 0)
    .map((group) => ({ ...group, hub: hubs.find((hub) => (hub.hubCategories ?? []).includes(group.category)) }))
}

// 首页卡片墙显示的工具数（= 卡片数）。全站工具数（含首页工具）仍是 getLiveTools().length
export function getDirectoryTools<C extends string>(registry: ToolRegistry<C>): ToolManifest<C>[] {
  return getDirectoryGroups(registry).flatMap((group) => group.tools)
}

// hub 聚合的上线工具（按 hubCategories），不含 hub 自己、其他 hub 和首页工具（首页由导航和 Logo 链接）；slug 不是 hub 时返回空数组
export function getHubTools<C extends string>(registry: ToolRegistry<C>, hubSlug: string): ToolManifest<C>[] {
  const hub = findTool(registry, hubSlug)
  if (!hub || hub.kind !== 'hub') return []
  const categories = new Set<string>(hub.hubCategories ?? [])
  return getLiveTools(registry).filter((tool) => tool.slug !== hub.slug && !tool.home && categories.has(tool.category))
}

// 工具所属的上线 hub（面包屑和“返回分类”用）：第一个 hubCategories 包含它分类的 hub
export function findParentHub<C extends string>(registry: ToolRegistry<C>, tool: ToolManifest<C>): ToolManifest<C> | undefined {
  if (tool.kind === 'hub') return undefined
  return getLiveHubs(registry).find((hub) => (hub.hubCategories ?? []).includes(tool.category))
}

export interface RelatedOptions {
  min?: number
  max?: number
  // 同分类补不够 min 时：'any' 用其他分类的上线工具继续补（默认），'none' 就返回已有的
  fallback?: 'any' | 'none'
}

// 相关工具：先取显式 related 里上线的工具或 hub（排除自己和内容页），不足 min 时按同分类的上线工具补，仍不足按 fallback 补；
// 去重，最多 max 条。首页工具不出现在相关里（首页由导航和 Logo 链接）
export function resolveRelatedTools<C extends string>(registry: ToolRegistry<C>, slug: string, options: RelatedOptions = {}): ToolManifest<C>[] {
  const { min = 4, max = 6, fallback = 'any' } = options
  const self = findTool(registry, slug)
  const candidates = [...getLiveTools(registry), ...getLiveHubs(registry)].filter((tool) => !tool.home)
  const picked: ToolManifest<C>[] = []
  const add = (tool: ToolManifest<C> | undefined) => {
    if (tool && tool.slug !== slug && picked.length < max && !picked.includes(tool)) picked.push(tool)
  }
  for (const ref of self?.related ?? []) add(candidates.find((tool) => tool.slug === ref))
  const fillable = candidates.filter((tool) => tool.kind === 'tool')
  if (self) for (const tool of fillable.filter((t) => t.category === self.category)) if (picked.length < min) add(tool)
  if (fallback === 'any') for (const tool of fillable) if (picked.length < min) add(tool)
  return picked
}

export interface SearchIndexItem {
  slug: string
  path: string
  name: string
  tagline: string
  keywords: readonly string[]
  category: string
}

// 轻量搜索索引（纯函数）：需要搜索框的站点按需使用，模板不渲染搜索 UI
export function buildSearchIndex(registry: ToolRegistry): SearchIndexItem[] {
  return getLiveTools(registry).map((tool) => ({
    slug: tool.slug,
    path: entryPath(tool),
    name: tool.name,
    tagline: tool.tagline,
    keywords: tool.keywords,
    category: tool.category,
  }))
}

export function getRegistryCounts(registry: ToolRegistry) {
  return {
    tools: getLiveTools(registry).length,
    hubs: getLiveHubs(registry).length,
    pages: getLivePages(registry).length,
    categories: getToolsByCategory(registry).length,
  }
}

// 某种语言下的工具文案：translations[locale] 覆盖可翻译字段；默认语言或没有翻译时原样返回
export function localizeTool<T extends ToolManifest<string>>(tool: T, locale: string, defaultLocale = 'en'): T {
  if (locale === defaultLocale) return tool
  const text: ToolText | undefined = tool.translations?.[locale]
  return text ? { ...tool, ...text } : tool
}
