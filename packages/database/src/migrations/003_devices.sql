-- =====================================================================
--  web-agent · 多设备支持
--  设备 = 可被 Agent 操作的一台机器（用户电脑 / 服务器）。
--  工作区 = 某台设备上的一个目录。会话可挂多台设备，每台设备在一个会话里
--  对应一个工作区。Runner 通过网关接入，网关与引擎之间用 Redis 中转调用。
-- =====================================================================

CREATE TABLE IF NOT EXISTS engine_devices (
    id            text PRIMARY KEY,
    user_id       text NOT NULL,
    name          text NOT NULL,
    -- local = 引擎所在电脑本身（无需 Runner）；runner = 通过 Runner 接入。
    kind          text NOT NULL DEFAULT 'runner' CHECK (kind IN ('local', 'runner')),
    platform      text,
    default_path  text,
    revoked_at    timestamptz,
    last_seen_at  timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS engine_devices_user_idx
    ON engine_devices (user_id, created_at);

COMMENT ON TABLE public.engine_devices IS
  '引擎端-设备。一台可被 Agent 操作的机器（用户电脑 / 服务器）。kind=local 表示引擎所在电脑，由引擎直接执行工具；kind=runner 表示设备上运行着 Runner，经网关下发执行。归属用户由管理端校验（user_id 与管理端一致）。';
COMMENT ON COLUMN public.engine_devices.id IS
  '设备 ID。Runner 设备形如 dev_<12位hex>；本机设备固定为 dev_local:<user_id>。';
COMMENT ON COLUMN public.engine_devices.user_id IS
  '归属用户 → admin_users.id（跨前缀，应用层校验）。';
COMMENT ON COLUMN public.engine_devices.name IS
  '设备显示名，如「我的笔记本」「生产服务器」。Agent 在工具里用 name 或 id 指定设备。';
COMMENT ON COLUMN public.engine_devices.kind IS
  'local（引擎本机，直接执行）/ runner（经网关 + Runner 执行）。';
COMMENT ON COLUMN public.engine_devices.platform IS
  'Runner 上报的操作系统平台（win32 / linux / darwin），用于提示模型。';
COMMENT ON COLUMN public.engine_devices.default_path IS
  '新建工作区时预填的默认目录。';
COMMENT ON COLUMN public.engine_devices.revoked_at IS
  '吊销时间。非空表示设备已被删除：网关拒绝其 Runner 连接，引擎拒绝再向其下发调用。';
COMMENT ON COLUMN public.engine_devices.last_seen_at IS
  '网关最近一次收到该设备 Runner 心跳的时间（每 30 秒批量写一次）。';
COMMENT ON COLUMN public.engine_devices.created_at IS
  '创建时间。';

-- 工作区落在某台设备上。历史数据全部归到各用户自己的本机设备。
ALTER TABLE admin_workspaces ADD COLUMN IF NOT EXISTS device_id text;

UPDATE admin_workspaces
SET device_id = 'dev_local:' || user_id
WHERE device_id IS NULL;

ALTER TABLE admin_workspaces ALTER COLUMN device_id SET NOT NULL;

COMMENT ON COLUMN public.admin_workspaces.device_id IS
  '工作区所在设备 → engine_devices.id（跨前缀，管理端创建工作区时校验归属）。工作区 = 该设备上的一个目录。';

-- 会话挂载的设备：每台设备在一个会话里对应一个工作区。
CREATE TABLE IF NOT EXISTS engine_thread_devices (
    thread_id       text NOT NULL REFERENCES engine_threads(id) ON DELETE CASCADE,
    device_id       text NOT NULL,
    workspace_id    text NOT NULL,
    workspace_name  text NOT NULL,
    workspace_path  text NOT NULL,
    is_primary      boolean NOT NULL DEFAULT false,
    added_at        timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (thread_id, device_id)
);

-- 历史会话：把 engine_threads 上的主工作区登记为本机设备。
INSERT INTO engine_thread_devices (thread_id, device_id, workspace_id, workspace_name, workspace_path, is_primary)
SELECT t.id, 'dev_local:' || c.user_id, t.workspace_id, t.workspace_name, t.workspace_path, true
FROM engine_threads t
JOIN admin_conversations c ON c.id = t.id
ON CONFLICT DO NOTHING;

COMMENT ON TABLE public.engine_thread_devices IS
  '引擎端-会话设备。会话可挂多台设备，每台设备在一个会话里只对应一个工作目录（工作区）。工具调用带 device 参数时，引擎据此解析出目标设备及其 cwd。';
COMMENT ON COLUMN public.engine_thread_devices.thread_id IS
  '会话 → engine_threads.id。';
COMMENT ON COLUMN public.engine_thread_devices.device_id IS
  '设备 → engine_devices.id。';
COMMENT ON COLUMN public.engine_thread_devices.workspace_id IS
  '该设备上使用的工作区 → admin_workspaces.id（创建时的快照 id）。';
COMMENT ON COLUMN public.engine_thread_devices.workspace_name IS
  '挂载时的工作区名称快照。';
COMMENT ON COLUMN public.engine_thread_devices.workspace_path IS
  '挂载时的工作区目录快照。工具在这台设备上以此为 cwd。';
COMMENT ON COLUMN public.engine_thread_devices.is_primary IS
  '是否为主设备（工具省略 device 参数时的默认目标）。每个会话恰好一台。';
COMMENT ON COLUMN public.engine_thread_devices.added_at IS
  '挂载时间。';
