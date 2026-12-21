-- =====================================================================
--  web-agent · schema v1
--  一张 PostgreSQL 里，管理端业务表统一使用 admin_ 前缀，
--  Harness 引擎的运行态表统一使用 engine_ 前缀。
-- =====================================================================

-- ----------------------------- 管理端 -------------------------------

CREATE TABLE IF NOT EXISTS admin_users (
    id            text PRIMARY KEY,
    display_name  text NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    last_seen_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS admin_sessions (
    token_hash    text PRIMARY KEY,
    user_id       text NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    created_at    timestamptz NOT NULL DEFAULT now(),
    expires_at    timestamptz NOT NULL,
    last_seen_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS admin_sessions_user_idx
    ON admin_sessions (user_id);

CREATE TABLE IF NOT EXISTS admin_agents (
    id             text PRIMARY KEY,
    user_id        text NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    name           text NOT NULL,
    description    text NOT NULL DEFAULT '',
    system_prompt  text NOT NULL,
    model          text,
    is_default     boolean NOT NULL DEFAULT false,
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now()
);

-- 每个用户最多一个默认 Agent
CREATE UNIQUE INDEX IF NOT EXISTS admin_agents_one_default_per_user
    ON admin_agents (user_id) WHERE is_default;

CREATE TABLE IF NOT EXISTS admin_conversations (
    id          text PRIMARY KEY,
    user_id     text NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    agent_id    text NOT NULL REFERENCES admin_agents(id),
    title       text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS admin_conversations_user_updated_idx
    ON admin_conversations (user_id, updated_at DESC);

-- ----------------------------- 引擎端 -------------------------------

CREATE TABLE IF NOT EXISTS engine_threads (
    id             text PRIMARY KEY,
    agent_id       text NOT NULL,
    agent_name     text NOT NULL,
    system_prompt  text NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS engine_runs (
    id           text PRIMARY KEY,
    thread_id    text NOT NULL REFERENCES engine_threads(id) ON DELETE CASCADE,
    status       text NOT NULL
                 CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
    error        text,
    usage        jsonb,
    created_at   timestamptz NOT NULL DEFAULT now(),
    started_at   timestamptz,
    finished_at  timestamptz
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

CREATE TABLE IF NOT EXISTS engine_events (
    id          bigserial PRIMARY KEY,
    run_id      text NOT NULL REFERENCES engine_runs(id) ON DELETE CASCADE,
    type        text NOT NULL,
    data        jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS engine_events_run_id_idx
    ON engine_events (run_id, id);

CREATE TABLE IF NOT EXISTS engine_devices (
    id            text PRIMARY KEY,
    name          text NOT NULL,
    platform      text NOT NULL,
    capabilities  jsonb NOT NULL DEFAULT '[]'::jsonb,
    status        text NOT NULL DEFAULT 'online' CHECK (status IN ('online', 'offline')),
    last_seen_at  timestamptz NOT NULL DEFAULT now(),
    registered_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS engine_devices_name_platform_idx
    ON engine_devices (name, platform);
