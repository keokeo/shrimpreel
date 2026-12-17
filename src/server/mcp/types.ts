// 通用 MCP / REST 工具类型（模板共用层，0 站点耦合、0 第三方依赖）：
// - JsonSchema：validate.ts 支持的确定性 JSON Schema 子集；x-minBytes / x-maxBytes 为 UTF-8 字节上限扩展关键字（tools/list 下发前剥离）
// - McpToolDefinition：站点注入的工具（名称、Schema、鉴权要求、处理函数），/mcp 与 /api/v1/* 共用同一个 handler
// - ToolResultEnvelope：handler 统一返回值；REST 用 status 作 HTTP 状态码，MCP 用 isError 包成 CallToolResult
// - McpToolRegistry：站点在 src/site/mcp-registry.ts 声明自己的工具表与 REST 路由，由 src/server/developer-api.ts 组装

export type JsonSchemaType = 'object' | 'string' | 'integer' | 'number' | 'boolean' | 'array'

export interface JsonSchema {
  readonly type?: JsonSchemaType
  readonly description?: string
  readonly properties?: Readonly<Record<string, JsonSchema>>
  readonly required?: readonly string[]
  readonly additionalProperties?: boolean
  readonly enum?: readonly (string | number | boolean)[]
  readonly minLength?: number
  readonly maxLength?: number
  readonly pattern?: string
  readonly minimum?: number
  readonly maximum?: number
  readonly default?: unknown
  readonly items?: JsonSchema
  readonly 'x-minBytes'?: number
  readonly 'x-maxBytes'?: number
}

export interface McpToolAnnotations {
  readonly title?: string
  readonly readOnlyHint: boolean
  readonly destructiveHint: false
  readonly idempotentHint: boolean
  readonly openWorldHint: boolean
}

// 通过 Bearer API Key 认证后的调用方（api-keys.ts 产出）；不含邮箱等 PII
export interface ApiKeyPrincipal {
  readonly keyId: string
  readonly userId: string
  readonly name: string
  readonly keyPrefix: string
  readonly scopes: readonly string[]
  readonly dailyCreditLimit: number
  readonly userRole: string
}

export interface ToolCallContext {
  readonly env: Env
  readonly request: Request
  readonly ip: string
  // 已认证调用方；未带 Authorization 头的匿名调用为 null（带了但无效会在进入 handler 之前 401）
  readonly principal: ApiKeyPrincipal | null
  readonly waitUntil: (promise: Promise<unknown>) => void
  // 客户端断开（REST）时为 aborted；MCP 同理
  readonly signal?: AbortSignal
}

export interface ToolResultEnvelope {
  readonly status: number
  readonly isError: boolean
  readonly payload: Record<string, unknown>
  readonly headers?: Readonly<Record<string, string>>
}

export interface McpToolDefinition {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly inputSchema: JsonSchema
  readonly annotations: McpToolAnnotations
  // optional：免 Key 可调（带了 Authorization 仍必须有效）；required：必须带有效 Key（匿名调用由 executeTool 统一返回结构化 401 api_key_required）
  readonly auth: 'optional' | 'required'
  // 需要的 scope（仅在已认证时校验）
  readonly scope?: string
  // 本工具允许的 /mcp 请求体上限（字节），缺省用传输层默认值
  readonly maxBodyBytes?: number
  readonly handler: (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<ToolResultEnvelope>
}

// REST 镜像路由（/api/v1 之下的相对路径）：把路径参数 / 查询参数 / JSON 请求体映射成工具参数，与 /mcp 调同一个 handler
export interface RestRoute {
  readonly method: 'GET' | 'POST'
  // Hono 路径写法，如 '/account/status'、'/items/:slug'
  readonly path: string
  readonly tool: string
  // GET：要读取的查询参数名（原样作为字符串传给工具）
  readonly query?: readonly string[]
  // 路径参数名 → 工具参数名
  readonly params?: Readonly<Record<string, string>>
  // POST：JSON 请求体上限（字节），缺省用工具的 maxBodyBytes 或 64 KB
  readonly maxBodyBytes?: number
}

// 站点注册的工具表：tools 同时出现在 /mcp tools/list 与 POST /api/v1/tools/:name；restRoutes 是可选的语义化 REST 路径
export interface McpToolRegistry {
  readonly tools: readonly McpToolDefinition[]
  readonly restRoutes?: readonly RestRoute[]
  // initialize 返回给客户端的说明；缺省用通用说明
  readonly instructions?: string
}

export interface McpServerInfo {
  readonly name: string
  readonly title: string
  readonly version: string
}

// JSON-RPC 2.0
export type JsonRpcId = string | number | null

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0'
  readonly id?: JsonRpcId
  readonly method: string
  readonly params?: unknown
}

export interface JsonRpcError {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}

export type JsonRpcResponse =
  | { readonly jsonrpc: '2.0'; readonly id: JsonRpcId; readonly result: unknown }
  | { readonly jsonrpc: '2.0'; readonly id: JsonRpcId; readonly error: JsonRpcError }

export const JSON_RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const
