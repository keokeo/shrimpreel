// manifest 的定义函数与结构校验。结构错误（slug 格式、缺字段、日期格式）在 define 时直接抛错，站点代码一加载就能发现；
// 内容质量、引用完整性、孤儿页这类需要看全局的规则在 validate.ts 的 validateRegistry 里报告。
import type { ContentPageInput, ContentPageManifest, RegistryInput, ToolInput, ToolManifest, ToolRegistry, ToolText } from './types.ts'

export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const PRICE_PATTERN = /^\d+(?:\.\d+)?$/
const CURRENCY_PATTERN = /^[A-Z]{3}$/
export const DEFAULT_PRICING = { price: '0', priceCurrency: 'USD' } as const

export class RegistryDefinitionError extends Error {
  readonly problems: readonly string[]
  constructor(what: string, problems: readonly string[]) {
    super(`${what}: ${problems.join('; ')}`)
    this.name = 'RegistryDefinitionError'
    this.problems = problems
  }
}

// YYYY-MM-DD 且是真实存在的日期（2026-02-30 不算）
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const m = DATE_PATTERN.exec(value)
  if (!m) return false
  const date = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
  return date.toISOString().slice(0, 10) === value
}

const isText = (value: unknown) => typeof value === 'string' && value.trim().length > 0
// 普通对象：排除 null 和数组（typeof [] 也是 'object'）
export const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isStringList = (value: unknown) => Array.isArray(value) && value.every((item) => typeof item === 'string')

function checkFaqs(value: unknown, field: string, problems: string[]) {
  if (!Array.isArray(value)) {
    problems.push(`${field} 必须是数组`)
    return
  }
  value.forEach((item, i) => {
    if (!item || typeof item !== 'object' || !isText((item as { q?: unknown }).q) || !isText((item as { a?: unknown }).a)) {
      problems.push(`${field}[${i}] 的 q 和 a 都必须是非空字符串`)
    }
  })
}

const TEXT_FIELDS = ['name', 'title', 'tagline', 'description', 'answer'] as const

function checkText(text: Partial<ToolText>, prefix: string, problems: string[]) {
  if (!isPlainObject(text)) {
    problems.push(`${prefix || '文案'} 必须是对象`)
    return
  }
  for (const field of TEXT_FIELDS) {
    if (!isText(text[field])) problems.push(`${prefix}${field} 必须是非空字符串`)
  }
  checkFaqs(text.faqs, `${prefix}faqs`, problems)
  if (text.limits !== undefined && !isText(text.limits)) problems.push(`${prefix}limits 写了就不能为空`)
}

// 工具 manifest 的结构问题；validateRegistry 对手写（未经 defineTool）的对象也会调用它
export function toolShapeProblems(input: Partial<ToolInput> & Record<string, unknown>): string[] {
  if (!isPlainObject(input)) return [`工具 manifest 必须是对象，实际 ${input === null ? 'null' : Array.isArray(input) ? '数组' : typeof input}`]
  const problems: string[] = []
  const { slug, kind, home, status } = input
  if (kind !== 'tool' && kind !== 'hub') problems.push(`kind 只能是 'tool' 或 'hub'，实际 ${JSON.stringify(kind)}`)
  if (home !== undefined && typeof home !== 'boolean') problems.push('home 必须是布尔值')
  if (typeof slug !== 'string') problems.push('slug 必须是字符串')
  else if (slug === '') {
    if (home !== true) problems.push("slug 为 '' 只允许首页工具（home: true）")
  } else if (!SLUG_PATTERN.test(slug)) problems.push(`slug 必须是 kebab-case（小写字母、数字和单个连字符），实际 "${slug}"`)
  if (home === true && slug !== '') problems.push("首页工具（home: true）的 slug 必须是 ''")
  if (home === true && kind !== 'tool') problems.push("只有 kind: 'tool' 能当首页")
  if (status !== 'live' && status !== 'draft' && status !== 'deprecated') problems.push(`status 只能是 live、draft 或 deprecated，实际 ${JSON.stringify(status)}`)
  checkText(input, '', problems)
  if (!isText(input.category)) problems.push('category 必须是非空字符串')
  if (input.order !== undefined && (typeof input.order !== 'number' || !Number.isFinite(input.order))) problems.push('order 必须是有限数字')
  if (!isStringList(input.keywords)) problems.push('keywords 必须是字符串数组')
  for (const field of ['inputFormats', 'outputFormats', 'related', 'hubCategories'] as const) {
    if (input[field] !== undefined && !isStringList(input[field])) problems.push(`${field} 必须是字符串数组`)
  }
  if (input.applicationCategory !== undefined && !isText(input.applicationCategory)) problems.push('applicationCategory 写了就不能为空')
  if (input.hubCategories !== undefined && kind !== 'hub') problems.push("hubCategories 只能用在 kind: 'hub' 上")
  if (kind === 'hub' && (!Array.isArray(input.hubCategories) || input.hubCategories.length === 0)) problems.push('hub 必须声明至少一个 hubCategories')
  if (input.pricing !== undefined && !isPlainObject(input.pricing)) problems.push(`pricing 必须是 { price, priceCurrency } 对象，实际 ${JSON.stringify(input.pricing)}`)
  else if (input.pricing !== undefined) {
    const pricing = input.pricing as { price?: unknown; priceCurrency?: unknown }
    if (typeof pricing.price !== 'string' || !PRICE_PATTERN.test(pricing.price)) problems.push(`pricing.price 必须是十进制数字字符串，实际 ${JSON.stringify(pricing.price)}`)
    if (pricing.priceCurrency !== undefined && (typeof pricing.priceCurrency !== 'string' || !CURRENCY_PATTERN.test(pricing.priceCurrency))) {
      problems.push(`pricing.priceCurrency 必须是三位大写货币代码，实际 ${JSON.stringify(pricing.priceCurrency)}`)
    }
  }
  if (!isIsoDate(input.updatedAt)) problems.push(`updatedAt 必须是合法的 YYYY-MM-DD 日期，实际 ${JSON.stringify(input.updatedAt)}`)
  if (input.addedAt !== undefined && !isIsoDate(input.addedAt)) problems.push(`addedAt 必须是合法的 YYYY-MM-DD 日期，实际 ${JSON.stringify(input.addedAt)}`)
  if (input.translations !== undefined) {
    if (!isPlainObject(input.translations)) problems.push('translations 必须是 { [locale]: 文案 } 对象（不能是数组或 null）')
    else for (const [locale, text] of Object.entries(input.translations)) checkText(text as Partial<ToolText>, `translations.${locale}.`, problems)
  }
  return problems
}

