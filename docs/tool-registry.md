# Tool Registry 与展示一致性门禁

基于 ShrimpReel 做“工具套装站”（一个站多个工具页）时，工具清单只写一处：`src/site/tool-registry.ts`。页面、首页卡片墙、工具数、相关内链、sitemap、llms.txt、meta 与 JSON-LD 都从它生成，`npm test` 核对生成物和它逐字一致。

模板本身是单工具站，registry 里只有首页工具（`/` 上的生成器）上线，另外如实登记了现有的公开页（定价、指南、文章、联系、法务）。在模板和没有加工具的站点上，页面和 sitemap 与引入 registry 之前相同；llms.txt 的 Pages 段多了一行 Contact。

## 目录

| 位置 | 层 | 内容 |
| --- | --- | --- |
| `src/registry/types.ts` | 共用 | manifest 类型：`ToolManifest`、`ContentPageManifest`、`ToolRegistry` |
| `src/registry/define.ts` | 共用 | `defineTool()`、`defineContentPage()`、`defineRegistry()`；结构错误在定义时抛 `RegistryDefinitionError` |
| `src/registry/queries.ts` | 共用 | `getLiveTools`、`getLiveHubs`、`getLivePages`、`getToolsByCategory`、`getDirectoryGroups`、`getDirectoryTools`、`getHubTools`、`resolveRelatedTools`、`buildSearchIndex`、`localizeTool` 等 |
| `src/registry/seo.ts` | 共用 | `buildToolMeta`、`buildFaqPageJsonLd`、`buildWebApplicationJsonLd`、`buildBreadcrumbJsonLd`、`buildHubCollectionJsonLd` |
| `src/registry/artifacts.ts` | 共用 | sitemap 条目、llms.txt 的 `## Tools` / `## Pages` 行、`{{TOOL_COUNT}}` 等模板变量 |
| `src/registry/validate.ts` | 共用 | `validateRegistry()`、`findForbiddenClaims()` 和各项生成物一致性检查 |
| `src/components/ToolPage.tsx` | 共用 | 工具页、hub 页、首页卡片墙（`ToolDirectory`）、`toolPageHead()` |
| `src/site/tool-registry.ts` | 站点 | 本站的子工具和 hub（`siteTools`）、内容页更新日期（`sitePageDates`）、组装完整 registry 的 `buildSiteRegistry(copy)`、门禁参数 `registryGate` |
| `src/site/tool-components.tsx` | 站点 | 工具页里真正干活的交互组件，键是工具 slug |
| `scripts/registry-check.mjs` | 共用 | `npm run registry:check` |

`src/registry/*` 和 `src/site/tool-registry.ts` 只能用带 `.ts` 扩展名的相对 import、不能写 JSX 和 enum：`src/server/prerender.ts`（构建时）和 `scripts/registry-check.mjs` 用 Node 直接加载它们。`tests/unit/registry-site.test.ts` 会实际跑一次 `node scripts/registry-check.mjs` 核对。

完整 registry 由 `buildSiteRegistry(copy)` 组装：首页工具 + `siteTools` + 公开内容页，首页工具和内容页的文案取自传入的 content。服务端（`src/server/seo.ts` 的 llms.txt、`npm run registry:check`、门禁测试）传默认语言的文案；sitemap、收录白名单和预渲染只需要工具清单，用不含文案的 `siteToolRegistry`；浏览器里的工具页和卡片墙只用结构和计数，传当前语言已加载的文案。所以 `src/site/tool-registry.ts` 只能 `import type` 文案：直接 import `src/content/en.ts` 会把英文文案打进每种语言的首页包（`registry-site.test.ts` 核对两种语言组装出的结构一致）。路由匹配同样用 `siteToolRegistry`。

## 加一个工具

在 `src/site/tool-registry.ts` 的 `siteTools` 里加一条：

