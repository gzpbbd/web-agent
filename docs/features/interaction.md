# 产品交互：执行轨迹、会话分叉、文件上传、提问与后台进程

相关：[[project-overview.md|项目速览]] · [[features/subagents.md|子智能体]] · [[features/http-request-logs.md|HTTP 请求日志]] · [[features/permissions.md|权限与审批]] · [[features/accounts.md|账号与登录]]

v5 的目标之一是补齐 harness 的“常用交互”：能看到 agent 到底做了什么（轨迹）、能从任意节点重开（分叉）、能把文件交给 agent（上传）、能在关键处被问一句（`ask_user`）、能跑长时间命令（后台进程）。下面按功能说明数据流与取舍。

## 执行轨迹（Trace）

### 数据流

```text
GET /api/conversations/:id/trace[?runId=]
  → admin 校验会话归属 → engine GET /v1/threads/:id/trace
      ├─ engine_threads（plan / 摘要 / agent_label / parent）
      ├─ engine_runs（该线程全部 run）
      ├─ engine_messages（含 tool 步骤）
      ├─ engine_events（选中 run；message.delta 单独计数，不进 events）
      ├─ infra_http_logs（选中 run 的 LLM 请求/响应，kind = llm）
      ├─ engine_threads WHERE parent_thread_id = :id（子智能体 + 各自最新 run）
      └─ llmRequest：最后一条带请求体的 HTTP 日志 → 解析为 {model, messages, tools}
                     没有日志时 → 由 system prompt + context + 该 run 之前的历史重建
```

- 选中 run 默认是最新一次；`runId` 可切换。
- `llmRequest.source` 明确区分 `http-log`（真实请求体）与 `reconstructed`（重建，不含记忆，标注为近似；v10 起 `tools` 用本进程 `ToolRegistry.specs()` 填上工具定义）。
- 子智能体轨迹：`GET /api/conversations/:id/subagents/:childId/trace`，admin 通过 `trace.parentThreadId === :id` 校验归属（子线程不在 `admin_conversations` 里，不能走普通会话鉴权）。

### 前端

`TraceDrawer.vue`（右侧抽屉）五个标签：**时间线**（v10 起从「步骤」改名：运行开始 / 工具 / 审批 / 子智能体 / 压缩 / 运行完成；统计栏的「N 步」是 LLM 步数，口径不同）、**消息**（完整历史含 tool 步骤）、**LLM 请求**（下载 `llm-request.json`、复制 JSON、复制 curl）、**HTTP**（每次请求的状态/耗时/请求体/响应体）、**子智能体**（列表 + 跳转子轨迹）。入口：会话头部的“轨迹”（最新 run）、assistant 消息底部的“轨迹”（该消息所属 run）。

![执行轨迹：步骤时间线](../screenshots/trace-steps.png)

> 界面截图易变，仅供参考，以实际运行界面为准。

![执行轨迹：LLM 请求体与 curl](../screenshots/trace-llm-request.png)

### 为什么 delta 不直接进 events

`message.delta` 是最高频的事件（批处理后每 run 仍有几十到几百条），对“看步骤”没有价值，最终文本已经在 assistant 消息里；轨迹里只给数量。

## 会话分叉（Fork）

```text
POST /api/conversations/:id/fork { throughOrdinal?, title? }
  → admin 生成新会话 id → engine POST /v1/threads/:id/fork { newThreadId, throughOrdinal }
      事务内：
        INSERT engine_threads（复制 workspace / plan；摘要只在分叉点 ≥ 压缩边界时复制）
        INSERT engine_thread_devices … SELECT（复制挂载设备）
        INSERT engine_messages … SELECT ordinal ≤ 边界（新 id，run_id = NULL）
  → admin INSERT admin_conversations（forked_from_id, forked_at_ordinal, 标题 + （分叉））
```

