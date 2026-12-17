-- 可选的开发者 API Key + Remote MCP 底座（src/server/api-keys.ts、src/server/mcp/*）。
-- 默认关闭（site.apiKeys.enabled / site.mcp.enabled = false）：表照常建好但不会被写入，站点开启后即可使用。

-- 1) 开发者 API Key：不存明文，只存 SHA-256 hex (key_hash) 与 18 字符展示前缀 (key_prefix)
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,                       -- key_<随机 base64url>
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  key_prefix TEXT NOT NULL CHECK (length(key_prefix) BETWEEN 12 AND 24), -- 明文前 18 字符，如 'sr_live_9fK2mP7q3A'
  key_hash TEXT NOT NULL UNIQUE CHECK (length(key_hash) = 64),           -- 明文的小写 SHA-256 hex
  scopes TEXT NOT NULL DEFAULT 'account:read',                           -- 逗号分隔；新建时取 site.apiKeys.defaultScopes
  daily_credit_limit INTEGER NOT NULL DEFAULT 20 CHECK (daily_credit_limit >= 0 AND daily_credit_limit <= 10000),
  revoked_at TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_api_keys_user_active ON api_keys(user_id, revoked_at, created_at);

-- 2) 每把 Key 按 UTC 自然日累计的积分消耗与调用次数：每日熔断与扣费同一个 db.batch，失败退款按任务创建当天回退
CREATE TABLE IF NOT EXISTS api_key_daily_usage (
  key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  utc_day TEXT NOT NULL CHECK (length(utc_day) = 10), -- 'YYYY-MM-DD'（UTC）
  credits_used INTEGER NOT NULL DEFAULT 0 CHECK (credits_used >= 0),
  requests_count INTEGER NOT NULL DEFAULT 0 CHECK (requests_count >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (key_id, utc_day)
);

-- 3) 生成记录可选关联 api_key_id：网页端生成为 NULL；API / MCP 生成写入 Key，失败退款时跨 UTC 零点精确回退对应日的熔断额度
ALTER TABLE generations ADD COLUMN api_key_id TEXT REFERENCES api_keys(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_generations_api_key ON generations(api_key_id, created_at);
