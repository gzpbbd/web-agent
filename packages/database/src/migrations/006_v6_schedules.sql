-- =====================================================================
--  web-agent · v6 定时任务
--  一个定时任务属于某个会话（thread）：到点由引擎在该会话里发一条用户消息、
--  起一个 run（模型/权限用创建任务时的快照），消息和结果就在该会话里。
-- =====================================================================

CREATE TABLE IF NOT EXISTS engine_scheduled_tasks (
    id              text PRIMARY KEY,
    thread_id       text NOT NULL REFERENCES engine_threads(id) ON DELETE CASCADE,
    title           text NOT NULL,
    prompt          text NOT NULL,
    cron            text NOT NULL,
    timezone        text NOT NULL DEFAULT 'Asia/Shanghai',
    enabled         boolean NOT NULL DEFAULT true,
    next_run_at     timestamptz NOT NULL,
    last_run_at     timestamptz,
    last_run_id     text,
    -- 创建时的模型/权限快照（终态 run 会抹掉 apiKey，所以这里单独存一份）
    model_config    jsonb NOT NULL,
    permission_mode text NOT NULL DEFAULT 'auto',
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS engine_scheduled_tasks_due_idx
    ON engine_scheduled_tasks (enabled, next_run_at);
CREATE INDEX IF NOT EXISTS engine_scheduled_tasks_thread_idx
    ON engine_scheduled_tasks (thread_id, created_at);

COMMENT ON TABLE public.engine_scheduled_tasks IS
  '引擎端-定时任务。归属一个会话（thread）；到点由调度器在该会话里创建 run（内容为 [定时任务] 标题 + prompt）。';
COMMENT ON COLUMN public.engine_scheduled_tasks.cron IS
  '5 段 cron：分 时 日 月 周（如 0 9 * * 1-5），按 timezone 解释。';
COMMENT ON COLUMN public.engine_scheduled_tasks.timezone IS
  'IANA 时区，默认 Asia/Shanghai。';
COMMENT ON COLUMN public.engine_scheduled_tasks.next_run_at IS
  '下一次触发时间（UTC）。调度器每次触发后按 cron 重新计算。';
COMMENT ON COLUMN public.engine_scheduled_tasks.last_run_id IS
  '最近一次触发创建的 run。';
COMMENT ON COLUMN public.engine_scheduled_tasks.model_config IS
  '创建任务时的模型配置快照（含 key；终态 engine_runs.model_config 会抹掉 apiKey，所以任务要自己留一份）。';