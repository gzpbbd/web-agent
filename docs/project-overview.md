# 项目速览（面试 / 讲解用）

相关：[[design-decisions.md|设计取舍]] · [[features/stability.md|稳定性与准确率]] · [[features/multi-device.md|多设备]] · [[features/context-compaction.md|上下文压缩]] · [[features/memory.md|长期记忆]] · [[features/http-request-logs.md|HTTP 请求日志]] · [[features/permissions.md|权限与审批]] · [[features/subagents.md|子智能体]] · [[features/interaction.md|交互：轨迹、分叉、附件、提问]] · [[benchmarks/blog-task.md|复杂任务基准]]

## 一句话

web-agent 是一个分层 Agent Harness：管理端负责账号 / 模型 / 工作区 / 会话索引，
引擎端执行 ReAct 循环并把所有运行态放在 PostgreSQL，前端是 Vue 3 工作台；
设备端通过 Runner + 网关接入，使一个会话可以操作多台机器。

## 分层架构

```text
Vue 3 前端（5173）
   │ /api/*（x-user-id 选择种子用户）
   ▼
管理端 admin（4300）── admin_* 表：用户 / 模型 / 工作区 / 会话索引
   │ 内部 HTTP + x-engine-token
   ▼
引擎端 engine（4100）── engine_* 表：threads / runs / messages / events / memories
   │ Redis 设备总线
   ▼
网关 gateway（4200）── WebSocket ── Runner（用户电脑 / 服务器）
```

| 层 | 关键职责 | 关键文件 |
| --- | --- | --- |
| `apps/web` | 会话 URL、流式渲染、工具卡片、审批/提问弹窗、轨迹抽屉、分叉、附件上传、设备对话框 | `stores/chat.ts`、`components/*` |
| `apps/admin` | 所有权校验、模型/工作区/会话、分叉、附件上传、SSE 透传、轨迹代理、HTTP 日志查询 | `application/chat-service.ts`、`http/server.ts` |
| `apps/engine` | ReAct 循环、run 队列、压缩、记忆、权限审批、子智能体、工具路由、设备总线、轨迹导出 | `domain/agent-loop.ts`、`application/run-worker.ts`、`application/subagent-service.ts`、`application/trace-service.ts` |
| `apps/gateway` / `apps/runner` | 设备长连接与远程工具执行 | `apps/gateway/src/*`、`apps/runner/src/index.ts` |
| `packages/*` | DTO/Zod、pg 连接池与迁移 | `contracts`、`database` |

## 一次对话的数据流

1. 前端选工作区/模型发消息 → admin 校验归属 → 把模型配置快照发给 engine。
2. engine 事务写入 `engine_runs(queued)` + user 消息；部分唯一索引保证一个会话只有一个活动 run。
3. worker `FOR UPDATE SKIP LOCKED` 领取 run，写入租约（`lease_expires_at`），开始心跳。
4. 加载历史 + 记忆，必要时压缩；构造 system prompt（稳定）+ 上下文消息（摘要/记忆）+ 历史。
5. 模型流式返回 → `message.delta` 合批落库 → 工具调用先把该步的「叙述文本 + tool_calls」落成 assistant 步骤行，再执行工具并落 tool 结果，最后把该步的 traces 写回步骤行的 `meta.tools`；UI 按 ordinal 把每步渲染成「文字 → 工具卡片」。
6. 最终 assistant 消息 + `completed` + `run.completed` 同一事务提交；SSE 用 `engine_events.id` 支持断点续传。
7. 终态时 `model_config.apiKey` 置空；失败/取消由租约回收或 finalize 路径处理。

## 版本功能地图

