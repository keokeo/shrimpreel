import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ARTICLES, LOCALES, localePath, site } from '#/config/site'
import worker from '#/server'
import { PERMISSIONS_POLICY } from '#/server/csp'
import {
  CONSENT_PLACEHOLDER,
  NONCE_PLACEHOLDER,
  PRERENDER_HEADER,
  PRERENDER_PATHS,
  PRERENDER_PREFIX,
  fillTemplate,
  isPrerenderPath,
  prerenderAssetPath,
  servePrerendered,
  toTemplate,
} from '#/server/prerender'
import { reportPvuvCrawlerHit } from '#/server/pvuv'
import { assertDistinctAssetPaths, templateHasConsent, verifyPrerenderedHtml } from '../../scripts/build-release.mjs'
import { PUBLIC_PATHS } from '#/server/seo'

// 用假的 TanStack SSR 入口隔离验证：预渲染命中与回退到实时 SSR 两条路径
vi.mock('@tanstack/react-start/server-entry', () => ({
  default: {
    fetch: vi.fn(async (request: Request, opts?: { context?: { nonce?: string; consentDefault?: string } }) => {
      const n = opts?.context?.nonce ?? 'ssr-nonce'
      const c = opts?.context?.consentDefault ?? 'denied'
      return new Response(
        `<!doctype html><html lang="en" data-consent-default="${c}"><head><meta property="csp-nonce" content="${n}"/></head><body>SSR:${new URL(request.url).pathname}</body></html>`,
        { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
      )
    }),
  },
}))
// 爬虫上报：只看预渲染分支有没有调用，不发真实请求
vi.mock('#/server/pvuv', () => ({ reportPvuvCrawlerHit: vi.fn(() => null) }))

const NONCE = 'eXJbSfA+t1JlMcFzbq+gjA=='
const SSR = `<!doctype html><html lang="en" data-consent-default="granted"><head><meta charSet="utf-8" nonce="${NONCE}"/><meta property="csp-nonce" content="${NONCE}"/><script nonce="${NONCE}">gtag('consent','default',{analytics_storage:c})</script><script type="application/ld+json" nonce="${NONCE}">{"@type":"WebSite"}</script></head><body><p>data-consent-default="granted" in copy</p><script type="module" src="/assets/index.js" nonce="${NONCE}"></script></body></html>`

const ORIGIN = `https://${site.domain}`
const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn(), props: {} } as unknown as ExecutionContext

function assetsWith(files: Record<string, string>) {
  return {
    fetch: vi.fn(async (input: URL | string) => {
      const path = new URL(String(input)).pathname
      return path in files ? new Response(files[path]) : new Response('not found', { status: 404 })
    }),
  }
}

function readJsonc(file: string): { assets?: { run_worker_first?: string[]; html_handling?: string } } {
  const { config, error } = ts.parseConfigFileTextToJson(file, readFileSync(file, 'utf8'))
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'))
  return config
}

beforeEach(() => vi.clearAllMocks())

