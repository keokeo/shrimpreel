// 可选的开发者 API 底座组装（模板共用层）：把内置工具与站点在 src/site/mcp-registry.ts 注册的工具合成一张表，
// 生成 /mcp（MCP Streamable HTTP）与 /api/v1/*（REST）两个 Hono 子应用，以及 app.ts 用的开关门控中间件。
// 开关在 src/config/site.ts：site.mcp.enabled 控制 /mcp，site.apiKeys.enabled 控制 Key 管理接口、Bearer 鉴权与 /api/v1/*。
// 两者默认都是 false：门控直接走 app 的 notFound，与没有这些路由时的响应一致。
import type { MiddlewareHandler } from 'hono'
import { site } from '#/config/site'
import { mcpServerSlug } from '#/lib/developer-api'
import { siteMcpRegistry } from '#/site/mcp-registry'
import { apiKeyConfig, apiKeysEnabled } from './api-keys'
import { SHARED_REST_ROUTES, SHARED_TOOLS } from './mcp/account-tools'
import { createRestV1App } from './mcp/rest'
import { mcpAndApiV1SecurityMiddleware } from './mcp/security'
import { createMcpHttpApp } from './mcp/transport'
import type { McpToolDefinition, McpToolRegistry } from './mcp/types'
import type { AppContext } from './types'
import { ApiError } from './util'

export interface McpConfig {
  readonly enabled: boolean
  // 接入文档地址（站内路径或完整 URL）；GET /mcp 的 405 提示和设置页链接会用到，null 不显示
  readonly docsUrl: string | null
}

export function mcpConfig(): McpConfig {
  const configured = (site as { mcp?: Partial<McpConfig> }).mcp
  return { enabled: false, docsUrl: null, ...configured }
}

export function mcpEnabled() {
  return mcpConfig().enabled === true
}

export const DEFAULT_MCP_INSTRUCTIONS = [
  `Remote MCP server for ${site.brandName} (https://${site.domain}).`,
  'Tools marked as requiring an API key need the header Authorization: Bearer <key>; create keys in the account settings page.',
  'Each key has a daily credit limit per UTC day. Never put API keys in URL query parameters.',
].join(' ')

// 工具名唯一：站点不能覆盖内置工具，重名在启动时直接报错
export function mergeTools(shared: readonly McpToolDefinition[], registry: McpToolRegistry): McpToolDefinition[] {
  const tools = [...shared, ...registry.tools]
  const seen = new Set<string>()
  for (const tool of tools) {
    if (seen.has(tool.name)) throw new Error(`Duplicate MCP tool name: ${tool.name}`)
    seen.add(tool.name)
  }
  return tools
}

function absoluteDocsUrl(docsUrl: string | null) {
  if (!docsUrl) return undefined
  return docsUrl.startsWith('/') ? `https://${site.domain}${docsUrl}` : docsUrl
}

export function buildDeveloperApi(registry: McpToolRegistry = siteMcpRegistry) {
  const tools = mergeTools(SHARED_TOOLS, registry)
  const mcpApp = createMcpHttpApp({
    serverInfo: { name: `${mcpServerSlug()}-mcp`, title: site.brandName, version: '1.0.0' },
    instructions: registry.instructions ?? DEFAULT_MCP_INSTRUCTIONS,
    tools,
    docsUrl: absoluteDocsUrl(mcpConfig().docsUrl),
  })
  const restApp = createRestV1App(tools, [...SHARED_REST_ROUTES, ...(registry.restRoutes ?? [])])
  return { tools, mcpApp, restApp }
}

export const developerApi = buildDeveloperApi()

const security = mcpAndApiV1SecurityMiddleware({ secretMarkers: [apiKeyConfig().prefix] })

// /api/v1、/api/v1/*：关闭时与 app.ts 末尾的 /api/* 兜底一样 404 not_found；开启后跑统一安全中间件
// （query Key、Host、Origin / Sec-Fetch-Site、私有响应头）
export const restV1Gate: MiddlewareHandler<AppContext> = async (c, next) => {
  if (!apiKeysEnabled()) throw new ApiError(404, 'not_found')
  return security(c, next)
}

// /mcp：关闭时走 app 的 notFound（与其它未知页面路径一致；线上 src/server.ts 关闭时根本不把 /mcp 交给 Hono）；
// 开启后不识别会话 Cookie，只认 Bearer
export const mcpGate: MiddlewareHandler<AppContext> = async (c, next) => {
  if (!mcpEnabled()) return c.notFound()
  c.set('user', null)
  return security(c, next)
}

// app.ts 的 /api/* CSRF 中间件用：/api/v1/* 开启时既不套浏览器同源规则，也不加载会话 Cookie
export function isApiV1Path(path: string) {
  return apiKeysEnabled() && (path === '/api/v1' || path.startsWith('/api/v1/'))
}
