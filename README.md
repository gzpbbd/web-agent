# web-agent

按 [架构文档.txt](./架构文档.txt) 的分层，从零实现的 agent 平台。**v1 只做一条真正跑通的链路**：管理端 + Agent 引擎端 + Vue 3 前端，真实模型（DeepSeek / 智谱 GLM）通过 ReAct 循环调用工作区工具并给出最终回答。

旧原型保留在 `archive/web-agent-v0.1` 分支。

文档索引见 [docs/index.md](docs/index.md)（Wiki 形式 + `pnpm docs:check` 校验）；v1 设计取舍见 [docs/design-decisions.md](docs/design-decisions.md)。

![首页：纯输入框 + 工作区/模型下拉](docs/screenshots/home.png)

![真实 DeepSeek ReAct 工具调用：write_file → read_file](docs/screenshots/chat.png)

> 截图随界面调整可能过期，以实际运行界面为准。

## v1 实现了什么

- **两个用户账号**：`admin_users` 里种子写入 Alice（`usr_alice`）和 Bob（`usr_bob`）。前端左下角切换账号，管理端按 `x-user-id` 区分所有权；两个用户的工作区、会话、模型配置互不可见。
- **多模型配置**：`config/providers.json` 声明 provider（`baseUrl` + `apiKeyEnv` + 模型列表），管理端启动时按 `.env` 里的 key 为 Alice / Bob 各 seed 一份 `admin_models` 行。内置 DeepSeek（`deepseek-flash`）与智谱 GLM（`glm-5.2`，Coding Plan 的 OpenAI 兼容端点）；新增模型只改 JSON，不改代码。API key 不会返回给浏览器。
- **工作区**：`admin_workspaces` 保存名称和本机目录。创建时只填一个**已存在文件夹的绝对路径**（不填名称、不自动建目录）；名称默认取文件夹名，创建后可在左侧工作区行内重命名（悬停/选中时点铅笔，Enter 保存、Esc 取消）。侧栏按工作区分组展示会话。
- **首页 = 纯输入框新会话入口**：打开或刷新页面后主区域只有居中的输入框（没有大标题、示例卡片，也不自动打开旧会话）；输入框内嵌**工作区**与**模型**下拉。工作区下拉包含 `＋ 新建工作区…`，选模型后每条消息按当前模型配置执行（模型快照存到本次 run 上）。旧会话只从左侧点开。
- **会话 URL**：`/` 是新会话首页，`/c/<conversationId>` 直达会话。选中/新建会话同步 `history.pushState`，后退/前进由 `popstate` 恢复，链接可分享、可收藏。
- **真正的 ReAct loop**：`AgentLoop` → 真实模型返回 `tool_calls` → `ToolRegistry` 执行工具 → 工具结果作为 `tool` 消息回填 → 模型下一步继续，直到最终文本。和 Codex / dsh 一样默认**不设步数上限**；`AGENT_MAX_STEPS>0` 时才作为可选的成本闸门（到上限优雅停止）。
- **四个工作区工具**：
  - `read_file`：带行号读取工作区内文本文件，支持 `start_line` / `limit`
  - `write_file`：创建 / 覆盖 / 追加文件，自动建父目录
  - `search_files`：不区分大小写搜索文件名与文本内容，返回相对路径、行号和匹配行
  - `run_shell`：在当前工作区目录执行 shell 命令，返回退出码、stdout、stderr，默认 30s 超时
- **对话持久化与流式**：消息、run、工具轨迹、token 用量都在 PostgreSQL；SSE 事件用 `engine_events.id` 作为 id 支持 `Last-Event-ID` 断点续传；流式增量由 `DeltaBatcher` 按 80ms / 256 字符合并落库，避免每个 token 一行；已打开的会话切走再回来会从 `activeRun` 恢复正在生成的回复。
- **DSH 风格界面**：浅色工作台、侧栏工作区 / 会话、阅读列、圆角输入区、工具调用卡片、Markdown 代码块复制、停止生成、移动端布局。

## v2 实现了什么

- **自动上下文压缩**：每次 run 构造上下文前估算 token 压力，超过 `模型窗口 × 0.8 − 预留` 时把较早的“已回答历史”交给同一模型摘要成检查点（`engine_threads.compaction_summary` + `compacted_through_ordinal`），后续只发送摘要 + 未覆盖消息；压缩时保留最近 6 条原文、不拆散一轮对话、不碰当前输入。详情见 [docs/features/context-compaction.md](docs/features/context-compaction.md)。
- **长期记忆**：`engine_memories` 按工作区保存稳定事实/偏好；模型通过 `save_memory` / `search_memories` 工具读写，每次 run 前按最近使用时间注入 system prompt（限 12 条 / 4000 字符）。详情见 [docs/features/memory.md](docs/features/memory.md)。
- **可开关的 HTTP 请求日志**：`HTTP_LOG_ENABLED=true` 时记录发给 LLM 的 URL、脱敏请求头、请求体、响应状态/响应体、耗时到 `infra_http_logs`；有界队列 + 批量异步写入，不阻塞模型调用；`GET /api/http-logs?runId=` 按会话归属查询。详情见 [docs/features/http-request-logs.md](docs/features/http-request-logs.md)。
- **Wiki 文档体系**：`docs/index.md` 是总索引，文档间用 `[[相对路径|标题]]` 链接，`pnpm docs:check` 校验链接与登记。

## v4 实现了什么

- **Run 租约与僵尸回收**：`engine_runs.heartbeat_at` / `lease_expires_at`，worker 每 10s 续租；过期的 running run 由 reaper 标 `failed` 并追加 `run.failed`，避免 worker 崩溃后会话永久卡死。
- **模型 step 边界重试**：结构化 `ModelRequestError`（429/5xx/超时/传输/空响应/上下文超限），指数退避 + jitter + `Retry-After`；半截输出不重试；重试事件 `model.retry` 可观测。
- **步骤级工具消息落库**：`engine_messages` 支持 `tool` 角色与 `tool_calls`，assistant 步骤与工具结果即时入库；v5 起每个步骤的叙述文本与 `meta.tools` 都存在该步骤行上，`/messages` 按 ordinal 返回步骤，UI 以「文字 → 工具卡片 → 文字 → 工具卡片 …」的顺序还原执行过程。
- **maxSteps 优雅停止（可选）**：`AGENT_MAX_STEPS` 默认 `0`（不限制）；设为正数时到上限不再 throw，保留部分回答 + `meta.stopReason="max_steps"`，run 正常完成。
- **工具执行管线**：通用超时（`Promise.race` 兜底）、结构化错误码、`realpath` 符号链接守卫、只读工具并行、超大输出落盘（`engine_tool_outputs` + `read_tool_output`）、重复调用提醒（3/5/8）。
- **压缩补强**：`CONTEXT_WINDOW_EXCEEDED` 强制压缩重试一次、摘要失败 3 次熔断、工具结果剪枝；system prompt 与摘要/记忆分离以稳定 prefix cache。
- 详情见 [docs/features/stability.md](docs/features/stability.md)。

## v5 实现了什么

