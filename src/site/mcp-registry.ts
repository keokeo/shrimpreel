// 站点层：本站注册给 Remote MCP（/mcp）与 REST（/api/v1/*）的工具表。模板默认为空，只有内置的 get_account_status。
// 开关在 src/config/site.ts 的 site.mcp.enabled / site.apiKeys.enabled（默认都关）；这里只声明工具，组装在 src/server/developer-api.ts。
//
// 加一个工具：
//   import type { McpToolRegistry } from '#/server/mcp/types'
//   export const siteMcpRegistry: McpToolRegistry = {
//     tools: [{
//       name: 'list_styles', title: 'List styles', description: '…',
//       inputSchema: { type: 'object', properties: {}, additionalProperties: false },
//       annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
//       auth: 'optional',                 // 'required' 时匿名调用自动 401 api_key_required
//       scope: 'styles:read',            // 记得把新 scope 加进 site.apiKeys.defaultScopes
//       handler: async (args, ctx) => ({ status: 200, isError: false, payload: { … } }),
//     }],
//     restRoutes: [{ method: 'GET', path: '/styles', tool: 'list_styles' }],
//   }
//
// 扣积分的工具：把 apiKeyDailyChargeStatements（src/server/api-keys.ts）和 ledgerStatements（src/server/credits.ts）
// 与业务写入放进同一个 db.batch，幂等键用 generation:<id>；生成记录写入 api_key_id，失败退款走 generationRefundStatements，
// 它会按任务创建当天回退这把 Key 的每日额度。工具名不能和内置工具重名。
import type { McpToolRegistry } from '#/server/mcp/types'

export const siteMcpRegistry: McpToolRegistry = {
  tools: [],
  restRoutes: [],
}
