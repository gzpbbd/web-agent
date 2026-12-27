-- =====================================================================
--  web-agent · v6 账号体系
--  真实账号：用户名 + 邮箱 + 密码（scrypt 哈希）+ 邮箱验证码；
--  会话用 admin_sessions（HttpOnly cookie 里的 token 只存 sha256）。
-- =====================================================================

ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS email text;
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS password_hash text;
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS email_verified_at timestamptz;

-- 旧种子用户补默认邮箱（alice@web-agent.local / bob@web-agent.local）
UPDATE admin_users SET email = username || '@web-agent.local' WHERE email IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS admin_users_email_key ON admin_users (lower(email));

CREATE TABLE IF NOT EXISTS admin_sessions (
    id           text PRIMARY KEY,
    user_id      text NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    created_at   timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    expires_at   timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_sessions_user_idx ON admin_sessions (user_id);
CREATE INDEX IF NOT EXISTS admin_sessions_expires_idx ON admin_sessions (expires_at);

CREATE TABLE IF NOT EXISTS admin_email_codes (
    id          bigserial PRIMARY KEY,
    email       text NOT NULL,
    purpose     text NOT NULL CHECK (purpose IN ('register', 'reset')),
    code_hash   text NOT NULL,
    attempts    integer NOT NULL DEFAULT 0,
    expires_at  timestamptz NOT NULL,
    consumed_at timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS admin_email_codes_lookup_idx
    ON admin_email_codes (email, purpose, created_at DESC);

COMMENT ON COLUMN public.admin_users.email IS '登录邮箱（小写唯一）；注册时需通过邮箱验证码验证。';
COMMENT ON COLUMN public.admin_users.password_hash IS '密码哈希：scrypt:<saltHex>:<hashHex>（node:crypto）。';
COMMENT ON COLUMN public.admin_users.email_verified_at IS '邮箱验证通过时间；为空表示未验证。';
COMMENT ON TABLE public.admin_sessions IS
  '登录会话：id = sha256(cookie token)，cookie 为 HttpOnly SameSite=Lax，默认 30 天过期。';
COMMENT ON TABLE public.admin_email_codes IS
  '邮箱验证码：注册 / 重置密码各一种用途，6 位数字只存 sha256，10 分钟过期，最多试 5 次。';