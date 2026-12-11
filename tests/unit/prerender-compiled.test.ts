import { describe, expect, it } from 'vitest'
import {
  CONSENT_PLACEHOLDER,
  NONCE_PLACEHOLDER,
  compileTemplate,
  fillCompiledTemplate,
  fillTemplate,
  servePrerendered,
  toTemplate,
} from '#/server/prerender'

// 预渲染模板“编译一次、每次请求只 join”的优化必须与原来的逐次 split/join 实现逐字节一致。
// 参照实现原样保留在这里（2026-12-05 优化前的 fillTemplate），随机模板做属性测试。
const NONCE_ATTR = (value: string) => ` nonce="${value}"`
const NONCE_META_ATTR = (value: string) => `<meta property="csp-nonce" content="${value}"`
const HTML_CONSENT_PLACEHOLDER = /^(<!DOCTYPE html>\s*<html\b[^>]*?\sdata-consent-default=")__SR_CONSENT_DEFAULT__(")/i
function referenceFill(template: string, nonce: string, consent: 'granted' | 'denied') {
  return template
    .split(NONCE_ATTR(NONCE_PLACEHOLDER))
    .join(NONCE_ATTR(nonce))
    .split(NONCE_META_ATTR(NONCE_PLACEHOLDER))
    .join(NONCE_META_ATTR(nonce))
    .replace(HTML_CONSENT_PLACEHOLDER, `$1${consent}$2`)
}

function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// 片段里故意混入正文中的字面量占位符、不完整的属性形式和相邻占位符，覆盖“只替换属性位”的边界
const FRAGMENTS = [
  '<script nonce="__SR_CSP_NONCE__">a()</script>',
  '<meta property="csp-nonce" content="__SR_CSP_NONCE__"/>',
  '<link rel="modulepreload" nonce="__SR_CSP_NONCE__" href="/assets/x.js">',
  '<p>__SR_CSP_NONCE__ 正文里的字面量</p>',
  '<p>nonce=&quot;__SR_CSP_NONCE__&quot;</p>',
  '<p>__SR_CONSENT_DEFAULT__</p>',
  ' nonce="__SR_CSP_NONCE__" nonce="__SR_CSP_NONCE__"',
  'nonce="__SR_CSP_NONCE__"',
  '<div>普通内容 émoji 🦐</div>',
  '',
]
const HEADS = [
  '<!DOCTYPE html><html lang="en" data-consent-default="__SR_CONSENT_DEFAULT__">',
  '<!DOCTYPE html>\n<html class="x" data-consent-default="__SR_CONSENT_DEFAULT__" lang="zh">',
  '<!DOCTYPE html><html lang="en">',
  '<html data-consent-default="__SR_CONSENT_DEFAULT__">',
]

describe('预渲染模板编译（compileTemplate / fillCompiledTemplate）', () => {
  it('500 个随机模板 × 两种同意默认值：与参照实现逐字节一致', () => {
    const random = rng(20261205)
    for (let i = 0; i < 500; i += 1) {
      const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)]!
      const body = Array.from({ length: Math.floor(random() * 12) }, () => pick(FRAGMENTS)).join('')
      const template = pick(HEADS) + body + '</html>'
      const compiled = compileTemplate(template)
      const nonce = btoa(String.fromCharCode(...Array.from({ length: 16 }, () => Math.floor(random() * 256))))
      for (const consent of ['granted', 'denied'] as const) {
        expect(fillCompiledTemplate(compiled, nonce, consent), `#${i} ${consent}`).toBe(referenceFill(template, nonce, consent))
        expect(fillTemplate(template, nonce, consent)).toBe(referenceFill(template, nonce, consent))
      }
    }
  })

  it('同一个编译结果可重复填充不同 nonce，互不污染', () => {
    const template = toTemplate(
      '<!DOCTYPE html><html data-consent-default="granted"><head><meta property="csp-nonce" content="abc123=="/></head>' +
        '<body><script nonce="abc123==">x()</script></body></html>',
    )
    const compiled = compileTemplate(template)
    const a = fillCompiledTemplate(compiled, 'AAAA', 'granted')
    const b = fillCompiledTemplate(compiled, 'BBBB', 'denied')
    expect(a).toContain('nonce="AAAA"')
    expect(a).not.toContain('BBBB')
    expect(b).toContain('content="BBBB"')
    expect(b).toContain('data-consent-default="denied"')
    expect(a).not.toContain(NONCE_PLACEHOLDER)
    expect(b).not.toContain(CONSENT_PLACEHOLDER)
  })

  it('非法 nonce 与同意默认值仍然拒绝（防属性逃逸）', () => {
    const compiled = compileTemplate('<!DOCTYPE html><html><meta property="csp-nonce" content="__SR_CSP_NONCE__"></html>')
    expect(() => fillCompiledTemplate(compiled, 'x" onload="alert(1)', 'granted')).toThrow(/nonce/)
    expect(() => fillCompiledTemplate(compiled, 'abc', 'maybe' as 'granted')).toThrow()
  })

  it('servePrerendered 按 ASSETS 绑定缓存编译结果：同一页只读一次静态资源，换绑定（新部署 / 新 env）重新读取', async () => {
    const template = '<!DOCTYPE html><html><head><meta property="csp-nonce" content="__SR_CSP_NONCE__"></head><body>pricing</body></html>'
    const makeAssets = () => {
      const calls: string[] = []
      const fetcher = {
        fetch: async (input: URL) => {
          calls.push(input.pathname)
          return new Response(template)
        },
      }
      return { calls, env: { ASSETS: fetcher } as unknown as Env }
    }
    const url = new URL('https://site.example/pricing')
    const first = makeAssets()
    for (const nonce of ['n1', 'n2', 'n3']) {
      const res = await servePrerendered(new Request(url), first.env, url, nonce, 'granted')
      expect(await res!.text()).toContain(`content="${nonce}"`)
    }
    expect(first.calls).toEqual(['/__prerender/pricing.html'])
    const second = makeAssets()
    await servePrerendered(new Request(url), second.env, url, 'n4', 'denied')
    expect(second.calls).toHaveLength(1)
  })

  it('读取失败不进缓存：下一次请求重新读取', async () => {
    let attempts = 0
    const env = {
      ASSETS: {
        fetch: async () => {
          attempts += 1
          if (attempts === 1) throw new Error('transient')
          return new Response('<!DOCTYPE html><html><meta property="csp-nonce" content="__SR_CSP_NONCE__"></html>')
        },
      },
    } as unknown as Env
    const url = new URL('https://site.example/guides')
    expect(await servePrerendered(new Request(url), env, url, 'n', 'granted')).toBeNull()
    expect(await servePrerendered(new Request(url), env, url, 'n', 'granted')).not.toBeNull()
    expect(attempts).toBe(2)
  })
})