```ts
defineTool<ToolCategory>({
  slug: 'png-to-jpg',            // URL：/png-to-jpg、/zh/png-to-jpg
  kind: 'tool',                  // 'tool' 或 'hub'
  name: 'PNG to JPG converter',  // H1、Schema name、卡片标题
  title: 'PNG to JPG Converter – Free & Private | Toolbox',  // <title>
  tagline: 'Turn PNG images into smaller JPG files.',        // 卡片和内链
  description: '…120–160 个字符…',  // meta description = llms.txt = Schema description
  answer: 'Drop PNG files on the page …',  // H1 下的直接答案，AI 会整句引用
  category: 'image',             // 必须在 TOOL_CATEGORIES 里
  order: 1,
  keywords: ['png to jpg'],
  inputFormats: ['PNG'],
  outputFormats: ['JPG'],
  limits: 'Up to 20 MB per image',
  faqs: [{ q: '…', a: '…' }, { q: '…', a: '…' }, { q: '…', a: '…' }],  // 上线至少 3 条
  related: ['jpg-to-png', 'image-tools'],  // 只能是非首页的工具或 hub
  pricing: { price: '0' },       // 缺省 0 USD
  status: 'live',                // 'draft' 不出现在任何地方
  addedAt: '2026-12-01',
  updatedAt: '2026-12-01',       // sitemap lastmod
  translations: { zh: { name, title, tagline, description, answer, faqs, limits } },
})
```

`status: 'live'` 之后自动得到：

- 页面：`/<slug>` 和每种语言的 `/<locale>/<slug>`，由 `src/routes/{-$locale}/$slug.tsx` 交给 `ToolPageView` 渲染：面包屑（首页 → 所属 hub → 本页）、H1、直接答案、交互组件（`src/site/tool-components.tsx` 里登记了才有）、规格（输入、输出、限制、价格）、FAQ、相关工具。
- head：title、description、canonical、hreflang、OG / Twitter，JSON-LD 为 `WebApplication`（hub 为 `CollectionPage`）、`BreadcrumbList`、`FAQPage`，全部从同一个 manifest 生成；FAQPage 和页面上的 FAQ 用同一个数组。
- 首页卡片墙：首页定价区上方的 `ToolDirectory` 通过 `getDirectoryGroups` 按分类列出上线的子工具，分类有 hub 时标题旁链接到该分类的第一个上线 hub，标题下显示的数字等于实际展示的卡片张数（`getDirectoryTools().length`；全站含首页工具的总数用 `getLiveTools().length`）。没有子工具时整个区块不渲染。
- 相关内链：`resolveRelatedTools` 先取显式 `related`，不足 4 条时用同分类的上线工具补，再不足用其他分类补，最多 6 条。
- sitemap：各语言一条，带 hreflang，lastmod 取 `updatedAt`；同时进入 `PUBLIC_PATHS`（收录白名单）和预渲染列表。
- llms.txt：`## Tools` 段一行 `- [title](url): description`，与 manifest 逐字一致。`site.seo.llmsFacts` 里可以写 `{{TOOL_COUNT}}`、`{{HUB_COUNT}}`、`{{PAGE_COUNT}}`、`{{CATEGORY_COUNT}}`，按 registry 实时替换；未知、小写或畸形占位符会让 llms.txt 报错，不会原样发出去。

hub 写 `kind: 'hub'` 和 `hubCategories`，页面列出这些分类的上线工具（不含首页工具），数量用 `getHubTools().length`。

## 内容页

```ts
defineContentPage({ slug: 'about', title, description, related: ['png-vs-jpg'], status: 'live', updatedAt: '2026-12-01', kind: 'about' })
```

内容页先在 `src/site/tool-registry.ts` 的 `sitePageDates` 里登记 `updatedAt`（不依赖文案，供 `src/server/seo.ts` 的 sitemap `lastmod` 直接读取），再在 `buildSiteRegistry` 的 `pages` 里用 `pageUpdatedAt(slug)` 登记。内容页不套工具模板，要自己写路由文件（`src/routes/{-$locale}/<slug>.tsx`，门禁会检查文件存在；文章走 `site.articles`），但会进 sitemap 和孤儿页检查。不是 `legal` 的内容页还会追加到 llms.txt 的 `## Pages` 段。`kind: 'legal'` 的页面不检查入链。新增的路由同时加进 `src/server/seo.ts` 的 `BUILTIN_PATHS`（收录白名单）；门禁核对两边一致。

## 门禁

`validateRegistry(registry, options)` 返回 `{ ok, errors, warnings }`。error 让 `npm test` 和 `npm run registry:check` 失败，warning 只提示。

