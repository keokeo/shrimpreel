import { describe, expect, it } from 'vitest'
import { LOCALE_META, localePath, site, type Locale } from '#/config/site'
import { en } from '#/content/en'
import { zh } from '#/content/zh'
import { cfBeaconBootstrapScript } from '#/lib/consent'
import { pricingJsonLd } from '#/lib/seo'
import { applyIndexingHeaders, canonicalSiteRedirect } from '#/server/seo'
import { checkPageJsonLd, visibleText } from '../../scripts/seo-check.mjs'

const ORIGIN = `https://${site.domain}`
const CONTENT = { en: en(site), zh: zh(site) } as const

function pricing(locale: Locale) {
  const c = CONTENT[locale]
  return pricingJsonLd(locale, { name: c.meta.pricingTitle, description: c.meta.pricingDescription }, c.pricing)
}

// 把 JSON-LD 与可见正文拼成一页最小 HTML，交给 seo-check 的检查函数
function page(blocks: unknown[], body = '') {
  const scripts = blocks.map((b) => `<script type="application/ld+json" nonce="n">${JSON.stringify(b)}</script>`).join('')
  return `<!doctype html><html lang="en"><head>${scripts}</head><body>${body}</body></html>`
}

function findings(html: string, options: Parameters<typeof checkPageJsonLd>[1]) {
  const out: Array<{ level: string; check: string; detail?: string }> = []
  checkPageJsonLd(html, options, (level, check, detail) => out.push({ level, check, detail }))
  return out
}

function walk(node: unknown, visit: (node: Record<string, unknown>) => void) {
  if (Array.isArray(node)) return node.forEach((n) => walk(n, visit))
  if (node && typeof node === 'object') {
    visit(node as Record<string, unknown>)
    Object.values(node).forEach((v) => walk(v, visit))
  }
}

describe('定价页 JSON-LD：WebPage + Service + OfferCatalog', () => {
  it.each(['en', 'zh'] as const)('%s：结构、价格与 site.packages 一致，只有 WebPage 带 inLanguage，省略 eligibleQuantity', (locale) => {
    const data = pricing(locale)
    const url = `${ORIGIN}${localePath(locale, '/pricing') === '/' ? '' : localePath(locale, '/pricing')}`
    expect(data).toMatchObject({
      '@type': 'WebPage',
      '@id': `${url}#webpage`,
      url,
      inLanguage: LOCALE_META[locale].tag,
      isPartOf: { '@id': `${ORIGIN}/#website` },
      mainEntity: { '@type': 'Service', url, provider: { '@type': 'Organization', '@id': `${ORIGIN}/#organization` }, hasOfferCatalog: { '@type': 'OfferCatalog' } },
    })
    const offers = data.mainEntity.hasOfferCatalog.itemListElement
    expect(offers.map((o) => [o.price, o.priceCurrency])).toEqual(site.packages.map((p) => [(p.priceCents / 100).toFixed(2), p.currency]))
    for (const [index, offer] of offers.entries()) expect(offer.name).toContain(String(site.packages[index]!.credits))
    walk(data, (node) => {
      expect(node).not.toHaveProperty('eligibleQuantity')
      expect(node).not.toHaveProperty('availability')
      expect(node['@type']).not.toBe('Product')
      if ('inLanguage' in node) expect(node['@type']).toBe('WebPage')
    })
  })

  it('seo-check 认可模板生成的定价页 JSON-LD（无 error）', () => {
    for (const locale of ['en', 'zh'] as const) {
      const c = CONTENT[locale]
      const path = localePath(locale, '/pricing')
      const html = page([pricing(locale)])
      const errors = findings(html, { path, kind: 'pricing', origin: ORIGIN, title: c.meta.pricingTitle, description: c.meta.pricingDescription }).filter((f) => f.level === 'error')
      expect(errors, locale).toEqual([])
    }
  })

  it('seo-check 拦截 eligibleQuantity、Product、Service/Offer 上的 inLanguage（含完全限定写法）和价格不符', () => {
    const base = pricing('en')
    const offers = base.mainEntity.hasOfferCatalog.itemListElement
    const bad = {
      ...base,
      mainEntity: {
        ...base.mainEntity,
        inLanguage: 'en',
        hasOfferCatalog: {
          ...base.mainEntity.hasOfferCatalog,
          itemListElement: [
            { ...offers[0]!, eligibleQuantity: { '@type': 'QuantitativeValue', value: 10 }, price: '0.01' },
            { ...offers[1]!, 'https://schema.org/availability': 'https://schema.org/InStock' },
            ...offers.slice(2),
          ],
        },
      },
    }
    const product = { '@context': 'https://schema.org', '@type': 'https://schema.org/Product', name: 'Credits' }
    const checks = findings(page([bad, product]), { path: '/pricing', kind: 'pricing', origin: ORIGIN }).map((f) => f.check)
    expect(checks).toEqual(
      expect.arrayContaining([
        '定价页 JSON-LD 不允许包含 eligibleQuantity',
        '定价页 JSON-LD 不允许包含 availability',
        'JSON-LD 节点不允许携带 inLanguage',
        '定价页不应输出 Product 或 SoftwareApplication JSON-LD',
        '定价页 Offer[0] price 与 site.packages 不符',
      ]),
    )
  })
})

