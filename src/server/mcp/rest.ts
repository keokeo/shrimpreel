// /api/v1/* REST 薄适配层（模板共用层，0 站点耦合）：把路径 / 查询 / JSON 请求体映射成工具参数，1:1 调用与 /mcp 相同的 handler，
// 经 transport.ts 的 executeTool 做同一套参数校验、鉴权要求、scope 校验与错误归一。响应 JSON 与 MCP structuredContent 同构。
// - 每个注册的工具都有通用入口 POST /api/v1/tools/:name（JSON 请求体即 arguments）
// - 站点可以在 McpToolRegistry.restRoutes 里额外声明语义化路径（如 GET /api/v1/account/status）
// 鉴权只认 Authorization: Bearer（app.ts 对 /api/v1/* 不加载会话 Cookie）；安全头与 Host / Origin / query Key 校验由
// security.ts 的中间件统一处理（挂在 app.ts）。
import { Hono, type Context } from 'hono'
import { authenticateAndLimit } from '../api-keys'
import type { AppContext } from '../types'
import { ApiError } from '../util'
import { privateJson, readBodyLimited } from './security'
import { contextWaitUntil, DEFAULT_MAX_BODY_BYTES, executeTool, httpErrorResponse, requestIp } from './transport'
import type { McpToolDefinition, RestRoute, ToolCallContext } from './types'

type ArgsReader = (c: Context<AppContext>) => Promise<Record<string, unknown>>

function queryArgs(names: readonly string[]): ArgsReader {
  return async (c) => {
    const args: Record<string, unknown> = {}
    for (const name of names) {
      const value = c.req.query(name)
      if (value !== undefined) args[name] = value
    }
    return args
  }
}

function jsonBody(maxBytes: number): ArgsReader {
  return async (c) => {
    if (!c.req.header('content-type')?.toLowerCase().startsWith('application/json')) throw new ApiError(415, 'unsupported_media_type')
    const text = await readBodyLimited(c.req.raw, maxBytes)
    let parsed: unknown
    try {
      parsed = text ? JSON.parse(text) : {}
    } catch {
      throw new ApiError(400, 'invalid_json')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ApiError(400, 'invalid_json')
    return parsed as Record<string, unknown>
  }
}

function withParams(names: Readonly<Record<string, string>>, rest: ArgsReader): ArgsReader {
  return async (c) => {
    const args = await rest(c)
    for (const [param, arg] of Object.entries(names)) args[arg] = c.req.param(param)
    return args
  }
}

function handle(tool: McpToolDefinition, readArgs: ArgsReader) {
  return async (c: Context<AppContext>) => {
    const request = c.req.raw
    const ip = requestIp(request)
    const waitUntil = contextWaitUntil(c)
    try {
      // 先鉴权再读请求体：无效 Key 不消耗读取预算
      const principal = await authenticateAndLimit({ env: c.env, request, ip, waitUntil })
      const args = await readArgs(c)
      const ctx: ToolCallContext = { env: c.env, request, ip, principal, waitUntil, signal: request.signal }
      const execution = await executeTool(tool, args, ctx)
      if (execution.kind === 'invalid') {
        if (execution.tooLarge) return privateJson({ error: 'request_too_large', message: execution.message }, 413)
        return privateJson({ error: 'invalid_arguments', message: execution.message }, 400)
      }
      const { envelope } = execution
      return privateJson(envelope.payload, envelope.status, envelope.headers)
    } catch (error) {
      if (error instanceof ApiError && error.status === 413) return privateJson({ error: 'request_too_large' }, 413)
      return httpErrorResponse(error)
    }
  }
}

export function createRestV1App(tools: readonly McpToolDefinition[], routes: readonly RestRoute[] = [], defaultMaxBodyBytes = DEFAULT_MAX_BODY_BYTES) {
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  const app = new Hono<AppContext>()
  for (const route of routes) {
    const tool = byName.get(route.tool)
    if (!tool) throw new Error(`REST route ${route.method} ${route.path} points to unknown tool ${route.tool}`)
    const reader =
      route.method === 'GET' ? queryArgs(route.query ?? []) : jsonBody(route.maxBodyBytes ?? tool.maxBodyBytes ?? defaultMaxBodyBytes)
    const handler = handle(tool, route.params ? withParams(route.params, reader) : reader)
    if (route.method === 'GET') app.get(route.path, handler)
    else app.post(route.path, handler)
  }
  // 通用入口：任何已注册工具都能以 JSON 请求体作为 arguments 调用
  app.post('/tools/:name', async (c) => {
    const tool = byName.get(c.req.param('name'))
    if (!tool) return privateJson({ error: 'unknown_tool' }, 404)
    return handle(tool, jsonBody(tool.maxBodyBytes ?? defaultMaxBodyBytes))(c)
  })
  app.all('*', () => privateJson({ error: 'not_found' }, 404))
  return app
}
