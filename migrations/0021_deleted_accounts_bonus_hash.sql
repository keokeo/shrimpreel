-- 注销账号时持久化留存规范化邮箱的加盐哈希（含升级前未写入 bonus_email_hash 的历史领分账号），
-- 防止注销后换 +tag 或 Gmail 点号别名再次领取注册赠送
ALTER TABLE deleted_accounts ADD COLUMN bonus_email_hash TEXT;

CREATE INDEX idx_deleted_accounts_bonus_email ON deleted_accounts(bonus_email_hash);