- **边界对齐**：分叉点会回退到最近的一条 user 消息或“无 tool_calls 的 assistant 消息”，保证不会从 tool_call ↔ tool_result 中间切开（模型会拒绝这种历史）。
- 源会话有活动 run 时返回 `409 THREAD_BUSY`。
- 复制的消息 `run_id = NULL`：它们不属于任何 run，轨迹里仍可见，但不会把旧 run 的 token 统计算到新会话。
- 入口（v6 起）：**assistant 回答底部操作条的“分叉”**——以这一轮回答的最后一条消息的 ordinal 作为
  `throughOrdinal`，即复制“到这里为止”的整段对话到新会话继续聊；参考 codex / dsh，分叉只挂在回答下方，
  不再挂在 user 消息下方（改写后重发由「重新生成」覆盖）。

## 文件上传（Attachments）

```text
浏览器 multipart(file, 可多个)
  → admin POST /api/conversations/:id/attachments
      写入 <workspace>/.web-agent/uploads/<threadId>/<时间戳>-<序号>-<安全文件名>
      → engine POST /v1/threads/:id/attachments { filename, path(相对工作区), mimeType, sizeBytes }
          INSERT engine_attachments(run_id NULL)
  → 发送消息时 sendMessage.attachmentIds = [...]
      → engine createRunWithUserMessage 在同一事务里 UPDATE run_id = 新 run
        并把 “[附件] - 文件名（工作区路径：…）” 追加到持久化的 user 消息
```

- 附件路径随消息**持久化**，后续轮次仍能看到（而不是只注入一次 system context）。
- 文件本体留在工作区里，agent 用 `read_file` 读；大二进制文件只提供路径引用。
- 只支持本机设备工作区：远程 Runner 的文件系统不在 admin 进程所在机器，需要走设备总线上传（暂缓）。
- 未随消息发送的附件可以删除（`DELETE …/attachments/:id`，仅 `run_id IS NULL`），已发送的保留。
- 单文件上限 20MB、每次最多 10 个；文件名去路径/控制字符，落盘名加时间戳避免覆盖。
- **拖拽上传（v6）**：`App.vue` 在 `window` 上监听 dragenter / dragover / dragleave / drop，只处理
  `dataTransfer.types` 含 `Files` 的拖拽；拖入整个窗口即出现「松开即可上传文件」遮罩，松手调用
  `attachFiles(files)`（与回形针按钮同一条链路）。输入框上的 `dragging` 虚线框保留，拖到输入框时同样生效。

## v6 交互补充：时间、重新生成、会话管理、导出

| 功能 | 位置 | 说明 |
| --- | --- | --- |
| 消息时间 | user 气泡下方 / assistant 操作条开头 | `今天 HH:mm`（今年内 `M月D日 HH:mm`，跨年带年份），`title` 悬停给完整 `YYYY-MM-DD HH:mm:ss`；由 `lib/time.ts` 的 `formatMessageTime` 生成 |
| 重新生成 | 最新一轮 assistant 回答的操作条 | `POST /api/conversations/:id/retry`：事务内删掉最近 run 的非 user 消息与 run 行（事件级联），保留用户消息后重新入队；前端先本地截到最后一个 user 消息，再开新的流 |
| 分叉 | 每轮 assistant 回答的操作条 | 见上文「会话分叉」；`forkCurrent(message.ordinal)` 的 ordinal 是该轮最后一条 assistant 消息 |
| 查看轨迹 | assistant 操作条 / 会话头部 | 见上文「执行轨迹」 |
| 会话重命名 / 删除 | 侧栏会话行 hover 的铅笔 / 垃圾桶 | `PATCH /api/conversations/:id {title}`；`DELETE /api/conversations/:id`（删当前会话时回到新会话页） |
| 导出对话 | 会话头部下载图标 | 前端把 `state.messages` 拼成 Markdown（`lib/export.ts`：`# 标题` + 每轮 `## 用户/助手 · 时间`，同一 run 的多个 assistant step 合并），`Blob` 下载 `<标题>.md` |

