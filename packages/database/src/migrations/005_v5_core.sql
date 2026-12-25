-- =====================================================================
--  web-agent · v5 核心能力
--  权限模式、工具审批、审计、计划、附件、子智能体关系、会话分叉。
--  新库在 001 中已包含同样结构；本文件让旧库幂等升级。
-- =====================================================================

ALTER TABLE admin_conversations
    ADD COLUMN IF NOT EXISTS permission_mode text NOT NULL DEFAULT 'auto';
ALTER TABLE admin_conversations ADD COLUMN IF NOT EXISTS forked_from_id text;
ALTER TABLE admin_conversations ADD COLUMN IF NOT EXISTS forked_at_ordinal bigint;

ALTER TABLE admin_conversations
    DROP CONSTRAINT IF EXISTS admin_conversations_permission_mode_check;
ALTER TABLE admin_conversations
    ADD CONSTRAINT admin_conversations_permission_mode_check
    CHECK (permission_mode IN ('full-access', 'auto', 'manual'));

ALTER TABLE engine_runs
    ADD COLUMN IF NOT EXISTS permission_mode text NOT NULL DEFAULT 'auto';
ALTER TABLE engine_runs
    DROP CONSTRAINT IF EXISTS engine_runs_permission_mode_check;
ALTER TABLE engine_runs
    ADD CONSTRAINT engine_runs_permission_mode_check
    CHECK (permission_mode IN ('full-access', 'auto', 'manual'));

ALTER TABLE engine_threads ADD COLUMN IF NOT EXISTS plan jsonb;
ALTER TABLE engine_threads ADD COLUMN IF NOT EXISTS parent_thread_id text;
ALTER TABLE engine_threads ADD COLUMN IF NOT EXISTS agent_label text;
ALTER TABLE engine_threads ADD COLUMN IF NOT EXISTS hidden boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS engine_approvals (
    id          text PRIMARY KEY,
    run_id      text NOT NULL,
    thread_id   text NOT NULL,
    tool_name   text NOT NULL,
    args        jsonb NOT NULL DEFAULT '{}'::jsonb,
    risk        text NOT NULL DEFAULT 'write',
    status      text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
    reason      text,
    created_at  timestamptz NOT NULL DEFAULT now(),
    decided_at  timestamptz,
    decided_by  text
);
CREATE INDEX IF NOT EXISTS engine_approvals_thread_idx
    ON engine_approvals (thread_id, created_at DESC);
CREATE INDEX IF NOT EXISTS engine_approvals_status_idx
    ON engine_approvals (status, created_at);

CREATE TABLE IF NOT EXISTS engine_audit_logs (
    id          bigserial PRIMARY KEY,
    run_id      text,
    thread_id   text,
    actor       text NOT NULL,
    action      text NOT NULL,
    tool_name   text,
    args        jsonb,
    decision    text NOT NULL,
    reason      text,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS engine_audit_logs_thread_idx
    ON engine_audit_logs (thread_id, id DESC);
CREATE INDEX IF NOT EXISTS engine_audit_logs_created_idx
    ON engine_audit_logs (created_at);

CREATE TABLE IF NOT EXISTS engine_attachments (
    id          text PRIMARY KEY,
    thread_id   text NOT NULL,
    run_id      text,
    filename    text NOT NULL,
    path        text NOT NULL,
    mime_type   text,
    size_bytes  integer NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS engine_attachments_thread_idx
    ON engine_attachments (thread_id, created_at DESC);

COMMENT ON COLUMN public.admin_conversations.permission_mode IS
  '权限模式：full-access（完全访问，不审批）/ auto（自动审批：读操作与安全写操作自动，危险命令拒绝）/ manual（手动审批：所有非读操作逐次确认）。';
COMMENT ON COLUMN public.admin_conversations.forked_from_id IS
  '分叉来源会话 → admin_conversations.id；为空表示不是分叉。';
COMMENT ON COLUMN public.admin_conversations.forked_at_ordinal IS
  '分叉时保留到的 engine_messages.ordinal。';
COMMENT ON COLUMN public.engine_runs.permission_mode IS
  '本次运行的权限模式快照，取自会话设置。';
COMMENT ON COLUMN public.engine_threads.plan IS
  'todo_write 写入的计划（jsonb 数组：content / status）。';
COMMENT ON COLUMN public.engine_threads.parent_thread_id IS
  '父会话 ID；子智能体使用，顶层会话为空。';
COMMENT ON COLUMN public.engine_threads.agent_label IS '子智能体标签。';
COMMENT ON COLUMN public.engine_threads.hidden IS '是否从侧栏隐藏（子智能体 true）。';

COMMENT ON TABLE public.engine_approvals IS
  '引擎端-工具审批请求。worker 在执行非读工具前创建 pending 行并轮询；管理端批准/拒绝；超时置 expired。';
COMMENT ON COLUMN public.engine_approvals.status IS 'pending / approved / denied / expired。';
COMMENT ON COLUMN public.engine_approvals.risk IS '风险等级：read / write / shell / network。';
COMMENT ON COLUMN public.engine_approvals.args IS '工具参数快照（jsonb）。';

COMMENT ON TABLE public.engine_audit_logs IS
  '引擎端-审计日志。记录 allow / ask / deny / approval 决定，便于追溯。';
COMMENT ON COLUMN public.engine_audit_logs.actor IS '操作者：policy / user / system。';
COMMENT ON COLUMN public.engine_audit_logs.action IS
  '动作：tool.allow / tool.ask / tool.deny / approval.granted / approval.denied。';

COMMENT ON TABLE public.engine_attachments IS
  '引擎端-会话附件元数据。文件本体保存在工作区 .web-agent/uploads/。';
