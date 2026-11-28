-- 注册赠送积分防刷（src/server/anti-abuse.ts）：
-- signup_ip_hash：注册时的 IPv4 / IPv6 /64 加盐哈希，按 24 小时窗口统计同网段领取次数
-- bonus_email_hash：领过注册赠送的规范化邮箱（去 +tag、Gmail 去点）加盐哈希；没领的为 NULL，唯一索引保证同一邮箱别名只领一次
-- 存量用户不回填：哈希的盐是 SESSION_SECRET，迁移里拿不到。升级前领过赠送的老用户由 anti-abuse.ts 的 legacyBonusAliasExists
-- 在注册时按同一规则把 users.email 规范化后比对（只看 bonus_email_hash 为空且流水里有 signup_bonus 的账户）
ALTER TABLE users ADD COLUMN signup_ip_hash TEXT;
ALTER TABLE users ADD COLUMN bonus_email_hash TEXT;

CREATE INDEX idx_users_signup_ip ON users(signup_ip_hash, created_at);
CREATE UNIQUE INDEX idx_users_bonus_email ON users(bonus_email_hash);