```text
重新生成：POST /api/conversations/:id/retry  { modelId?, permissionMode? }
  → admin 校验会话归属 → engine POST /v1/threads/:id/retry
      → 事务：SELECT thread FOR UPDATE
          → 找到最近 run → 删除该 run 的 role <> 'user' 的消息 + 删除 run 行（事件级联）
          → 插入新的 queued run（沿用最后一条 user 消息）→ 返回 runId
  → 前端 openRunStream(conversationId, runId) 接同一条 SSE 流
```

## `ask_user`：向用户提问

提问已独立成输入区提问卡（dsh 的 question composer / codex 的 `request_user_input` 风格）：`engine_user_questions` + `question.*` 事件，不再复用审批弹窗与 `engine_approvals`。
数据模型、工具参数、接口与取舍见 [[features/ask-user.md|`ask_user` 提问]]。

![附件 chips 与发送](../screenshots/attachment-upload.png)

## 计划面板（todo_write）的实时更新

`todo_write` 每次成功都会写 `engine_threads.plan` 并追加一条 `plan.updated { todos }` 事件（与工具事件同一 SSE 流），前端 `state.plan` 收到即更新。
计划**挂在输入区上方**（`PlanPanel` 放在 `ChatView` 的 `.plan-dock`，不再占对话顶部）：
收起时只占一行胶囊条「◐ 计划 1/3 · 当前步骤」，点一下**向上**展开完整清单（完成的条目划线），运行中显示当前步骤、跑完显示「全部完成」。
这样无论对话滚到哪里，进度都在输入区旁边，不用回头翻到对话开头；切会话时自动收起。轨迹抽屉的时间线里同样能看到每次 `plan.updated`。

## 后台进程（background shell）

`run_shell` 前台最长 120 秒，安装依赖 / 启动开发服务器不够用：

| 工具 | 说明 |
| --- | --- |
| `run_shell { background: true }` | 立即返回 `processId`；进程活在下令进程（引擎或 Runner）里 |
| `read_process { processId, wait_ms }` | 返回自上次读取以来的新输出 + 状态；`wait_ms` 可等待结束/新输出 |
| `kill_process { processId }` | 终止进程树并清理记录 |

- 输出缓冲 64k/流（滚动丢弃并标记 truncated），读游标保证每次只读新内容。
- 每会话最多 16 个后台进程，TTL 60 分钟，结束 10 分钟后清理记录。
- 进程**跨 run 存活**：任务结束后开发服务器仍在跑，用户可以直接打开；`processId` 只在启动它的进程里有意义。
- Windows 下前台命令的输出先按原始字节收集，退出后再解码：合法 UTF-8 直接用，否则回退到 locale 对应的 OEM 代码页（zh-CN → GBK）。原因：`windowsHide` 启动的 `cmd.exe` 没有控制台，`chcp 65001` 不起作用，`dir` 等内建命令会输出 GBK。

## v10 交互打磨：思考过程、焦点管理、中文文案