| 版本 | 关键能力 |
| --- | --- |
| v1 | 分层架构、ReAct 循环、四个工作区工具、PostgreSQL 持久化、SSE 流式、两个种子用户 |
| v2 | 多模型 provider catalog、会话 URL、自动上下文压缩、长期记忆、可开关 HTTP 请求日志 |
| v3 | 多设备：Runner + 网关 + Redis 总线、设备凭证、会话挂载设备、设备管理 UI |
| v4 | 稳定性：run 租约/回收、step 重试、步骤级消息、优雅停止、工具超时/落盘/并行、压缩补强 |
| v5 | 能力、安全与交互：更多工具（edit/apply_patch/glob/grep/todo/ask_user/后台进程）、子智能体、三档权限审批 + 命令策略 + 审计、执行轨迹导出（LLM 请求体 / curl）、会话分叉、文件上传、`ask_user` 提问（v7 后为输入区提问卡）、提示词重写、复杂任务基准 |
| v6 | 产品化：账号（邮箱验证码注册 / 用户名或邮箱 + 密码登录 / HttpOnly 会话 cookie / 改密 / 忘记密码）、每账号模型配置页、消息时间、分叉移到回答下方、重新生成、全窗口拖拽上传、会话重命名 / 删除、导出 Markdown |
| v7 | 可组合的 harness 能力：项目指令（AGENTS.md / CLAUDE.md，兼容 codex / dsh / claude-code）、技能（SKILL.md + `skill` 工具）、MCP 客户端（官方 SDK）、绑定会话的定时任务（cron 调度器 + 工具 + API + 面板）；`ask_user` 提问卡（独立提问表 + 输入区卡片） |
| v8 | 移动端与 PWA：手机 / PC 同一套响应式界面（抽屉侧栏、输入区胶囊 chip 一行 + 固定发送、计划条挂在输入区上方、消息底部换行、轨迹 tab 横滑、设置底部卡片）、安全区 + `100dvh` + 软键盘适配、manifest + 手写 Service Worker（离线 App 外壳、不缓存 `/api`）、安装到主屏幕、局域网手机访问；添加模型改为「先选厂商 → 填 Key → 拉取模型列表」 |
| v9 | 公网部署与安全加固：Docker Compose 生产编排 + nginx/caddy 反代 + 证书；生产硬校验（禁 header 鉴权 / 强制 Secure Cookie / 随机内部密钥 / 不 seed 演示账号 / 关本机设备与 MCP）；落库限流 + 安全审计事件 + 日志；SSRF 收口；公开 / 私有 runner（公开 runner 按账号 uid 隔离 + 资源限额，runner 多账号连接） |
| v10 | 交互打磨：模型按厂商归组 + 拉取列表多选批量添加 + 每个模型各自的上下文窗口；设备可改名；创建工作区支持设备目录选择器（runner 侧 list_directory，仅私有设备）；thinking 模型 `reasoning_content` 回传修复（不再 400）+ 前端「思考过程」折叠块；模态框焦点陷阱；权限选项说明；轨迹中文文案；手机触屏 ≥36–44px |

## 关键设计决策

| 决策 | 选择 | 理由 |
| --- | --- | --- |
| 会话 URL | `/c/:id` + `pushState` | 可分享/收藏/后退，不引 vue-router |
| 主键 | UUIDv4 | 排序走 `created_at`/`ordinal`，迁移成本 > 收益 |
| 事件 vs 消息 | `engine_events`（追加）+ `engine_messages`（模型历史） | 兼顾流式回放与可查询历史 |
| 流式增量 | `DeltaBatcher` 80ms/256 字符 | 行数/往返降 10–50 倍，仍保持流式体验 |
| 上下文压缩 | 阈值触发 + 检查点摘要 + 整轮切分 | 只压缩已回答历史，保留当前输入与工具配对 |
| 记忆 | 显式工具 + system prompt 注入 | 最薄、可测、不增加每轮模型调用 |
| HTTP 日志 | 默认关闭 + 有界队列 + 批量写入 + 脱敏 | 可观测且不影响模型调用性能 |
| 多设备 | `ToolExecutor` 抽象 + gateway + Redis 路由表 | engine 无状态可扩展，任意节点调用任意设备 |
| 设备凭证 | HMAC(deviceId, secret) + `revoked_at` | 无状态校验、可吊销、可重签 |
| 稳定性 | 租约 + step 重试 + 步骤级消息 + 工具管线 | 参考 Codex/dsh，解决卡死/瞬时失败/历史缺失 |
| 权限 | 会话级三档模式 + DB 审批 + 命令策略 | 逻辑沙箱够用、可审计、跨实例可恢复；OS 级沙箱留后 |
| 子智能体 | 独立隐藏线程 + 进程内执行 + 深度 1 / 并发 3 | 避免 `wait_agent` 与单 worker 死锁；限制成本与可解释性 |
| 轨迹导出 | 一次接口聚合 runs/消息/事件/HTTP 日志/子智能体，真实请求体优先、否则重建并标注 | 调提示词需要看真实字节；离线也要能解释上下文 |
| 分叉 | 引擎事务复制线程/设备/消息，边界对齐到 user 或最终回答 | 不从 tool_call/tool_result 中间切开，复制消息脱离旧 run |
| 附件 | 文件写入工作区 `.web-agent/uploads/`，路径追加到 user 消息 | 持久、可分叉复制；agent 用 read_file 读取 |
| 后台进程 | 活在执行进程（引擎或 Runner），读游标 + TTL | 长命令跨 run 存活，输出按需拉取不撑爆上下文 |
| 登录态（v6） | HttpOnly `wa_session` cookie，服务端只存 `sha256(token)` | XSS 读不到、同源自动携带；读库拿不到可用会话 |
| 密码 / 验证码（v6） | scrypt 哈希；验证码只存 sha256 + 10 分钟 TTL + 5 次尝试 + 用后即焚 | 6 位数字不能长期存活，也不能被暴力枚举 |
| 模型配置（v6） | 每账号自己的 `admin_models` 行，对外只回打码 `apiKeyHint` | API key 永不出服务端；被会话引用的模型不可删 |
| 提问（v7 后） | 独立 `engine_user_questions` + `question.*` 事件 + 输入区提问卡 | 审批是权限决策、提问是用户输入；不遮对话、结构化答案能对回问题，对齐 dsh / codex |