- **更多工具**：新增 `edit_file`（精确替换）、`apply_patch`（Codex 风格多文件补丁）、`glob`、`grep`、`todo_write`（计划/待办）；所有路径工具继续走 `realpath` 守卫。
- **权限与审批**：三档模式 `full-access` / `auto` / `manual`；审批请求落 `engine_approvals` 并轮询，跨实例可恢复；危险命令在 auto/manual 直接拒绝；`engine_audit_logs` 记录 allow/ask/deny。
- **计划面板**：`todo_write` 写入 `engine_threads.plan`，系统提示注入当前计划，UI 显示完成进度。
- **提示词重写**：参考 Codex / dsh / cc-haha，覆盖环境、沟通、任务执行、工具使用、编码规范、上下文/记忆、安全与最终回答；稳定 system prompt + 动态 context message。
- **子智能体**：`spawn_agent` / `wait_agent` / `send_input` / `close_agent`；子智能体有独立上下文（隐藏线程），继承父级模型与权限模式，深度 1 层、每个父级最多 3 个并发，父 run 结束时取消未完成的子智能体。
- **长命令与后台进程**：`run_shell background=true` 立即返回 `processId`，`read_process` 按游标读取新输出 / 等待结束，`kill_process` 终止进程树；安装依赖、开发服务器可以跨 run 存活。
- **`ask_user` 提问**：agent 需要用户拍板时在**输入区**弹出提问卡（dsh / codex 风格：选项带说明 + 必有的自由输入，支持 1–3 题、多选、跳过），结构化答案作为工具结果返回；提问独立存 `engine_user_questions` + `question.*` 事件（不再复用审批），详见 [docs/features/ask-user.md](docs/features/ask-user.md)。
- **执行轨迹与导出**：会话头部 / 每条回复可打开轨迹抽屉：步骤时间线、完整消息（含工具步骤）、LLM 请求体（HTTP 日志开启时为真实请求体，否则由消息重建并标注）、HTTP 请求/响应、子智能体；支持下载 `llm-request.json`、复制 JSON、复制 curl。
- **会话分叉**：整段分叉或从某条消息“从此分叉”；引擎事务复制线程 / 设备 / 消息，分叉点自动对齐到 user 或最终回答边界。
- **文件上传**：输入框回形针或拖拽上传（multipart），写入工作区 `.web-agent/uploads/<会话>/`，附件路径随 user 消息持久化并发送给 agent；未发送的附件可移除。
- **复杂任务基准**：`scripts/benchmark-blog.ts` 让 agent 在空工作区从零实现 Vue 3 + Express + SQLite 的个人博客并本地启动，预算 1000 步 / 30 分钟，GLM-5.4；自动校验文件、接口、登录写入、持久化、前端构建与截图，见 [docs/benchmarks/blog-task.md](docs/benchmarks/blog-task.md)。
- 详情见 [docs/features/permissions.md](docs/features/permissions.md)、[docs/features/tools.md](docs/features/tools.md)、[docs/features/subagents.md](docs/features/subagents.md)、[docs/features/interaction.md](docs/features/interaction.md)。

## v6 实现了什么

- **账号系统**：邮箱验证码注册（SMTP 未配置时 dev 模式回显验证码）、用户名或邮箱 + 密码登录、HttpOnly 会话 cookie（`wa_session`，服务端只存 sha256）、退出登录、修改密码、忘记密码（邮箱验证码重置后吊销全部会话）；scrypt 密码哈希、登录限流、验证码 10 分钟 / 5 次尝试 / 用后即焚。详见 [docs/features/accounts.md](docs/features/accounts.md)。
- **每账号模型配置**：设置页「模型」增 / 改 / 删自己的 OpenAI 兼容模型（名称、模型 ID、Base URL、API Key、上下文窗口）；API 只回打码的 `apiKeyHint`，编辑时 key 留空不改；仍被会话引用的模型返回 409 `MODEL_IN_USE`。详见 [docs/features/models.md](docs/features/models.md)。
- **对话交互对齐 codex / dsh**：消息显示时间（`今天 HH:mm`，悬停看完整时间）；「分叉」移到 assistant 回答底部（不再挂在 user 消息下）；最新一轮回答支持「重新生成」（保留用户消息、替换上一轮回答）；整窗口拖拽上传文件（遮罩提示，松手即传）；侧栏会话行支持行内重命名 / 删除；会话头部可导出 Markdown。
- **新账号引导**：新注册账号没有模型 / 工作区时，首页给一条引导（「去添加模型」直接打开设置 → 模型 / 「新建工作区」）。
- 详情见 [docs/features/accounts.md](docs/features/accounts.md)、[docs/features/models.md](docs/features/models.md)、[docs/features/interaction.md](docs/features/interaction.md)。

## v7 实现了什么

- **项目指令（AGENTS.md / CLAUDE.md）**：不设 `.web-agent/` 专属目录，直接扫描 codex / dsh / claude-code 的既有位置——用户级 `~/.agents/AGENTS.md`、`~/.codex/AGENTS.md`、`~/.claude/CLAUDE.md`、`~/.dsh/AGENTS.md`；项目级从 `.git` 根逐层向下到工作区，每层取 `AGENTS.override.md` > `AGENTS.md` > `CLAUDE.md` 再加 `AGENTS.local.md` / `CLAUDE.local.md`；内容去重、合计 24,000 字符预算，注入每轮上下文消息的 `## 项目指令` 段。
- **技能（SKILL.md）**：扫描 `<工作区>/.agents|.claude|.codex|.dsh/skills` 与 `~/.agents|.claude|.codex|.dsh/skills` 下的 `<name>/SKILL.md`（frontmatter 取 `name` / `description`，项目优先、同名先到先得）；目录（最多 60 个）注入上下文 `## 可用技能`，全文由只读工具 `skill(name)` 按需加载（最多 24k 字符）——渐进式披露。
- **MCP 客户端**：基于官方 SDK `@modelcontextprotocol/sdk`（stdio + Streamable HTTP）；配置发现 `~/.claude.json`、`~/.codex/config.toml`（`[mcp_servers.*]`，支持 `bearer_token_env_var`）、`~/.cursor/mcp.json`、`<工作区>/.mcp.json`、`.cursor/mcp.json`、`.vscode/mcp.json`，项目级覆盖用户级；工具以 `mcp__<server>__<tool>` 暴露，连接按 `(server, 配置)` 缓存、失败不缓存并在上下文里告知模型；按非只读走权限管线。
- **定时任务**：`engine_scheduled_tasks`（迁移 `007`），任务绑定会话；5 段 cron + IANA 时区（自实现解析与时区换算）；`ScheduleRunner` 每 15s 扫描，用 `next_run_at` 乐观更新 claim（多实例不重复触发），到点在会话里发 `[定时任务] 标题\n\nprompt` 用户消息并创建普通 run（模型 / 权限用任务创建时的快照），会话忙时 60 秒后重试。工具 `schedule_create / schedule_list / schedule_update / schedule_delete`；管理端 `GET /api/conversations/:id/schedules`、`PATCH/DELETE /api/schedules/:id`；会话顶部 `SchedulePanel` 可暂停 / 恢复 / 删除。
- **`ask_user` 提问卡（对齐 dsh / codex）**：提问不再复用 `engine_approvals` 与全屏审批弹窗，改为 `engine_user_questions`（迁移 `008`）+ `question.requested / answered / skipped / expired` 事件；工具入参升级为 `questions[1–3]`（`id / header / question / options[{label, description}] / multiSelect`），答案结构化为 `{id, selected[], custom}`；前端 `QuestionComposer` 占住输入区（一题一屏 `1 / N`、多选、自由输入“其他”、跳过提问 / 上一题 / 下一题 / 提交回答），对话与上文始终可见。
- 详情见 [docs/features/instructions-skills.md](docs/features/instructions-skills.md)、[docs/features/mcp.md](docs/features/mcp.md)、[docs/features/schedules.md](docs/features/schedules.md)、[docs/features/ask-user.md](docs/features/ask-user.md)。

