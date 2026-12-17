// 标准 MCP 无状态 Streamable HTTP 处理器（模板共用层，0 站点耦合；工具、serverInfo、instructions 由 src/server/developer-api.ts 注入）：
// - POST：Content-Type 必须是 application/json（415）；Accept 不兼容 406；MCP-Protocol-Version 头不在支持列表 400；
//   请求体 64 KB（声明了更大 maxBodyBytes 的工具调用最多放宽到该值）；纯 Notification 202；Batch <= 10 条
// - GET 405（无状态端点不维持推送流）、DELETE 204（幂等空操作）、OPTIONS 204；不签发 Mcp-Session-Id，不回射跨站 CORS
// - 带了 Authorization 头就必须是有效 Key（HTTP 401 / 403），匿名只能调免 Key 工具；D1 等底层故障 HTTP 503（Fail-Closed）
// executeTool 同时被 REST 适配层复用：参数校验、scope 校验、错误归一与 MCP 完全一致
import { Hono, type Context } from 'hono'
import { authenticateAndLimit, hasScope } from '../api-keys'
import type { AppContext } from '../types'
import { ApiError } from '../util'
import { isServiceUnavailable, logFailClosed, privateJson, readBodyLimited, serviceUnavailable, SERVICE_UNAVAILABLE_MESSAGE } from './security'
import {
  JSON_RPC,
  type ApiKeyPrincipal,
  type JsonRpcId,
  type JsonRpcResponse,
  type McpServerInfo,
  type McpToolDefinition,
  type ToolCallContext,
  type ToolResultEnvelope,
} from './types'
import { publicSchema, validateArguments } from './validate'

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]
export const DEFAULT_MAX_BODY_BYTES = 65_536
export const MAX_BATCH_SIZE = 10
const ALLOW_METHODS = 'POST, DELETE, OPTIONS'

export type ToolExecution =
  | { readonly kind: 'invalid'; readonly message: string; readonly tooLarge: boolean }
  | { readonly kind: 'result'; readonly envelope: ToolResultEnvelope }

export const API_KEY_REQUIRED_MESSAGE = 'This tool requires an API key. Send it in the Authorization: Bearer <key> header.'

export function apiKeyRequiredEnvelope(): ToolResultEnvelope {
  return { status: 401, isError: true, payload: { error: 'api_key_required', message: API_KEY_REQUIRED_MESSAGE } }
}

export function errorEnvelope(error: ApiError): ToolResultEnvelope {
  const payload: Record<string, unknown> = { error: error.code }
  // 5xx 的 message 可能含内部细节，不外传
  if (error.status < 500 && error.message && error.message !== error.code) payload.message = error.message
  if (error.code === 'maintenance') payload.message = 'Service is under maintenance. Please retry later.'
  return { status: error.status, isError: true, payload, headers: error.status === 429 ? { 'Retry-After': '60' } : undefined }
}

// 参数校验 → 鉴权要求（auth: required 的匿名调用返回结构化 401）→ scope 校验 → handler；业务 ApiError 转成结构化错误结果，底层异常一律抛 503（调用方转 HTTP 503）
export async function executeTool(tool: McpToolDefinition, rawArgs: unknown, ctx: ToolCallContext): Promise<ToolExecution> {
  const validated = validateArguments(tool.inputSchema, rawArgs)
  if (!validated.ok) return { kind: 'invalid', message: validated.message, tooLarge: validated.tooLarge === true }
  if (tool.auth === 'required' && !ctx.principal) return { kind: 'result', envelope: apiKeyRequiredEnvelope() }
  if (ctx.principal && tool.scope && !hasScope(ctx.principal, tool.scope)) {
    return {
      kind: 'result',
      envelope: { status: 403, isError: true, payload: { error: 'insufficient_scope', required_scope: tool.scope } },
    }
  }
  try {
    return { kind: 'result', envelope: await tool.handler(validated.value, ctx) }
  } catch (error) {
    if (isServiceUnavailable(error)) {
      if (!(error instanceof ApiError)) logFailClosed(`tool:${tool.name}`, error)
      throw serviceUnavailable()
    }
    return { kind: 'result', envelope: errorEnvelope(error as ApiError) }
  }
}

export function requestIp(request: Request) {
  return request.headers.get('cf-connecting-ip') ?? 'local'
}