## 可讲的数字

- 单元测试：**83**（引擎 79 + 前端 3 + runner 1），不依赖真实模型。
- API smoke：**17/17**（真实 DeepSeek/GLM、工具、压缩、记忆、HTTP 日志）。
- Playwright UI：**11/11**（首页、创建工作区、ReAct、改名、URL 刷新/后退、Bob 隔离、移动端）。
- v5 专项 smoke：子智能体 spawn → wait → 转述；上传 → 读取 → 轨迹 → 分叉；Playwright **8/8**（附件、轨迹抽屉、分叉、ask_user、审批弹窗）。
- v6 专项：`smoke-auth-models.ts` **8/8**（登录 / 注册 / 改密 / 重置 / 模型 CRUD 与隔离 / 会话管理）；`ui-check-v6.py` **14/14**（登录页、错密码、邮箱验证码注册 + 新账号引导、账号菜单 / 退出、忘记密码 + 邮箱登录、消息时间、回答下方的分叉与重新生成、从回答分叉、拖拽上传遮罩、导出 Markdown、侧栏重命名 / 删除、设置页模型增删）。
- 复杂任务基准：GLM-5.4 在 **758s / 49 步 / 1.43M 父级 tokens + 1.02M 子智能体 tokens** 内从零实现并启动一个前后端分离的博客，自动校验 **16/16**。
- 压缩实测：一个 run 只落 1–2 条 `message.delta`（合并前每个 token 一条）。
- 落盘实测：10006 字符输出完整保存，模型侧 5214 字符（头+尾+id）。
- 僵尸 run：租约过期后自动 `failed` + `run.failed` 事件。

## 面试高频问题

1. **为什么 engine 无状态？** 运行态全在 PostgreSQL，worker 用 `FOR UPDATE SKIP LOCKED` 抢占；
   多实例只增加吞吐，不需要 sticky session。
2. **如何保证一个会话只有一个活动 run？** `engine_runs` 上的部分唯一索引
   `WHERE status IN ('queued','running')`，数据库兜底，不靠进程锁。
3. **工具调用和结果如何配对？** 执行前落 assistant `tool_calls`，每个结果落 `tool` 消息；
   取消/失败补错误结果；加载时 sanitize 悬空调用。
4. **worker 崩溃怎么办？** 租约 + 心跳 + reaper 标 failed；不重排队，避免工具副作用重复。
5. **上下文压缩的阈值怎么定？** `floor(W×0.8) − reserve`，W 来自模型目录；
   只压缩已回答历史，按 user 边界切分，工具调用不拆。
6. **为什么不用 dsh 的 llm-pi-ai / Cordis？** 它们是插件体系 + 多厂商 SDK，耦合大；
   本项目只借鉴 provider 配置形状，保留手写 OpenAI 适配器。
7. **多设备如何路由？** Redis `device:route:<id>` → gatewayId（TTL），
   engine 发布到 gateway inbox，gateway 转发 WebSocket，结果回到 engine inbox。
8. **设备凭证为什么用 HMAC？** 无状态校验、engine/gateway 只共享 secret；
   吊销靠 `revoked_at`，可重签。
9. **HTTP 日志怎么不影响性能？** 默认关闭；开启后同步入队、异步批量 INSERT、
   有界队列丢最旧、请求/响应截断、敏感头脱敏。
10. **稳定性怎么测？** fake provider 确定性故障注入 + 真实模型 smoke；
    前者覆盖 429/500/断流/超时/空响应/取消，后者只做集成验证。
11. **复杂任务怎么验证 harness 行不行？** 基准让 agent 从零做并启动一个博客：看计划、工具选择、子智能体分工、长命令、自我纠错与验证闭环；失败先修 harness 再跑，见 [[benchmarks/blog-task.md|复杂任务基准]]。
12. **子智能体为什么不走队列？** 父 run 在 `wait_agent` 里占着唯一 worker，子 run 入队会死锁；进程内直接执行 + 深度 1 / 并发 3 是最小可行方案。
13. **轨迹导出为什么有两种来源？** HTTP 日志开启时给真实请求体，否则由消息重建并标注；调提示词要真实字节，离线也要能解释上下文。

## 延伸阅读

- [[design-decisions.md|设计取舍]]：URL、主键、基础字段、事件合并、多模型复用。
- [[features/stability.md|稳定性与准确率]]：租约、重试、步骤消息、工具管线、压缩补强。
- [[features/multi-device.md|多设备]]：Runner、网关、Redis 总线、凭证、路由。
- [[features/context-compaction.md|上下文压缩]]、[[features/memory.md|长期记忆]]、[[features/http-request-logs.md|HTTP 请求日志]]。
- [[deployment.md|公网部署]]：拓扑、Caddy、Runner 分发、安全清单。
- [[features/permissions.md|权限与审批]]、[[features/subagents.md|子智能体]]、[[features/interaction.md|交互：轨迹、分叉、附件、提问]]、[[benchmarks/blog-task.md|复杂任务基准]]。