describe('营销页预渲染：模板与路径', () => {
  it('覆盖首页、定价、指南及文章、三份条款的各语言版本，都在 sitemap 的公开页里；表单页保留 SSR', () => {
    expect(PRERENDER_PATHS).toHaveLength((6 + ARTICLES.length) * LOCALES.length)
    expect(new Set(PRERENDER_PATHS).size).toBe(PRERENDER_PATHS.length)
    for (const locale of LOCALES) {
      for (const path of ['/', '/pricing', '/guides', '/terms-of-service', '/privacy-policy', '/refund-policy']) expect(isPrerenderPath(localePath(locale, path))).toBe(true)
    }
    for (const path of ['/contact', '/report', '/verify', '/sign-in', '/dashboard', '/pricing/', '/en/pricing']) expect(isPrerenderPath(path)).toBe(false)
    const publicPages = new Set(PUBLIC_PATHS.flatMap((p) => LOCALES.map((locale) => localePath(locale, p))))
    for (const path of PRERENDER_PATHS) expect(publicPages.has(path), path).toBe(true)
    expect(prerenderAssetPath('/')).toBe('/__prerender/__root.html')
    expect(prerenderAssetPath('/zh')).toBe('/__prerender/zh/__root.html')
    expect(prerenderAssetPath('/zh/pricing')).toBe('/__prerender/zh/pricing.html')
  })

  it('首页与 /index 这类合法页面映射到不同模板文件，全部预渲染路径互不碰撞', () => {
    expect(prerenderAssetPath('/index')).toBe('/__prerender/index.html')
    expect(prerenderAssetPath('/zh/index')).toBe('/__prerender/zh/index.html')
    expect(prerenderAssetPath('/index')).not.toBe(prerenderAssetPath('/'))
    expect(prerenderAssetPath('/zh/index')).not.toBe(prerenderAssetPath('/zh'))
    const files = [...PRERENDER_PATHS, '/index', '/zh/index'].map(prerenderAssetPath)
    expect(new Set(files).size).toBe(files.length)
    // 构建脚本在写文件前做同样的检查
    expect(() => assertDistinctAssetPaths([...PRERENDER_PATHS, '/index'])).not.toThrow()
    expect(() => assertDistinctAssetPaths(['/pricing', '/pricing'])).toThrow('映射到同一个模板')
  })

  it('占位符用模板通用前缀，不含任何站点品牌', () => {
    expect(NONCE_PLACEHOLDER).toBe('__SR_CSP_NONCE__')
    expect(CONSENT_PLACEHOLDER).toBe('__SR_CONSENT_DEFAULT__')
  })

  it('模板替换全部 nonce 与 <html> 上的同意默认值，正文里同名文本不动；填回后与原 SSR 逐字节一致', () => {
    const template = toTemplate(SSR)
    expect(template).not.toContain(NONCE)
    expect(template.split(NONCE_PLACEHOLDER)).toHaveLength(6)
    expect(template.startsWith(`<!doctype html><html lang="en" data-consent-default="${CONSENT_PLACEHOLDER}">`)).toBe(true)
    expect(template).toContain('<p>data-consent-default="granted" in copy</p>')
    expect(fillTemplate(template, NONCE, 'granted')).toBe(SSR)
    expect(fillTemplate(template, 'other', 'denied')).toContain('data-consent-default="denied"')
    // 没配 GA4/Clarity 时 <html> 上没有同意属性，模板照样能生成
    expect(toTemplate(SSR.replace(' data-consent-default="granted"', ''))).not.toContain(CONSENT_PLACEHOLDER)
  })

  it('正文里出现占位符字面文本时不会被误改；只填属性位，填入值做格式校验', () => {
    const body = '<p>Docs: the template uses __SR_CSP_NONCE__ and __SR_CONSENT_DEFAULT__ as placeholders, nonce=&quot;__SR_CSP_NONCE__&quot;</p>'
    const ssr = SSR.replace('<p>data-consent-default="granted" in copy</p>', body)
    const template = toTemplate(ssr)
    expect(template).toContain(body)
    const filled = fillTemplate(template, 'abc123+/=', 'denied')
    expect(filled).toContain(body)
    expect(filled).toContain('nonce="abc123+/="')
    expect(filled).toContain('<meta property="csp-nonce" content="abc123+/="')
    expect(filled.startsWith('<!doctype html><html lang="en" data-consent-default="denied">')).toBe(true)
    // 能逃逸出属性的值一律拒绝
    expect(() => fillTemplate(template, 'x" onload="alert(1)', 'granted')).toThrow('nonce 格式不合法')
    expect(() => fillTemplate(template, 'abc', 'granted"><script>' as never)).toThrow('同意默认值不合法')
  })

  it('build-release 校验使用精确属性位匹配：未启用同意属性但正文出现同意占位符字面量时不会误判', () => {
    const noConsentSsr = SSR.replace(' data-consent-default="granted"', '').replace(
      '<p>data-consent-default="granted" in copy</p>',
      `<p>placeholder literal ${CONSENT_PLACEHOLDER} and data-consent-default="${CONSENT_PLACEHOLDER}"</p>`,
    )
    const noConsentTemplate = toTemplate(noConsentSsr)
    expect(templateHasConsent(noConsentTemplate)).toBe(false)
    const filledNoConsent = fillTemplate(noConsentTemplate, 'freshNonce1', 'denied')
    expect(() =>
      verifyPrerenderedHtml(filledNoConsent, { path: '/', template: noConsentTemplate, nonce: 'freshNonce1', expectedConsent: 'denied' }),
    ).not.toThrow()

    // 启用了 <html> 同意属性时：只在 <html> 上校验，正文恰好含 data-consent-default="denied" 也骗不过去
    const withConsentTemplate = toTemplate(SSR)
    expect(templateHasConsent(withConsentTemplate)).toBe(true)
    const filledWithConsent = fillTemplate(withConsentTemplate, 'freshNonce2', 'denied')
    expect(() =>
      verifyPrerenderedHtml(filledWithConsent, { path: '/', template: withConsentTemplate, nonce: 'freshNonce2', expectedConsent: 'denied' }),
    ).not.toThrow()
    const bodyOnlyFake = filledWithConsent
      .replace(' data-consent-default="denied"', '')
      .replace('</body>', '<p>data-consent-default="denied"</p></body>')
    expect(() =>
      verifyPrerenderedHtml(bodyOnlyFake, { path: '/', template: withConsentTemplate, nonce: 'freshNonce2', expectedConsent: 'denied' }),
    ).toThrow('同意默认值未注入 denied')
  })

  it('nonce 出现在属性以外（例如序列化进脚本数据）时构建失败，而不是生成填不全的模板', () => {
    const leaked = SSR.replace('</body>', `<script nonce="${NONCE}">window.__STATE__={"n":"${NONCE}"}</script></body>`)
    expect(() => toTemplate(leaked)).toThrow('属性以外')
  })

  it('SSR 输出缺少 nonce 时构建失败，不生成无法匹配 CSP 的模板', () => {
    expect(() => toTemplate('<!doctype html><html><head></head></html>')).toThrow('csp-nonce')
  })

  it('只对无查询参数的 GET/HEAD 返回预渲染页，并填入本次 nonce 和同意默认值', async () => {
    const assets = assetsWith({ '/__prerender/zh/pricing.html': toTemplate(SSR) })
    const env = { ASSETS: assets } as unknown as Env
    const get = (path: string, method = 'GET') => {
      const url = new URL(`${ORIGIN}${path}`)
      return servePrerendered(new Request(url, { method }), env, url, 'fresh-nonce', 'denied')
    }
    const res = (await get('/zh/pricing'))!
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(res.headers.get(PRERENDER_HEADER)).toBe('1')
    const html = await res.text()
    expect(html).toContain('nonce="fresh-nonce"')
    expect(html).toContain('data-consent-default="denied"')
    expect(html).not.toContain('__SR_')
    const head = (await get('/zh/pricing', 'HEAD'))!
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')
    expect(await get('/zh/pricing?utm_source=x')).toBeNull()
    expect(await get('/zh/pricing', 'POST')).toBeNull()
    expect(await get('/contact')).toBeNull()
    // GET 与 HEAD 同一页：编译结果按 ASSETS 绑定缓存，只读一次静态资源（其余请求在读取前就被拒绝）
    expect(assets.fetch).toHaveBeenCalledTimes(1)
  })

  it('没有预渲染文件、没有 ASSETS 绑定、读取出错或模板没有占位符时回到 SSR', async () => {
    const url = new URL(`${ORIGIN}/pricing`)
    expect(await servePrerendered(new Request(url), { ASSETS: assetsWith({}) } as unknown as Env, url, 'n', 'granted')).toBeNull()
    expect(await servePrerendered(new Request(url), {} as Env, url, 'n', 'granted')).toBeNull()
    const throwing = { fetch: vi.fn(async () => Promise.reject(new Error('asset read error'))) }
    expect(await servePrerendered(new Request(url), { ASSETS: throwing } as unknown as Env, url, 'n', 'granted')).toBeNull()
    const broken = { ASSETS: assetsWith({ '/__prerender/pricing.html': '<html>no placeholder</html>' }) } as unknown as Env
    expect(await servePrerendered(new Request(url), broken, url, 'n', 'granted')).toBeNull()
  })
})

