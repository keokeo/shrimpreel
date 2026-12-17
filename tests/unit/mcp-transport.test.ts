// MCP 无状态 Streamable HTTP 传输层（开启 site.mcp / site.apiKeys 后）：握手、版本协商、站点工具注册与 handler 回调、
// JSON-RPC 错误码、批量上限、通知 / 客户端响应 202、SSE 协商、Content-Type / Accept、请求体上限（含 chunked 与伪造 Content-Length），
// 以及 Host / Origin / "null" / Sec-Fetch-Site 白名单、底层异常 Fail-Closed 503 与日志脱敏。
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { site } from '#/config/site'
import { app } from '#/server/app'
import { redactSecrets } from '#/server/mcp/security'
import { validateArguments } from '#/server/mcp/validate'
import type { McpToolDefinition } from '#/server/mcp/types'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

const spies = vi.hoisted(() => ({ echo: vi.fn() }))

// 站点工具表：模拟一个开启了 MCP 的站点在 src/site/mcp-registry.ts 注册的工具
vi.mock('#/site/mcp-registry', () => {
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const
  const tools: McpToolDefinition[] = [
    {
      name: 'echo',
      title: 'Echo',
      description: 'Echo the text back. Works without an API key.',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string', minLength: 1, maxLength: 200 }, mode: { type: 'string', enum: ['plain', 'upper'] } },
        required: ['text'],
        additionalProperties: false,
      },
      annotations,
      auth: 'optional',
      async handler(args, ctx) {
        spies.echo(args, ctx.principal)
        const text = String(args.text)
        return { status: 200, isError: false, payload: { echo: args.mode === 'upper' ? text.toUpperCase() : text, authenticated: Boolean(ctx.principal) } }
      },
    },
    {
      name: 'upload_svg',
      title: 'Upload SVG',
      description: 'Accept a large SVG body (up to 128 KB). Requires an API key.',
      inputSchema: {
        type: 'object',
        properties: { svg: { type: 'string', 'x-minBytes': 10, 'x-maxBytes': 131_072 } },
        required: ['svg'],
        additionalProperties: false,
      },
      annotations: { ...annotations, readOnlyHint: false },
      auth: 'required',
      maxBodyBytes: 196_608,
      async handler(args) {
        return { status: 200, isError: false, payload: { bytes: String(args.svg).length } }
      },
    },
    {
      name: 'write_thing',
      title: 'Write thing',
      description: 'Requires the demo:write scope, which default keys do not have.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations,
      auth: 'required',
      scope: 'demo:write',
      async handler() {
        return { status: 200, isError: false, payload: { ok: true } }
      },
    },
    {
      name: 'boom',
      title: 'Boom',
      description: 'Simulates a database failure to check fail-closed handling.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations,
      auth: 'optional',
      async handler() {
        throw new Error('D1_ERROR: database is locked; Authorization: Bearer sr_live_secretsecretsecret')
      },
    },
  ]
  return {
    siteMcpRegistry: {
      tools,
      restRoutes: [
        { method: 'GET', path: '/echo/:text', tool: 'echo', params: { text: 'text' }, query: ['mode'] },
        { method: 'POST', path: '/upload', tool: 'upload_svg' },
      ],
      instructions: 'Test registry instructions.',
    },
  }
})

vi.mock('#/server/notifications', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#/server/notifications')>()),
  notifyOrderPaid: async () => {},
}))

const ORIGIN = 'http://127.0.0.1:3000'
const flags = { apiKeys: site.apiKeys as { enabled: boolean }, mcp: site.mcp as { enabled: boolean } }
const original = { apiKeys: flags.apiKeys.enabled, mcp: flags.mcp.enabled }
beforeAll(() => {
  flags.apiKeys.enabled = true
  flags.mcp.enabled = true
})
afterAll(() => {
  flags.apiKeys.enabled = original.apiKeys
  flags.mcp.enabled = original.mcp
})

function makeEnv(extra: Record<string, unknown> = {}) {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON')
  migrate(sqlite)
  return {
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
    ...extra,
  } as unknown as Env
}

const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }

function post(env: Env, body: unknown, headers: Record<string, string> = {}, url = `${ORIGIN}/mcp`) {
  return app.request(url, { method: 'POST', headers: { ...JSON_HEADERS, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) }, env)
}

