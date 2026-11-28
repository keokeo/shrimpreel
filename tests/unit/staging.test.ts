import { existsSync, readFileSync } from 'node:fs'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { site } from '#/config/site'
import { seoRoutes } from '#/server/seo'

type Config = Record<string, unknown> & { name: string; vars: Record<string, string> }

function readJsonc(file: string): Config {
  const { config, error } = ts.parseConfigFileTextToJson(file, readFileSync(file, 'utf8'))
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'))
  return config
}

// 资源标识（库名、桶名、id、队列名、限流命名空间）两份配置必须不同；其余结构必须一致
const RESOURCE_KEYS = new Set(['database_name', 'database_id', 'bucket_name', 'id', 'queue', 'dead_letter_queue', 'namespace_id'])

function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shape)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === 'vars' ? Object.keys(v).sort() : RESOURCE_KEYS.has(k) ? '<resource>' : shape(v)]))
  }
  return value
}

function resources(value: unknown, out: Record<string, string[]> = {}): Record<string, string[]> {
  if (Array.isArray(value)) value.forEach((v) => resources(v, out))
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (RESOURCE_KEYS.has(k) && typeof v === 'string') (out[k] ??= []).push(v)
      else if (k !== 'vars') resources(v, out)
    }
  }
  return out
}

// 新站点由 new-site 删除 wrangler.staging.jsonc，此时跳过。跳过的 describe 回调仍会执行，所以不存在时不能读文件
const hasStaging = existsSync('wrangler.staging.jsonc')
describe.skipIf(!hasStaging)('wrangler.staging.jsonc', () => {
  const main = readJsonc('wrangler.jsonc')
  const staging = hasStaging ? readJsonc('wrangler.staging.jsonc') : main

  it('绑定、vars 键和运行参数与 wrangler.jsonc 一致', () => {
    const { name: _m, ...mainRest } = main
    const { name: _s, ...stagingRest } = staging
    expect(shape(stagingRest)).toEqual(shape(mainRest))
  })

  // 漏改一个名字，staging 就会读写正式站的库、桶或队列
  it('资源名都带 -staging，且不与 wrangler.jsonc 共用', () => {
    expect(staging.name).toBe(`${main.name}-staging`)
    const own = resources(staging)
    const theirs = resources(main)
    for (const key of ['database_name', 'bucket_name', 'queue', 'dead_letter_queue']) {
      for (const value of own[key] ?? []) expect(value, key).toMatch(new RegExp(`^${staging.name}(-|$)`))
    }
    for (const key of ['database_id', 'id', 'namespace_id']) {
      const real = (own[key] ?? []).filter((v) => !/^0+(-0+)*$/.test(v))
      expect(real.filter((v) => theirs[key]?.includes(v)), key).toEqual([])
    }
  })

  it('按生产行为运行，不用 mock', () => {
    expect(staging.vars.APP_ENV).toBe('staging')
    for (const key of ['PAYMENT_PROVIDER', 'VIDEO_PROVIDER', 'MODERATION_PROVIDER']) expect(staging.vars[key], key).not.toBe('mock')
    expect(staging.vars.SITE_URL).toMatch(new RegExp(`^https://${staging.name}\\.[a-z0-9-]+\\.workers\\.dev$`, 'i'))
  })
})

describe('robots.txt', () => {
  const origin = `https://${site.domain}`
  const robots = async (APP_ENV: string, url = `${origin}/robots.txt`, SITE_URL = origin) =>
    (await seoRoutes.request(url, {}, { APP_ENV, SITE_URL } as unknown as Env)).text()

  it('只有 production 的正式 HTTPS 主域允许抓取，staging、workers.dev 和 www 别名必须整体禁止', async () => {
    expect(await robots('production')).toMatch(/^Allow: \/$/m)
    expect(await robots('staging')).toMatch(/^Disallow: \/$/m)
    expect(await robots('development')).toMatch(/^Disallow: \/$/m)
    // 同一份生产代码经 workers.dev、www 或 SITE_URL 没改成正式域名时也不能被收录
    expect(await robots('production', 'https://video-template.example.workers.dev/robots.txt')).toMatch(/^Disallow: \/$/m)
    expect(await robots('production', `https://www.${site.domain}/robots.txt`)).toMatch(/^Disallow: \/$/m)
    expect(await robots('production', `${origin}/robots.txt`, 'http://localhost:3000')).toMatch(/^Disallow: \/$/m)
  })
})
