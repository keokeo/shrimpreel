// 可选开发者 API 底座的“默认关闭零行为变化”、组装规则、跨 UTC 零点退款回退与共用层解耦静态断言。
// 开启后的完整行为见 api-keys.test.ts 与 mcp-transport.test.ts。
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { site } from '#/config/site'
import { mcpClientConfig, mcpServerSlug } from '#/lib/developer-api'
import { apiKeysEnabled, authenticateBearer, generateApiKey } from '#/server/api-keys'
import { app } from '#/server/app'
import { generationRefundStatements } from '#/server/credits'
import { buildDeveloperApi, mcpEnabled, mergeTools } from '#/server/developer-api'
import { SHARED_TOOLS } from '#/server/mcp/account-tools'
import { createRestV1App } from '#/server/mcp/rest'
import { redactSecrets } from '#/server/mcp/security'
import type { McpToolDefinition } from '#/server/mcp/types'
import { type Stmt, d1Shim, kvShim, migrate } from './d1-sqlite'

vi.mock('#/server/notifications', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#/server/notifications')>()),
  notifyOrderPaid: async () => {},
}))

const ORIGIN = 'http://127.0.0.1:3000'

function setup() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON')
  migrate(sqlite)
  const env = {
    DB: d1Shim(sqlite) as unknown as D1Database,
    KV: kvShim(),
    MEDIA: { get: async () => null, put: async () => {}, delete: async () => {}, list: async () => ({ objects: [], truncated: false }) },
    VIDEO_QUEUE: { send: async () => {} },
    PAYMENT_PROVIDER: 'mock',
    VIDEO_PROVIDER: 'mock',
    MODERATION_PROVIDER: 'none',
    SESSION_SECRET: 's'.repeat(64),
    ADMIN_EMAILS: 'admin@example.com',
    APP_ENV: 'development',
    SITE_URL: ORIGIN,
    WAFFO_PRODUCTS: '{}',
    DODO_PRODUCTS: '{}',
    STRIPE_PRODUCTS: '{}',
  } as unknown as Env
  return { sqlite, env }
}

async function login(env: Env, email: string) {
  const res = await app.request(
    `${ORIGIN}/api/auth/dev-login`,
    { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ email, name: 'Dev' }) },
    env,
  )
  const data = (await res.json()) as { user: { id: string } }
  return { userId: data.user.id, cookie: (res.headers.get('set-cookie') ?? '').split(';')[0]! }
}

async function snapshot(res: Response) {
  return { status: res.status, body: await res.text(), type: res.headers.get('content-type') }
}