## v8 实现了什么

- **手机 / PC 一套响应式界面**：≤900px 侧栏变抽屉（点遮罩关闭）、头部出现菜单按钮；≤720px 输入区换成「胶囊 chip 一行 + 右侧固定发送」（对齐 DeepSeek 移动端：附件圆钮 + 工作区 / 模型 / 权限 pill，放不下时横滑、右缘渐隐；顺序 附件→工作区→模型→权限），输入框字号 16px（iOS 聚焦不再放大页面），轨迹抽屉 tab 横向滚动不换行；≤620px 消息底部「时间 / 模型 / token」与操作按钮分成两行，操作按钮常显；设置弹窗在手机上变成底部卡片 + 顶部横排 tab；触控目标放大到 36–40px。
- **计划条挂在输入区上方**：`todo_write` 的计划不再占对话顶部，而是在输入区上方一条胶囊「◐ 计划 1/3 · 当前步骤」，点一下向上展开完整清单（完成划线、可滚动），切会话自动收起。
- **添加模型：先选厂商，再填 Key**：`config/model-providers.json` 预设 9 家（DeepSeek / 智谱 BigModel / 智谱 GLM Coding Plan / 阿里云百炼 / Kimi / 硅基流动 / OpenRouter / OpenAI / 自定义 OpenAI 兼容）；选中后 Base URL 与默认上下文窗口自动带出，填 API Key 点「拉取模型列表」调厂商 `GET /models`（`POST /api/models/discover`），点一个模型自动填好 模型 ID / 显示名称 / 上下文窗口；拉取失败回退预设并提示厂商报错。
- **刘海屏 / 软键盘适配**：`viewport-fit=cover` + `env(safe-area-inset-*)` 变量用于头部、输入区、侧栏与弹层；整屏高度用 `100dvh`；`interactive-widget=resizes-content` 让 Android 软键盘弹出时压缩布局而不是盖住输入框。
- **PWA**：`public/manifest.webmanifest`（standalone、theme_color、192 / 512 / maskable 图标，由 `scripts/make-pwa-icons.py` 按 favicon 几何生成）；手写 `public/sw.js`（导航 network-first 回退缓存的 `index.html`，同源静态资源 stale-while-revalidate，**永不缓存 `/api`**）；仅在 生产构建 + 安全上下文 注册；账号菜单提供「安装到主屏幕」（Chromium）或 iOS「添加到主屏幕…」提示；离线打开显示“当前处于离线状态”并在网络恢复后自动重连。
- **局域网手机访问**：`WEB_HOST=0.0.0.0 pnpm --filter @web-agent/web dev` 后，用 `http://<电脑 WLAN IP>:5173` 在手机浏览器打开（管理端 / 网关仍只监听 `127.0.0.1`，由 Vite 代理转发）。
- 详情见 [docs/features/mobile-pwa.md](docs/features/mobile-pwa.md)。

## v9 实现了什么

- **公网部署**：`deploy/docker-compose.yml` 一套编排（postgres / redis / admin / engine×2 / gateway / web / 公开 runner / 私有 runner 示例 / 可选 caddy）；`deploy/nginx-agent.conf`（宿主机 nginx + certbot）与 `deploy/Caddyfile`（无 nginx 时自动 HTTPS；无域名可走 HTTP）；`.env.production.example` + `scripts/deploy.sh`；文档 [docs/deployment.md](docs/deployment.md)。
- **安全加固**（[docs/security.md](docs/security.md)）：生产环境硬性校验（禁 header 鉴权、强制 Secure Cookie、内部 token / 设备密钥不得用默认值、不 seed 演示账号、`LOCAL_DEVICE_ENABLED=false`、`MCP_ENABLED=false`）；管理员引导账号；落库限流（登录 IP/账号、发码、注册、全站 API）+ `admin_rate_limits`；SSRF 收口（模型 baseUrl / discover 只允许公网 https）；安全响应头 + CSP；`admin_security_events` 审计 + pino 日志 + nginx 日志。
- **公开 / 私有 runner**：设备分 private / public（仅管理员可建公开设备）；公开 runner 上每个账号用 `<工作区根>/<用户名>` 子目录，容器内按账号 Linux uid 隔离执行（`run_shell` 以该 uid 运行），compose 限额 cpus/memory/pids；用户可注册自己的私有 runner，一个 runner 进程支持多账号连接（`--token` 重复 / `--config runner.json`）。

## v10 实现了什么

- **模型按厂商归组**：`admin_models.provider`（迁移 `010`），设置页「模型」按厂商分组（名称 / 模型数 / Base URL）。
- **批量添加模型**：拉取厂商模型列表后多选（筛选 / 全选 / 清空）一次加入；上下文窗口按模型取值（厂商返回的 `context_window` → `config/model-providers.json` 的 `modelContextWindows` → 厂商默认值）。
- **设备改名**：设备列表行内重命名（`PATCH /api/devices/:id`，仅设备所有者可改）。
- **创建工作区的目录选择器**：点「浏览…」遍历设备上的文件夹（`GET /api/devices/:id/directories` → 引擎 → runner 的 `list_directory`，仅私有设备 / 本机设备），不用手输路径；公开设备仍自动分配 `<根>/<用户名>`。
- **thinking 模型不再 400**：捕获并回传 `reasoning_content`（DeepSeek / GLM 带 tool_calls 的多轮请求必须原样带回），随消息存 `meta.reasoning`，同时用于上下文压缩与轨迹重建；前端把思考原文显示成默认收起的「思考过程」块。
- **交互细节**：模态框焦点陷阱（`v-focus-trap`：Tab 不逃出弹层、关闭还焦点）、权限选项带说明文案、执行轨迹文案全中文、账号菜单键盘可用、未登录首屏不再刷 401 控制台错误。
- **移动端触屏**：图标按钮放大到 36–44px、侧栏行内操作常显（触屏没有 hover）。

### v1 明确不在范围内

设备接入端（已从当前版本移除）、做梦机制、插件 / hooks（MCP、Skill 已在 v7 补齐）、OAuth 第三方登录、多引擎实例压测、生产部署。
（v1–v5 的用户切换只是本地开发用的账号选择器；v6 起换成了正式的邮箱验证码注册 + 密码登录 + HttpOnly 会话 cookie。）

## 分层架构

