// 站点层：本站的 Tool Registry（单一数据源），用法见 docs/tool-registry.md。加一个工具 = 在 siteTools 里加一条 defineTool，status: 'live' 后自动获得：
//   /<slug> 与各语言页面（src/components/ToolPage.tsx）、首页卡片墙与工具数、相关内链、sitemap、llms.txt 的 ## Tools 段、
//   同源 meta / FAQPage / WebApplication / BreadcrumbList，以及 tests/unit/registry-site.test.ts 的一致性门禁。
// 工具页里真正的交互组件（上传、转换等）登记在 src/site/tool-components.tsx，键是 slug；没登记时页面只有说明、FAQ 和相关工具。
//
// 完整 registry = 首页工具 + siteTools + 公开内容页，由 buildSiteRegistry(copy) 组装。首页工具和内容页如实描述模板现有页面
// （生成器、定价、指南、文章、联系、法务），文案取自 content，不在这里另写一份；所以 content 由调用方传入：
//   服务端（sitemap、llms.txt、预渲染、门禁）传默认语言 en(site)；
//   浏览器里只用它的结构和计数，传当前语言已加载的文案（useContent()），避免把英文文案打进其他语言页面的包。
// 本文件只能 import type 文案，只能用带 .ts 扩展名的相对 import：src/server/prerender.ts 和 scripts/registry-check.mjs 用 Node 直接加载它。
import { ARTICLES, DEFAULT_LOCALE, LOCALES, site } from '../config/site.ts'
import type { Content } from '../content/en.ts'
import { defineContentPage, defineRegistry, defineTool } from '../registry/index.ts'
import type { ToolManifest, ToolRegistry, ValidateOptions } from '../registry/index.ts'

const k = site.keyword
const cheapest = [...site.packages].sort((a, b) => a.priceCents - b.priceCents)[0]!

// 分类枚举（按展示顺序）。站点自定义，工具的 category 与 hub 的 hubCategories 只能取这里的值
export const TOOL_CATEGORIES = ['video'] as const
export type ToolCategory = (typeof TOOL_CATEGORIES)[number]

// 导航和页脚固定链接的页面（src/components/Nav.tsx、Footer.tsx），孤儿页检查把它们算作有入链
const NAV_LINKS = ['guides', 'pricing', 'contact', 'privacy-policy', 'terms-of-service', 'refund-policy', 'report', ...(site.aiMetadata.enabled ? ['verify'] : [])]

// 指南列表页随最新文章更新
const guidesUpdatedAt = [site.seo.updatedAt, ...ARTICLES.map((a) => a.updatedAt)].sort().at(-1)!

// 公开内容页的 updatedAt，键是 slug。不依赖文案，所以 sitemap 的 lastmod（src/server/seo.ts）能直接读它而不加载 content；
// buildSiteRegistry 里的内容页一律用 pageUpdatedAt(slug) 取日期，两边不会各写一份。新增内容页时先在这里登记日期
export const sitePageDates: Readonly<Record<string, string>> = {
  pricing: site.seo.updatedAt,
  guides: guidesUpdatedAt,
  ...Object.fromEntries(ARTICLES.map((article) => [article.slug, article.updatedAt])),
  contact: site.seo.updatedAt,
  report: site.seo.updatedAt,
  verify: site.seo.updatedAt,
  'privacy-policy': site.seo.updatedAt,
  'terms-of-service': site.seo.updatedAt,
  'refund-policy': site.seo.updatedAt,
}

function pageUpdatedAt(slug: string) {
  if (!Object.hasOwn(sitePageDates, slug)) throw new Error(`内容页 "${slug}" 没有在 sitePageDates 里登记 updatedAt（src/site/tool-registry.ts）`)
  return sitePageDates[slug]!
}