async function createKey(env: Env, email: string) {
  const login = await app.request(
    `${ORIGIN}/api/auth/dev-login`,
    { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ email, name: 'Dev' }) },
    env,
  )
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!
  const res = await app.request(
    `${ORIGIN}/api/account/api-keys`,
    { method: 'POST', headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Test' }) },
    env,
  )
  expect(res.status).toBe(201)
  return ((await res.json()) as { secretKey: string }).secretKey
}

describe('MCP Streamable HTTP 握手与工具注册', () => {
  it('initialize 协商版本、不发 Mcp-Session-Id；initialized 通知 202；tools/list 含内置工具与站点注册的工具', async () => {
    const env = makeEnv()
    const init = await post(env, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'vitest', version: '1' } },
    })
    expect(init.status).toBe(200)
    expect(init.headers.get('mcp-session-id')).toBeNull()
    expect(init.headers.get('content-type')).toMatch(/^application\/json/)
    expect(init.headers.get('cache-control')).toBe('no-store')
    expect(init.headers.get('x-robots-tag')).toBe('noindex')
    expect(init.headers.get('access-control-allow-origin')).toBeNull()
    const initJson = (await init.json()) as { id: number; result: Record<string, any> }
    expect(initJson.result.protocolVersion).toBe('2025-06-18')
    expect(initJson.result.capabilities).toEqual({ tools: { listChanged: false } })
    expect(initJson.result.serverInfo).toEqual({ name: `${site.brandName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-mcp`, title: site.brandName, version: '1.0.0' })
    expect(initJson.result.instructions).toBe('Test registry instructions.')

    const unknownVersion = (await (await post(env, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } })).json()) as {
      result: { protocolVersion: string }
    }
    expect(unknownVersion.result.protocolVersion).toBe('2025-11-25')

    const initialized = await post(env, { jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-protocol-version': '2025-06-18' })
    expect(initialized.status).toBe(202)
    expect(await initialized.text()).toBe('')

    const list = await post(env, { jsonrpc: '2.0', id: 3, method: 'tools/list' })
    const { result } = (await list.json()) as { result: { tools: Record<string, any>[] } }
    expect(result.tools.map((t) => t.name)).toEqual(['get_account_status', 'echo', 'upload_svg', 'write_thing', 'boom'])
    for (const tool of result.tools) {
      expect(tool.inputSchema.type).toBe('object')
      expect(tool.inputSchema.additionalProperties).toBe(false)
      expect(JSON.stringify(tool.inputSchema)).not.toContain('x-')
      expect(tool).not.toHaveProperty('handler')
      expect(tool).not.toHaveProperty('auth')
    }

    const ping = (await (await post(env, { jsonrpc: '2.0', id: 'p', method: 'ping' })).json()) as { id: string; result: object }
    expect(ping).toEqual({ jsonrpc: '2.0', id: 'p', result: {} })
  })

  it('tools/call 回调站点 handler：参数先校验再传入，匿名 principal 为 null，带 Key 时拿到 principal；REST 语义路径与通用入口同构', async () => {
    const env = makeEnv()
    spies.echo.mockClear()
    const anon = (await (await post(env, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hi', mode: 'upper' } } })).json()) as {
      result: { isError: boolean; structuredContent: unknown; content: { type: string; text: string }[] }
    }
    expect(anon.result.isError).toBe(false)
    expect(anon.result.structuredContent).toEqual({ echo: 'HI', authenticated: false })
    expect(JSON.parse(anon.result.content[0]!.text)).toEqual(anon.result.structuredContent)
    expect(spies.echo).toHaveBeenCalledWith({ text: 'hi', mode: 'upper' }, null)

    const key = await createKey(env, 'echo@example.com')
    const authed = (await (
      await post(env, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { text: 'yo' } } }, { authorization: `Bearer ${key}` })
    ).json()) as { result: { structuredContent: unknown } }
    expect(authed.result.structuredContent).toEqual({ echo: 'yo', authenticated: true })
    expect(spies.echo.mock.calls.at(-1)![1]).toMatchObject({ keyPrefix: key.slice(0, 18), scopes: ['account:read'] })

    // 参数非法时 handler 不会被调用
    spies.echo.mockClear()
    const bad = (await (await post(env, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { text: 'x', extra: 1 } } })).json()) as {
      error: { code: number; message: string }
    }
    expect(bad.error.code).toBe(-32602)
    expect(spies.echo).not.toHaveBeenCalled()

    const rest = await app.request(`${ORIGIN}/api/v1/echo/hello?mode=upper`, {}, env)
    expect(rest.status).toBe(200)
    expect(await rest.json()).toEqual({ echo: 'HELLO', authenticated: false })
    const generic = await app.request(`${ORIGIN}/api/v1/tools/echo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"text":"hello"}' }, env)
    expect(await generic.json()).toEqual({ echo: 'hello', authenticated: false })
    const invalid = await app.request(`${ORIGIN}/api/v1/tools/echo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }, env)
    expect(invalid.status).toBe(400)
    expect(((await invalid.json()) as { error: string }).error).toBe('invalid_arguments')
    expect((await app.request(`${ORIGIN}/api/v1/tools/echo`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }, env)).status).toBe(415)
    expect((await app.request(`${ORIGIN}/api/v1/nope`, {}, env)).status).toBe(404)
  })

  it('auth: required 的匿名调用 401 api_key_required；scope 不足 403 insufficient_scope', async () => {
    const env = makeEnv()
    const anon = (await (await post(env, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'write_thing', arguments: {} } })).json()) as {
      result: { isError: boolean; structuredContent: { error: string } }
    }
    expect(anon.result).toMatchObject({ isError: true, structuredContent: { error: 'api_key_required' } })
    const key = await createKey(env, 'scope@example.com')
    const scoped = (await (
      await post(env, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'write_thing', arguments: {} } }, { authorization: `Bearer ${key}` })
    ).json()) as { result: { isError: boolean; structuredContent: unknown } }
    expect(scoped.result).toMatchObject({ isError: true, structuredContent: { error: 'insufficient_scope', required_scope: 'demo:write' } })
    const rest = await app.request(`${ORIGIN}/api/v1/tools/write_thing`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: '{}' }, env)
    expect(rest.status).toBe(403)
  })

  it('GET 405 + Allow；DELETE 204；OPTIONS 204 且不发 CORS 头', async () => {
    const env = makeEnv()
    const get = await app.request(`${ORIGIN}/mcp`, { headers: { accept: 'text/event-stream' } }, env)
    expect(get.status).toBe(405)
    expect(get.headers.get('allow')).toBe('POST, DELETE, OPTIONS')
    expect(((await get.json()) as { error: string }).error).toBe('method_not_allowed')
    const del = await app.request(`${ORIGIN}/mcp`, { method: 'DELETE', headers: { 'mcp-session-id': 'whatever' } }, env)
    expect(del.status).toBe(204)
    const options = await app.request(`${ORIGIN}/mcp`, { method: 'OPTIONS' }, env)
    expect(options.status).toBe(204)
    expect(options.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('handler 抛出底层异常：HTTP 503 Fail-Closed，响应不带细节，日志里的 Bearer / Key 打码', async () => {
    const env = makeEnv()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await post(env, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'boom', arguments: {} } })
    expect(res.status).toBe(503)
    const text = await res.text()
    expect(text).not.toMatch(/D1_ERROR|secret/)
    const logged = errors.mock.calls.flat().join('\n')
    expect(logged).toContain('[api-fail-closed]')
    expect(logged).not.toContain('secretsecret')
    expect(redactSecrets('Bearer abc sr_live_XYZ123 other_live_Q')).toBe('Bearer [redacted] sr_live_[redacted] other_live_[redacted]')
    errors.mockRestore()
  })
})

