-- =====================================================================
--  web-agent · 表与列注释
--  PostgreSQL 用 COMMENT ON 添加注释，Navicat 等客户端会在“注释”列显示。
--  注释只是元数据，不改变表结构，可以随时用 COMMENT ON ... IS NULL 删除。
-- =====================================================================

-- ----------------------------- 管理端 admin_* -------------------------------
-- 管理端的业务数据：账号、模型配置、工作区、会话索引。
-- 管理端只读写这些表；对话内容一律通过引擎端 HTTP 接口获取。

COMMENT ON TABLE public.admin_users IS
  '管理端-用户账号。v1 由启动时种子写入 Alice / Bob 两个本地账号，前端用 x-user-id 区分，尚无密码登录。';

COMMENT ON COLUMN public.admin_users.id IS
  '用户 ID，形如 usr_alice。由种子固定写入，便于本地调试。';
COMMENT ON COLUMN public.admin_users.username IS
  '登录名，全局唯一。';
COMMENT ON COLUMN public.admin_users.display_name IS
  '界面显示名，如 Alice。';
COMMENT ON COLUMN public.admin_users.created_at IS
  '创建时间。';


COMMENT ON TABLE public.admin_models IS
  '管理端-用户配置的模型。字段即 OpenAI 兼容格式（base_url + api_key + model），每个用户至少一条。启动时按 .env 的 DEEPSEEK_* 种子写入。';

COMMENT ON COLUMN public.admin_models.id IS
  '模型配置 ID，形如 mdl_<username>_deepseek。';
COMMENT ON COLUMN public.admin_models.user_id IS
  '归属用户 → admin_users.id。每个用户只能用自己名下的模型。';
COMMENT ON COLUMN public.admin_models.name IS
  '界面显示名，如 DeepSeek-V4.1-Flash。';
COMMENT ON COLUMN public.admin_models.base_url IS
  'OpenAI 兼容接口的 base URL，如 https://api.deepseek.com。引擎会请求 {base_url}/chat/completions。';
COMMENT ON COLUMN public.admin_models.api_key IS
  'API Key 明文。仅管理端和引擎端内部使用，绝不返回给浏览器。注意不要外泄。';
COMMENT ON COLUMN public.admin_models.model IS
  '模型 API id，如 deepseek-flash。';
COMMENT ON COLUMN public.admin_models.context_window IS
  '模型上下文窗口大小（token 数），用于自动上下文压缩的阈值计算；默认 128000。';
COMMENT ON COLUMN public.admin_models.created_at IS
  '创建时间。';
COMMENT ON COLUMN public.admin_models.updated_at IS
  '最后更新时间（种子同步时会刷新）。';


COMMENT ON TABLE public.admin_workspaces IS
  '管理端-工作区。一个工作区对应本机一个已存在的文件夹；Agent 的文件工具和 shell 都在这个目录下运行。创建时只填路径，名称默认取文件夹名，可在侧栏改。';

COMMENT ON COLUMN public.admin_workspaces.id IS
  '工作区 ID，形如 ws_xxxxxxxxxxxx。';
COMMENT ON COLUMN public.admin_workspaces.user_id IS
  '归属用户 → admin_users.id。';
COMMENT ON COLUMN public.admin_workspaces.name IS
  '工作区名称，默认为文件夹名，可重命名，不影响目录。';
COMMENT ON COLUMN public.admin_workspaces.path IS
  '本机文件夹的绝对路径。工具的工作目录（cwd）。';
COMMENT ON COLUMN public.admin_workspaces.created_at IS
  '创建时间。';
COMMENT ON COLUMN public.admin_workspaces.updated_at IS
  '最后更新时间（改名时刷新）。';


COMMENT ON TABLE public.admin_conversations IS
  '管理端-会话索引。只记录“这个会话是谁的、在哪个工作区、标题是什么”，不存消息内容。id 与引擎端 engine_threads.id 相同（同一个 UUID 两边各一行）。';

COMMENT ON COLUMN public.admin_conversations.id IS
  '会话 ID（UUID），与 engine_threads.id 相同。';
COMMENT ON COLUMN public.admin_conversations.user_id IS
  '归属用户 → admin_users.id。管理端据此做所有权校验。';
