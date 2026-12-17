// Tool Registry 的类型契约：一个工具 = 一份 manifest，页面、卡片墙、计数、内链、sitemap、llms.txt 和 JSON-LD 都从它推出来。
// 本目录只能用带 .ts 扩展名的相对 import、不能写 JSX 和 enum：scripts/registry-check.mjs 和 src/server/prerender.ts 用 Node 直接加载。

export type ToolKind = 'tool' | 'hub'
export type ToolStatus = 'live' | 'draft' | 'deprecated'
export type ContentPageStatus = 'live' | 'draft'
export type ContentPageKind = 'guide' | 'legal' | 'about'

export interface FaqItem {
  q: string
  a: string
}

export interface ToolPricing {
  price: string // 十进制字符串，免费工具是 '0'
  priceCurrency: string // ISO 4217，默认 USD
}

// 工具页上会被翻译的文案字段。非默认语言的页面用 translations[locale] 覆盖这些字段
export interface ToolText {
  name: string // H1 与 Schema name
  title: string // <title>
  tagline: string // 卡片与内链里的一句话
  description: string // meta description = llms.txt 描述 = Schema description
  answer: string // H1 下的直接答案首段，AI 可以整句引用
  faqs: readonly FaqItem[]
  limits?: string // 用量限制（如“最大 50 MB”），写了就在工具页规格里显示
}

export interface ToolInput<C extends string = string> extends ToolText {
  slug: string // kebab-case；首页工具用 '' 并写 home: true
  kind: ToolKind
  home?: boolean
  category: C
  order?: number
  keywords: readonly string[]
  inputFormats?: readonly string[]
  outputFormats?: readonly string[]
  related?: readonly string[] // 显式相关：工具或 hub 的 slug（内容页的 related 可以指向任何条目）
  hubCategories?: readonly C[] // 只有 kind: 'hub' 能写：聚合哪些分类的工具
  pricing?: { price: string; priceCurrency?: string }
  applicationCategory?: string // WebApplication.applicationCategory，默认 UtilitiesApplication
  status: ToolStatus
  addedAt?: string // YYYY-MM-DD
  updatedAt: string // YYYY-MM-DD，sitemap lastmod
  translations?: Readonly<Record<string, ToolText>>
}

export interface ToolManifest<C extends string = string> extends Omit<ToolInput<C>, 'pricing'> {
  readonly entry: 'tool'
  pricing: ToolPricing
}

export interface ContentPageInput {
  slug: string // 首页以外的内容页用 kebab-case；'' 表示首页（首页不是工具时）
  title: string
  description: string
  related?: readonly string[]
  status: ContentPageStatus
  updatedAt: string
  kind?: ContentPageKind
}

export interface ContentPageManifest extends ContentPageInput {
  readonly entry: 'page'
}

export type RegistryEntry<C extends string = string> = ToolManifest<C> | ContentPageManifest

export interface ToolRegistry<C extends string = string> {
  // 站点自定义的分类枚举，按展示顺序；工具的 category 和 hub 的 hubCategories 必须在里面
  categories: readonly C[]
  tools: readonly ToolManifest<C>[]
  pages: readonly ContentPageManifest[]
  // 全站导航、页脚固定链接的 slug：孤儿页检查把它们算作有入链
  navLinks?: readonly string[]
}

export interface RegistryInput<C extends string = string> {
  categories: readonly C[]
  tools: readonly ToolManifest<C>[]
  pages?: readonly ContentPageManifest[]
  navLinks?: readonly string[]
}