describe('JSON-RPC 错误码、批量与协商', () => {
  it('-32700 / -32600 / -32601 / -32602；批量 ≤ 10；通知与客户端 Response 202；混合批量只回应带 id 的请求', async () => {
    const env = makeEnv()
    const parse = await post(env, '{"jsonrpc":"2.0",')
    expect(parse.status).toBe(400)
    expect(((await parse.json()) as { error: { code: number } }).error.code).toBe(-32700)
    expect(((await (await post(env, [])).json()) as { error: { code: number } }).error.code).toBe(-32600)
    const tooMany = await post(env, Array.from({ length: 11 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'ping' })))
    expect(tooMany.status).toBe(400)
    expect(((await tooMany.json()) as { error: { code: number } }).error.code).toBe(-32600)
    expect(((await (await post(env, { jsonrpc: '1.0', id: 1, method: 'ping' })).json()) as { error: { code: number } }).error.code).toBe(-32600)
    expect(((await (await post(env, { jsonrpc: '2.0', id: 1, method: 'resources/list' })).json()) as { error: { code: number } }).error.code).toBe(-32601)
    const unknownTool = (await (await post(env, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'rm_rf' } })).json()) as { error: unknown }
    expect(unknownTool.error).toEqual({ code: -32602, message: 'Unknown tool: rm_rf' })

    const batch = (await (
      await post(env, [
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { text: 'b' } } },
      ])
    ).json()) as { id: number; result: Record<string, any> }[]
    expect(batch.map((r) => r.id)).toEqual([1, 2])
    expect(batch[1]!.result.structuredContent.echo).toBe('b')

    expect((await post(env, [{ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }])).status).toBe(202)
    const clientResult = await post(env, { jsonrpc: '2.0', id: 'srv-1', result: {} })
    expect(clientResult.status).toBe(202)
    expect(await clientResult.text()).toBe('')
    expect((await post(env, [{ jsonrpc: '2.0', id: 5, error: { code: -32000, message: 'x' } }])).status).toBe(202)
    const both = (await (await post(env, { jsonrpc: '2.0', id: 6, result: {}, error: { code: 1, message: 'x' } })).json()) as { error: { code: number } }
    expect(both.error.code).toBe(-32600)
    const mixed = (await (await post(env, [{ jsonrpc: '2.0', id: 7, result: {} }, { jsonrpc: '2.0', id: 8, method: 'ping' }])).json()) as { id: number }[]
    expect(mixed.map((r) => r.id)).toEqual([8])
  })

  it('不支持的 MCP-Protocol-Version 400；Content-Type 非 JSON 415；Accept 不兼容 406；仅接受 SSE 时以 SSE 单事件返回', async () => {
    const env = makeEnv()
    const version = await post(env, { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'mcp-protocol-version': '2099-01-01' })
    expect(version.status).toBe(400)
    expect(((await version.json()) as { error: string }).error).toBe('unsupported_protocol_version')
    for (const v of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
      expect((await post(env, { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'mcp-protocol-version': v })).status, v).toBe(200)
    }
    expect((await post(env, { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'content-type': 'text/plain' })).status).toBe(415)
    expect((await post(env, { jsonrpc: '2.0', id: 1, method: 'ping' }, { accept: 'text/html' })).status).toBe(406)
    expect((await post(env, { jsonrpc: '2.0', id: 1, method: 'ping' }, { accept: '*/*' })).status).toBe(200)
    const sse = await post(env, { jsonrpc: '2.0', id: 9, method: 'ping' }, { accept: 'text/event-stream' })
    expect(sse.headers.get('content-type')).toMatch(/^text\/event-stream/)
    expect(await sse.text()).toBe('event: message\ndata: {"jsonrpc":"2.0","id":9,"result":{}}\n\n')
  })

  it('请求体上限：> 64 KB 的普通请求 413；声明 maxBodyBytes 的工具放宽到 192 KB，> 192 KB 413', async () => {
    const env = makeEnv()
    const padding = 'x'.repeat(70_000)
    expect((await post(env, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { text: padding } } })).status).toBe(413)
    expect((await post(env, { jsonrpc: '2.0', id: 1, method: 'ping', params: { padding } })).status).toBe(413)
    // upload_svg 体积在 64–192 KB 之间：放行到工具层（未带 Key → 结构化 401），而不是 413
    const upload = await post(env, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'upload_svg', arguments: { svg: `<svg>${padding}</svg>` } } })
    expect(upload.status).toBe(200)
    expect(((await upload.json()) as { result: { structuredContent: { error: string } } }).result.structuredContent.error).toBe('api_key_required')
    expect((await post(env, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'upload_svg', arguments: { svg: 'x'.repeat(200_000) } } })).status).toBe(413)
    // x-maxBytes 超限：MCP 仍是 -32602，REST 映射成 413
    const key = await createKey(env, 'upload@example.com')
    const overSchema = (await (
      await post(env, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'upload_svg', arguments: { svg: 'x'.repeat(140_000) } } }, { authorization: `Bearer ${key}` })
    ).json()) as { error: { code: number } }
    expect(overSchema.error.code).toBe(-32602)
    const rest = await app.request(
      `${ORIGIN}/api/v1/upload`,
      { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ svg: 'x'.repeat(140_000) }) },
      env,
    )
    expect(rest.status).toBe(413)
    const restOk = await app.request(
      `${ORIGIN}/api/v1/upload`,
      { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ svg: `<svg>${padding}</svg>` }) },
      env,
    )
    expect(restOk.status).toBe(200)
  })
})