// 本站的子工具和 hub（不含首页工具）：文案（含各语言 translations）直接写在 manifest 里
export const siteTools: readonly ToolManifest<ToolCategory>[] = [
  // 以下为示例（draft）：工具套装站的 hub 和子工具长这样。改成 status: 'live' 前补好真实文案与工具组件，
  // 并确认 npm test 的门禁全绿（FAQ ≥ 3、各语言翻译、红线词、孤儿页）
  defineTool<ToolCategory>({
    slug: 'ai-video-tools',
    kind: 'hub',
    name: `${k} AI video tools`,
    title: `${k} AI Video Tools – ${site.brandName}`,
    tagline: `Every ${k} video tool in one place.`,
    description: `All ${site.brandName} tools for making ${k} videos from photos, grouped by task. Pick a tool, upload a photo and download an MP4 in minutes.`,
    answer: `${site.brandName} groups its ${k} video tools on this page; each tool page explains the input it needs, what you get and what it costs.`,
    category: 'video',
    hubCategories: ['video'],
    keywords: [`${k} tools`],
    faqs: [],
    status: 'draft',
    updatedAt: site.seo.updatedAt,
    translations: {
      zh: {
        name: `${k} AI 视频工具`,
        title: `${k} AI 视频工具 – ${site.brandName}`,
        tagline: `所有 ${k} 视频工具都在这里。`,
        description: `${site.brandName} 的全部 ${k} 视频工具，按用途分组。选一个工具，上传照片，几分钟后下载 MP4。`,
        answer: `${site.brandName} 把所有 ${k} 视频工具汇总在这一页，每个工具页都写明需要什么输入、能得到什么、花多少积分。`,
        faqs: [],
      },
    },
  }),
  defineTool<ToolCategory>({
    slug: 'photo-to-dance-video',
    kind: 'tool',
    name: `${k} photo to dance video`,
    title: `${k} Photo to Dance Video – ${site.brandName}`,
    tagline: 'One photo in, a dance video out.',
    description: `Turn one photo into a ${k} dance video. Upload a clear, front-facing photo, pick a length and download an MP4 without a visible watermark.`,
    answer: `Upload one front-facing photo and ${site.brandName} renders a vertical ${k} dance video of that person in a few minutes.`,
    category: 'video',
    keywords: [`${k} photo to video`],
    inputFormats: ['JPG', 'PNG', 'WebP'],
    outputFormats: ['MP4'],
    faqs: [
      { q: 'Which photos work best?', a: 'A sharp, front-facing photo of one person with the whole upper body visible.' },
      { q: 'How long does a render take?', a: 'Usually a few minutes; you can leave the page and come back.' },
      { q: 'What happens if a render fails?', a: 'The credits are refunded automatically.' },
    ],
    status: 'draft',
    updatedAt: site.seo.updatedAt,
  }),
]

// 只含 siteTools 的 registry：路由匹配（/$slug）这类只关心有没有工具页的地方用它，不需要文案
export const siteToolRegistry: ToolRegistry<ToolCategory> = defineRegistry<ToolCategory>({ categories: TOOL_CATEGORIES, tools: siteTools, navLinks: NAV_LINKS })

const cache = new WeakMap<Content, ToolRegistry<ToolCategory>>()

