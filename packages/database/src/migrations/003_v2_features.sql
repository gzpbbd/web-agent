-- =====================================================================
--  web-agent · v2 增量升级
--  上下文压缩 / 长期记忆 / HTTP 请求日志。
--  新库在 001 里已经包含这些结构；本文件让 v1 已有库也能幂等升级，
--  并为旧库补上 002 未执行过的新列/新表注释。
-- =====================================================================

ALTER TABLE admin_models
    ADD COLUMN IF NOT EXISTS context_window integer NOT NULL DEFAULT 128000;

ALTER TABLE engine_threads
    ADD COLUMN IF NOT EXISTS compaction_summary text;

ALTER TABLE engine_threads
    ADD COLUMN IF NOT EXISTS compacted_through_ordinal bigint NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS engine_memories (
    id             text PRIMARY KEY,
    workspace_id   text NOT NULL,
    content        text NOT NULL,
    source_run_id  text REFERENCES engine_runs(id) ON DELETE SET NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now(),
    last_used_at   timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS engine_memories_workspace_content_idx
    ON engine_memories (workspace_id, content);

CREATE INDEX IF NOT EXISTS engine_memories_workspace_updated_idx
    ON engine_memories (workspace_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS infra_http_logs (
    id                bigserial PRIMARY KEY,
    kind              text NOT NULL DEFAULT 'llm',
    run_id            text,
    thread_id         text,
    method            text NOT NULL,
    url               text NOT NULL,
    request_headers   jsonb NOT NULL DEFAULT '{}'::jsonb,
    request_body      text,
    response_status   integer,
    response_headers  jsonb,
    response_body     text,
    duration_ms       integer,
    truncated         boolean NOT NULL DEFAULT false,
    error             text,
    created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS infra_http_logs_run_idx
    ON infra_http_logs (run_id, id DESC);

CREATE INDEX IF NOT EXISTS infra_http_logs_thread_idx
    ON infra_http_logs (thread_id, id DESC);

CREATE INDEX IF NOT EXISTS infra_http_logs_created_idx
    ON infra_http_logs (created_at);

COMMENT ON COLUMN public.admin_models.context_window IS
  '模型上下文窗口大小（token 数），用于自动上下文压缩的阈值计算；默认 128000。';
COMMENT ON COLUMN public.engine_threads.compaction_summary IS
  '自动上下文压缩生成的检查点摘要；为空表示尚未压缩过。';
COMMENT ON COLUMN public.engine_threads.compacted_through_ordinal IS
  '已被摘要覆盖的最大 engine_messages.ordinal；构造模型上下文时跳过 ordinal 小于等于该值的消息。';

COMMENT ON TABLE public.engine_memories IS
  '引擎端-长期记忆。按工作区保存的稳定事实/偏好；模型通过 save_memory / search_memories 工具读写，运行前按最近使用时间注入系统提示。';
COMMENT ON COLUMN public.engine_memories.id IS '记忆 ID（UUID）。';
COMMENT ON COLUMN public.engine_memories.workspace_id IS
  '所属工作区 ID（引擎侧快照，对应 admin_workspaces.id），记忆按工作区隔离。';
COMMENT ON COLUMN public.engine_memories.content IS
  '记忆正文：一条简洁、独立、可复用的事实或偏好。';
COMMENT ON COLUMN public.engine_memories.source_run_id IS
  '写入这条记忆的运行 → engine_runs.id；运行被删除时置空。';
COMMENT ON COLUMN public.engine_memories.created_at IS '创建时间。';
COMMENT ON COLUMN public.engine_memories.updated_at IS
  '最后更新时间（重复保存相同内容时刷新）。';
COMMENT ON COLUMN public.engine_memories.last_used_at IS
  '最后一次被注入系统提示的时间；用于排序和后续淘汰策略。';

COMMENT ON TABLE public.infra_http_logs IS
  '基础设施-http 请求日志。默认关闭（HTTP_LOG_ENABLED=false）；开启后记录 LLM 请求的 URL、脱敏后的请求头、请求体、响应状态/响应体、耗时。表结构通用，后续可扩展到其它 HTTP 请求（kind 字段）。';
COMMENT ON COLUMN public.infra_http_logs.kind IS
  '请求类型，当前只有 llm；后续扩展其它 HTTP 请求时用于区分。';
COMMENT ON COLUMN public.infra_http_logs.run_id IS
  '关联的运行 ID（可为空；不设外键，便于运行记录删除后仍保留日志）。';
COMMENT ON COLUMN public.infra_http_logs.thread_id IS '关联的会话 ID（可为空；不设外键）。';
COMMENT ON COLUMN public.infra_http_logs.request_headers IS
  '请求头（jsonb）；Authorization / api-key / Cookie 等敏感头已脱敏为 [redacted]。';
COMMENT ON COLUMN public.infra_http_logs.request_body IS
  '请求体文本；超过 HTTP_LOG_MAX_BODY_CHARS 时截断。';
COMMENT ON COLUMN public.infra_http_logs.response_headers IS '响应头（jsonb）；敏感头已脱敏。';
COMMENT ON COLUMN public.infra_http_logs.response_body IS
  '响应体文本（流式响应为 SSE 原文）；超过上限时截断。';
COMMENT ON COLUMN public.infra_http_logs.duration_ms IS
  '请求耗时（毫秒），包含流式读取完成的时间。';
COMMENT ON COLUMN public.infra_http_logs.truncated IS '请求体或响应体是否被截断。';
COMMENT ON COLUMN public.infra_http_logs.error IS
  '网络错误或流式中断的错误信息；成功时为空。';
COMMENT ON COLUMN public.infra_http_logs.created_at IS
  '日志写入时间；超过 HTTP_LOG_RETENTION_DAYS 的记录会被清理。';