describe('默认关闭：模板与未开启的派生站零行为变化', () => {
  it('site.apiKeys.enabled 与 site.mcp.enabled 默认都是 false', () => {
    expect(site.apiKeys.enabled).toBe(false)
    expect(site.mcp.enabled).toBe(false)
    expect(apiKeysEnabled()).toBe(false)
    expect(mcpEnabled()).toBe(false)
  })

  it('/mcp 的所有方法都与不存在的路由一致（404），不暴露 tools/list、不发 MCP 头', async () => {
    const { env } = setup()
    const unknown = await snapshot(await app.request(`${ORIGIN}/definitely-not-a-route`, {}, env))
    expect(unknown.status).toBe(404)
    for (const init of <RequestInit[]>[
      {},
      { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' },
      { method: 'DELETE' },
      { method: 'OPTIONS' },
    ]) {
      const res = await app.request(`${ORIGIN}/mcp`, init, env)
      expect(res.headers.get('allow')).toBeNull()
      expect(await snapshot(res), init.method ?? 'GET').toEqual(unknown)
    }
  })

  it('/api/v1/* 与未知 /api 路由一致：GET 404；无 Origin 的 POST 仍被 CSRF 拦成 403；带 Authorization 也不泄露 401', async () => {
    const { env } = setup()
    const apiUnknown = await snapshot(await app.request(`${ORIGIN}/api/zz-unknown`, {}, env))
    expect(apiUnknown.status).toBe(404)
    expect(await snapshot(await app.request(`${ORIGIN}/api/v1/account/status`, {}, env))).toEqual(apiUnknown)
    expect(await snapshot(await app.request(`${ORIGIN}/api/v1`, {}, env))).toEqual(apiUnknown)
    const bearer = await app.request(`${ORIGIN}/api/v1/account/status`, { headers: { authorization: `Bearer ${site.apiKeys.prefix}${'A'.repeat(43)}` } }, env)
    expect(await snapshot(bearer)).toEqual(apiUnknown)
    // 查询串带 Key 也只是 404（安全中间件不跑，与以前一致）
    expect((await app.request(`${ORIGIN}/api/v1/account/status?api_key=x`, {}, env)).status).toBe(404)
    const post = await app.request(`${ORIGIN}/api/v1/tools/get_account_status`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }, env)
    const postUnknown = await app.request(`${ORIGIN}/api/zz-unknown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }, env)
    expect(await snapshot(post)).toEqual(await snapshot(postUnknown))
    expect(post.status).toBe(403)
  })

  it('/api/account/api-keys 对登录用户也 404；导出数据里没有 apiKeys 一节；注销照常', async () => {
    const { env, sqlite } = setup()
    const user = await login(env, 'off@example.com')
    const headers = { origin: ORIGIN, cookie: user.cookie, 'content-type': 'application/json' }
    const unknown = await snapshot(await app.request(`${ORIGIN}/api/account/zz-unknown`, { headers }, env))
    expect(unknown.status).toBe(404)
    expect(await snapshot(await app.request(`${ORIGIN}/api/account/api-keys`, { headers }, env))).toEqual(unknown)
    expect(await snapshot(await app.request(`${ORIGIN}/api/account/api-keys`, { method: 'POST', headers, body: '{"name":"x"}' }, env))).toEqual(unknown)
    expect(await snapshot(await app.request(`${ORIGIN}/api/account/api-keys/key_x`, { method: 'DELETE', headers }, env))).toEqual(unknown)
    expect(Number((sqlite.prepare('SELECT COUNT(*) AS n FROM api_keys').get() as { n: number }).n)).toBe(0)
    const exported = (await (await app.request(`${ORIGIN}/api/account/export`, { headers }, env)).json()) as Record<string, unknown>
    expect(exported).not.toHaveProperty('apiKeys')
    expect((await app.request(`${ORIGIN}/api/account`, { method: 'DELETE', headers }, env)).status).toBe(200)
  })

  it('关闭时即使库里有未吊销的 Key，Bearer 也一律 401，不查库、不降级成匿名', async () => {
    const { env, sqlite } = setup()
    const user = await login(env, 'stale@example.com')
    const key = await generateApiKey()
    sqlite
      .prepare(`INSERT INTO api_keys (id, user_id, name, key_prefix, key_hash, scopes, daily_credit_limit, created_at) VALUES ('key_stale', ?, 'Old', ?, ?, 'account:read', 20, 'x')`)
      .run(user.userId, key.keyPrefix, key.keyHash)
    const input = { env, ip: '1.2.3.4', waitUntil: () => {} }
    await expect(authenticateBearer({ ...input, request: new Request(ORIGIN, { headers: { authorization: `Bearer ${key.fullKey}` } }) })).rejects.toMatchObject({
      status: 401,
      code: 'invalid_api_key',
    })
    expect(await authenticateBearer({ ...input, request: new Request(ORIGIN) })).toBeNull()
  })

  it('Worker 入口只在 site.mcp.enabled 时把 /mcp 交给 Hono；设置页只在 site.apiKeys.enabled 时渲染 API Key 面板', () => {
    const server = readFileSync('src/server.ts', 'utf8')
    expect(server).toMatch(/\(pathname === '\/mcp' && site\.mcp\.enabled\)/)
    const settings = readFileSync('src/routes/{-$locale}/dashboard/settings.tsx', 'utf8')
    expect(settings).toContain('{site.apiKeys.enabled ? <ApiKeysCard /> : null}')
    for (const file of ['wrangler.jsonc', 'wrangler.staging.jsonc']) expect(readFileSync(file, 'utf8'), file).toContain('"/mcp"')
  })
})

describe('组装规则', () => {
  const tool = (name: string): McpToolDefinition => ({
    name,
    title: name,
    description: `${name} tool`,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    auth: 'optional',
    handler: async () => ({ status: 200, isError: false, payload: {} }),
  })

  it('内置工具在前、站点工具在后；重名直接报错；REST 路由指向未知工具报错', () => {
    expect(SHARED_TOOLS.map((t) => t.name)).toEqual(['get_account_status'])
    expect(mergeTools(SHARED_TOOLS, { tools: [tool('a'), tool('b')] }).map((t) => t.name)).toEqual(['get_account_status', 'a', 'b'])
    expect(() => mergeTools(SHARED_TOOLS, { tools: [tool('get_account_status')] })).toThrow(/Duplicate MCP tool name/)
    expect(() => mergeTools([], { tools: [tool('a'), tool('a')] })).toThrow(/Duplicate/)
    expect(() => createRestV1App([tool('a')], [{ method: 'GET', path: '/x', tool: 'missing' }])).toThrow(/unknown tool missing/)
    const built = buildDeveloperApi({ tools: [tool('site_tool')], restRoutes: [{ method: 'GET', path: '/site', tool: 'site_tool' }] })
    expect(built.tools.map((t) => t.name)).toEqual(['get_account_status', 'site_tool'])
  })

  it('Key 前缀形态：<小写字母数字>_live_，长度让 18 字符展示前缀里至少带 4 个随机字符，日志脱敏能识别', () => {
    expect(site.apiKeys.prefix).toMatch(/^[a-z0-9]+_live_$/)
    expect(site.apiKeys.prefix.length).toBeLessThanOrEqual(14)
    expect(redactSecrets(`token ${site.apiKeys.prefix}${'A'.repeat(43)}`)).toBe(`token ${site.apiKeys.prefix}[redacted]`)
    expect(site.apiKeys.defaultScopes).toContain('account:read')
    expect(site.apiKeys.defaultDailyCreditLimit).toBeLessThanOrEqual(site.apiKeys.maxDailyCreditLimit)
    expect(site.apiKeys.maxDailyCreditLimit).toBeLessThanOrEqual(10_000) // 0024 迁移的 CHECK 上限
  })

  it('MCP 客户端配置片段从品牌名推出，Key 用环境变量引用而不是明文', () => {
    expect(mcpServerSlug('Neon Shuffle AI')).toBe('neon-shuffle-ai')
    const config = JSON.parse(mcpClientConfig('https://example.com', 'Neon Shuffle AI')) as Record<string, any>
    expect(config.mcpServers['neon-shuffle-ai']).toEqual({
      type: 'http',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer ${env:NEON_SHUFFLE_AI_API_KEY}' },
    })
  })
})

describe('失败退款回退 Key 每日额度（跨 UTC 零点）', () => {
  it('按任务创建当天回退；网页端生成不动用量；重复退款整批回滚不会减两次', async () => {
    const { sqlite } = setup()
    const db = d1Shim(sqlite)
    const run = (statements: D1PreparedStatement[]) => db.batch(statements as unknown as Stmt[])
    sqlite.prepare(`INSERT INTO users (id, email, credits, created_at) VALUES ('u1', 'u1@example.com', 0, 'x')`).run()
    sqlite
      .prepare(`INSERT INTO api_keys (id, user_id, name, key_prefix, key_hash, scopes, daily_credit_limit, created_at) VALUES ('key_1', 'u1', 'K', 'sr_live_abcdefghij', ?, 'account:read', 20, 'x')`)
      .run('a'.repeat(64))
    const usage = (day: string) => (sqlite.prepare('SELECT credits_used AS n FROM api_key_daily_usage WHERE key_id = ? AND utc_day = ?').get('key_1', day) as { n: number }).n
    sqlite
      .prepare(`INSERT INTO api_key_daily_usage (key_id, utc_day, credits_used, requests_count, updated_at) VALUES ('key_1', '2026-12-16', 5, 3, 'x'), ('key_1', '2026-12-17', 2, 1, 'x')`)
      .run()
    const addGeneration = (id: string, createdAt: string, apiKeyId: string | null) =>
      sqlite
        .prepare(
          `INSERT INTO generations (id, user_id, template_id, duration_id, duration_seconds, credits_cost, upload_id, status, provider, refunded, created_at, updated_at, api_key_id)
           VALUES (?, 'u1', 't', 'short', 6, 3, 'upl', 'failed', 'mock', 1, ?, ?, ?)`,
        )
        .run(id, createdAt, createdAt, apiKeyId)

    // 23:59:59 UTC 扣费、零点后失败：退回 12-16 的账本，12-17 的额度不受影响
    addGeneration('gen_late', '2026-12-16T23:59:59.000Z', 'key_1')
    await run(generationRefundStatements(db as unknown as D1Database, 'gen_late', 'provider_failed', '2026-12-17T00:00:05.000Z'))
    expect([usage('2026-12-16'), usage('2026-12-17')]).toEqual([2, 2])
    expect((sqlite.prepare('SELECT credits AS n FROM users WHERE id = ?').get('u1') as { n: number }).n).toBe(3)

    // 重复退款：流水幂等键冲突，整批回滚，用量不会再减
    await expect(run(generationRefundStatements(db as unknown as D1Database, 'gen_late', 'again'))).rejects.toThrow(/UNIQUE/i)
    expect([usage('2026-12-16'), usage('2026-12-17')]).toEqual([2, 2])

    // 网页端生成（api_key_id 为 NULL）：只退积分，不动任何 Key 的用量
    addGeneration('gen_web', '2026-12-17T08:00:00.000Z', null)
    await run(generationRefundStatements(db as unknown as D1Database, 'gen_web', 'provider_failed'))
    expect([usage('2026-12-16'), usage('2026-12-17')]).toEqual([2, 2])

    // 回退不会把用量减成负数
    addGeneration('gen_floor', '2026-12-17T09:00:00.000Z', 'key_1')
    sqlite.prepare(`UPDATE generations SET credits_cost = 9 WHERE id = 'gen_floor'`).run()
    await run(generationRefundStatements(db as unknown as D1Database, 'gen_floor', 'provider_failed'))
    expect(usage('2026-12-17')).toBe(0)
  })
})

describe('共用层解耦纯净度（静态断言）', () => {
  const shared = ['src/server/api-keys.ts', ...readdirSync('src/server/mcp').map((f) => join('src/server/mcp', f))]

  it('src/server/api-keys.ts 与 src/server/mcp/*.ts 不 import 站点层（#/site/、../site/）', () => {
    expect(shared.length).toBeGreaterThanOrEqual(7)
    let scanned = 0
    for (const file of shared) {
      const source = readFileSync(file, 'utf8')
      const specifiers = [...source.matchAll(/(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1] ?? m[2]!)
      scanned += specifiers.length
      for (const spec of specifiers) expect(spec, `${file} imports ${spec}`).not.toMatch(/#\/site\/|\.\.\/site\/|\/site\//)
    }
    expect(scanned).toBeGreaterThan(15)
  })

  it('底座相关文件里没有来源站点的品牌和 Key 前缀（gptsvg / gsvg_live_）', () => {
    const files = [
      ...shared,
      'src/server/developer-api.ts',
      'src/lib/developer-api.ts',
      'src/site/mcp-registry.ts',
      'migrations/0024_api_keys.sql',
      'src/routes/{-$locale}/dashboard/settings.tsx',
      'src/config/site.ts',
      'src/content/en.ts',
      'src/content/zh.ts',
    ]
    for (const file of files) {
      const source = readFileSync(file, 'utf8').toLowerCase()
      expect(source, file).not.toContain('gptsvg')
      expect(source, file).not.toContain('gsvg_live_')
      expect(source, file).not.toContain('gsvg')
    }
  })
})