describe('流式请求体上限：不信任 Content-Length，按实际读到的字节截断', () => {
  function chunkedBody(totalBytes: number, chunkBytes = 16 * 1024) {
    const encoder = new TextEncoder()
    const head = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"upload_svg","arguments":{"svg":"'
    const tail = '"}}}'
    const fillerBytes = Math.max(0, totalBytes - head.length - tail.length)
    const chunks: Uint8Array[] = [encoder.encode(head)]
    for (let left = fillerBytes; left > 0; left -= chunkBytes) chunks.push(encoder.encode('x'.repeat(Math.min(chunkBytes, left))))
    chunks.push(encoder.encode(tail))
    const state = { pulled: 0, cancelled: false, total: chunks.length }
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks[state.pulled]
        if (!next) return controller.close()
        state.pulled += 1
        controller.enqueue(next)
      },
      cancel() {
        state.cancelled = true
      },
    })
    return { stream, state }
  }

  function postStream(env: Env, body: ReadableStream<Uint8Array>, headers: Record<string, string> = {}, path = '/mcp') {
    return app.request(`${ORIGIN}${path}`, { method: 'POST', headers: { ...JSON_HEADERS, ...headers }, body, duplex: 'half' } as RequestInit, env)
  }

  function slicedStream(bytes: Uint8Array, size: number) {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.byteLength; i += size) controller.enqueue(bytes.slice(i, i + size))
        controller.close()
      },
    })
  }

  it('省略 Content-Length 的 chunked 流：> 192 KB 读到上限即中止并 413；64–192 KB 的普通请求同样 413', async () => {
    const env = makeEnv()
    const huge = chunkedBody(1024 * 1024)
    const res = await postStream(env, huge.stream)
    expect(res.status).toBe(413)
    expect(((await res.json()) as { error: string }).error).toBe('request_too_large')
    expect(huge.state.pulled).toBeLessThan(huge.state.total)
    expect(huge.state.pulled).toBeLessThanOrEqual(Math.ceil((192 * 1024) / (16 * 1024)) + 2)
    expect(huge.state.cancelled).toBe(true)

    const midPing = new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { padding: 'x'.repeat(100_000) } }))
    const ping = await postStream(env, slicedStream(midPing, 8192))
    expect(ping.status).toBe(413)
  })

  it('伪造 Content-Length: 10 但实际流 > 192 KB：仍按实际字节中止并 413（/mcp 与 REST）', async () => {
    const env = makeEnv()
    const forged = chunkedBody(512 * 1024)
    const res = await postStream(env, forged.stream, { 'content-length': '10' })
    expect(res.status).toBe(413)
    expect(forged.state.pulled).toBeLessThan(forged.state.total)
    expect(forged.state.cancelled).toBe(true)

    const bigPing = new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { padding: 'x'.repeat(80_000) } }))
    expect((await postStream(env, slicedStream(bigPing, 4096), { 'content-length': '10' })).status).toBe(413)

    // REST 通用入口共用同一个按实际字节计数的读取器（先鉴权：带有效 Key 才会读请求体）
    const key = await createKey(env, 'stream@example.com')
    const rest = chunkedBody(512 * 1024)
    const restRes = await postStream(env, rest.stream, { 'content-length': '10', authorization: `Bearer ${key}` }, '/api/v1/tools/upload_svg')
    expect(restRes.status).toBe(413)
    expect(((await restRes.json()) as { error: string }).error).toBe('request_too_large')
    expect(rest.state.pulled).toBeLessThan(rest.state.total)
  })

  it('声明的 Content-Length 超限时直接 413，不读请求体', async () => {
    const env = makeEnv()
    const declared = chunkedBody(64 * 1024)
    const res = await postStream(env, declared.stream, { 'content-length': String(10 * 1024 * 1024) })
    expect(res.status).toBe(413)
    expect(declared.state.pulled).toBeLessThanOrEqual(1)
  })
})

