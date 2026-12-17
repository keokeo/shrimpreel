// 模板内置的通用工具（模板共用层，0 站点耦合）：站点开启 MCP / API Key 后，不注册任何工具也能用它验证 Key 与额度。
// get_account_status：只读，需要 account:read；只返回积分余额与这把 Key 的当日额度，不返回邮箱等 PII。
import { apiKeyCreditsUsed, utcDay, utcResetAt } from '../api-keys'
import { failClosed } from './security'
import type { McpToolDefinition, RestRoute } from './types'

export const ACCOUNT_STATUS_TOOL: McpToolDefinition = {
  name: 'get_account_status',
  title: 'Get account status',
  description:
    "Return the credit balance of the account that owns this API key, plus this key's daily credit limit and usage for the current UTC day. Requires an API key with the account:read scope.",
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { title: 'Get account status', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  auth: 'required',
  scope: 'account:read',
  async handler(_args, ctx) {
    const principal = ctx.principal!
    const day = utcDay()
    const [credits, used] = await failClosed('account-status', () =>
      Promise.all([
        ctx.env.DB.prepare(`SELECT credits FROM users WHERE id = ?1 AND status = 'active'`).bind(principal.userId).first<number>('credits'),
        apiKeyCreditsUsed(ctx.env.DB, principal.keyId, day),
      ]),
    )
    const limit = principal.dailyCreditLimit
    return {
      status: 200,
      isError: false,
      payload: {
        credits: Number(credits ?? 0),
        apiKey: {
          name: principal.name,
          keyPrefix: principal.keyPrefix,
          scopes: [...principal.scopes],
          dailyCreditLimit: limit,
          dailyCreditsUsed: used,
          dailyCreditsRemaining: Math.max(0, limit - used),
          utcDay: day,
          resetsAt: utcResetAt(),
        },
      },
    }
  },
}

export const SHARED_TOOLS: readonly McpToolDefinition[] = [ACCOUNT_STATUS_TOOL]

export const SHARED_REST_ROUTES: readonly RestRoute[] = [{ method: 'GET', path: '/account/status', tool: 'get_account_status' }]