export function buildSiteRegistry(copy: Content): ToolRegistry<ToolCategory> {
  const cached = cache.get(copy)
  if (cached) return cached
  const registry = defineRegistry<ToolCategory>({
    categories: TOOL_CATEGORIES,
    navLinks: NAV_LINKS,
    tools: [
      // 首页工具：/ 上的生成器。首页由 src/routes/{-$locale}/index.tsx 渲染，这里只登记它的元数据
      defineTool<ToolCategory>({
        slug: '',
        home: true,
        kind: 'tool',
        name: copy.hero.title,
        title: copy.meta.homeTitle,
        tagline: copy.styles[site.styles[0].id].tagline,
        description: copy.meta.homeDescription,
        answer: copy.hero.subtitle,
        category: 'video',
        order: 0,
        keywords: site.seo.secondaryKeywords,
        inputFormats: site.upload.contentTypes.map((type) => type.replace('image/', '').toUpperCase()),
        outputFormats: ['MP4'],
        faqs: copy.faq.items.map(({ q, a }) => ({ q, a })),
        pricing: { price: (cheapest.priceCents / 100).toFixed(2), priceCurrency: cheapest.currency },
        applicationCategory: 'MultimediaApplication',
        status: 'live',
        addedAt: site.seo.publishedAt,
        updatedAt: site.seo.updatedAt,
      }),
      ...siteTools,
    ],
    pages: [
      defineContentPage({ slug: 'pricing', title: copy.meta.pricingTitle, description: copy.meta.pricingDescription, status: 'live', updatedAt: pageUpdatedAt('pricing'), kind: 'about' }),
      defineContentPage({
        slug: 'guides',
        title: copy.guides.metaTitle,
        description: copy.guides.description,
        related: ARTICLES.map((article) => article.slug),
        status: 'live',
        updatedAt: pageUpdatedAt('guides'),
        kind: 'guide',
      }),
      ...ARTICLES.map((article) =>
        defineContentPage({
          slug: article.slug,
          title: `${copy.articles[article.key].title} | ${site.brandName}`,
          description: copy.articles[article.key].description,
          status: 'live',
          updatedAt: pageUpdatedAt(article.slug),
          kind: 'guide',
        }),
      ),
      defineContentPage({ slug: 'contact', title: copy.meta.contactTitle, description: copy.meta.contactDescription, status: 'live', updatedAt: pageUpdatedAt('contact'), kind: 'about' }),
      // 举报和 AI 标识验证是合规页，按法务页处理（豁免孤儿页检查，不进 llms.txt 的 Pages 段）
      defineContentPage({ slug: 'report', title: copy.meta.reportTitle, description: copy.meta.reportDescription, status: 'live', updatedAt: pageUpdatedAt('report'), kind: 'legal' }),
      defineContentPage({
        slug: 'verify',
        title: copy.meta.verifyTitle,
        description: copy.meta.verifyDescription,
        status: site.aiMetadata.enabled ? 'live' : 'draft',
        updatedAt: pageUpdatedAt('verify'),
        kind: 'legal',
      }),
      defineContentPage({ slug: 'privacy-policy', title: `${copy.legal.privacy.title} – ${site.brandName}`, description: copy.meta.privacyDescription, status: 'live', updatedAt: pageUpdatedAt('privacy-policy'), kind: 'legal' }),
      defineContentPage({ slug: 'terms-of-service', title: `${copy.legal.terms.title} – ${site.brandName}`, description: copy.meta.termsDescription, status: 'live', updatedAt: pageUpdatedAt('terms-of-service'), kind: 'legal' }),
      defineContentPage({ slug: 'refund-policy', title: `${copy.legal.refund.title} – ${site.brandName}`, description: copy.meta.refundDescription, status: 'live', updatedAt: pageUpdatedAt('refund-policy'), kind: 'legal' }),
    ],
  })
  cache.set(copy, registry)
  return registry
}

// 本站的门禁参数（tests/unit/registry-site.test.ts 与 npm run registry:check 共用）
export const registryGate: ValidateOptions = {
  locales: LOCALES.filter((locale) => locale !== DEFAULT_LOCALE),
  // 非 registry 条目的站内路由和语言前缀，工具或内容页不能占用
  // account 是 /account 的私有页（src/server/seo.ts 的 PRIVATE_PAGE 强制 noindex），也不能被占用
  reservedSlugs: ['sign-in', 'dashboard', 'account', 'checkout', 'phone-upload', 'admin', 'api', 'mcp', 'media', 'i', 'v', 's', ...LOCALES],
  // 红线词：不能出现的宣称。本站要登录、按积分收费，所以拦截“免注册”“无限次”“永久免费”一类说法；
  // 非 AI 站可以加 /\bAI[- ]powered\b/i 与 { pattern: /\bAI\b/, allow: [/\b(?:uses no|no|without)[ \t]+AI\b(?![- \t]?powered)/i] }
  forbiddenClaimPatterns: [/\bno (?:sign[- ]?up|account|login) (?:needed|required)\b/i, /\bunlimited (?:videos|renders|generations|credits)\b/i, /\bfree forever\b/i],
  allowNegatedContexts: [],
}