export function pageShapeProblems(input: Partial<ContentPageInput> & Record<string, unknown>): string[] {
  if (!isPlainObject(input)) return [`内容页 manifest 必须是对象，实际 ${input === null ? 'null' : Array.isArray(input) ? '数组' : typeof input}`]
  const problems: string[] = []
  if (typeof input.slug !== 'string') problems.push('slug 必须是字符串')
  else if (input.slug !== '' && !SLUG_PATTERN.test(input.slug)) problems.push(`slug 必须是 kebab-case，实际 "${input.slug}"`)
  if (!isText(input.title)) problems.push('title 必须是非空字符串')
  if (!isText(input.description)) problems.push('description 必须是非空字符串')
  if (input.status !== 'live' && input.status !== 'draft') problems.push(`status 只能是 live 或 draft，实际 ${JSON.stringify(input.status)}`)
  if (input.kind !== undefined && !['guide', 'legal', 'about'].includes(input.kind)) problems.push(`kind 只能是 guide、legal 或 about，实际 ${JSON.stringify(input.kind)}`)
  if (input.related !== undefined && !isStringList(input.related)) problems.push('related 必须是字符串数组')
  if (!isIsoDate(input.updatedAt)) problems.push(`updatedAt 必须是合法的 YYYY-MM-DD 日期，实际 ${JSON.stringify(input.updatedAt)}`)
  return problems
}

// 定义一个工具（或 hub）。结构不合法时抛 RegistryDefinitionError；pricing 缺省为免费（0 USD）
export function defineTool<const C extends string>(input: ToolInput<C>): ToolManifest<C> {
  const problems = toolShapeProblems(input as unknown as ToolInput & Record<string, unknown>)
  if (problems.length) throw new RegistryDefinitionError(`defineTool("${String(isPlainObject(input) ? input.slug : input)}")`, problems)
  const pricing = { price: input.pricing?.price ?? DEFAULT_PRICING.price, priceCurrency: input.pricing?.priceCurrency ?? DEFAULT_PRICING.priceCurrency }
  return Object.freeze({ ...input, entry: 'tool' as const, pricing })
}

// 定义一个轻量内容页（指南、法务、关于）：不套工具模板，页面由站点自己的路由渲染，但参与 sitemap、llms.txt 和孤儿页检查
export function defineContentPage(input: ContentPageInput): ContentPageManifest {
  const problems = pageShapeProblems(input as unknown as ContentPageInput & Record<string, unknown>)
  if (problems.length) throw new RegistryDefinitionError(`defineContentPage("${String(isPlainObject(input) ? input.slug : input)}")`, problems)
  return Object.freeze({ ...input, entry: 'page' as const })
}

export function defineRegistry<const C extends string>(input: RegistryInput<C>): ToolRegistry<C> {
  return Object.freeze({ categories: input.categories, tools: input.tools, pages: input.pages ?? [], navLinks: input.navLinks ?? [] })
}
