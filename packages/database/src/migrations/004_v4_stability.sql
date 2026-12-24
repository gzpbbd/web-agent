-- =====================================================================
--  web-agent · v4 稳定性改造
--  步骤级消息（tool 角色 + tool_calls）、run 租约/心跳、工具输出落盘。
--  新库在 001 中已包含同样结构；本文件让旧库幂等升级。
-- =====================================================================

ALTER TABLE engine_messages
    DROP CONSTRAINT IF EXISTS engine_messages_role_check;

ALTER TABLE engine_messages
    ADD CONSTRAINT engine_messages_role_check
    CHECK (role IN ('user', 'assistant', 'tool'));

ALTER TABLE engine_messages ADD COLUMN IF NOT EXISTS tool_calls jsonb;
ALTER TABLE engine_messages ADD COLUMN IF NOT EXISTS tool_call_id text;
ALTER TABLE engine_messages ADD COLUMN IF NOT EXISTS name text;

ALTER TABLE engine_runs ADD COLUMN IF NOT EXISTS heartbeat_at timestamptz;
ALTER TABLE engine_runs ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz;

ALTER TABLE engine_threads
    ADD COLUMN IF NOT EXISTS compaction_failures integer NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS engine_runs_lease_idx
    ON engine_runs (lease_expires_at) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS engine_tool_outputs (
    id          text PRIMARY KEY,
    run_id      text,
    thread_id   text NOT NULL,
    tool_name   text NOT NULL,
    content     text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS engine_tool_outputs_thread_idx
    ON engine_tool_outputs (thread_id, created_at DESC);

CREATE INDEX IF NOT EXISTS engine_tool_outputs_run_idx
    ON engine_tool_outputs (run_id);

COMMENT ON TABLE public.engine_messages IS
  '引擎端-对话消息。user / assistant 为界面可见消息；tool 为步骤级工具结果（界面默认过滤，模型历史需要）。assistant 中途步骤带 tool_calls。';
COMMENT ON COLUMN public.engine_messages.tool_calls IS
  'assistant 步骤消息的 tool_calls 数组（jsonb：id / name / arguments）；只在中途步骤写入。';
COMMENT ON COLUMN public.engine_messages.tool_call_id IS
  'tool 结果消息对应的 tool_call id。';
COMMENT ON COLUMN public.engine_messages.name IS
  'tool 结果消息对应的工具名。';

COMMENT ON COLUMN public.engine_runs.heartbeat_at IS
  'worker 最近一次心跳时间；运行期间定期刷新。';
COMMENT ON COLUMN public.engine_runs.lease_expires_at IS
  '运行租约过期时间；running 且已过期的 run 会被回收为 failed。';

COMMENT ON COLUMN public.engine_threads.compaction_failures IS
  '连续摘要失败次数；达到 COMPACT_MAX_FAILURES 后暂停自动压缩，成功一次或切换模型后恢复。';

COMMENT ON TABLE public.engine_tool_outputs IS
  '引擎端-工具输出落盘。超过 TOOL_OUTPUT_SPILL_CHARS 的工具结果完整原文保存在这里，模型只看到头尾与 read_tool_output(id)。';
COMMENT ON COLUMN public.engine_tool_outputs.id IS '输出 ID（UUID），模型用 read_tool_output 读取。';
COMMENT ON COLUMN public.engine_tool_outputs.run_id IS '产生该输出的运行 ID（可为空）。';
COMMENT ON COLUMN public.engine_tool_outputs.thread_id IS '所属会话 ID；读取时校验归属。';
COMMENT ON COLUMN public.engine_tool_outputs.tool_name IS '工具名。';
COMMENT ON COLUMN public.engine_tool_outputs.content IS '完整原文。';
COMMENT ON COLUMN public.engine_tool_outputs.created_at IS '写入时间。';
