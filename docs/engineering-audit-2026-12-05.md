# 工程体检与无破坏性重构报告（2026-12-05）

对象：ShrimpReel 公共母板（`keokeo/shrimpreel`，基线 `main@b0e121f`）。分支 `keokeo/engineering-audit-2026-12-05`，Draft PR #3。

前提：这个模板以后要批量孵化 10 个以上的站，所以**本次所有改动都不改对外接口契约、不改已发布迁移、不新增迁移**。需要破坏性改动的方案只写在第 4 节和第 6 节，等 K 哥拍板。

---

## 0. 一页结论

| 维度 | 改动前 | 改动后 | 说明 |
| --- | --- | --- | --- |
| typecheck | 通过 | 通过 | `tsc --noEmit` |
| 单测 | 55 个文件 / 497 条 | 58 个文件 / 510 条 | +13 条（回归 7、属性 1、编译模板 5；原有 1 条断言按缓存行为更新），只增不减 |
| D1 迁移（本地 miniflare） | 23/23 ✅ | 23/23 ✅ | `wrangler d1 migrations apply DB --local --persist-to <tmp>`，没有新增迁移 |
| 构建 + 预渲染 | 16 页预渲染并校验通过 | 16 页预渲染并校验通过 | `scripts/build-release.mjs --mode production` |
| e2e（Playwright 全量） | 88 通过 / 4 跳过 | 88 通过 / 4 跳过 | 本地 mock，串行，3.7 分钟 |
| 预渲染页每次请求的模板填充 | 70.5 µs（中位数） | 22.0 µs（中位数） | 约 3.2 倍，输出逐字节一致；同时省掉每次请求的 `ASSETS.fetch` 和 74 KB 文本解码 |
| `POST /api/generations` 前置校验的 D1 往返 | 3~5 次串行 | 1 次（`db.batch`） | 报错优先级不变 |
| 客户端 JS | 60 个文件，gzip 227.2 KiB | 60 个文件，gzip 227.2 KiB | 没有变化（本次没有动前端打包） |
| 服务端 JS | gzip 599.7 KiB | gzip 600.3 KiB | +0.6 KiB（新增的注释、探针 SQL 和编译缓存） |
| 首页首屏 JS | 17 个文件，gzip 140.1 KiB | 17 个文件，gzip 140.1 KiB | 没有变化 |
| 修复的真实 bug | — | 5 个 | 见第 3.1 节，每个都有回归测试 |
| `src/` 的 diff | — | +190 / −136 | 新增的行里大约一半是中文注释（解释为什么）；删掉的死代码和重复胶水代码共约 90 行 |

---

## 1. 准则一：极致性能

### 1.1 已做

**① 预渲染模板编译缓存**（`src/server/prerender.ts`）

- 以前：营销页每次请求都要 `ASSETS.fetch` 预渲染 HTML，`text()` 解码约 74 KB，再做两轮 `split/join` 换 nonce，最后用 `replace` 换同意默认值。
- 现在：第一次读到模板时按 nonce 属性位切成片段（`compileTemplate`），结果按 `ASSETS 绑定 × 资源路径` 缓存在 isolate 内存（`WeakMap<Fetcher, Map>`）。之后的请求只做 `parts.join(nonce)` 和一次 `replace`。
- 正确性：
  - 一个 isolate 只服务一个部署版本，ASSETS 内容在版本内不变，所以缓存不会读到旧内容；换绑定（新部署、测试里换 env）会自然失效。
  - 只缓存成功的结果。读取失败或资源不存在时下次请求重新读取，不会因为一次瞬时失败把整个 isolate 降级成 SSR。
  - `tests/unit/prerender-compiled.test.ts` 用 500 个随机模板 × 2 种同意默认值，和原实现逐字节对比；另外覆盖重复填充互不污染、非法 nonce 仍然拒绝、缓存与失效。
- 基准（`.tmp/audit/bench/prerender2.bench.ts`，首页 `__root.html` 73,997 字节，49 个片段，Node 24）：

  ```
  byte-identical: true parts 49 size 73997
  before: split/join per request               median 70.50 µs/op
  after: fillCompiledTemplate (cached)         median 22.00 µs/op
  after: fillTemplate (compile+fill, uncached) median 66.42 µs/op
  ```

  这还没算省掉的 `ASSETS.fetch` 子请求和解码，线上收益会更大。