COMMENT ON COLUMN public.admin_conversations.workspace_id IS
  '所属工作区 → admin_workspaces.id。';
COMMENT ON COLUMN public.admin_conversations.model_id IS
  '最近一次发消息使用的模型 → admin_models.id。仅作记录；每次运行实际用的模型快照存在 engine_runs.model_config。';
COMMENT ON COLUMN public.admin_conversations.title IS
  '会话标题。默认“新会话”，首条消息后自动截取前 28 字。';
COMMENT ON COLUMN public.admin_conversations.created_at IS
  '创建时间。';
COMMENT ON COLUMN public.admin_conversations.updated_at IS
  '最后活动时间。侧栏按此倒序排列。';


-- ----------------------------- 引擎端 engine_* -------------------------------
-- Harness 引擎的运行态数据：线程、运行、消息、事件。
-- 由引擎端进程读写；管理端不直接访问，只通过引擎 HTTP 接口间接读取。

COMMENT ON TABLE public.engine_threads IS
  '引擎端-线程（会话在引擎侧的载体）。创建时快照工作区的 id / 名称 / 路径，之后工作区改名不影响历史线程。';

COMMENT ON COLUMN public.engine_threads.id IS
  '线程 ID，与管理端 admin_conversations.id 相同。';
COMMENT ON COLUMN public.engine_threads.workspace_id IS
  '创建时的工作区 ID 快照 → admin_workspaces.id。';
COMMENT ON COLUMN public.engine_threads.workspace_name IS
  '创建时的工作区名称快照。';
COMMENT ON COLUMN public.engine_threads.workspace_path IS
  '创建时的工作区目录快照。工具执行时以此为 cwd。';
COMMENT ON COLUMN public.engine_threads.compaction_summary IS
  '自动上下文压缩生成的检查点摘要；为空表示尚未压缩过。';
COMMENT ON COLUMN public.engine_threads.compacted_through_ordinal IS
  '已被摘要覆盖的最大 engine_messages.ordinal；构造模型上下文时跳过 ordinal 小于等于该值的消息。';
COMMENT ON COLUMN public.engine_threads.compaction_failures IS
  '连续摘要失败次数；达到 COMPACT_MAX_FAILURES 后暂停自动压缩，成功一次或切换模型后恢复。';
COMMENT ON COLUMN public.engine_threads.created_at IS
  '创建时间。';
COMMENT ON COLUMN public.engine_threads.updated_at IS
  '最后活动时间（每次发消息时刷新）。';


COMMENT ON TABLE public.engine_runs IS
  '引擎端-运行。用户每发一条消息产生一个 run，记录一次完整的 ReAct 执行过程。状态流转：queued → running → completed | failed | cancelled。';

COMMENT ON COLUMN public.engine_runs.id IS
  '运行 ID（UUID）。';
COMMENT ON COLUMN public.engine_runs.thread_id IS
  '所属线程 → engine_threads.id。';
COMMENT ON COLUMN public.engine_runs.status IS
  '运行状态：queued（排队中，等待 worker 领取）/ running（执行中）/ completed / failed / cancelled。';
COMMENT ON COLUMN public.engine_runs.error IS
  '失败或中断原因，成功时为空。';
COMMENT ON COLUMN public.engine_runs.usage IS
  '本次运行累计 token 用量（jsonb：promptTokens / completionTokens / totalTokens），跨多个 ReAct 步求和。';
COMMENT ON COLUMN public.engine_runs.model_config IS
  '本次运行使用的模型配置快照（jsonb：id / name / baseUrl / apiKey / model）。发消息那一刻决定，之后改模型配置不影响历史运行。进入终态时 apiKey 会被置空，只保留 baseUrl / model 便于追溯。';
COMMENT ON COLUMN public.engine_runs.created_at IS
  '创建（入队）时间。worker 按 created_at 升序领取。';
COMMENT ON COLUMN public.engine_runs.started_at IS
  'worker 领取并开始执行的时间。';
COMMENT ON COLUMN public.engine_runs.finished_at IS
  '进入终态（completed / failed / cancelled）的时间。';
COMMENT ON COLUMN public.engine_runs.heartbeat_at IS
  'worker 最近一次心跳时间；运行期间定期刷新。';
