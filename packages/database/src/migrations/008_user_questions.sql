-- =====================================================================
--  web-agent · 用户提问（ask_user）
--  Agent 通过 ask_user 工具向用户提问。问题与答案独立成表，不再复用
--  engine_approvals：审批是“给不给权限”的决策，提问是“用户提供信息”，
--  两者的生命周期、界面与语义都不同。
-- =====================================================================

CREATE TABLE IF NOT EXISTS engine_user_questions (
    id          text PRIMARY KEY,
    run_id      text NOT NULL,
    thread_id   text NOT NULL REFERENCES engine_threads(id) ON DELETE CASCADE,
    questions   jsonb NOT NULL,
    answers     jsonb,
    status      text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'answered', 'skipped', 'expired')),
    reason      text,
    created_at  timestamptz NOT NULL DEFAULT now(),
    answered_at timestamptz
);

CREATE INDEX IF NOT EXISTS engine_user_questions_thread_idx
    ON engine_user_questions (thread_id, created_at DESC);
CREATE INDEX IF NOT EXISTS engine_user_questions_pending_idx
    ON engine_user_questions (status, created_at) WHERE status = 'pending';

COMMENT ON TABLE public.engine_user_questions IS
  'Agent 通过 ask_user 工具向用户提出的问题；用户回答后作为工具结果返回给模型。';
COMMENT ON COLUMN public.engine_user_questions.questions IS
  '问题列表（jsonb）：[{ id, question, header?, options?: [{ label, description? }], multiSelect? }]。';
COMMENT ON COLUMN public.engine_user_questions.answers IS
  '用户回答（jsonb）：[{ id, selected: string[], custom? }]；null 表示尚未回答。';
COMMENT ON COLUMN public.engine_user_questions.status IS
  'pending / answered / skipped / expired。';
COMMENT ON COLUMN public.engine_user_questions.reason IS
  'expired 时的原因（提问超时 / 运行已取消）。';