describe('seo-check：FAQPage 与 SSR 可见正文一致', () => {
  const faq = (items: Array<{ q: string; a: string }>) => ({
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: items.map((item) => ({ '@type': 'Question', name: item.q, acceptedAnswer: { '@type': 'Answer', text: item.a } })),
  })
  const items = CONTENT.en.faq.items.slice(0, 2)
  const visible = items.map((i) => `<details><summary>${i.q}</summary><p>${i.a.replace(/'/g, '&#x27;')}</p></details>`).join('')

  it('问答都在正文里时不报错（HTML 实体解码后比较）', () => {
    expect(findings(page([faq(items)], visible), { path: '/', kind: 'page', origin: ORIGIN })).toEqual([])
  })

  it('JSON-LD 里的问题或答案在正文里找不到、或输出多个 FAQPage 时报 error', () => {
    const extra = [...items, { q: 'Hidden question only in JSON-LD?', a: 'Hidden answer.' }]
    const checks = findings(page([faq(extra), faq(items)], visible), { path: '/', kind: 'page', origin: ORIGIN }).map((f) => f.check)
    expect(checks).toEqual(expect.arrayContaining(['页面输出了多个 FAQPage JSON-LD', 'FAQPage 问题在 SSR 可见正文里找不到', 'FAQPage 答案在 SSR 可见正文里找不到']))
  })

  it('FAQ 放在隐藏节点（hidden、aria-hidden="true"、display:none、visibility:hidden、sr-only、hidden 类、template）里时报错', () => {
    const one = items.slice(0, 1)
    const [{ q, a }] = one
    const hiddenWrappers = [
      `<section hidden><div><details><summary>${q}</summary><p>${a}</p></details></div></section>`,
      `<div hidden="hidden"><p>${q}</p><p>${a}</p></div>`,
      `<div aria-hidden="true"><span>${q}</span><p>${a}</p></div>`,
      `<div style="color: red; display: none !important"><p>${q}</p><p>${a}</p></div>`,
      `<div style="visibility: hidden"><p>${q}</p><p>${a}</p></div>`,
      `<div class="hidden"><p>${q}</p><p>${a}</p></div>`,
      `<div class="sr-only"><p>${q}</p><p>${a}</p></div>`,
      `<template><p>${q}</p><p>${a}</p></template>`,
    ]
    for (const body of hiddenWrappers) {
      const checks = findings(page([faq(one)], body), { path: '/', kind: 'page', origin: ORIGIN }).map((f) => f.check)
      expect(checks, body).toEqual(expect.arrayContaining(['FAQPage 问题在 SSR 可见正文里找不到', 'FAQPage 答案在 SSR 可见正文里找不到']))
    }
    // 隐藏块之后的正常可见文本不受影响；aria-hidden="false" 和响应式 hidden md:block 仍视为可见
    const mixed = `<div hidden><p>Secret</p></div><div aria-hidden="false" class="hidden md:block"><details><summary>${q}</summary><p>${a}</p></details></div>`
    expect(visibleText(mixed)).not.toContain('Secret')
    expect(findings(page([faq(one)], mixed), { path: '/', kind: 'page', origin: ORIGIN })).toEqual([])

    // 属性值里包含 "hidden" / "aria-hidden" 单词（如 title="Are there any hidden fees?"）不是隐藏属性，不得误报
    const titleWithHiddenWord = `<details title="Are there any hidden fees?" data-note='not aria-hidden="true"'><summary>${q}</summary><p>${a}</p></details>`
    expect(visibleText(titleWithHiddenWord)).toContain(q)
    expect(findings(page([faq(one)], titleWithHiddenWord), { path: '/', kind: 'page', origin: ORIGIN })).toEqual([])
    // 而真正的布尔属性 <details hidden> 和 <div aria-hidden="true"> 仍会被准确拦截
    for (const reallyHidden of [
      `<details hidden title="visible"><summary>${q}</summary><p>${a}</p></details>`,
      `<div aria-hidden="true"><details><summary>${q}</summary><p>${a}</p></details></div>`,
    ]) {
      const checks = findings(page([faq(one)], reallyHidden), { path: '/', kind: 'page', origin: ORIGIN }).map((f) => f.check)
      expect(checks, reallyHidden).toEqual(expect.arrayContaining(['FAQPage 问题在 SSR 可见正文里找不到', 'FAQPage 答案在 SSR 可见正文里找不到']))
    }
  })
})

