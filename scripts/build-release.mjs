#!/usr/bin/env node
// 发布构建：vite build（按 --mode 选 wrangler 配置）→ 用本地 workerd 跑一遍构建产物，把营销页预渲染成
// <outDir>/client/__prerender/*.html（src/server/prerender.ts 读取）→ 核对每页都已改为预渲染输出。
// 不访问 Cloudflare 账户资源（本地 miniflare 模拟全部绑定）。
//
//   npm run build:release                                                  # = --mode production --outDir dist
//   node scripts/build-release.mjs --mode staging --outDir dist            # 预发（wrangler.staging.jsonc）
//   node scripts/build-release.mjs --mode production --outDir .tmp/x --no-prerender   # 只构建（用于前后对比）
//
// 部署：outDir 为 dist 时直接 `npx wrangler deploy`（vite 插件把 dist/server/wrangler.json 登记为部署配置），
// 其他目录用 `npx wrangler deploy -c <outDir>/server/wrangler.json`。普通 `npm run build` 不预渲染，Worker 自动回到 SSR。
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  PRERENDER_HEADER,
  PRERENDER_PATHS,
  hasConsentPlaceholder,
  hasHtmlConsentDefault,
  hasUnfilledPlaceholders,
  prerenderAssetPath,
  toTemplate,
} from '../src/server/prerender.ts'
import { startLocalWorker } from './local-worker.mjs'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
// production 用 wrangler.jsonc，staging 用 wrangler.staging.jsonc（见 vite.config.ts）
const MODES = new Set(['production', 'staging'])

export function freePort() {
  return new Promise((done, fail) => {
    const server = createServer()
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => done(port))
    })
  })
}

// 两个页面映射到同一个模板文件会互相覆盖（例如 /index 与首页），构建前先拦下
export function assertDistinctAssetPaths(paths = PRERENDER_PATHS) {
  const seen = new Map()
  for (const path of paths) {
    const file = prerenderAssetPath(path)
    if (seen.has(file)) throw new Error(`prerender: ${seen.get(file)} 与 ${path} 映射到同一个模板 ${file}`)
    seen.set(file, path)
  }
}

export async function prerender(outDir, { log = console.log } = {}) {
  assertDistinctAssetPaths()
  const worker = await startLocalWorker({ outDir, port: await freePort() })
  const written = []
  try {
    for (const path of PRERENDER_PATHS) {
      const res = await fetch(worker.base + path, { redirect: 'manual' })
      const html = await res.text()
      if (res.status !== 200 || !res.headers.get('content-type')?.startsWith('text/html')) {
        throw new Error(`prerender ${path}: HTTP ${res.status} ${res.headers.get('content-type')}`)
      }
      if (res.headers.get(PRERENDER_HEADER)) throw new Error(`prerender ${path}: 拿到的是旧的预渲染输出，先清空 ${outDir}`)
      const file = join(outDir, 'client', prerenderAssetPath(path))
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, toTemplate(html))
      written.push({ path, bytes: Buffer.byteLength(html) })
    }
  } finally {
    await worker.stop()
  }
  log(`prerendered ${written.length} pages → ${join(outDir, 'client', '__prerender')}`)
  return written
}

// 与 prerender.ts 相同的精确属性位匹配：只有 <html> 上存在 data-consent-default 占位符才算启用，正文里出现同名字面量不算
export function templateHasConsent(template) {
  return hasConsentPlaceholder(template)
}

// 校验单页预渲染输出：nonce 与同意占位符都在属性位上正确填入，且没有残留属性位占位符
export function verifyPrerenderedHtml(html, { path, template, nonce, expectedConsent }) {
  if (!nonce || !html.includes(`nonce="${nonce}"`) || hasUnfilledPlaceholders(html)) {
    throw new Error(`verify ${path}: nonce 或同意占位符未正确填入`)
  }
  if (templateHasConsent(template) && !hasHtmlConsentDefault(html, expectedConsent)) {
    throw new Error(`verify ${path}: 同意默认值未注入 ${expectedConsent}`)
  }
}

