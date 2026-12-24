-- =====================================================================
--  web-agent · v1 schema
--  一张 PostgreSQL 里，管理端业务表统一使用 admin_ 前缀，
--  Harness 引擎的运行态表统一使用 engine_ 前缀。
-- =====================================================================

-- ----------------------------- 管理端 -------------------------------

CREATE TABLE IF NOT EXISTS admin_users (
    id            text PRIMARY KEY,
    username      text NOT NULL UNIQUE,
    display_name  text NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now()
);

-- 用户配置的模型。base_url + api_key + model 直接按 OpenAI 官方格式调用。
-- 第一版 key 只存本地表，不返回给浏览器。
CREATE TABLE IF NOT EXISTS admin_models (
    id          text PRIMARY KEY,
    user_id     text NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    name        text NOT NULL,
    base_url    text NOT NULL,
    api_key     text NOT NULL,
    model       text NOT NULL,
    context_window integer NOT NULL DEFAULT 128000,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS admin_models_user_idx
    ON admin_models (user_id);

-- 工作区：一个本地目录 + 名称。会话创建时会把目录快照传给引擎。
CREATE TABLE IF NOT EXISTS admin_workspaces (
    id          text PRIMARY KEY,
    user_id     text NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    name        text NOT NULL,
    path        text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS admin_workspaces_user_idx
    ON admin_workspaces (user_id, created_at);

-- 管理端只保存会话索引（属于谁、在哪个工作区、标题、最近用的模型）。
-- 真正的消息 / 运行 / 事件在引擎端 engine_* 表里，只能通过引擎 HTTP 读取。
CREATE TABLE IF NOT EXISTS admin_conversations (
    id            text PRIMARY KEY,
    user_id       text NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    workspace_id  text NOT NULL REFERENCES admin_workspaces(id) ON DELETE CASCADE,
    model_id      text NOT NULL REFERENCES admin_models(id),
    title         text NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS admin_conversations_user_updated_idx
    ON admin_conversations (user_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS admin_conversations_workspace_idx
    ON admin_conversations (workspace_id, updated_at DESC);

-- ----------------------------- 引擎端 -------------------------------

-- 线程（会话在引擎侧的载体）：记录对话绑定工作区的快照。
CREATE TABLE IF NOT EXISTS engine_threads (
    id              text PRIMARY KEY,
    workspace_id    text NOT NULL,
    workspace_name  text NOT NULL,
    workspace_path  text NOT NULL,
    -- 上下文压缩：旧消息的摘要，以及已经被摘要覆盖到的最大 message.ordinal。
    compaction_summary          text,
    compacted_through_ordinal   bigint NOT NULL DEFAULT 0,
    -- 连续摘要失败次数；达到上限后暂停自动压缩（熔断）。
    compaction_failures         integer NOT NULL DEFAULT 0,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS engine_runs (
    id            text PRIMARY KEY,
    thread_id     text NOT NULL REFERENCES engine_threads(id) ON DELETE CASCADE,
    status        text NOT NULL
                  CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
    error         text,
    usage         jsonb,
    -- 本 run 使用的模型快照（OpenAI 格式：baseUrl / apiKey / model）。
    -- 进入终态时 apiKey 会被置空，只保留 baseUrl / model 便于追溯。
    model_config  jsonb NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    started_at    timestamptz,
    heartbeat_at  timestamptz,
    lease_expires_at timestamptz,
    finished_at   timestamptz
);

CREATE INDEX IF NOT EXISTS engine_runs_status_created_idx
    ON engine_runs (status, created_at);

-- 僵尸 run 回收：只扫描 running 且租约已过期的行。
CREATE INDEX IF NOT EXISTS engine_runs_lease_idx
    ON engine_runs (lease_expires_at) WHERE status = 'running';

-- 一个会话同一时间最多只有一个排队/执行中的 run，由数据库兜底并发保护
CREATE UNIQUE INDEX IF NOT EXISTS engine_runs_one_active_per_thread
    ON engine_runs (thread_id) WHERE status IN ('queued', 'running');

CREATE TABLE IF NOT EXISTS engine_messages (
    id          text PRIMARY KEY,
    thread_id   text NOT NULL REFERENCES engine_threads(id) ON DELETE CASCADE,
    ordinal     bigserial NOT NULL,
    role        text NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
    content     text NOT NULL DEFAULT '',
    run_id      text REFERENCES engine_runs(id) ON DELETE SET NULL,
    -- 步骤级消息：assistant 的 tool_calls / tool 结果的 call id 与工具名。
    tool_calls  jsonb,
    tool_call_id text,
    name        text,
    usage       jsonb,
    meta        jsonb,
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS engine_messages_thread_ordinal_idx
    ON engine_messages (thread_id, ordinal);

CREATE INDEX IF NOT EXISTS engine_messages_run_idx
    ON engine_messages (run_id);

-- 运行事件：bigserial id 同时是 SSE 的 Last-Event-ID 游标。
CREATE TABLE IF NOT EXISTS engine_events (
    id          bigserial PRIMARY KEY,
    run_id      text NOT NULL REFERENCES engine_runs(id) ON DELETE CASCADE,
    type        text NOT NULL,
    data        jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS engine_events_run_id_idx
    ON engine_events (run_id, id);

-- 长期记忆：按工作区保存的事实/偏好，模型通过 save_memory / search_memories 工具读写，
-- 每次运行前按最近使用时间注入系统提示。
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

-- 超大工具输出落盘：完整原文存这里，模型只看到头尾 + read_tool_output(id)。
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

-- ----------------------------- 基础设施 infra_* -------------------------------

-- 可开关的 HTTP 请求日志。默认只记录 LLM 调用（kind = 'llm'），
-- 表结构保持通用，后续可扩展到其它 HTTP 请求。run_id / thread_id 不设外键，
-- 这样运行记录被删除后日志仍可按保留策略保留。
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