- 试过、已回退：把 `<head>` 里的同意默认值也预填进片段。实测只再快 1~2 µs，代码却更复杂，所以没做。

**② 生成接口前置查询合并**（`src/server/app.ts` `POST /api/generations`）

- 以前：每张上传照片一次查询（1~2 次），进行中任务数一次，全站当日上限一次（配置了才查），是否付过款一次（开了 Turnstile 才查），合计 3~5 次**串行** D1 往返。
- 现在：放进同一个 `db.batch`，一次往返；查完按原来的顺序依次校验，报错优先级（`invalid_upload` → `too_many_active_jobs` → `daily_limit` → Turnstile）不变。
- 为此从 `settings.ts`、`anti-abuse.ts` 导出了语句构造函数 `generationsTodayStatement`、`paidOrderStatement`，原来的 `generationsToday`、`userHasPaidOrder` 改成复用它们，单点真相。
- D1 单次往返在 Workers 上通常是几毫秒，生成提交的 p50 预计能少 5~15 ms（没有线上数据，这是估计值）。

### 1.2 查过、没有问题

- **热路径查询都走索引**：`.tmp/audit/bench/qplan.ts` 在真实迁移后的 SQLite 上对 18 条热路径 SQL 跑了 `EXPLAIN QUERY PLAN`，没有全表扫描。会话、余额、订单、流水、批次、支付事件、发件箱去重、分享页都是 `SEARCH ... USING INDEX`。
- **积分事务**：扣费分配在一条 SQL（窗口函数）里算完，和扣减在同一个 batch，不需要重试，没有 N+1。
- **首屏 JS**：en / zh 文案已经按语言懒加载（`src/lib/i18n.tsx`）。首页首屏 140 KiB gzip 里，89 KiB 是 React + TanStack Router 主包，没有明显可删的大块。

### 1.3 建议、未做

| 项 | 收益 | 为什么没做 |
| --- | --- | --- |
| `credit_ledger`、`orders` 加复合索引 `(user_id, created_at DESC, id DESC)` | 账单列表去掉 `USE TEMP B-TREE`（目前每个用户的数据量很小，收益有限） | 要新增迁移，等用户量上来再做 |
| 列表分页从 `OFFSET` 改成 keyset（游标） | 深翻页从 O(n) 降到 O(log n) | 改变 `?page=` 接口契约 |
| 营销页改成 hash 型 CSP 后由 ASSETS 直出 | Worker 零 CPU、可以被 CDN 缓存 | 架构级，见第 6 节第 5 条 |

---

## 2. 准则二：删减冗余、保留功能

### 2.1 已做

| 删减 | 位置 | 说明 |
| --- | --- | --- |
| `legacyBonusAliasExists`（33 行 SQL） | `anti-abuse.ts` | 已经被 `bonusAliasClaimed` 里的单条原子查询完全取代，全仓库没有调用方。注意：`migrations/0020_anti_abuse.sql` 的注释里还提到这个函数名，但已发布的迁移不能改，以 `bonusAliasClaimed` 的注释为准 |
| `ADMIN_TEMPLATES` | `email-templates.ts` | 没有引用 |
| `planForSubscription` 和随之不再需要的 `findPlan` import | `subscriptions.ts` | 没有引用 |
| Google 回调和 One Tap 两段相同的 `upsertUser` + `startSession` | `app.ts` → `googleSignIn()` | 两个入口不会再悄悄分叉（比如以后只改一边的归因字段） |
| 6 处 `c.req.header('cf-connecting-ip') ?? 'local'` | `app.ts` → `clientIp()` | 限流键的单点真相 |
| 4 处“积分变动后重读余额” | `app.ts` → `currentCredits()` | 同上 |
| 3 处 `/api/dev/*` 的 `days` 参数校验 | `app.ts` → `readDays()` | 同上 |
| 5 处 `(window as unknown as {...}).turnstile/google` | `Turnstile.tsx`、`session.tsx` 用 `declare global` | 类型收紧，见第 5 节 |
| 错位的注释 | `credits.ts` | `expireStatements` 的注释原来挂在别的函数上，挪回原位 |