export function contextWaitUntil(c: Context<AppContext>) {
  return (promise: Promise<unknown>) => {
    const safe = promise.catch((error: unknown) => console.error('[api-async]', error instanceof Error ? error.message : String(error)))
    try {
      c.executionCtx.waitUntil(safe)
    } catch {
      // 单测直接 app.request() 时没有 executionCtx：让 Promise 自行完成
    }
  }
}

// 鉴权与每请求限流失败时的 HTTP 响应（REST 与 MCP 共用）
export function httpErrorResponse(error: unknown) {
  if (isServiceUnavailable(error)) {
    if (!(error instanceof ApiError)) logFailClosed('http', error)
    return privateJson({ error: 'service_unavailable', message: SERVICE_UNAVAILABLE_MESSAGE }, 503)
  }
  const apiError = error as ApiError
  const envelope = errorEnvelope(apiError)
  const headers: Record<string, string> = { ...envelope.headers }
  if (apiError.status === 401) headers['WWW-Authenticate'] = 'Bearer realm="api", error="invalid_token"'
  return privateJson(envelope.payload, apiError.status, headers)
}

export function callToolResult(envelope: ToolResultEnvelope) {
  return {
    content: [{ type: 'text', text: JSON.stringify(envelope.payload, null, 2) }],
    structuredContent: envelope.payload,
    isError: envelope.isError,
  }
}

export interface McpHttpAppOptions {
  readonly serverInfo: McpServerInfo
  readonly instructions: string
  readonly tools: readonly McpToolDefinition[]
  readonly docsUrl?: string
  readonly defaultMaxBodyBytes?: number
}

type ParsedMessage = {
  readonly id?: JsonRpcId
  readonly hasId: boolean
  readonly method?: unknown
  readonly params?: unknown
  readonly jsonrpc?: unknown
  // 客户端回给服务端的 JSON-RPC Response（有 id、恰好一个 result / error、没有 method）
  readonly isResponse?: boolean
}

function rpcError(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

function acceptsJson(accept: string | null) {
  if (accept === null || !accept.trim()) return { ok: true, sse: false }
  const types = accept
    .toLowerCase()
    .split(',')
    .map((part) => part.split(';')[0]!.trim())
  const json = types.includes('application/json') || types.includes('application/*')
  const any = types.includes('*/*')
  const sse = types.includes('text/event-stream')
  if (!json && !any && !sse) return { ok: false, sse: false }
  return { ok: true, sse: sse && !json && !any }
}

function isValidId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
}