```text
┌──────────────────────────────────────────────────────────────────────┐
│ apps/web · Vue 3 + TypeScript（127.0.0.1:5173）                      │
│   工作区侧栏 / 会话 / 流式对话 / 工具卡片 / 用户切换 / 工作区+模型选择 │
└───────────────────────────────┬──────────────────────────────────────┘
                                │ /api/* 同源请求（x-user-id 选择种子用户）
┌───────────────────────────────▼──────────────────────────────────────┐
│ apps/admin · 管理端 Fastify（127.0.0.1:4300）                        │
│   admin_users / admin_models / admin_workspaces / admin_conversations │
│   账号与模型配置、工作区目录、会话索引、公共 BFF、SSE 透传              │
└───────────────────────────────┬──────────────────────────────────────┘
                                │ 内部 HTTP + x-engine-token
┌───────────────────────────────▼──────────────────────────────────────┐
│ apps/engine · Agent 引擎端 Fastify（127.0.0.1:4100）                 │
│   AgentLoop（domain）→ ModelProvider / ToolRegistry                  │
│   RunWorker：DB 抢占队列 → 真实模型调用 → 工具执行 → 事件写库         │
│   engine_threads / engine_runs / engine_messages / engine_events     │
└───────────────────────────────┬──────────────────────────────────────┘
                                │
                  PostgreSQL 16（单一实例，前后缀隔离）
```

| 包 | 职责 | 关键文件 |
| --- | --- | --- |
| `apps/admin` | 用户 / 模型 / 工作区 / 会话索引；seed；调用引擎并透传 SSE | `application/chat-service.ts`、`infrastructure/admin-store.ts`、`http/server.ts` |
| `apps/engine` | ReAct 循环、OpenAI 适配器、工具注册表与四个工具、运行队列、事件流 | `domain/agent-loop.ts`、`application/run-worker.ts`、`infrastructure/tools/builtin.ts` |
| `apps/gateway` | 设备网关：持有 Runner 的 WebSocket，经 Redis 在任意引擎节点与任意设备之间中转工具调用 | `src/index.ts`、`src/runner-connections.ts` |
| `apps/runner` | 装在用户电脑 / 服务器上的执行器：出站连网关，复用引擎的四个工具在本地目录执行 | `src/index.ts` |
| `apps/web` | Vue 3 + TypeScript 对话工作台 | `stores/chat.ts`、`components/Composer.vue`、`components/AppSidebar.vue` |
| `packages/contracts` | DTO、Zod 请求校验、SSE 事件联合类型 | `src/index.ts` |
| `packages/database` | 连接池、SQL 迁移、advisory lock 迁移运行器 | `src/migrations/001_init.sql` |

### 一次对话的数据流

1. 浏览器在输入框选好工作区、模型，发送消息。
2. 管理端校验用户、工作区、会话、模型归属，把消息和当前模型的 **OpenAI 兼容配置快照**（baseUrl / apiKey / model，模型行来自 `config/providers.json` 的 provider 目录）作为内部请求发给引擎。
3. 引擎在同一个事务写入 `engine_runs(queued)` 和用户消息；部分唯一索引保证一个会话同时只有一个活动 run。
4. 引擎内的 `RunWorker` 用 `FOR UPDATE SKIP LOCKED` 领取 queued run，构造系统提示（工作区路径、平台、工具使用规则）并把历史消息发给模型。
5. `OpenAICompatibleProvider` 以 `stream: true` 调用 `{base_url}/chat/completions`，增量解析 `delta.content` 与 `delta.tool_calls`。
6. 模型返回 tool call 时，`AgentLoop` 调 `ToolRegistry` 执行工具（cwd 为工作区目录），写 `tool.started` / `tool.finished` 事件，把结果回填为 `role: tool` 消息后再次调模型。
7. 最终 assistant 消息、run completed 状态与 `run.completed` 事件在同一事务提交；浏览器通过 SSE 实时看到 `message.delta`（增量先在内存合并，每 80ms / 256 字符写一条），完成后刷新消息列表得到最终工具轨迹。
8. 浏览器或引擎重连时，`Last-Event-ID`（数值等于 `engine_events.id`）让 SSE 只回放更大的事件。
9. 浏览器 `EventSource` 不能设置自定义请求头，所以只有 SSE 路由额外接受 events URL 上的 `?userId=`（其他接口仍用 `x-user-id`）；它和普通接口一样校验会话归属，避免 Bob 的事件流被当成默认 Alice 而 404。
10. run 进入终态时，`model_config.apiKey` 会被置空；只保留 baseUrl / model 便于追溯。
11. **压缩**：每次 run 前按 token 估算检查压力；超过阈值就把较早的已回答历史交给同一模型摘要，写入 `engine_threads`，后续用摘要 + 未覆盖消息构造上下文，并追加 `context.compacted` 事件。
12. **记忆**：每次 run 前把当前工作区的长期记忆注入 system prompt；模型可调用 `save_memory` / `search_memories` 读写 `engine_memories`。
13. **请求日志**：`HTTP_LOG_ENABLED=true` 时，OpenAI 适配器捕获请求/响应，经脱敏与截断后由 `HttpLogRecorder` 异步批量写入 `infra_http_logs`。
14. **租约**：worker 领取 run 时写入租约并每 10s 心跳；过期 running run 由 reaper 标 failed。
15. **重试**：模型步骤失败按错误类型在 step 边界重试（默认最多 5 次），`model.retry` 事件只用于观测。
16. **步骤持久化**：assistant 的 tool_calls 与每个工具结果即时写入 `engine_messages`，下一轮历史包含它们。
17. **溢出恢复**：上下文超限先强制压缩再重跑一次；仍失败才失败。

> 引擎进程只保留当前 run 的 `AbortController`，可恢复数据都在 PostgreSQL。多引擎实例可同时领取不同 run；queued run 会保留，running run 由租约回收。

### 多设备：Runner 与设备网关

一个会话可以挂多台设备，Agent 自己决定每次工具调用发往哪台：

```
浏览器 ─▶ admin ─▶ engine ×N（无状态）──Redis──▶ gateway ×N ──WebSocket──▶ Runner（用户电脑 / 服务器）
                        │                                        每台设备一个 Runner，出站连接，穿透 NAT
                        └──▶ PostgreSQL（会话 / 设备 / 运行 / 事件）
```