净删行数：`git diff --stat main..HEAD -- src` 是 **+190 / −136**。新增的行主要是三处新逻辑（编译缓存、批量查询、幂等探针）和解释它们的中文注释；纯删除的死代码和重复胶水代码约 90 行。

### 2.2 发现、未删

- `src/config/site.ts` 里的 `DurationOption`、`findDuration` 没有引用。它们属于站点层文件，站点仓库可能用到，不在模板里删。
- 剩下 8 处 `as unknown as`：`env` 遍历（probes、runtime-config）、D1 `results` 泛型（admin）、`String.fromCharCode.apply`（util）、yir 元数据、gtag / clarity（两处 `Gtag` 签名不同，合成全局声明要写重载，收益太小）。都是有意为之的边界转换，没有 `any`。

---

## 3. 准则三：边界与逻辑漏洞

### 3.1 已修复的真实 bug（每个都有回归测试，先在修复前复现失败）

| # | Bug | 后果 | 修复 | 测试 |
| --- | --- | --- | --- | --- |
| 1 | 扣费 / 回收的幂等键重复时，如果原扣费的批次已经扣到 0，分配语句会挑到别的批次（或什么都不挑），之后的 UPDATE 把旧明细再减一次，先撞上 `remaining >= 0` 或 `credit_guard` 的 CHECK。重复请求被报成“余额不足”，而不是“幂等键冲突” | 同一笔部分退款的第二条通知（event id 不同、refund id 相同）让 `refundOrder` 抛错，事件记成 failed，webhook 返回 5xx，支付商无限重试并触发告警。积分本身因为整体回滚没有错账 | `credits.ts` 的 `duplicateKeyProbe`：扣费和回收 batch 的第一条先把已存在的同键流水原样再插一次。键没用过时插入 0 行（不占 rowid，流水顺序不变）；用过时稳定触发 UNIQUE | `regressions.test.ts` 3 条，`credits-property.test.ts` |
| 2 | `?page=99999999999999999999` 让 OFFSET 超出 SQLite 整数范围 | 所有分页接口（含后台）返回 500 | `http.ts` `pageParams` 把页码钳在 `[1, 1_000_000]` | 2 条 |
| 3 | 后台邀请排行 `?days=1e12` | `new Date()` 变成 Invalid Date，`toISOString` 抛 RangeError，返回 500 | 超过 100 年按“全部时间” | 1 条 |
| 4 | `POST /api/t/visit` 的请求体是合法 JSON 的 `null` 或数字 | `body.touch` 抛 TypeError，返回 500（匿名可触发，会刷错误日志） | 只有对象才读 `touch` | 1 条（null / 数字 / 坏 JSON） |
| 5 | 本地 `.dev.vars` 的 `SESSION_SECRET` 为空 | WebCrypto 抛出看不懂的 `Imported HMAC key length (0)`，队列任务无限重试，生成一直停在 queued（上一个 worker 跑 smoke 时实际遇到） | `media.ts` 给出可读的 `server_misconfigured` 错误，告诉开发者去设置哪个变量（生产环境原来就会拒绝弱密钥，行为不变） | e2e smoke 覆盖 |

### 3.2 新增的属性测试

`tests/unit/credits-property.test.ts`：40 个固定种子 × 60 步的伪随机操作序列（入账、扣费、重复扣费、回收、生成失败退款、到期作废），在真实迁移后的 SQLite 上执行。每一步之后核对：

- 流水之和 = 缓存余额 = 批次剩余之和；
- `0 ≤ remaining ≤ amount`；
- 失败的 batch 整体回滚（余额、流水条数、批次都不变）；
- 扣费明细之和 = 扣费额；
- 以“扣费前的可用余额”为预言机，核对扣费 / 回收的成败。

种子固定，失败时可以按种子重放；Bug 1 的修复也由它在随机序列里持续核对。

