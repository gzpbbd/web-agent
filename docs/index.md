# web-agent 文档索引

本目录采用 Wiki 形式组织：文档是 Markdown 文件，可以放在子文件夹中；文档之间用
`[[相对路径|显示名]]` 链接（路径相对于 `docs/`）。根目录的 `index.md` 是总索引，
实现或修改重要功能时同步更新这里。

校验：`pnpm docs:check`（检查所有 Wiki 链接可解析、所有文档都已登记在本页）。

| 文档 | 位置 | 概要 |
| --- | --- | --- |
| [[project-overview.md|项目速览]] | `project-overview.md` | 面试/讲解用：分层架构、数据流、版本地图、关键取舍、高频问题 |
| [[design-decisions.md|设计取舍]] | `design-decisions.md` | v1 的关键决策：会话 URL、主键、基础字段、事件合并、多模型配置复用 |
| [[features/context-compaction.md|上下文压缩]] | `features/context-compaction.md` | 长对话自动压缩：阈值、摘要检查点、保留近期消息、`context.compacted` 事件 |
| [[features/memory.md|长期记忆]] | `features/memory.md` | `save_memory` / `search_memories` 工具与每次运行前的系统提示注入 |
| [[features/http-request-logs.md|HTTP 请求日志]] | `features/http-request-logs.md` | 可开关的 LLM 请求/响应落库：脱敏、截断、异步批量写入、保留策略 |
| [[features/stability.md|稳定性与准确率]] | `features/stability.md` | v4：run 租约/回收、step 重试、步骤级消息、优雅停止、工具超时/落盘/并行 |
| [[features/multi-device.md|多设备]] | `features/multi-device.md` | v3：Runner + 网关 + Redis 总线、设备凭证、会话挂载、路由与故障语义 |
| [[features/permissions.md|权限与审批]] | `features/permissions.md` | v5：完全访问/自动/手动三档、DB 审批、命令策略、审计 |
| [[features/tools.md|工具体系]] | `features/tools.md` | v5：新增 edit_file/apply_patch/glob/grep/todo_write，结果格式与设备路由 |
| [[features/subagents.md|子智能体]] | `features/subagents.md` | v5：spawn/wait/send/close 子智能体工具、隐藏线程、继承权限、深度/并发限制、进程内执行与清理 |
| [[features/interaction.md|交互：轨迹、分叉、附件、提问]] | `features/interaction.md` | v5：执行轨迹导出（LLM 请求体 / curl）、会话分叉、文件上传、ask_user 提问、后台进程 |
| [[features/ask-user.md|`ask_user` 提问]] | `features/ask-user.md` | v7 后：独立 `engine_user_questions` + `question.*` 事件、结构化 `questions[]` 答案、输入区提问卡（对齐 dsh / codex） |
| [[features/accounts.md|账号与登录]] | `features/accounts.md` | v6：邮箱验证码注册、用户名/邮箱 + 密码登录、HttpOnly 会话 cookie、改密、忘记密码、SMTP 与 dev 模式、鉴权兼容开关 |
| [[features/models.md|每账号模型配置]] | `features/models.md` | v6：账号自己的模型增删改、apiKey 只回打码 hint、被会话引用的模型不可删 |
| [[features/instructions-skills.md|项目指令与技能]] | `features/instructions-skills.md` | v7：不使用 `.web-agent/`，兼容 codex / dsh / claude-code 的 AGENTS.md / CLAUDE.md 与 SKILL.md 发现、注入和 `skill` 工具 |
| [[features/mcp.md|MCP]] | `features/mcp.md` | v7：官方 `@modelcontextprotocol/sdk` 客户端、各 harness 配置发现（`.mcp.json` / `~/.codex/config.toml` 等）、`mcp__server__tool` 命名空间与连接缓存 |
| [[features/schedules.md|定时任务]] | `features/schedules.md` | v7：绑定会话的 5 段 cron 定时任务、乐观 claim 调度器、`schedule_*` 工具、API 与面板 |
| [[benchmarks/blog-task.md|复杂任务基准]] | `benchmarks/blog-task.md` | v5：让 agent 从零实现并启动个人博客的基准：预算、校验项、运行记录与 harness 迭代 |
| [[features/mobile-pwa.md|移动端与 PWA]] | `features/mobile-pwa.md` | v8：手机/桌面一套响应式界面（抽屉侧栏、输入区两行工具栏、底部卡片设置）、安全区 + 100dvh、manifest + 手写 Service Worker（离线 App 外壳、不缓存 /api）、安装入口 |
| [[security.md|安全加固]] | `security.md` | v9：生产硬性校验、限流表、多租户隔离（私有/公开 runner + uid 隔离）、SSRF 防护、安全头、审计事件与日志 |
| [[deployment.md|公网部署]] | `deployment.md` | 公网拓扑、环境变量与密钥、Caddy 反向代理、Runner 分发（npx）、上线前的鉴权警告与安全清单 |
| [[testing/verification.md|自动验收流程]] | `testing/verification.md` | 改完代码后的自动回归：`verify:fast` 硬编码层 + `verify:qa` 的 AI 场景验收（codex exec 子智能体按场景清单点浏览器）与 Done 定义 |
| [[testing/scenarios.md|产品场景清单]] | `testing/scenarios.md` | QA 子智能体的验收考卷：P0/P1/P2 场景的步骤与期望，人只维护这里 |
| [[testing/qa-runbook.md|QA 子智能体说明书]] | `testing/qa-runbook.md` | 验收员角色边界、环境与账号、Playwright 写法、报告与 JSON 概览格式 |

## 约定

- 文件名使用 kebab-case，放在 `docs/` 下的子目录中（如 `features/`）。
- 文档间链接统一写 `[[<相对 docs/ 的路径>|<标题>]]`，例如 `[[features/memory.md|长期记忆]]`。
- 新增文档后必须在本页登记，`pnpm docs:check` 会失败如果遗漏。
- 图片放在 `docs/screenshots/`，不参与 Wiki 链接检查。
- 文档描述“为什么这样做、数据怎么流动、如何验证”，而不是逐行解释代码。
