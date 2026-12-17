// sitemap 与 llms.txt 的 Registry 段：只收上线条目，lastmod = updatedAt，llms 条目的标题和描述逐字取 manifest。
// src/server/seo.ts 把这些行并进现有的 sitemap.xml 和 llms.txt，原有段落（Key facts、Pages、Guides、Optional）不被覆盖。
import { entryPath, getLiveEntries, getLiveHubs, getLivePages, getLiveTools, getRegistryCounts } from './queries.ts'
import { joinUrl } from './seo.ts'
import type { ContentPageManifest, ToolRegistry } from './types.ts'

export interface SitemapEntry {
  path: string
  loc: string
  lastmod: string
}

export function buildSitemapEntries(registry: ToolRegistry, siteUrl: string): SitemapEntry[] {
  return getLiveEntries(registry).map((entry) => ({ path: entryPath(entry), loc: joinUrl(siteUrl, entryPath(entry)), lastmod: entry.updatedAt }))
}

// 与 src/server/seo.ts 原有 llms.txt 的链接行同一格式：- [标题](绝对 URL): 描述
export function llmsLink(title: string, url: string, note?: string) {
  return `- [${title}](${url})${note ? `: ${note}` : ''}`
}

// ## Tools 段：上线的子工具和 hub（首页工具已在 Pages 段里，默认不重复）
export function buildLlmsToolLines(registry: ToolRegistry, siteUrl: string, options: { includeHome?: boolean } = {}) {
  return [...getLiveTools(registry), ...getLiveHubs(registry)]
    .filter((tool) => options.includeHome || !tool.home)
    .map((tool) => llmsLink(tool.title, joinUrl(siteUrl, entryPath(tool)), tool.description))
}

// ## Pages 段要追加的内容页：上线、不是法务页、且不在 excludePaths（已经手写进 llms.txt 的页面）里
export function llmsPageEntries(registry: ToolRegistry, excludePaths: Iterable<string> = []): ContentPageManifest[] {
  const exclude = new Set(excludePaths)
  return getLivePages(registry).filter((page) => page.kind !== 'legal' && !exclude.has(entryPath(page)))
}

export function buildLlmsPageLines(registry: ToolRegistry, siteUrl: string, excludePaths: Iterable<string> = []) {
  return llmsPageEntries(registry, excludePaths).map((page) => llmsLink(page.title, joinUrl(siteUrl, entryPath(page)), page.description))
}

// 手写模板段（如 site.seo.llmsFacts）里可用的变量：{{TOOL_COUNT}}、{{HUB_COUNT}}、{{PAGE_COUNT}}、{{CATEGORY_COUNT}}
export function registryTemplateVars(registry: ToolRegistry): Record<string, string> {
  const counts = getRegistryCounts(registry)
  return {
    TOOL_COUNT: String(counts.tools),
    HUB_COUNT: String(counts.hubs),
    PAGE_COUNT: String(counts.pages),
    CATEGORY_COUNT: String(counts.categories),
  }
}

// 替换 {{NAME}}；未知变量直接抛错，避免把拼错的占位符原样发布出去
export function renderTemplateVars(text: string, vars: Record<string, string>) {
  return text.replace(/\{\{\s*([A-Z0-9_]+)\s*\}\}/g, (_, name: string) => {
    if (!(name in vars)) throw new Error(`未知的模板变量 {{${name}}}，可用：${Object.keys(vars).join(', ')}`)
    return vars[name]!
  })
}
