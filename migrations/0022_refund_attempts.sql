-- 支付商退款尝试记录：控制向支付商发起退款时的幂等键与外部单号。
-- 同一笔进行中（pending）的退款网络超时重试复用同一 id（相同幂等键与外部单号）；
-- 已受理的退款工单若异步终结为失败（failed / rejected），下一次同金额退款新建记录并使用新 id，避免支付商重放旧 2xx。
CREATE TABLE refund_attempts (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  provider TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed', 'rejected')),
  provider_ticket_id TEXT,
  provider_refund_id TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_refund_attempts_order ON refund_attempts(order_id, created_at);
CREATE UNIQUE INDEX idx_refund_attempts_active
  ON refund_attempts(order_id, provider, amount_cents, currency)
  WHERE status = 'pending';