describe('收录保护与正式域名规范化', () => {
  const prod = { APP_ENV: 'production', SITE_URL: ORIGIN } as Env
  const robots = (env: Env, href: string, status = 200, type = 'text/html; charset=utf-8') => {
    const headers = new Headers({ 'Content-Type': type })
    applyIndexingHeaders(headers, env, new URL(href), status)
    return headers.get('X-Robots-Tag')
  }

  it('正式域上 sitemap 里的公开页可收录；私有路由、4xx、非 sitemap HTML、staging/workers.dev 一律 noindex', () => {
    expect(robots(prod, `${ORIGIN}/pricing`)).toBeNull()
    expect(robots(prod, `${ORIGIN}/zh/pricing`)).toBeNull()
    expect(robots(prod, `${ORIGIN}/sitemap.xml`, 200, 'application/xml')).toBeNull()
    expect(robots(prod, `${ORIGIN}/dashboard`)).toBe('noindex')
    expect(robots(prod, `${ORIGIN}/zh/checkout/success`)).toBe('noindex')
    expect(robots(prod, `${ORIGIN}/api/me`, 200, 'application/json')).toBe('noindex')
    expect(robots(prod, `${ORIGIN}/no-such-page`, 404)).toBe('noindex')
    expect(robots(prod, `${ORIGIN}/some-unlisted-page`)).toBe('noindex')
    expect(robots({ APP_ENV: 'staging', SITE_URL: 'https://x.example.workers.dev' } as Env, 'https://x.example.workers.dev/pricing')).toBe('noindex')
    expect(robots(prod, 'https://x.example.workers.dev/pricing')).toBe('noindex')
    // 公开页的 301（非 HTML）不带 noindex
    expect(robots(prod, `${ORIGIN}/pricing`, 301, '')).toBeNull()
  })

  it('www、http 一步 301 到 https 主域并去尾斜杠；主域无尾斜杠时不跳；非 production 或 SITE_URL 不是正式域时不跳', () => {
    expect(canonicalSiteRedirect(prod, new URL(`https://www.${site.domain}/pricing/?a=1`))?.toString()).toBe(`${ORIGIN}/pricing?a=1`)
    expect(canonicalSiteRedirect(prod, new URL(`http://${site.domain}/`))?.toString()).toBe(`${ORIGIN}/`)
    expect(canonicalSiteRedirect(prod, new URL(`https://${site.domain}/api/me/`))).toBeNull()
    expect(canonicalSiteRedirect(prod, new URL(`${ORIGIN}/pricing`))).toBeNull()
    expect(canonicalSiteRedirect(prod, new URL('https://x.example.workers.dev/pricing'))).toBeNull()
    expect(canonicalSiteRedirect({ APP_ENV: 'staging', SITE_URL: ORIGIN } as Env, new URL(`https://www.${site.domain}/`))).toBeNull()
    expect(canonicalSiteRedirect({ APP_ENV: 'production', SITE_URL: 'http://localhost:3000' } as Env, new URL(`https://www.${site.domain}/`))).toBeNull()
    // 大小写混合和带末尾点号的 site.domain（如 Example.COM）仍能正常规范化且不会产生重定向循环
    const mixedProd = { APP_ENV: 'production', SITE_URL: 'https://Example.COM/' } as Env
    expect(canonicalSiteRedirect(mixedProd, new URL('https://WWW.Example.COM/pricing/'), 'Example.COM')?.toString()).toBe('https://example.com/pricing')
    expect(canonicalSiteRedirect(mixedProd, new URL('https://Example.COM/pricing'), 'Example.COM')).toBeNull()
    expect(canonicalSiteRedirect(mixedProd, new URL('https://example.com./pricing'), 'Example.COM.')?.toString()).toBe('https://example.com/pricing')
  })
})