- **概念**：`Device` = 一台机器；`Workspace` = 某台设备上的一个目录（`device_id + path`）；会话通过 `engine_thread_devices` 挂多台设备，**每台设备在一个会话里只对应一个工作目录**，`is_primary` 的是默认目标。
- **本机设备**：每个用户自动拥有 `dev_local:<userId>`（引擎所在电脑），工具在引擎进程内直接执行，不需要 Runner，现有用法不变。
- **注册设备的用户流程**：侧栏「设备」→ 添加设备（起个名字）→ 对话框给出启动命令 → 在目标机器上运行 → Runner 出站连到网关 → 对话框自动变成「已上线」→ 新建工作区时就能选这台设备。凭证关闭对话框后也能在设备列表里点 `>_` 重新查看。
  - 电脑 / 服务器：`npx -y web-agent-runner --server <网关地址> --token dvt_...`（Node.js ≥ 18，不需要克隆仓库；公网 npm 包 [`web-agent-runner`](https://www.npmjs.com/package/web-agent-runner)，源码在 `apps/runner`，`pnpm runner:build` / `pnpm runner:pack` 构建打包）
  - Linux 容器：对话框里给出「① 构建镜像（只需一次）② 启动」两条命令（`docker build -t web-agent-runner -f apps/runner/Dockerfile .`，拉不到 Docker Hub 时加 `--build-arg NODE_IMAGE=node:22-slim`）；容器里的 `/data` 就是这台设备的工作目录。
  - 网关地址：本地开发是 `ws://127.0.0.1:4200/runner`；公网部署配置 `GATEWAY_PUBLIC_URL=wss://<域名>/runner`，对话框会自动使用，见 [docs/deployment.md](docs/deployment.md)。
- **发布 Runner 新版本**（GitHub Actions Trusted Publishing，不需要 npm token）：
  1. 改 `apps/runner/package.json` 的 `version`（如 `0.1.1`），提交并推送到 `master`
  2. 打同名 tag：`git tag runner-v0.1.1 && git push origin runner-v0.1.1`
  3. [`.github/workflows/release-runner.yml`](.github/workflows/release-runner.yml) 自动构建、校验 tag 与版本一致、用 OIDC 身份 `npm publish --provenance`

  npm 包的 Settings → Trusted publishing 需登记：`gzpbbd/web-agent`，workflow 文件名 `release-runner.yml`（一次性配置）。只想验证流水线不发布：Actions → Run workflow，不勾 `publish`。
- **跨节点调用**：网关把 `device:route:<id> → 网关实例` 写进 Redis（带 TTL 心跳续期）；引擎查路由后把请求 PUBLISH 到该网关的收件箱，网关转给 Runner，结果回到引擎实例的收件箱。因此引擎节点与设备连接可以各自独立扩展，同一用户的设备也不必落在同一节点。
- **Agent 怎么选设备**：系统提示列出设备（名称、id、平台、目录）；四个设备工具多了一个可选参数 `device`（名称或 id），省略时用主设备。未知设备、设备离线、调用超时都以**工具错误**返回，模型可以换设备或询问用户，整个 run 不会因此失败。
- **所有权**：管理端校验会话、工作区、设备属于同一用户；网关校验 token（HMAC）并拒绝已吊销设备；`DELETE /api/devices/:id` 吊销。
- **前端**：侧栏「设备」入口显示在线数；已有会话的输入区只有一个「工作区」入口（`主工作区名 · N 个工作区`），点开列出本会话挂载的工作区（在线/离线/已删除状态、主标记、目录），可「挂载工作区…」（按设备分组选一个工作区）或移除额外挂载的（主工作区不可移除）；侧栏里挂了额外工作区的会话标题后带 `+N` 徽标（hover 看设备与目录）；工具卡片标注「在「<设备名>」」。

端到端检查（不调用模型，需 postgres / redis / gateway / engine 运行）：`pnpm --filter @web-agent/engine smoke:devices`。

### 数据库表

| 前缀 | 表 | 说明 |
| --- | --- | --- |
| `admin_` | `admin_users` | 两个种子账号：Alice、Bob |
| `admin_` | `admin_models` | 按 `config/providers.json` 种子写入的模型（每用户一份，含 key、`context_window`） |
| `admin_` | `admin_workspaces` | 工作区 = 某台设备上的一个目录（`device_id` + `path`） |
| `admin_` | `admin_conversations` | 会话索引：owner、workspace、model、title、更新时间 |
| `engine_` | `engine_devices` | 设备：用户电脑 / 服务器；`kind=local` 为引擎本机，`runner` 经网关接入；吊销与最近在线时间 |
| `engine_` | `engine_thread_devices` | 会话挂载的设备：每台设备在一个会话里对应一个工作区，`is_primary` 为默认目标 |
| `engine_` | `engine_threads` | 线程与工作区路径快照；压缩检查点、`compaction_failures`、`plan`、子智能体关系 |
| `engine_` | `engine_runs` | 运行状态、usage、模型配置快照（终态脱敏 apiKey）、`permission_mode`、租约 |
| `engine_` | `engine_messages` | user / assistant / tool 消息、`ordinal`、`tool_calls`、`tool_call_id`、usage、工具轨迹 meta |
| `engine_` | `engine_events` | 流式事件（bigserial id 即 SSE 游标） |
| `engine_` | `engine_memories` | 长期记忆（按工作区，去重、带 `last_used_at`） |
| `engine_` | `engine_tool_outputs` | 超大工具输出完整原文（模型只看头尾 + `read_tool_output(id)`） |
| `engine_` | `engine_approvals` | 工具审批请求（pending/approved/denied/expired） |
| `engine_` | `engine_audit_logs` | 工具 allow/ask/deny 与审批决定审计 |
| `engine_` | `engine_attachments` | 会话上传文件元数据（文件本体在工作区 `.web-agent/uploads/`） |
| `infra_` | `infra_http_logs` | 可开关的 HTTP 请求日志（脱敏、截断、`kind` 预留扩展） |
| `infra_` | `infra_schema_migrations` | 迁移记录 |

所有表和列都带有 PostgreSQL `COMMENT`（见 `packages/database/src/migrations/002_comments.sql`），在 Navicat 等客户端的“注释”列可以直接看到每张表、每个字段的用途和关联关系。

## 快速开始

环境要求：Node.js ≥ 24、pnpm 10、Docker Desktop（PostgreSQL 16 + Redis 7）、至少一个 provider 的 API key（DeepSeek 或智谱 GLM）。

```powershell
cd D:\code\agent-project\web-agent

pnpm install
pnpm db:up                         # 启动 webagent-postgres + webagent-redis（Docker Desktop 需先运行）
Copy-Item .env.example .env        # 首次；然后填入 DEEPSEEK_API_KEY / GLM_API_KEY（至少一个）

pnpm dev                           # 迁移 + 并行启动 engine / gateway / admin / web
```

打开 **http://127.0.0.1:5173**。默认端口：web `5173`、admin `4300`、engine `4100`、gateway `4200`、Postgres `5432`、Redis `6379`。

首次使用的顺序：

1. 打开页面先到登录页：种子账号 `alice` / `bob`，密码都是 `webagent123`（也可以用邮箱 `alice@web-agent.local` 登录）；或者点「注册」用邮箱验证码注册新账号（没配 SMTP 时验证码直接显示在页面上）。
2. 新账号先去「设置 → 模型」添加一个模型（任意 OpenAI 兼容接口：Base URL + API Key）；左下角头像 → 账号菜单里有「设置」和「退出登录」。
3. 在居中输入框的「工作区」下拉里选 `＋ 新建工作区…`，只填一个已存在文件夹的绝对路径（例如 `D:\code\agent-project\tmp`）→ 创建工作区；名称默认取文件夹名。侧栏顶部也有新建工作区按钮。
4. 工作区创建后，可在左侧工作区行内重命名；在输入框确认 **工作区**、**模型**（种子账号预置 DeepSeek-V4.1-Flash、GLM-5.4、GLM-5.2）。
5. 发送消息，例如：`请用工具看看当前工作区有哪些文件，然后总结。`

- `pnpm dev` 会自动执行迁移；数据库不可用时先确认 `pnpm db:up` 成功、`5432` 没有被占用。
- Windows 可能保留 `4000` 端口，因此管理端默认用 `4300`。修改 `ADMIN_PORT` 时，把 `ADMIN_PROXY_TARGET=http://127.0.0.1:<新端口>` 传给 Vite。
- `pnpm db:down` 停止 PostgreSQL（数据卷保留）。

### 配置与环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DATABASE_URL` | `postgresql://webagent:webagent@127.0.0.1:5432/webagent` | 管理端与引擎共用，表前缀隔离 |
| `ADMIN_PORT` / `ENGINE_PORT` | `4300` / `4100` | 本地监听端口（只绑 `127.0.0.1`） |
| `ENGINE_INTERNAL_TOKEN` | `dev-internal-token` | 管理端 → 引擎的内部凭证；生产必须替换 |
| `REDIS_URL` | `redis://127.0.0.1:6379` | 引擎 ↔ 网关的设备调用总线（路由表 + 请求 / 响应中转） |
| `DEVICE_TOKEN_SECRET` | `dev-device-secret` | Runner 设备凭证的签发 / 校验密钥，引擎与网关必须一致；生产必须替换 |
| `REMOTE_TOOL_TIMEOUT_MS` | `60000` | 单次远程工具调用的最长等待时间 |
| `GATEWAY_PORT` | `4200` | 设备网关 WebSocket 端口（`/runner`） |
| `GATEWAY_PUBLIC_URL` | 空 | 公网部署时网关对外地址 `wss://<域名>/runner`（反向代理终止 TLS）；设备对话框里的 `npx` 命令用它作为 `--server`。留空 = 本地开发 |
| `DEEPSEEK_API_KEY` | 按需 | `config/providers.json` 里 deepseek 的 `apiKeyEnv`；只写入 `.env` 与 `admin_models` |
| `GLM_API_KEY` | 按需 | `config/providers.json` 里 glm 的 `apiKeyEnv`（智谱 Coding Plan） |
| `AGENT_MAX_STEPS` | `0` | ReAct 循环最大步数；`0` = 不限制（与 Codex / dsh 一致），正数是可选成本闸门 |
| `MODEL_TIMEOUT_MS` | `180000` | 单次模型请求超时支持 |
| `ENGINE_WORKER_CONCURRENCY` | `1` | 单引擎进程并发 worker 数 |
| `COMPACT_THRESHOLD_RATIO` | `0.8` | 上下文压缩触发比例 |
| `COMPACT_RESERVE_TOKENS` | `8192` | 压缩阈值预留的余量 token |
| `COMPACT_RETAIN_MESSAGES` | `6` | 压缩时保留的最近已回答消息条数 |
| `COMPACT_TRIGGER_TOKENS` | `0` | >0 时用绝对阈值覆盖比例公式（调试/测试） |
| `COMPACT_MAX_FAILURES` | `3` | 连续摘要失败熔断阈值 |
| `MEMORY_PROMPT_LIMIT` / `MEMORY_PROMPT_MAX_CHARS` | `12` / `4000` | 注入 system prompt 的记忆条数 / 字符上限 |
| `RUN_LEASE_SECONDS` | `60` | run 租约时长 |
| `RUN_HEARTBEAT_MS` | `10000` | run 心跳间隔 |
| `RUN_REAP_INTERVAL_MS` | `30000` | 僵尸 run 回收间隔 |
| `MODEL_MAX_ATTEMPTS` | `5` | 模型步骤最大尝试次数（含首次） |
| `MODEL_RETRY_BASE_MS` / `MODEL_RETRY_MAX_MS` | `500` / `10000` | 重试退避基数 / 上限 |
| `MODEL_RETRY_JITTER` | `0.1` | 重试抖动比例 |
| `TOOL_OUTPUT_SPILL_CHARS` | `8192` | 工具输出落盘阈值 |
| `APPROVAL_TIMEOUT_MS` | `300000` | 手动审批等待超时，超时按拒绝处理 |
| `HTTP_LOG_ENABLED` | `false` | HTTP 请求日志总开关 |
| `HTTP_LOG_MAX_BODY_CHARS` | `5000000` | 请求体/响应体各自截断上限（字符数；按 1M token 上下文折算 ≈ 4M 字符 + 余量，最大 10M） |
| `HTTP_LOG_RETENTION_DAYS` | `3` | 日志保留天数（启动时 + 每 6 小时分批清理；0 = 不清理） |
| `ADMIN_SESSION_DAYS` | `30` | 登录会话 cookie 的有效期（天） |
| `ADMIN_COOKIE_SECURE` | `false` | HTTPS 部署时设为 `true`，会话 cookie 带 `Secure` |
| `ADMIN_ALLOW_HEADER_AUTH` | `true` | 兼容脚本 / 测试的 `x-user-id` 头鉴权（与 SSE `?userId=`）；**公网部署请设 `false`** |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` | 空 / `465` / `true` | 发验证码邮件的 SMTP；`SMTP_HOST` 留空 = dev 模式（验证码打印日志并在响应里回显 `devCode`） |
| `SMTP_USER` / `SMTP_PASS` / `MAIL_FROM` | 空 | SMTP 账号密码与发件人 |
| `SCHEDULER_TICK_MS` | `15000` | v7：定时任务调度器扫描间隔（毫秒，1000–600000） |

provider 的 baseUrl 与模型列表在 `config/providers.json`；缺少某个 `apiKeyEnv` 时对应 provider 会被跳过并打印提示。启动时管理端会 seed：Alice / Bob 两个用户 + 每个用户每个可用模型一行 `admin_models`。修改 `.env` 或 `config/providers.json` 后重启管理端即可同步。

## 工具与安全边界

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `read_file` | `path`, `start_line?`, `limit?` | 读取工作区内文本文件，带行号；默认 400 行，单次最多 2000 行 / 30k 字符 |
| `write_file` | `path`, `content`, `append?` | 在工作区内写入或追加，自动创建父目录 |
| `edit_file` | `path`, `old_string`, `new_string`, `replace_all?` | v5：精确字符串替换；old_string 必须唯一或 replace_all |
| `apply_patch` | `patch` | v5：Codex 风格多文件补丁（Update/Add/Delete），两阶段校验 |
| `search_files` | `query`, `path?`, `max_results?` | 搜索文件名与文本内容，跳过 `.git` / `node_modules` / `dist` 等目录 |
| `glob` | `pattern`, `path?` | v5：按 glob 模式查找文件 |
| `grep` | `pattern`, `path?`, `case_sensitive?`, `max_results?` | v5：正则搜索文件内容，返回 path:line:text |
| `run_shell` | `command`, `timeout_ms?` | 在当前工作区 cwd 下用系统 shell 执行（Windows 为 cmd.exe），返回退出码与输出 |
| `save_memory` | `content` | v2：保存一条工作区长期记忆（≤500 字，按工作区去重） |
| `search_memories` | `query?`, `limit?` | v2：关键词检索工作区长期记忆，返回最近使用的条目 |
| `read_tool_output` | `id`, `offset?`, `limit?` | v4：读取因过长而落盘的工具输出（按会话归属校验） |
| `todo_write` | `todos` | v5：维护计划/待办清单（整体替换），UI 显示进度 |
| `skill` | `name` | v7：加载 `SKILL.md` 全文（技能目录见上下文消息「可用技能」段） |
| `mcp__<server>__<tool>` | 由 MCP 服务器定义 | v7：MCP 工具（官方 SDK 动态发现），按非只读走权限审批 |
| `schedule_create` | `title`, `prompt`, `cron`, `timezone?` | v7：在当前会话创建定时任务（5 段 cron） |
| `schedule_list` | — | v7：列出当前会话的定时任务 |
| `schedule_update` | `id`, `cron?`, `enabled?` | v7：修改 cron 或暂停 / 恢复 |
| `schedule_delete` | `id` | v7：删除当前会话的定时任务 |

- 文件工具会拒绝解析后跳出工作区目录的路径（`../` 等）。
- **v5 三档权限**：`full-access`（不审批）/ `auto`（安全操作自动、危险命令拒绝）/ `manual`（非读操作逐次审批）；审批请求落 `engine_approvals`，危险命令在 auto/manual 直接拒绝。详见 [docs/features/permissions.md](docs/features/permissions.md)。
- 工具调用结果（前 500 字符预览）与工具轨迹会随 assistant 消息持久化到 `meta`，页面显示可展开卡片。
- 每个模型配置的快照存在本次 run 上，所以同一会话下一轮可以切换模型，无需改代码；run 终态后快照里的 apiKey 会被置空。
- 记忆按工作区隔离，不要保存密码/令牌等敏感凭据。
- 开启 `HTTP_LOG_ENABLED` 后，`infra_http_logs` 会保存提示词与响应原文（请求头已脱敏），请按敏感数据管理。
- v4 文件工具会 `realpath` 校验符号链接；`run_shell` 仍不是安全沙箱，只指向信任目录。

## 验证

先让数据库、管理端、引擎端和前端运行（`pnpm dev`）：

```powershell
pnpm typecheck       # 所有包的 tsc / vue-tsc
pnpm docs:check      # Wiki 文档链接与 index.md 登记检查
pnpm test            # docs:check + 引擎/前端单元测试（不调用真实模型）
pnpm test:smoke      # API 端到端：真实模型 + 工具 + 压缩/记忆/HTTP 日志（会消耗 token）
pnpm test:ui         # Playwright 浏览器端到端：真实模型（会消耗 token；需要 Python + Playwright）
pnpm tsx scripts/smoke-subagents.ts            # 子智能体 spawn → wait → 转述（真实模型）
pnpm tsx scripts/smoke-trace-fork-upload.ts    # 上传 → 读取 → 轨迹 → 分叉（真实模型）
pnpm tsx scripts/smoke-v6.ts                   # v7：项目指令 / skill / MCP / 定时任务（真实模型）
python scripts/ui-check-v5.py                  # 轨迹抽屉 / 分叉 / 附件 / ask_user / 审批弹窗（Playwright）
pnpm tsx scripts/smoke-auth-models.ts          # v6 账号 / 登录 / 改密 / 重置 / 模型配置 / 会话管理（8 项）
python scripts/ui-check-v6.py                  # v6 登录 / 注册 / 忘记密码 / 时间 / 分叉 / 重试 / 拖拽 / 导出 / 设置（14 项 Playwright）
python scripts/ui-check-ask-user.py            # ask_user 输入区提问卡：选项 / 多题 / 多选 / 自由输入 / 跳过 / 轨迹（5 项 Playwright）
python scripts/ui-check-v8-mobile.py            # v8 移动端布局（390×844）+ PWA（manifest / Service Worker / 离线重连，9 项 Playwright）
python scripts/ui-check-v9-polish.py            # 输入区胶囊芯片 / 输入区上方计划条 / 选厂商拉模型（真实 DeepSeek Key，4 项 Playwright）
pnpm tsx scripts/benchmark-blog.ts             # 复杂任务基准（最长 30 分钟，真实模型）
```

最近一次验证结果：

- `pnpm typecheck`：7 个包全部通过
- `pnpm docs:check`：21 个文档全部登记、Wiki 链接可解析
- `pnpm test`：**121/121**（引擎 104：ReAct 7、工具 8、OpenAI 适配器 3、DeltaBatcher 5、压缩 9、HTTP 日志 7、记忆 3、重试 5、并行 2、超时 2、落盘 1、realpath 1、权限 6、编辑工具 6、todo 2、子智能体工具 4、子智能体 service 4、ask_user 8、后台进程与编码 4、v7 指令与技能 5、MCP 2、cron 6、定时任务 4；前端 16；runner 1）
- `pnpm test:smoke`：**17/17**，真实模型 + 真实工具调用：
  - DeepSeek run 1：`write_file → read_file`，写出 `hello.txt`，3 步，usage ≈ 4228 tokens
  - DeepSeek run 2：`search_files → run_shell`，并触发 `context.compacted` 检查点事件
  - GLM run：`glm-5.2` 通过 Coding Plan 的 OpenAI 兼容端点完成一次回答
  - 记忆：新会话调用 `save_memory` 保存“最喜欢乌龙茶”，另一个新会话成功召回
  - HTTP 日志：`GET /api/http-logs?runId=` 返回日志，`Authorization: [redacted]`，Bob 读不到 Alice 的日志
  - 工作区按已存在路径创建（名称取文件夹名）、PATCH 改名、不存在的路径被拒绝
  - SSE `Last-Event-ID` 重放、EventSource 无自定义 header 时用 `?userId=` 鉴权、用户隔离、apiKey 不出现在响应中
  - 流式事件合并生效：每个 run 只落 1–2 条 `message.delta`（合并前是每个 token 一条）
  - 终态 run 的 `model_config.apiKey` 已置空，`baseUrl` / `model` 保留（psql 验证）
  - 步骤级消息落库：`engine_messages` 出现 assistant 步骤（叙述文本 + `tool_calls` + `meta.tools`）与 `tool` 结果；`/messages` 按 ordinal 返回步骤，前端按「文字 → 工具 → 文字」渲染
  - 超大输出落盘：10006 字符完整保存到 `engine_tool_outputs`，模型侧收到 5214 字符（头+尾+id），`read_tool_output` 成功读回（psql + API 验证）
  - 僵尸 run 回收：插入租约过期的 running run，reaper 自动标 `failed` 并追加 `run.failed` 事件（psql 验证）
  - 手动审批：manual 模式下 `write_file` 创建 pending 审批，批准后文件落盘、run 完成（API 验证）
  - 危险命令：auto 模式下 `rm -rf /` 被策略拒绝，未产生审批请求（API 验证）
- `pnpm test:ui`：**11/11**，真实浏览器操作：纯输入框首页、输入框里按路径创建工作区、真实模型 `write_file → read_file`、侧栏行内改名（Esc/Enter）、输入框切换工作区/模型、`/c/:id` 刷新保留会话、新会话回到 `/`、后退恢复会话、切换 Bob 验证隔离与 SSE、移动端首页
- `pnpm tsx scripts/smoke-subagents.ts`：真实 GLM-5.4 `spawn_agent → wait_agent`，父级只回复子智能体读到的口令
- `pnpm tsx scripts/smoke-trace-fork-upload.ts`：上传 → `read_file` 读附件 → 轨迹（4 条消息含工具步骤、1 条真实 HTTP 日志、`llmRequest.source=http-log`）→ 分叉到 user 消息 / 整段 / 非法边界 400
- `pnpm tsx scripts/smoke-v6.ts`：真实 GLM-5.4 在临时工作区调 `skill` → `mcp__echo__echo` → `schedule_create`；上下文含 `项目指令（AGENTS.md` 与 `可用技能（skills）`；`llmRequest.tools` 60 个（含 `skill`、`mcp__echo__echo`、`schedule_*`）；任务改为 `* * * * *` 后一分钟内在同会话触发 `[定时任务] …` 用户消息；暂停 / 删除接口生效
- `python scripts/ui-check-v5.py`：**8/8**，附件 chip → agent 读附件 → 轨迹抽屉（步骤 / LLM 请求 / HTTP）→ 头部分叉 → `ask_user` 弹窗回答“蓝色”进入回复 → manual 模式 `write_file` 审批弹窗
- `pnpm tsx scripts/smoke-auth-models.ts`：**8/8**，401 鉴权、用户名 / 邮箱登录、注册验证码建号、改密吊销旧会话、忘记密码重置、退出登录、模型增改删与账号隔离（明文 key 不出服务端）、会话重命名 / 删除隔离
- `python scripts/ui-check-v6.py`：**14/14**，登录页与错密码、邮箱验证码注册 + 新账号引导、账号菜单 / 退出、忘记密码 + 邮箱登录、消息时间、回答下方的分叉与重新生成、从回答分叉、全窗口拖拽上传遮罩、导出 Markdown、侧栏重命名 / 删除、设置页模型增删与账号页
- `python scripts/ui-check-v8-mobile.py`：**9/9**（390×844 手机视口 + `vite preview` 生产构建）：输入区控件同一行且发送贴右、抽屉侧栏、消息底部操作独立成行、轨迹 tab 一行可横滑、设置底部卡片 + 横排 tab、`ask_user` 提问卡（答案入库）；manifest / 图标 / theme-color / apple-touch-icon / `viewport-fit=cover`、Service Worker 注册并接管、断网刷新仍打开 App 外壳且恢复网络自动重连
- `python scripts/ui-check-v9-polish.py`：**4/4**（390×844）：输入区四个控件同一行；计划条贴输入区上方（默认收起、点开向上展开、不在对话顶部）；选厂商 → 填 Key → 真实拉取模型列表 → 选中自动填好 → 保存 → 删除；错 Key 回退预设并带上厂商报错
- `python scripts/ui-check-ask-user.py`：**5/5**（真实 GLM-5.4），`ask_user` 提问卡占住输入区且无弹窗（对话可见）、选选项提交后答案回到回复、轨迹抽屉出现「向用户提问 / 用户已回答」、多题分页 + 多选 + 自由输入写入结构化 `answers`、跳过写入 `skipped`
- `pnpm tsx scripts/benchmark-blog.ts`：**16/16**（GLM-5.4，758s）：agent 用两个子智能体（后端 / 前端）在空工作区从零实现 Vue 3 + Express + SQLite 博客，后台启动服务、curl / node 自测、`npm run build` 通过；截图见 `docs/screenshots/benchmark/`，运行记录见 [docs/benchmarks/blog-task.md](docs/benchmarks/blog-task.md)

测试输出与截图：`.local-artifacts/ui/`、`.local-artifacts/ui-v5/`、`.local-artifacts/ui-ask-user/`、`.local-artifacts/benchmark/`。smoke、UI 与基准测试都会创建测试工作区。

## 目录速览

```text
web-agent/
├─ 架构文档.txt
├─ docker-compose.yml
├─ .env.example
├─ config/providers.json   provider 目录（baseUrl + apiKeyEnv + 模型列表，不含密钥）
├─ apps/
│  ├─ admin/src/
│  │  ├─ application/   chat-service.ts · seed-service.ts
│  │  ├─ domain/        errors.ts · defaults.ts
│  │  ├─ http/          server.ts · validation.ts
│  │  ├─ infrastructure/ admin-store.ts · engine-client.ts · model-catalog.ts
│  │  └─ env.ts · index.ts
│  ├─ gateway/src/     设备网关：Runner WebSocket 接入 + Redis 路由 / 调用中转（index.ts · runner-connections.ts）
│  ├─ runner/          公网 npm 包 web-agent-runner：src/index.ts · scripts/build.mjs（esbuild 单文件）· Dockerfile
│  ├─ engine/src/
│  │  ├─ domain/        agent-loop.ts · model.ts · tools.ts · system-prompt.ts · compaction.ts · permissions.ts · cron.ts
│  │  ├─ application/   run-worker.ts · compaction-service.ts · thread-service.ts · delta-batcher.ts ·
│  │  │                 workspace-context.ts · mcp-manager.ts · schedule-service.ts · schedule-runner.ts
│  │  ├─ infrastructure/ models/openai.ts · persistence/store.ts · tools/builtin.ts ·
│  │  │                 tools/memory.ts · tools/tool-outputs.ts · tools/todo.ts · tools/apply-patch.ts · logging/http-log.ts ·
│  │  │                 tools/skill.ts · tools/schedule.ts
│  │  ├─ http/          server.ts
│  │  ├─ env.ts · index.ts
│  │  └─ test/          agent-loop · tools · openai-provider · delta-batcher · compaction ·
│  │                    http-log · memory-tools · retry · tool-parallel · tool-timeout ·
│  │                    tool-output-spill · realpath · permissions · edit-tools · todo ·
│  │                    shell-background · ask-user · subagent-tools · subagent-service ·
│  │                    workspace-context · mcp-manager · cron · schedule
│  └─ web/src/
│     ├─ api/client.ts · stores/chat.ts · lib/routing.ts · lib/pwa.ts · lib/question.ts
│     ├─ public/        manifest.webmanifest · sw.js · icons/（PWA 图标）· favicon.svg
│     ├─ test/          routing.test.ts · stream-steps.test.ts · question.test.ts · pwa.test.ts
│     ├─ components/    AppSidebar · ChatHeader · ChatView · MessageItem · Composer · QuestionComposer ·
│     │                 ToolTraceList · MarkdownContent · ApprovalDialog · PlanPanel · TraceDrawer · SchedulePanel
│     ├─ lib/markdown.ts · styles/main.css · App.vue
├─ packages/
│  ├─ contracts/        DTO、Zod schema、SSE 事件联合类型
│  └─ database/         pg 连接池、001_init.sql、迁移 CLI
├─ scripts/             smoke.ts · smoke-subagents.ts · smoke-trace-fork-upload.ts · smoke-v6.ts（真实模型 API e2e）·
│                       benchmark-blog.ts（复杂任务基准）· ui-check.py / ui-check-v5.py（Playwright）·
│                       screenshot.py · docs-check.mjs
└─ docs/                 index.md（Wiki 索引）· design-decisions.md · deployment.md（公网部署）·
                         features/*.md（compaction · memory · http-request-logs · stability · instructions-skills · mcp · schedules ·
                         multi-device · permissions · tools · subagents · interaction）·
                         benchmarks/blog-task.md · screenshots/
```

## 下一步

1. 真正的账号登录 / 角色权限（当前只有两个种子用户 + 前端选择器）——**公网部署前的硬门槛**，见 [docs/deployment.md](docs/deployment.md)
2. OS 级沙箱（Windows sandbox / seatbelt / 容器）与细粒度权限（按工具 / 路径 / 设备）
3. 做梦机制、记忆自动抽取（Codex 式两阶段）与记忆管理 UI
4. 插件 / hooks 机制（MCP、Skill 已在 v7 实现）
5. 多设备：Runner 镜像发布到镜像仓库、设备权限审批、远程设备的文件上传（走设备总线）
6. 多实例运行租约、生产部署（当前只有单机部署文档，见 docs/deployment.md）
7. 页面内模型管理（增删 provider / key，当前先通过 config + .env 配置）
8. 基准扩充：更多任务（修复 bug / 跨文件重构）、确定性评测集（录制回放 + 故障注入指标）、子智能体成本预算
