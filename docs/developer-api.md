# 开发者 API Key 与 Remote MCP（可选底座）

模板自带一套默认关闭的开发者接口底座：用户在设置页创建 API Key，用 `Authorization: Bearer <key>` 调用 REST `/api/v1/*` 和 Remote MCP `/mcp`（无状态 Streamable HTTP，可直接接 Cursor、Claude Code、Claude Desktop 等客户端）。来源是一个已上线派生站的实现，已去掉站点品牌和业务代码，0 新增 npm 依赖。

## 开关

都在 `src/config/site.ts`，默认 `false`：

| 字段 | 作用 |
| --- | --- |
| `apiKeys.enabled` | Key 管理接口 `/api/account/api-keys`、设置页 API Key 面板、Bearer 鉴权、REST `/api/v1/*` |
| `apiKeys.prefix` | Key 明文前缀，形如 `<小写字母数字>_live_`，不超过 14 个字符（日志脱敏按这个形态打码） |
| `apiKeys.maxActivePerUser` | 每个账号的活跃 Key 上限（原子判断，并发创建也不会超） |
| `apiKeys.defaultDailyCreditLimit` / `maxDailyCreditLimit` | 每把 Key 每个 UTC 自然日可花的积分：默认值与用户可调的上限（不超过 10000） |
| `apiKeys.defaultScopes` | 新建 Key 的 scope；站点工具声明了 `scope` 时要加进来 |
| `mcp.enabled` | `/mcp` 端点 |
| `mcp.docsUrl` | 接入文档地址（站内路径或完整 URL），设置页和 `GET /mcp` 的提示会链接过去 |

关闭时的行为与没有这套代码时一致：

- `/mcp` 在 Worker 入口（`src/server.ts`）不交给 Hono，照常是 404 页面；
- `/api/v1/*`、`/api/account/api-keys` 与其它未知 `/api` 路径一样返回 `404 not_found`（无 Origin 的 POST 仍被 CSRF 拦成 403）；
- 任何 `Authorization` 头都按无效 Key 401，不查库；
- 设置页不渲染 API Key 面板，导出数据里没有 `apiKeys` 一节（库里有历史 Key 时仍导出）。

只开 `mcp.enabled`、不开 `apiKeys.enabled` 时，`/mcp` 只能调免 Key 工具。迁移 `0024_api_keys.sql` 无论开关都会应用（只建表、加一个可空列）。

## 注册工具

站点在 `src/site/mcp-registry.ts`（站点层，模板里是空表）声明工具，`src/server/developer-api.ts` 把它与内置工具合并：

- 每个工具同时出现在 `/mcp` 的 `tools/list` 和 REST 通用入口 `POST /api/v1/tools/<name>`（JSON 请求体即 arguments）；
- `restRoutes` 可以再声明语义化路径，如 `{ method: 'GET', path: '/styles/:id', tool: 'get_style', params: { id: 'style_id' } }`；
- 内置 `get_account_status`（`GET /api/v1/account/status`，需要 `account:read`）返回积分余额与这把 Key 的当日额度，不返回邮箱；
- 工具名不能重名（启动时报错）；`auth: 'required'` 的工具匿名调用统一返回 401 `api_key_required`，scope 不足返回 403 `insufficient_scope`；
- 参数按 `inputSchema` 校验（`src/server/mcp/validate.ts` 支持的 JSON Schema 子集），校验不过 MCP 返回 `-32602`、REST 返回 400（`x-maxBytes` 超限为 413）；
- handler 抛出 `ApiError` 时转成结构化错误结果；其它异常（D1、R2 故障）一律 HTTP 503，日志里的 Bearer 与 Key 打码。

## 扣积分的工具

扣费、Key 日额度和业务写入放进同一个 `db.batch`：

```ts
await db.batch([
  insertGenerationStatement, // generations.api_key_id 写入 principal.keyId
  ...apiKeyDailyChargeStatements(db, { keyId, userId, utcDay: utcDay(now), credits, now }),
  ...ledgerStatements(db, { userId, delta: -credits, reason: 'generation', refId: id, idempotencyKey: `generation:${id}` }),
])
```

- `apiKeyDailyChargeStatements` 用两道 `credit_guard`：`changes() = 1`（Key 在鉴权后被吊销、账号被封时记账 0 行，整批回滚）和“记账后仍在日额度内”；
- 失败退款照常用 `generationRefundStatements`，它会按任务创建当天（UTC）回退这把 Key 的日额度，跨零点失败不会占用新一天的额度；
- 不要绕过这些函数直接改 `users.credits`、`credit_grants` 或 `api_key_daily_usage`。

## 安全模型

- Key 明文 = 前缀 + 32 字节随机数的 base64url，只在创建成功的响应里出现一次；库里只存 SHA-256 与 18 字符展示前缀，比对用常量时间；
- Cookie 与 Bearer 隔离：`/api/v1/*` 和 `/mcp` 不加载会话 Cookie、不套浏览器 CSRF 规则；会话、后台、下单接口不认 Bearer；
- `/mcp` 与 `/api/v1/*` 统一中间件（`src/server/mcp/security.ts`）：查询串里出现 Key 类参数名或 Key 前缀（含百分号编码）400；`Host` 不在白名单（`SITE_URL` 主机、正式环境加 `www.`，本地回环）403；带 `Origin`（含 `null`）或 `Sec-Fetch-Site` 时必须同源；响应 `no-store`、`noindex`，不发 CORS 头；
- 请求体按实际读到的字节限流（默认 64 KB，工具声明 `maxBodyBytes` 可放宽），chunked 或伪造 `Content-Length` 都会 413；
- 限流：有效 Key 按 Key 计、匿名按 IP 计（`PUBLIC_LIMITER`），无效 Key 按 IP 计失败（`AUTH_LIMITER`）；创建 Key 按用户限流；
- 未付费的非管理员账号每次新建 Key 都要过 Turnstile（配了 `TURNSTILE_SITE_KEY` 时）；正式环境要求账号绑定过 Google；
- 注销账号时删除全部 Key 与用量；导出数据只含 Key 元数据，不含哈希。

## 测试

- `tests/unit/developer-api.test.ts`：默认关闭零行为变化、组装规则、跨零点退款回退、共用层不 import 站点层的静态断言；
- `tests/unit/api-keys.test.ts`：Key 生命周期、Cookie / Bearer 隔离、Turnstile 门禁、封禁与吊销竞态；
- `tests/unit/mcp-transport.test.ts`：MCP 握手、站点工具注册与 handler 回调、JSON-RPC 错误码、请求体上限、Host / Origin 防护。
