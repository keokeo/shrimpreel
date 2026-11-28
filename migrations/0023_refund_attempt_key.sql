-- 记录传给支付商的外部退款尝试单号（如 Waffo 的 refundTicketMerchantExternalId = <orderId>:<amountCents>:<attemptId>），
-- 退款回调优先按 attempt_key 精确匹配唯一一条尝试记录，避免同订单多笔尝试时误关其他尝试
ALTER TABLE refund_attempts ADD COLUMN attempt_key TEXT;

CREATE UNIQUE INDEX idx_refund_attempts_key
  ON refund_attempts(provider, attempt_key)
  WHERE attempt_key IS NOT NULL;