describe('跨源与 DNS Rebinding 防护', () => {
  it('非白名单 Host 403 invalid_host；回环与 SITE_URL 主机放行；显式 Host 头同样校验', async () => {
    const env = makeEnv()
    const evil = await post(env, { jsonrpc: '2.0', id: 1, method: 'ping' }, {}, 'http://rebind.attacker.example/mcp')
    expect(evil.status).toBe(403)
    expect(((await evil.json()) as { error: string }).error).toBe('invalid_host')
    expect((await app.request('http://rebind.attacker.example/api/v1/account/status', {}, env)).status).toBe(403)
    expect((await post(env, { jsonrpc: '2.0', id: 1, method: 'ping' }, {}, 'http://localhost:3000/mcp')).status).toBe(200)

    const domain = site.domain
    const prod = makeEnv({ APP_ENV: 'production', SITE_URL: `https://${domain}` })
    expect((await post(prod, { jsonrpc: '2.0', id: 1, method: 'ping' }, {}, `https://${domain}/mcp`)).status).toBe(200)
    expect((await post(prod, { jsonrpc: '2.0', id: 1, method: 'ping' }, {}, `https://www.${domain}/mcp`)).status).toBe(200)
    expect((await post(prod, { jsonrpc: '2.0', id: 1, method: 'ping' }, {}, 'http://127.0.0.1:8787/mcp')).status).toBe(403)
    const spoofed = await post(prod, { jsonrpc: '2.0', id: 1, method: 'ping' }, { host: 'rebind.attacker.example' }, `https://${domain}/mcp`)
    expect(spoofed.status).toBe(403)
    expect(((await spoofed.json()) as { error: string }).error).toBe('invalid_host')
    expect((await post(prod, { jsonrpc: '2.0', id: 1, method: 'ping' }, { host: `${domain}:443` }, `https://${domain}/mcp`)).status).toBe(200)
    expect((await post(env, { jsonrpc: '2.0', id: 1, method: 'ping' }, { host: '127.0.0.1:3000' })).status).toBe(200)
    expect((await post(env, { jsonrpc: '2.0', id: 1, method: 'ping' }, { host: 'evil.example:3000' })).status).toBe(403)
  })

  it('跨站 Origin、沙箱 iframe 的 Origin: null、Sec-Fetch-Site: cross-site / same-site 一律 403；同源与无 Origin 的 CLI 放行', async () => {
    const env = makeEnv()
    for (const headers of <Record<string, string>[]>[
      { origin: 'https://evil.example' },
      { origin: 'null' },
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' },
    ]) {
      const res = await post(env, { jsonrpc: '2.0', id: 1, method: 'ping' }, headers)
      expect(res.status, JSON.stringify(headers)).toBe(403)
      expect(((await res.json()) as { error: string }).error).toBe('bad_origin')
      expect((await app.request(`${ORIGIN}/api/v1/echo/hi`, { headers }, env)).status, JSON.stringify(headers)).toBe(403)
    }
    expect((await post(env, { jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: ORIGIN, 'sec-fetch-site': 'same-origin' })).status).toBe(200)
    expect((await post(env, { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'sec-fetch-site': 'none' })).status).toBe(200)
    expect((await post(env, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(200)
  })
})

describe('参数校验器', () => {
  it('required、additionalProperties、enum、长度（码点）、pattern、数值范围；x-maxBytes 标记 tooLarge', () => {
    const schema = {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 3, maxLength: 5, pattern: '^[a-z🦊]+$' },
        n: { type: 'integer', minimum: 1, maximum: 3 },
        kind: { type: 'string', enum: ['a', 'b'] },
        blob: { type: 'string', 'x-maxBytes': 8 },
      },
      required: ['name'],
      additionalProperties: false,
    } as const
    expect(validateArguments(schema, { name: 'abc' })).toMatchObject({ ok: true })
    expect(validateArguments(schema, { name: '🦊🦊🦊🦊🦊' })).toMatchObject({ ok: true })
    expect(validateArguments(schema, { name: '🦊🦊🦊🦊🦊🦊' }).ok).toBe(false)
    expect(validateArguments(schema, {}).ok).toBe(false)
    expect(validateArguments(schema, { name: 'abc', extra: 1 }).ok).toBe(false)
    expect(validateArguments(schema, { name: 'ABC' }).ok).toBe(false)
    expect(validateArguments(schema, { name: 'abc', n: 1.5 }).ok).toBe(false)
    expect(validateArguments(schema, { name: 'abc', n: 4 }).ok).toBe(false)
    expect(validateArguments(schema, { name: 'abc', kind: 'c' }).ok).toBe(false)
    expect(validateArguments(schema, [])).toMatchObject({ ok: false })
    expect(validateArguments(schema, { name: 'abc', blob: '🦊🦊🦊' })).toMatchObject({ ok: false, tooLarge: true })
    expect(validateArguments(schema, { name: 'abc', blob: '🦊🦊' })).toMatchObject({ ok: true })
  })
})