export function createMcpHttpApp(options: McpHttpAppOptions) {
  const defaultMax = options.defaultMaxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const toolsByName = new Map(options.tools.map((tool) => [tool.name, tool]))
  const maxBody = Math.max(defaultMax, ...options.tools.map((tool) => tool.maxBodyBytes ?? defaultMax))
  const toolList = options.tools.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: publicSchema(tool.inputSchema),
    annotations: tool.annotations,
  }))
  const app = new Hono<AppContext>()

  app.get('/', () =>
    privateJson(
      {
        error: 'method_not_allowed',
        message: `Stateless MCP Streamable HTTP endpoint. Send JSON-RPC 2.0 requests via POST /mcp.${options.docsUrl ? ` Docs: ${options.docsUrl}` : ''}`,
      },
      405,
      { Allow: ALLOW_METHODS },
    ),
  )
  app.delete('/', () => new Response(null, { status: 204 }))
  app.options('/', () => new Response(null, { status: 204, headers: { Allow: ALLOW_METHODS } }))

  app.post('/', async (c) => {
    const request = c.req.raw
    if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
      return privateJson({ error: 'unsupported_media_type', message: 'Content-Type must be application/json.' }, 415)
    }
    const accept = acceptsJson(request.headers.get('accept'))
    if (!accept.ok) return privateJson({ error: 'not_acceptable', message: 'Accept must allow application/json or text/event-stream.' }, 406)
    const versionHeader = request.headers.get('mcp-protocol-version')
    if (versionHeader !== null && !(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(versionHeader.trim())) {
      return privateJson({ error: 'unsupported_protocol_version', supported: SUPPORTED_PROTOCOL_VERSIONS }, 400)
    }

    const ip = requestIp(request)
    const waitUntil = contextWaitUntil(c)
    let principal: ApiKeyPrincipal | null
    try {
      principal = await authenticateAndLimit({ env: c.env, request, ip, waitUntil })
    } catch (error) {
      return httpErrorResponse(error)
    }

    let text: string
    try {
      text = await readBodyLimited(request, maxBody)
    } catch (error) {
      if (error instanceof ApiError && error.status === 413) return privateJson({ error: 'request_too_large' }, 413)
      return httpErrorResponse(error)
    }
    const bodyBytes = new TextEncoder().encode(text).byteLength

    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return privateJson(rpcError(null, JSON_RPC.PARSE_ERROR, 'Parse error'), 400)
    }

    const isBatch = Array.isArray(parsed)
    const rawMessages: unknown[] = isBatch ? (parsed as unknown[]) : [parsed]
    if (isBatch && rawMessages.length === 0) return privateJson(rpcError(null, JSON_RPC.INVALID_REQUEST, 'Invalid Request: empty batch'), 400)
    if (rawMessages.length > MAX_BATCH_SIZE) {
      return privateJson(rpcError(null, JSON_RPC.INVALID_REQUEST, `Batch size exceeds limit of ${MAX_BATCH_SIZE}`), 400)
    }
    const messages: ParsedMessage[] = rawMessages.map((raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { hasId: true, id: null }
      const record = raw as Record<string, unknown>
      const isResponse =
        record.jsonrpc === '2.0' && !Object.hasOwn(record, 'method') && Object.hasOwn(record, 'id') && Object.hasOwn(record, 'result') !== Object.hasOwn(record, 'error')
      return { hasId: Object.hasOwn(record, 'id'), id: record.id as JsonRpcId, method: record.method, params: record.params, jsonrpc: record.jsonrpc, isResponse }
    })

    // 超过默认 64 KB 的请求体只允许由声明了更大上限的工具调用（如 optimize_svg 的 192 KB）承载
    if (bodyBytes > defaultMax) {
      const allowed = messages.every((m) => {
        if (m.method !== 'tools/call' || !m.params || typeof m.params !== 'object') return false
        const tool = toolsByName.get(String((m.params as { name?: unknown }).name))
        return Boolean(tool && bodyBytes <= (tool.maxBodyBytes ?? defaultMax))
      })
      if (!allowed) return privateJson({ error: 'request_too_large' }, 413)
    }

    const ctx: ToolCallContext = { env: c.env, request, ip, principal, waitUntil, signal: request.signal }
    const responses: JsonRpcResponse[] = []
    try {
      for (const message of messages) {
        const response = await dispatch(message, ctx)
        if (response) responses.push(response)
      }
    } catch (error) {
      return httpErrorResponse(error)
    }

    if (responses.length === 0) return new Response(null, { status: 202, headers: { 'Cache-Control': 'no-store' } })
    const body = isBatch ? responses : responses[0]!
    if (accept.sse) {
      return new Response(`event: message\ndata: ${JSON.stringify(body)}\n\n`, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' },
      })
    }
    return privateJson(body, 200)
  })

  async function dispatch(message: ParsedMessage, ctx: ToolCallContext): Promise<JsonRpcResponse | null> {
    // MCP Streamable HTTP：客户端发来的 JSON-RPC Response 与 notification 一样无需回应；全是这两类时整体返回 202
    if (message.isResponse) return null
    const notification = !message.hasId
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || (!notification && !isValidId(message.id))) {
      return notification ? null : rpcError(isValidId(message.id) ? message.id! : null, JSON_RPC.INVALID_REQUEST, 'Invalid Request')
    }
    if (notification) return null
    const id = message.id!
    const params = message.params && typeof message.params === 'object' ? (message.params as Record<string, unknown>) : {}
    switch (message.method) {
      case 'initialize': {
        const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
        const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested) ? requested : LATEST_PROTOCOL_VERSION
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: options.serverInfo,
            instructions: options.instructions,
          },
        }
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} }
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: toolList } }
      case 'tools/call': {
        const name = typeof params.name === 'string' ? params.name : ''
        const tool = toolsByName.get(name)
        if (!tool) return rpcError(id, JSON_RPC.INVALID_PARAMS, `Unknown tool: ${name.slice(0, 64)}`)
        const execution = await executeTool(tool, params.arguments, ctx)
        if (execution.kind === 'invalid') return rpcError(id, JSON_RPC.INVALID_PARAMS, `Invalid arguments: ${execution.message}`)
        return { jsonrpc: '2.0', id, result: callToolResult(execution.envelope) }
      }
      default:
        return rpcError(id, JSON_RPC.METHOD_NOT_FOUND, `Method not found: ${message.method.slice(0, 64)}`)
    }
  }

  return app
}