| 改动 | 说明 |
| --- | --- |
| 思考过程折叠块 | thinking 模型（DeepSeek / GLM）返回的 `reasoning_content` 随消息存 `meta.reasoning`，`MessageItem` 在每步正文上方渲染默认收起的「思考过程」（`<details>`），点开才看原文；数据链路见 [[features/stability.md|稳定性]] 第 12 节 |
| 模态框焦点管理 | `v-focus-trap` 指令（`lib/focus-trap.ts`）：打开时记住触发控件并把焦点移进对话框，Tab / Shift+Tab 只在框内循环，卸载时把焦点还回去；挂在设置、设备、新建工作区、执行轨迹、工具审批五个弹层上，Esc 关闭 |
| 权限选项带说明 | `SelectOption.description` 第二行小字解释三档权限（自动审批 / 手动审批 / 完全访问）各自放行什么，不用再靠 `title` 悬停去猜 |
| 轨迹中文文案 | 运行状态、权限模式、消息角色、步骤类型（tool → 工具 …）统一中文；HTTP 空态改成用户能看懂的说明（请求日志是部署者的调试开关），不再叫用户去改 `.env` |
| 账号菜单键盘可用 | 账号菜单支持 ↑/↓/Home/End 移动、Esc 关闭并回焦；触发器补 `aria-haspopup="menu"` |
| 401 控制台噪音 | 未登录首屏先调 `/api/auth/me`（200 `{user:null}`）而不是去撞 `/api/bootstrap` 的 401；`refreshHealth` 未登录时不拉设备列表 |
| 上传失败不留空会话 | 为了上传才新建的会话（`attachFiles` 里 `createdId`）在上传失败时会被删掉并回到新会话草稿，不在侧栏留下一条没有消息的会话 |
| 下拉菜单不出屏 | `AppSelect` / 工作区 popover 打开后量一次 `getBoundingClientRect()`，左右越界就推回视口内：`AppSelect` 用独立的 `translate` 属性（`transform` 留给弹出动画；右对齐菜单不能用 `margin-left`，方向相反），popover 用 `margin-left` |
| 思考过程可点区域 | 「思考过程」summary 加 chevron（展开旋转 90°）、桌面 32px 高、手机 40px 高 |
| 审批弹窗不再误拒 | 去掉「点遮罩 = 拒绝」；Esc = 拒绝并提示「按 Esc 取消这次调用」；初始焦点落在「拒绝」（破坏性最小的选项）；风险枚举本地化（只读 / 计划 / 写入 / 命令 / 网络） |
| 轨迹更完整 | 第一个 tab 从「步骤」改名「时间线」（它数的是运行开始/工具/审批/运行完成这些行，和统计栏的「N 步」= LLM 步数不是一个口径）；补上 `run.completed / run.failed / run.cancelled`；重建的 LLM 请求带上工具定义（`TraceService` 接收 `tools.specs()`），「复制 JSON」只复制 `{ model, messages, tools }` 请求体（不含 `source` / `url`） |
| 附件入口一致 | 远程 / 公开设备工作区：附件按钮禁用，拖拽上传也在 `attachFiles` 里统一拦截并给同一条提示（不再先建会话再 400 回滚） |
| 改 Key 清旧错 | 模型表单改了 API Key / Base URL 后，上一次的拉取结果与 401 报错都清空，需要重新拉取 |
| 拖拽遮罩与能力一致 | 工作区在远程 / 公开设备时，拖拽遮罩文案改为「当前工作区在远程设备上，不支持附件」，不再提示「松开即可上传文件」 |
| 触屏隐藏 Esc 提示 | 审批弹窗的「按 Esc 取消这次调用」在 @media (hover: none) 下不显示；决定后焦点回到输入框（鼠标点发送触发的审批关闭时不再掉到 body） |

## 测试

```powershell
$env:ADMIN_URL="http://127.0.0.1:4301"; pnpm tsx scripts/smoke-trace-fork-upload.ts  # 上传 → 读取 → 轨迹 → 分叉（真模型）
$env:WEB_URL="http://127.0.0.1:5174"; python scripts/ui-check-v5.py                 # 8 项 Playwright 交互检查
$env:WEB_URL="http://127.0.0.1:5174"; python scripts/ui-check-v6.py                 # 14 项 Playwright：登录/注册/重置 + 时间/分叉/重试/拖拽/导出/设置
pnpm --filter @web-agent/engine test                                                 # ask-user / shell-background 单测
```

## 面试讲解要点

- **轨迹为什么要同时给“真实请求体”和“重建请求体”？** 调提示词需要看真实发给模型的字节；HTTP 日志可关、会截断、有保留期，重建版本保证离线也能解释上下文，但要诚实标注来源。
- **分叉为什么要对齐边界？** 模型 API 要求 tool_call 与 tool_result 成对；从中间切会让新会话第一条请求就被拒绝。
- **附件为什么写进 user 消息而不是 system context？** 持久、可追溯、分叉时随消息复制；system context 每轮重建会丢。
- **后台进程为什么放在执行进程里而不是引擎统一管理？** 工具在哪台设备执行，进程就在哪台设备；本机与 Runner 复用同一套实现，代价是 `processId` 不能跨进程寻址。