### 3.3 逐项排查、没有发现问题

| 边界 | 结论 |
| --- | --- |
| 认证会话 | OAuth `state`、One Tap `nonce` 都用 `constantTimeEqual` 比较；登录跳转只走 `safeRedirectPath`；e2e 覆盖了 `__proto__` 错误码和恶意 redirect |
| 支付 | 浏览器只传订单号；webhook、查单、mock 都经过 `processPaymentEvent`；后台补单用同一个 `order:<id>` 幂等键；Stripe 签名常数时间比较 |
| 配置 fail-closed | `isProduction` 下拒绝 mock、开发登录和 `/api/dev/*`，媒体签名拒绝弱密钥；`config-health.ts` 没有 import |
| 注入 | D1 全部使用 `bind`，没有字符串拼接 SQL；预渲染 nonce 用白名单正则校验后才填进属性位 |
| 路径穿越 | 媒体路由用正则限定文件名（`{video|poster\.jpg}`），R2 key 由服务端生成 |
| 并发 | 每日上限、注册赠送都在 batch 里用 `credit_guard` 的 CHECK 兜底，预检查只是为了尽早拒绝 |

### 3.4 建议、未做

- `payment_events` 的 mismatch 查询走的是 `status` 索引，不是 `order_id`。mismatch 很少见，目前没有影响。
- 时区：每日上限按 UTC 自然日。面向中文用户的站点可能希望按本地日计算，这是产品决策。

---

## 4. 准则四：第一性原理重审架构（站在“批量孵化 10 个以上站点”的角度）

### 4.1 现状

- 分层：站点差异限定在 `site.ts`、`content/*`、`public/*`、`seed/`、`wrangler.jsonc`、`package.json#name`。白名单同时写在 `sync-plan.mjs`、new-hot-site skill 和 AGENTS.md 三处，靠单测核对。
- 同步：站点仓库用 `git merge upstream`，合并提交带 `Template-sync` trailer。
- 运行时：每个站一个 Worker + 一个 D1 + R2 + Queue，完全隔离。

### 4.2 痛点

1. **站点层分散在 6 个位置**，而且 `site.ts` 既有数据也有逻辑（`findPlan`、`findDuration` 等函数）。站点改了函数，模板一改签名就冲突。
2. **`app.ts` 1150 行、56 个路由**，认证、生成、计费、账户、开发端点混在一起；`orders.ts` 1110 行。一个 PR 动一个领域，经常要读整个文件。
3. **订单 / 退款状态机是隐式的**：状态转换散落在 `orders.ts` 的条件分支里，没有一张可以穷举测试的转换表。
4. **可观测性只有 `console.*`**（`src/server` 里 65 处），没有 requestId、没有结构化字段。10 个站出问题时很难横向对比。
5. **白名单三处同步**靠人工和单测兜底，新增站点层文件时容易漏改一处。

（每个痛点的方案对比见第 6 节 Top 5。）

---

## 5. 准则五：成品打磨

- **类型**：`src/` 里 `any` 为 0；`as unknown as` 从 13 处降到 8 处（原因见 2.2）。`window.turnstile`、`window.google` 用 `declare global` 声明一次。
- **错误可读性**：空 `SESSION_SECRET` 现在给出可以直接照着做的提示（bug 5）。
- **注释**：每处新逻辑都写清楚“为什么”和对应的测试文件。
- **工程脚本**：基线、基准和查询计划脚本留在 `.tmp/audit/`（已被 gitignore），可以复现。重跑方法见第 7 节。
- **环境告警**：本机 npm 11.17 不满足 `devEngines` 要求的 `>=11.19.0`，每条命令都会打印 `EBADDEVENGINES` 警告（`onFail: warn`，不影响结果）。建议升级 npm，或在 README 里写明。

---

## 6. 需要 K 哥拍板的架构级改进 Top 5

### ① 站点层收敛到单个 `site/` 目录（数据和逻辑分离）