// 重新启动一次，确认每页都由预渲染模板返回（带 X-Prerendered），模板占位符已填好，且内部模板路径对外 404
export async function verifyPrerender(outDir, { log = console.log } = {}) {
  const templateOf = (path) => readFileSync(join(outDir, 'client', prerenderAssetPath(path)), 'utf8')
  const worker = await startLocalWorker({ outDir, port: await freePort() })
  try {
    for (const path of PRERENDER_PATHS) {
      const res = await fetch(worker.base + path, { redirect: 'manual', headers: { 'cf-ipcountry': 'DE' } })
      const html = await res.text()
      const nonce = (res.headers.get('content-security-policy') ?? res.headers.get('content-security-policy-report-only'))?.match(/'nonce-([^']+)'/)?.[1]
      if (res.status !== 200 || res.headers.get(PRERENDER_HEADER) !== '1') throw new Error(`verify ${path}: 未走预渲染（HTTP ${res.status}）`)
      verifyPrerenderedHtml(html, { path, template: templateOf(path), nonce, expectedConsent: 'denied' })
    }
    const usRes = await fetch(`${worker.base}/pricing`, { redirect: 'manual', headers: { 'cf-ipcountry': 'US' } })
    const usHtml = await usRes.text()
    if (usRes.status !== 200 || (templateHasConsent(templateOf('/pricing')) && !hasHtmlConsentDefault(usHtml, 'granted'))) {
      throw new Error('verify /pricing (US): US 访客同意默认值未注入 granted')
    }
    for (const livePath of ['/contact']) {
      const ssrRes = await fetch(worker.base + livePath, { redirect: 'manual' })
      await ssrRes.arrayBuffer()
      if (ssrRes.status !== 200 || ssrRes.headers.get(PRERENDER_HEADER) !== null) {
        throw new Error(`verify ${livePath}: 应保留运行时 SSR（HTTP ${ssrRes.status}）`)
      }
    }
    const blocked = await fetch(`${worker.base}${prerenderAssetPath('/')}`, { redirect: 'manual' })
    await blocked.arrayBuffer()
    if (blocked.status !== 404 || !blocked.headers.get('x-robots-tag')?.includes('noindex')) {
      throw new Error(`verify ${prerenderAssetPath('/')}: 内部模板路径未拦截（HTTP ${blocked.status}）`)
    }
  } finally {
    await worker.stop()
  }
  log(`verified ${PRERENDER_PATHS.length} prerendered pages`)
}

function main(args) {
  const value = (name) => {
    const index = args.indexOf(name)
    return index >= 0 ? args[index + 1] : undefined
  }
  const mode = value('--mode')
  const outDir = value('--outDir')
  if (!MODES.has(mode) || !outDir) {
    console.error('用法：node scripts/build-release.mjs --mode production|staging --outDir <目录> [--no-prerender]')
    process.exit(2)
  }
  const dir = resolve(ROOT, outDir)
  if (!dir.startsWith(ROOT + sep)) {
    throw new Error(`--outDir 必须位于仓库目录内：${outDir}`)
  }
  // 先清掉上次残留的预渲染模板，保证重复构建或 --no-prerender 对比时不会读到旧模板
  rmSync(join(dir, 'client', '__prerender'), { recursive: true, force: true })
  const build = spawnSync(process.execPath, [join(ROOT, 'node_modules/vite/bin/vite.js'), 'build', '--mode', mode, '--outDir', outDir], { cwd: ROOT, stdio: 'inherit' })
  if (build.status !== 0) process.exit(build.status ?? 1)
  if (args.includes('--no-prerender')) return
  return prerender(dir).then(() => verifyPrerender(dir))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  Promise.resolve(main(process.argv.slice(2))).catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
