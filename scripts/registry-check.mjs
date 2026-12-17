#!/usr/bin/env node
// Tool Registry 门禁（manifest 层）：结构、slug、文案长度、FAQ、引用完整性、孤儿页、多语言翻译、红线词。
// 用法：npm run registry:check            # 有 error 时退出码为 1，warning 只打印
//       npm run registry:check -- --json  # 输出 JSON
// sitemap / llms.txt / 可见 FAQ 与 JSON-LD 的逐字一致性需要跑 Worker 路由，在 npm test 的
// tests/unit/registry-site.test.ts、registry-pages.test.ts 里核对。
import { pathToFileURL } from 'node:url'
import { site } from '../src/config/site.ts'
import { en } from '../src/content/en.ts'
import { formatRegistryReport, getRegistryCounts, validateRegistry } from '../src/registry/index.ts'
import { buildSiteRegistry, registryGate } from '../src/site/tool-registry.ts'

export function runRegistryCheck() {
  // 与 src/server/seo.ts 相同：首页工具和内容页的文案取默认语言
  const siteRegistry = buildSiteRegistry(en(site))
  return { counts: getRegistryCounts(siteRegistry), report: validateRegistry(siteRegistry, registryGate) }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { counts, report } = runRegistryCheck()
  if (process.argv.includes('--json')) console.log(JSON.stringify({ counts, ...report }, null, 2))
  else {
    console.log(`Tool Registry: ${counts.tools} live tool(s), ${counts.hubs} hub(s), ${counts.pages} content page(s)`)
    console.log(formatRegistryReport(report))
  }
  process.exit(report.ok ? 0 : 1)
}