describe('Cloudflare Web Analytics 加载片段', () => {
  it('只在正式 HTTPS 域名（含 www、无端口）加载，沿用外层脚本的 nonce，token 经 JSON 转义', () => {
    const script = cfBeaconBootstrapScript('tok"en', site.domain)
    expect(script).toContain("location.protocol!=='https:'||location.port")
    expect(script).toContain(JSON.stringify(site.domain))
    expect(script).toContain('s.nonce=c.nonce')
    expect(script).toContain('https://static.cloudflareinsights.com/beacon.min.js')
    expect(script).not.toContain('tok"en"')
    expect(() => new Function(script)).not.toThrow()
  })
})

describe('seo-check 盲区补齐', () => {
  it('JSON-LD 的站内地址指向 localhost、workers.dev 或正式域的非规范 origin（http、www）时报 error', () => {
    for (const bad of ['http://localhost:3000/pricing', 'https://x.example.workers.dev/', `http://${site.domain}/`, `https://www.${site.domain}/pricing`]) {
      const data = { '@context': 'https://schema.org', '@type': 'WebSite', url: bad, name: site.brandName }
      const checks = findings(page([data]), { path: '/guides', kind: 'guides', origin: ORIGIN }).map((f) => f.check)
      expect(checks, bad).toContain('JSON-LD 的站内地址不在正式 origin 下')
    }
    const ok = { '@context': 'https://schema.org', '@type': 'WebSite', url: `${ORIGIN}/`, '@id': `${ORIGIN}/#website`, sameAs: ['https://x.com/brand'] }
    expect(findings(page([ok]), { path: '/guides', kind: 'guides', origin: ORIGIN }).map((f) => f.check)).not.toContain('JSON-LD 的站内地址不在正式 origin 下')
  })

  it('runSeoCheck 读到 X-Robots-Tag noindex（正式站）、meta googlebot none、<html lang> 与语言不符、重复标题时都报出来', async () => {
    const { createServer } = await import('node:http')
    const { runSeoCheck } = await import('../../scripts/seo-check.mjs')
    const pageHtml = (path: string, lang: string) =>
      `<!doctype html><html lang="${lang}"><head><title>Same Title For Every Page Here</title><meta name="description" content="${'d'.repeat(90)} ${path}"/>` +
      `<meta name="googlebot" content="none"/><link rel="canonical" href="${ORIGIN}${path === '/' ? '' : path}"/></head><body><h1>x</h1></body></html>`
    const server = createServer((req, res) => {
      const url = req.url ?? '/'
      if (url === '/sitemap.xml') {
        res.writeHead(200, { 'Content-Type': 'application/xml' })
        return res.end(`<urlset><url><loc>${ORIGIN}/</loc><lastmod>2026-01-01</lastmod></url><url><loc>${ORIGIN}/zh</loc><lastmod>2026-01-01</lastmod></url></urlset>`)
      }
      if (url === '/' || url === '/zh') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex' })
        return res.end(pageHtml(url, 'en'))
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('nope')
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const { port } = server.address() as { port: number }
    try {
      const result = await runSeoCheck({ base: `http://127.0.0.1:${port}`, production: true })
      const at = (where: string) => result.findings.filter((f) => f.where === where).map((f) => `${f.level}:${f.check}`)
      expect(at('/')).toEqual(expect.arrayContaining(['error:公开页面响应头带 X-Robots-Tag: noindex', 'error:公开页面带 noindex（meta googlebot）']))
      expect(at('/zh')).toEqual(expect.arrayContaining(['error:<html lang> 与页面语言不符', 'warn:<title> 与其他页面重复']))
      // 非生产模式下整体 noindex 头是预期行为（robots.txt 那条站点级提示已经说明），不逐页报告
      const dev = await runSeoCheck({ base: `http://127.0.0.1:${port}`, production: false })
      expect(dev.findings.filter((f) => f.check === '公开页面响应头带 X-Robots-Tag: noindex')).toEqual([])
    } finally {
      await new Promise((done) => server.close(done))
    }
  })
})
