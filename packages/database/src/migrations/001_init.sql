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
    finished_at   timestamptz
);

CREATE INDEX IF NOT EXISTS engine_runs_status_created_idx
    ON engine_runs (status, created_at);

-- 一个会话同一时间最多只有一个排队/执行中的 run，由数据库兜底并发保护
CREATE UNIQUE INDEX IF NOT EXISTS engine_runs_one_active_per_thread
    ON engine_runs (thread_id) WHERE status IN ('queued', 'running');

CREATE TABLE IF NOT EXISTS engine_messages (
    id          text PRIMARY KEY,
    thread_id   text NOT NULL REFERENCES engine_threads(id) ON DELETE CASCADE,
    ordinal     bigserial NOT NULL,
    role        text NOT NULL CHECK (role IN ('user', 'assistant')),
    content     text NOT NULL DEFAULT '',
    run_id      text REFERENCES engine_runs(id) ON DELETE SET NULL,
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
