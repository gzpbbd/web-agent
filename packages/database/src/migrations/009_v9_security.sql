-- =====================================================================
--  web-agent · v9 安全与多租户
--  1) admin_users.role：管理员可创建公开设备
--  2) engine_devices.visibility：private（默认）/ public（公开 runner）
--  3) admin_rate_limits：按 IP / 账号的限流计数（落库，重启不丢）
--  4) admin_security_events：登录 / 注册 / 限流等安全事件审计日志
-- =====================================================================

ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'user';
ALTER TABLE admin_users DROP CONSTRAINT IF EXISTS admin_users_role_check;
ALTER TABLE admin_users ADD CONSTRAINT admin_users_role_check CHECK (role IN ('user', 'admin'));

ALTER TABLE engine_devices ADD COLUMN IF NOT EXISTS visibility text NOT NULL DEFAULT 'private';
ALTER TABLE engine_devices DROP CONSTRAINT IF EXISTS engine_devices_visibility_check;
ALTER TABLE engine_devices ADD CONSTRAINT engine_devices_visibility_check CHECK (visibility IN ('private', 'public'));
CREATE INDEX IF NOT EXISTS engine_devices_visibility_idx
    ON engine_devices (visibility, revoked_at);

CREATE TABLE IF NOT EXISTS admin_rate_limits (
    key          text PRIMARY KEY,
    window_start timestamptz NOT NULL DEFAULT now(),
    count        integer NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS admin_security_events (
    id         bigserial PRIMARY KEY,
    at         timestamptz NOT NULL DEFAULT now(),
    type       text NOT NULL,
    user_id    text,
    account    text,
    ip         text,
    detail     jsonb
);
CREATE INDEX IF NOT EXISTS admin_security_events_at_idx ON admin_security_events (at DESC);
CREATE INDEX IF NOT EXISTS admin_security_events_type_idx ON admin_security_events (type, at DESC);

COMMENT ON COLUMN public.admin_users.role IS
  'user / admin。管理员可以创建、查看、吊销公开设备（visibility=public）。';
COMMENT ON COLUMN public.engine_devices.visibility IS
  'private = 只有所有者可用；public = 管理员注册的公开 runner，所有用户可用（工作目录 = 根目录/用户名）。';
COMMENT ON TABLE public.admin_rate_limits IS
  '限流计数器（滑动窗口）：登录 / 发验证码 / 注册 / 普通 API，按 IP 或账号 key。';
COMMENT ON TABLE public.admin_security_events IS
  '安全审计事件：登录成功/失败/被限流、发验证码、注册、重置密码、限流命中等。';