COMMENT ON COLUMN public.engine_runs.lease_expires_at IS
  '运行租约过期时间；running 且已过期的 run 会被回收为 failed。';


COMMENT ON TABLE public.engine_messages IS
  '引擎端-对话消息。只存最终落盘的 user / assistant 消息；工具调用的中间过程不单独存消息，而是记在 assistant 消息的 meta.tools 里。';

COMMENT ON COLUMN public.engine_messages.id IS
  '消息 ID（UUID）。';
COMMENT ON COLUMN public.engine_messages.thread_id IS
  '所属线程 → engine_threads.id。';
COMMENT ON COLUMN public.engine_messages.ordinal IS
  '全局自增序号。按 thread_id 分组后用 ordinal 排序即对话顺序。';
COMMENT ON COLUMN public.engine_messages.role IS
  '角色：user 或 assistant。';
COMMENT ON COLUMN public.engine_messages.content IS
  '消息文本。assistant 消息为最终回复（流式增量已合并）。';
COMMENT ON COLUMN public.engine_messages.run_id IS
  '产生这条消息的运行 → engine_runs.id。user 消息在创建 run 时写入，assistant 消息在 run 完成时写入。';
COMMENT ON COLUMN public.engine_messages.usage IS
  'token 用量（jsonb），通常与对应 run 的 usage 相同。';
COMMENT ON COLUMN public.engine_messages.meta IS
  'assistant 消息的附加信息（jsonb）：model（模型名）、steps（ReAct 步数）、tools（工具调用轨迹数组：name / arguments / ok / resultPreview / durationMs）、interrupted（是否被中断）。';
COMMENT ON COLUMN public.engine_messages.created_at IS
  '写入时间。';
COMMENT ON COLUMN public.engine_messages.tool_calls IS
  'assistant 步骤消息的 tool_calls 数组（jsonb：id / name / arguments）；只在中途步骤写入。';
COMMENT ON COLUMN public.engine_messages.tool_call_id IS
  'tool 结果消息对应的 tool_call id。';
COMMENT ON COLUMN public.engine_messages.name IS
  'tool 结果消息对应的工具名。';


COMMENT ON TABLE public.engine_events IS
  '引擎端-流式事件。运行过程中每一步都追加一条事件，前端通过 SSE 实时读取并渲染。自增 id 同时作为 SSE 的断点游标（Last-Event-ID）。';

COMMENT ON COLUMN public.engine_events.id IS
  '事件 ID，全局自增 bigint。同时是 SSE 的 id 字段；重连时只回放比 Last-Event-ID 更大的事件。';
COMMENT ON COLUMN public.engine_events.run_id IS
  '所属运行 → engine_runs.id。';
COMMENT ON COLUMN public.engine_events.type IS
  '事件类型：run.started / message.delta（文本增量）/ tool.started / tool.finished / run.completed / run.failed / run.cancelled。终态事件与 run 终态在同一事务提交。';
COMMENT ON COLUMN public.engine_events.data IS
  '事件内容（jsonb）。不同 type 结构不同，如 message.delta 为 {delta}，tool.finished 为 {callId, name, ok, resultPreview, durationMs}。';
COMMENT ON COLUMN public.engine_events.created_at IS
  '产生时间。';


COMMENT ON TABLE public.engine_memories IS
  '引擎端-长期记忆。按工作区保存的稳定事实/偏好；模型通过 save_memory / search_memories 工具读写，运行前按最近使用时间注入系统提示。';

COMMENT ON COLUMN public.engine_memories.id IS
  '记忆 ID（UUID）。';
COMMENT ON COLUMN public.engine_memories.workspace_id IS
  '所属工作区 ID（引擎侧快照，对应 admin_workspaces.id），记忆按工作区隔离。';
COMMENT ON COLUMN public.engine_memories.content IS
  '记忆正文：一条简洁、独立、可复用的事实或偏好。';
COMMENT ON COLUMN public.engine_memories.source_run_id IS
  '写入这条记忆的运行 → engine_runs.id；运行被删除时置空。';
COMMENT ON COLUMN public.engine_memories.created_at IS
  '创建时间。';