| 检查 | 级别 |
| --- | --- |
| slug 唯一、kebab-case（首页工具用 `''`）、不占用 `reservedSlugs`（登录、后台、语言前缀等） | error |
| 结构：字段类型、`YYYY-MM-DD` 真实日期、价格格式、`hubCategories` 只给 hub | error |
| 上线工具 FAQ ≥ 3 条且非空（含所有要求的非默认语言翻译） | error |
| title 超过 60 字符；description 不在 120–160 字符；title / description 与其他页重复 | warning |
| `related` 指向不存在、自己、未上线的条目；工具的 related 指向内容页或首页 | error |
| `categories` 重复；category / hubCategories 不在 `categories` 里；hub 的分类没有上线子工具（首页工具不算） | error |
| 孤儿页：上线条目没有真实渲染出来的首页卡片 / 分类 hub 链接、所属 hub、非首页工具页或内容页的 related、或 `navLinks` 入链（首页、法务页、`exemptSlugs` 除外） | error |
| 工具模板渲染的条目缺少某种非默认语言的翻译（含 limits） | error |
| 文案或传入的 `llms.txt` 命中 `forbiddenClaimPatterns`，且未被放行表述完整包含（不含其他规则命中） | error |
| 传入 `artifacts` 时：sitemap 路径集合 = 上线条目、每个路径的 lastmod = updatedAt；llms.txt 的 Tools 行与 manifest 逐字一致、没有链到非上线页、非法务内容页都列出；可见 FAQ = FAQPage JSON-LD = manifest；全站工具数 = `getLiveTools().length`，卡片墙数量 = `getDirectoryTools().length`，各上线 hub 显示的数量 = `getHubTools().length` | error |

站点的门禁参数在 `src/site/tool-registry.ts` 的 `registryGate`。红线词举例，非 AI 站拦截能力宣称，同时将否定表述绑定到对应规则（避免跨规则误放行，并用 `[ \t]` 限制单行、负向前瞻防止 `no AI-powered` 绕过）：

```ts
forbiddenClaimPatterns: [
  /\bAI[- ]powered\b/i,
  /\bspeech recognition\b/i,
  {
    pattern: /\bAI\b/,
    allow: [/\b(?:uses no|no|without|not using)[ \t]+AI\b(?![- \t]?powered)/i, /\bDoes[ \t](?:(?!\bAI\b)[\w \t])+?[ \t]use[ \t]AI\?/i],
  },
  'pro plan',
],
```

放行表述必须**完整包含**该处命中，且同一放行范围内不能出现其他红线规则的命中：`no AI-powered limits`、`We use no AI, unlike AI-powered tools.` 以及 `Does this pro plan use AI?` 仍然报错。字符串规则按整词、不区分大小写匹配。

## PR 前必跑

```bash
npm run typecheck
npm test               # 含 registry.test.ts、registry-site.test.ts、registry-pages.test.ts
npm run registry:check # manifest 层门禁的可读报告（warning 也会列出）
npm run build
```

改了工具页、首页卡片墙或 `src/server/seo.ts` 时再跑 `npx playwright test tests/e2e/seo.spec.ts tests/e2e/smoke.spec.ts`，dev server 在跑时跑一次 `npm run seo:check`（新工具页要有各语言的 hreflang，seo-check 会逐页核对）。

## 测试怎么覆盖

- `tests/unit/registry.test.ts`：库本身。`tests/fixtures/registry/tool-suite.ts` 是一个完整的示例工具套装（首页工具、两个 hub、上线 / 草稿 / 下线工具、内容页、中文翻译、非 AI 红线），覆盖每条规则的正反例。
- `tests/unit/registry-site.test.ts`：站点自己的 registry 与实际的 sitemap、llms.txt、首页 FAQ、收录白名单、预渲染列表一致。
- `tests/unit/registry-pages.test.ts`：把示例工具套装并进站点 registry，实际渲染工具页、hub 页和首页卡片墙，核对 H1、直接答案、可见 FAQ、工具数和相关工具与 manifest、JSON-LD、sitemap、llms.txt 一致。模板默认没有上线的子工具，e2e 不覆盖工具页，靠这里兜底。