describe('营销页预渲染：Worker 入口', () => {
  const assets = () => assetsWith({ '/__prerender/__root.html': toTemplate(SSR), '/__prerender/pricing.html': toTemplate(SSR) })
  const prodEnv = () => ({ APP_ENV: 'production', SITE_URL: ORIGIN, ASSETS: assets() }) as unknown as Env

  it('每次请求独立 nonce、按 cf-ipcountry 注入同意默认值，安全头齐全；正式域不带 noindex', async () => {
    const env = prodEnv()
    const de = await worker.fetch(new Request(`${ORIGIN}/`, { headers: { 'cf-ipcountry': 'DE' } }), env, ctx)
    expect(de.status).toBe(200)
    expect(de.headers.get(PRERENDER_HEADER)).toBe('1')
    expect(de.headers.get('X-Robots-Tag')).toBeNull()
    expect(de.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(de.headers.get('X-Frame-Options')).toBe('SAMEORIGIN')
    expect(de.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin')
    expect(de.headers.get('Permissions-Policy')).toBe(PERMISSIONS_POLICY)
    expect(de.headers.get('Strict-Transport-Security')).toBe('max-age=31536000')
    const csp = (res: Response) => res.headers.get('Content-Security-Policy') ?? res.headers.get('Content-Security-Policy-Report-Only')
    const deNonce = csp(de)?.match(/'nonce-([^']+)'/)?.[1]
    expect(deNonce).toBeTruthy()
    const deHtml = await de.text()
    expect(deHtml).toContain(`nonce="${deNonce}"`)
    expect(deHtml).toContain('data-consent-default="denied"')

    const us = await worker.fetch(new Request(`${ORIGIN}/pricing`, { headers: { 'cf-ipcountry': 'US' } }), env, ctx)
    const usNonce = csp(us)?.match(/'nonce-([^']+)'/)?.[1]
    expect(usNonce).toBeTruthy()
    expect(usNonce).not.toBe(deNonce)
    expect(await us.text()).toContain('data-consent-default="granted"')
  })

  it('预渲染分支同样上报爬虫访问（PVUV），与 SSR 分支一致', async () => {
    const env = prodEnv()
    const res = await worker.fetch(new Request(`${ORIGIN}/pricing`, { headers: { 'user-agent': 'Googlebot/2.1' } }), env, ctx)
    expect(res.headers.get(PRERENDER_HEADER)).toBe('1')
    expect(reportPvuvCrawlerHit).toHaveBeenCalledTimes(1)
    expect(vi.mocked(reportPvuvCrawlerHit).mock.calls[0]![2].pathname).toBe('/pricing')
    expect(vi.mocked(reportPvuvCrawlerHit).mock.calls[0]![3]).toBe(200)
  })

  it('staging、workers.dev 上即使走预渲染也加 noindex', async () => {
    const host = 'https://video-template-staging.example.workers.dev'
    const env = { APP_ENV: 'staging', SITE_URL: host, ASSETS: assets() } as unknown as Env
    const res = await worker.fetch(new Request(`${host}/pricing`), env, ctx)
    expect(res.headers.get(PRERENDER_HEADER)).toBe('1')
    expect(res.headers.get('X-Robots-Tag')).toContain('noindex')
  })

  it('www 与 http 一步 301 到 https 正式域并去尾斜杠，跳转响应不带 noindex；SEO 文件保留路径', async () => {
    const env = prodEnv()
    for (const [from, to] of [
      [`https://www.${site.domain}/pricing/`, `${ORIGIN}/pricing`],
      [`http://${site.domain}/pricing?x=1`, `${ORIGIN}/pricing?x=1`],
      [`http://www.${site.domain}/`, `${ORIGIN}/`],
      [`https://www.${site.domain}/sitemap.xml`, `${ORIGIN}/sitemap.xml`],
    ]) {
      const res = await worker.fetch(new Request(from!), env, ctx)
      expect(res.status, from).toBe(301)
      expect(res.headers.get('location'), from).toBe(to)
      expect(res.headers.get('X-Robots-Tag'), from).toBeNull()
    }
    // 私有路由的跳转仍然 noindex
    const priv = await worker.fetch(new Request(`https://www.${site.domain}/dashboard`), env, ctx)
    expect(priv.status).toBe(301)
    expect(priv.headers.get('X-Robots-Tag')).toContain('noindex')
    // 非 production 不做域名规范化（本地、staging 保留自己的地址）
    const dev = await worker.fetch(new Request(`http://www.${site.domain}/pricing`), { ...env, APP_ENV: 'development' } as Env, ctx)
    expect(dev.status).not.toBe(301)
  })

  it('内部模板前缀 /__prerender/* 对外 404 + noindex，且两份 wrangler 配置让它先进 Worker', async () => {
    const env = prodEnv()
    for (const path of [`${PRERENDER_PREFIX}__root.html`, `${PRERENDER_PREFIX}index.html`, `${PRERENDER_PREFIX}missing.html`]) {
      for (const method of ['GET', 'HEAD']) {
        const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { method }), env, ctx)
        expect(res.status, `${method} ${path}`).toBe(404)
        expect(res.headers.get('X-Robots-Tag'), `${method} ${path}`).toContain('noindex')
      }
    }
    for (const file of ['wrangler.jsonc', 'wrangler.staging.jsonc']) {
      const config = readJsonc(file)
      expect(config.assets?.run_worker_first, file).toContain('/__prerender/*')
      expect(config.assets?.html_handling, file).toBe('none')
    }
  })

  it('预渲染缺失、带查询串或请求 /contact 时平滑回退到实时 SSR，仍注入本次 nonce 与同意默认值', async () => {
    const env = { APP_ENV: 'production', SITE_URL: ORIGIN, ASSETS: assetsWith({ '/__prerender/pricing.html': toTemplate(SSR) }) } as unknown as Env
    for (const path of ['/', '/pricing?utm_source=google', '/contact']) {
      const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { headers: { 'cf-ipcountry': 'US' } }), env, ctx)
      expect(res.status, path).toBe(200)
      expect(res.headers.get(PRERENDER_HEADER), path).toBeNull()
      const html = await res.text()
      expect(html, path).toContain(`SSR:${new URL(path, ORIGIN).pathname}`)
      expect(html, path).toContain('data-consent-default="granted"')
    }
  })
})