| 方案 | 做法 | 收益 | 风险 | 迁移成本 |
| --- | --- | --- | --- | --- |
| A 现状 | 6 处站点文件 + git merge | — | 站点改了带逻辑的文件就会冲突 | 0 |
| **B（推荐）** | `site/config.ts`（纯数据，用 schema 校验）、`site/content/`、`site/public/`、`site/seed/`，逻辑函数全部挪回模板；白名单收敛到一个 glob `site/**`，三处同步变成一处 | 同步冲突基本只剩站点自己的数据；新站只需要复制一个目录 | 一次性大挪动，所有现有站点要合并一次大改 | 模板约 1 天；每个站合并约 0.5 小时（有 sync-upstream skill 辅助） |
| C | 模板核心发布成私有 npm 包，站点仓库只有 `site/` 和依赖 | 用版本号升级，不再需要 git merge | 失去“站点可以临时 patch 核心”的灵活性；要维护发版流程 | 2~3 天，外加 CI 发版 |

### ② `app.ts` 按领域拆成 Hono 子路由

拆成 `auth`、`generations`、`billing`（checkout / orders / redeem / subscriptions）、`account`、`media`、`dev`，和现有的 `admin`、`handoff`、`seo` 子路由风格一致。**路径和响应保持不变**，可以用现有 e2e 全量验证。

- 收益：每个文件 150~300 行，评审和定位更快；`dev` 路由集中在一个文件，统一做 `isLocalDevRequest` 守卫，fail-closed 更容易审计。
- 风险：diff 很大。站点仓库按规则不改 `app.ts`，所以合并冲突小。
- 成本：约 0.5~1 天，加一次完整 e2e。

### ③ 订单 / 退款状态机显式化

把 `orders.ts` 里的状态转换提取成纯函数 `transition(order, event) → { next, effects[] }`，`effects` 再由现有的 `ledgerStatements` / `clawbackStatements` 转成 batch。

- 收益：可以对“任意事件序列 × 任意乱序 / 重复”做属性测试（像本次的积分属性测试那样），新增支付商时只需要把事件映射到统一事件。
- 风险：支付是最高风险的路径，重构必须靠 sandbox 和全量 e2e 兜底。
- 成本：2~3 天。

### ④ 结构化日志 + 业务指标

统一的 `log(level, event, fields)`：自动带 requestId（`cf-ray`）、路由、站点名，用户 ID 只记哈希，替换 65 处 `console.*`；再对入账、退款、生成失败、webhook 失败打计数（Workers Analytics Engine）。

- 收益：10 个站可以在一个面板里横向对比，告警可以按事件名配置。
- 风险：低，要注意日志里不能出现密钥和邮箱（AGENTS.md 红线）。
- 成本：约 1 天；Analytics Engine 免费额度内基本不花钱。

### ⑤ 营销页改用 hash 型 CSP，由静态资源直出

目前营销页要靠 Worker 在每个请求里填 nonce（本次已经优化到 22 µs）。如果把内联脚本改成 `sha256-...` 哈希白名单（加上 `strict-dynamic`），预渲染 HTML 就不需要每个请求改写，可以由 ASSETS / CDN 直接返回。

- 收益：营销页 Worker CPU 和子请求降到 0，TTFB 变成边缘缓存命中。
- 风险：同意默认值目前按地区在请求时写入 `<html>`，需要改成客户端读取地区 cookie / header；CSP 的改动要重新跑 CSP 报告观察期。
- 成本：约 1~2 天，加一周线上 CSP 报告观察。

---

## 7. 复现方法

```bash
# 基线和改动后用同一套命令
npm run typecheck
npm test                                   # vitest
npx wrangler d1 migrations apply DB --local --persist-to .tmp/audit/d1-x   # 23/23
node scripts/build-release.mjs --mode production --outDir .tmp/audit/dist-x
node .tmp/audit/size.mjs .tmp/audit/dist-x  # 产物体积
npx tsx .tmp/audit/bench/prerender2.bench.ts  # 预渲染基准
npx tsx .tmp/audit/bench/qplan.ts           # 查询计划
npm run seed:local && E2E_PORT=3100 npx playwright test   # 全量 e2e（端口按需）
```

`.tmp/` 被 gitignore 了，脚本只留在本地工作区。需要入库的话可以挪到 `scripts/bench/`。