COMMENT ON COLUMN public.engine_memories.updated_at IS
  '最后更新时间（重复保存相同内容时刷新）。';
COMMENT ON COLUMN public.engine_memories.last_used_at IS
  '最后一次被注入系统提示的时间；用于排序和后续淘汰策略。';


COMMENT ON TABLE public.engine_tool_outputs IS
  '引擎端-工具输出落盘。超过 TOOL_OUTPUT_SPILL_CHARS 的工具结果完整原文保存在这里，模型只看到头尾与 read_tool_output(id)。';
COMMENT ON COLUMN public.engine_tool_outputs.id IS '输出 ID（UUID），模型用 read_tool_output 读取。';
COMMENT ON COLUMN public.engine_tool_outputs.run_id IS '产生该输出的运行 ID（可为空）。';
COMMENT ON COLUMN public.engine_tool_outputs.thread_id IS '所属会话 ID；读取时校验归属。';
COMMENT ON COLUMN public.engine_tool_outputs.tool_name IS '工具名。';
COMMENT ON COLUMN public.engine_tool_outputs.content IS '完整原文。';
COMMENT ON COLUMN public.engine_tool_outputs.created_at IS '写入时间。';


COMMENT ON TABLE public.infra_http_logs IS
  '基础设施-http 请求日志。默认关闭（HTTP_LOG_ENABLED=false）；开启后记录 LLM 请求的 URL、脱敏后的请求头、请求体、响应状态/响应体、耗时。表结构通用，后续可扩展到其它 HTTP 请求（kind 字段）。';

COMMENT ON COLUMN public.infra_http_logs.id IS
  '日志 ID，全局自增。';
COMMENT ON COLUMN public.infra_http_logs.kind IS
  '请求类型，当前只有 llm；后续扩展其它 HTTP 请求时用于区分。';
COMMENT ON COLUMN public.infra_http_logs.run_id IS
  '关联的运行 ID（可为空；不设外键，便于运行记录删除后仍保留日志）。';
COMMENT ON COLUMN public.infra_http_logs.thread_id IS
  '关联的会话 ID（可为空；不设外键）。';
COMMENT ON COLUMN public.infra_http_logs.method IS
  'HTTP 方法，如 POST。';
COMMENT ON COLUMN public.infra_http_logs.url IS
  '请求 URL（当前为 chat/completions 地址）。';
COMMENT ON COLUMN public.infra_http_logs.request_headers IS
  '请求头（jsonb）；Authorization / api-key / Cookie 等敏感头已脱敏为 [redacted]。';
COMMENT ON COLUMN public.infra_http_logs.request_body IS
  '请求体文本；超过 HTTP_LOG_MAX_BODY_CHARS 时截断。';
COMMENT ON COLUMN public.infra_http_logs.response_status IS
  '响应 HTTP 状态码；网络错误时为空。';
COMMENT ON COLUMN public.infra_http_logs.response_headers IS
  '响应头（jsonb）；敏感头已脱敏。';
COMMENT ON COLUMN public.infra_http_logs.response_body IS
  '响应体文本（流式响应为 SSE 原文）；超过上限时截断。';
COMMENT ON COLUMN public.infra_http_logs.duration_ms IS
  '请求耗时（毫秒），包含流式读取完成的时间。';
COMMENT ON COLUMN public.infra_http_logs.truncated IS
  '请求体或响应体是否被截断。';
COMMENT ON COLUMN public.infra_http_logs.error IS
  '网络错误或流式中断的错误信息；成功时为空。';
COMMENT ON COLUMN public.infra_http_logs.created_at IS
  '日志写入时间；超过 HTTP_LOG_RETENTION_DAYS 的记录会被清理。';


-- ----------------------------- 基础设施 infra_* -------------------------------

COMMENT ON TABLE public.infra_schema_migrations IS
  '迁移记录。每个 *.sql 文件执行成功后记一行；迁移运行器用 PostgreSQL advisory lock 保证多进程同时启动时不会重复执行。';

COMMENT ON COLUMN public.infra_schema_migrations.name IS
  '迁移文件名，如 001_init.sql。';
COMMENT ON COLUMN public.infra_schema_migrations.applied_at IS
  '执行成功时间。';
