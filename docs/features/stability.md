# 稳定性与准确率机制（v4）

相关：[[design-decisions.md|设计取舍]] · [[features/context-compaction.md|上下文压缩]] · [[features/memory.md|长期记忆]] · [[features/http-request-logs.md|HTTP 请求日志]]

本文覆盖 v4 加入的“agent 执行稳定性 / 准确率”机制。参考实现是 Codex 与 dsh，但只借鉴语义，不引入 Cordis 插件树或 Rust 实现。

## 1. Run 租约与僵尸回收

**问题**：worker 进程崩溃后，run 会永久停在 `running`；`engine_runs_one_active_per_thread` 部分唯一索引会让这个会话再也发不出消息。

**实现**：

- `engine_runs` 增加 `heartbeat_at` / `lease_expires_at`。
- `claimNextRun(leaseSeconds)` 领取时写入租约；worker 每 `RUN_HEARTBEAT_MS`（默认 10s）续租。
- 心跳返回 0 行（run 已取消/终态）时立即 abort 本地 controller。
- worker 启动时和每 `RUN_REAP_INTERVAL_MS`（默认 30s）调用 `reapExpiredRuns()`：
  `SELECT ... FOR UPDATE SKIP LOCKED` → 标 `failed` + `run.failed` 事件，多实例不会重复回收。

**取舍**：过期 run 标 `failed` 而不是重新入队。工具（写文件 / shell）可能有副作用，重跑会重复执行；用户重发更安全。

## 2. 模型 step 边界重试

**问题**：一次 429 / 5xx / 超时就让整个 run 失败。

**实现**：

- `OpenAICompatibleProvider` 抛结构化 `ModelRequestError`：
  `RATE_LIMIT` / `SERVER` / `TIMEOUT` / `TRANSPORT` / `CONTEXT_WINDOW_EXCEEDED` / `HTTP` / `PROVIDER_ERROR` / `EMPTY_RESPONSE`。
- `AgentLoop` 在**步骤边界**重试整个模型请求（不是在流内部续传）：
  - 只重试未产生任何文本/工具调用的尝试，避免半截输出污染历史；
  - 指数退避 + jitter，尊重 `Retry-After`；
  - 每次重试发 `model.retry` 事件（进入 `engine_events`，不进入模型历史）；
  - 终态错误（401/403/400 等）不重试；
  - 取消会立即中断退避等待。
- 参数：`MODEL_MAX_ATTEMPTS`（默认 5）、`MODEL_RETRY_BASE_MS`（500）、`MODEL_RETRY_MAX_MS`（10000）、`MODEL_RETRY_JITTER`（0.1）。

## 3. 步骤级工具消息落库

**问题**：v2 只在 run 结束时持久化最终 assistant 文本；`tool_calls` 与工具结果只在单次 run 内存里，下一轮模型看不到自己之前做过什么。

**实现**：

- `engine_messages.role` 增加 `tool`；新增 `tool_calls jsonb` / `tool_call_id` / `name`。
- `AgentLoop` 在执行工具前先持久化 assistant 步骤（带 `tool_calls`），每个工具结果执行后立刻持久化为 `tool` 消息。
- 工具结果按调用顺序回填；即使取消/失败，也会为剩余 `tool_call` 补齐错误结果，避免悬空调用。
- 构造模型历史时 `sanitizeHistory()` 会丢弃“没有对应结果的 tool_call”和孤儿 tool 结果，防止崩溃后下一轮请求被 provider 拒绝。

## 3b. 按 step 顺序保存与展示（v5 修复）

**问题**：v4 的步骤行只存了 `tool_calls`（`content` 恒为空），每步的叙述文本只在 `message.delta` 事件里流过、最后被拼进最终回答。结果 UI（以及下一轮的模型历史）只能看到「所有工具卡片 + 一大段所有步骤的文字」——思考过程全部堆在工具调用之后，看不出每一步说了什么、调了什么。Codex 把每个 `ResponseItem` 按序写入 rollout，dsh 也按 `step` 追加事件，都不存在这个问题。

**实现**：

- **每步自包含**：`saveAssistantStep({ text, toolCalls })` 把该步的叙述写进 `engine_messages.content`；该步工具执行完后 `saveAssistantStepTraces(stepId, tools)` 把 `ToolTrace[]` 写进这条步骤消息的 `meta.tools`。行的 `ordinal`（bigserial）就是顺序：step1 → 它的 tool 行 → step2 → … → 最终回答。
- **最终回答只存最后一步**：`AgentLoopResult.content` 改为最后一步的文本（不再累加所有步骤），避免下一轮模型历史里重复叙述。
- **下一步的模型历史**：`conversation.push({ role: "assistant", content: stepText, toolCalls })` —— 模型能看到自己上一步的叙述 + 工具调用（OpenAI 格式允许 assistant 消息同时有 content 与 tool_calls）。
- **`/messages` 返回步骤**：`listThreadMessages` 使用 `listMessages(threadId, { includeAssistantSteps: true })` —— 返回 user + 所有 assistant 步骤（文本 + `toolCalls`）按 ordinal 排序，仍然过滤 `tool` 原始结果行；`includeToolSteps: true`（压缩、轨迹、模型历史）继续返回全部。
- **前端按序渲染**：`ChatView` 把连续的同 run assistant 消息合成一个「轮次」，每个步骤渲染为 `文字 → 该步工具卡片`；流式期间 `StreamingState.steps` 按事件到达顺序追加（`message.delta` 续写当前步骤，`tool.started` 在当前步骤没有工具或还有运行中的工具时并入，否则开新步骤），结束后用持久化消息替换。
- **旧数据**：v5 之前的历史里步骤行 `content` 为空、最终消息是拼接文本，UI 退化为「工具卡片 + 文本」，不会出错。
- 构造模型历史时 `sanitizeHistory()` 会丢弃“没有对应结果的 tool_call”和孤儿 tool 结果，防止崩溃后下一轮请求被 provider 拒绝。

## 4. maxSteps 优雅停止

**问题**：v1 的 `AGENT_MAX_STEPS` 硬上限在触顶时直接 `throw`，已生成的回答、usage、工具轨迹全部丢失，run 变 failed；而且 Codex / dsh 的主循环根本没有步数上限（它们只受上下文窗口、单步 token 上限、用户中断约束），默认 10/50 步会让复杂任务被误杀。

**实现**：

- 默认**不限制**：`AGENT_MAX_STEPS=0`（默认值）时 `AgentLoop` 的循环条件是 `maxSteps <= 0 || steps < maxSteps`，模型不再调用工具就结束；防跑飞交给上下文压缩、重复调用提醒（3/5/8 次）、停止按钮与租约回收。
- 仍保留可选的**成本闸门**：`AGENT_MAX_STEPS>0` 时到上限优雅停止——`AgentLoop` 返回 `stopReason: "max_steps"`，worker 把部分回答 + `meta.stopReason` 作为正常 assistant 消息落库，run 状态为 `completed`，前端显示“已达到最大推理步数”。
- 基准脚本仍可用 `AGENT_MAX_STEPS=1000` 给基准运行设一个宽预算；脚本本身强制 30 分钟时间上限。

## 5. 工具执行管线

- **通用超时**：`ToolDefinition.timeoutMs`；`ToolRegistry.execute` 用 `Promise.race` 兜底，即使工具忽略 AbortSignal 也会返回 `TOOL_TIMEOUT`。
- **结构化错误码**：`ToolExecutionResult.error = { code, message }`，包含 `TOOL_TIMEOUT` / `TOOL_NOT_FOUND` / `INVALID_ARGS` / `PATH_OUTSIDE_WORKSPACE` / `CANCELLED` / `TOOL_EXECUTION_FAILED`。
- **realpath 守卫**：文件工具在 `path.resolve` 后对最深已存在祖先做 `realpath`，再拼接未创建的尾部；符号链接逃逸会被拒绝。
- **只读并行**：`readOnly: true` 的工具（`read_file` / `search_files` / `search_memories` / `read_tool_output`）在同一批调用中并行执行；写文件、shell、保存记忆仍串行。结果始终按调用顺序回填。
- **超大输出落盘**：超过 `TOOL_OUTPUT_SPILL_CHARS`（默认 8192）的结果完整写入 `engine_tool_outputs`，模型只看到头 4096 + 尾 1024 + `read_tool_output(id)`；读取按 `thread_id` 校验归属。
- **重复调用提醒**：按 `(工具名, 规范化参数)` 计数，3/5/8 次时在工具结果后注入一条临时 user 提醒；新 run 自动清零。

## 6. 上下文压缩补强

- **溢出恢复**：provider 返回 `CONTEXT_WINDOW_EXCEEDED` 且本次未产生任何输出时，worker 强制压缩全部已回答历史（`force: true`，忽略阈值），重跑一次；仍失败则 run 失败。
- **熔断**：连续摘要失败 `COMPACT_MAX_FAILURES`（默认 3）次后，暂停该 thread 的自动压力压缩；成功一次或切换模型后恢复。强制溢出压缩不受熔断限制。
- **工具结果剪枝**：构造模型历史时，工具结果超过 8192 字符会替换为头 4096 + 标记 + 尾 1024；DB 保留原文（或 spill 表）。
- **按整轮切分**：压缩只落在 user 消息边界，`tool_call` 与其结果不会被拆开。

## 7. 请求前缀稳定

`buildSystemPrompt` 只包含稳定内容（工作区路径、平台、规则）；压缩摘要与长期记忆通过 `buildContextMessage` 作为独立 system 消息放在 system prompt 之后。这样连续两轮请求的 system 前缀保持字节一致，利于 provider 的 prefix cache。

## 8. 配置

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `RUN_LEASE_SECONDS` | `60` | run 租约时长 |
| `RUN_HEARTBEAT_MS` | `10000` | 心跳间隔 |
| `RUN_REAP_INTERVAL_MS` | `30000` | 僵尸 run 回收间隔 |
| `MODEL_MAX_ATTEMPTS` | `5` | 最大尝试次数（含首次） |
| `MODEL_RETRY_BASE_MS` | `500` | 退避基数 |
| `MODEL_RETRY_MAX_MS` | `10000` | 退避上限 |
| `MODEL_RETRY_JITTER` | `0.1` | 抖动比例 |
| `TOOL_OUTPUT_SPILL_CHARS` | `8192` | 工具输出落盘阈值 |
| `COMPACT_MAX_FAILURES` | `3` | 摘要失败熔断阈值 |

## 9. 测试

```powershell
pnpm test
```

v4 新增的确定性单测（不依赖真实模型）：

- `retry.test.ts`：429 重试、终态错误不重试、半截输出不重试、空响应重试、达到上限。
- `tool-parallel.test.ts`：只读工具并行且结果顺序稳定；写工具保持串行。
- `tool-timeout.test.ts`：忽略 signal 的工具也会超时；`ToolError` 返回结构化错误码。
- `tool-output-spill.test.ts`：超大输出落盘、模型看到头尾 + id。
- `realpath.test.ts`：符号链接逃逸被拒绝。
- `compaction.test.ts`：tool_call 与 tool 结果不拆分、整轮切分、强制压缩。

## 10. 明确不做

- 全量事件溯源 / Cordis 插件树 / hooks waterfall：当前 `engine_messages + engine_events` 足够。
- 完整审批 + 沙箱 + execpolicy：v1 明确 out of scope；本地信任工作区。若未来面向外部用户，再单独设计。
- 独立评测平台：先用确定性单测 + 真实模型 smoke；需要对比指标时再加 `test:eval`。

## 11. 面试讲解要点

**一句话**：把 agent loop 从“一个会跑的 while 循环”改造成**有租约、有重试、有步骤级持久化、工具结果必配对**的执行状态机。

| 问题 | 机制 | 关键取舍 |
| --- | --- | --- |
| worker 崩溃后会话卡死 | run 租约 + 心跳 + reaper 标 failed | 不重新入队：工具副作用不能盲目重放 |
| 一次 429/5xx 就失败 | step 边界重试 + 指数退避 + `Retry-After` | 只重试“零输出”的尝试，避免半截文本重复 |
| 下一轮看不到上一轮工具调用 | assistant `tool_calls` + `tool` 结果即时入库 | UI 过滤中间步骤；加载时 sanitize 悬空调用 |
| 达到 maxSteps 丢答案 | 默认不限步数；设了上限则优雅停止 + `meta.stopReason` | 状态用 `completed`，不新增状态枚举 |
| 工具挂死 / 忽略取消 | `ToolRegistry` 用 `Promise.race` 兜底超时 | 超时是结构化错误，不是进程崩溃 |
| 工具输出撑爆上下文 | 超过阈值落盘 `engine_tool_outputs`，模型只看头尾 + id | 阈值必须大于 head+tail，避免重复内容 |
| 串行工具慢 | 只读工具并行，结果按调用顺序回填 | 写文件 / shell / 记忆保持串行 |
| 上下文超限 | `CONTEXT_WINDOW_EXCEEDED` 强制压缩后重跑一次 | 只在未产生输出时重试，避免重复 |
| 摘要连续失败 | 3 次熔断，暂停自动压缩 | 强制溢出压缩不受熔断限制 |
| prefix cache 失效 | system prompt 稳定，摘要/记忆作为独立上下文消息 | 记忆变化仍会影响后续前缀，但 system 部分可命中 |

**常见追问**

- **为什么不做全量事件溯源？** 当前 `engine_messages + engine_events` 已经能重建模型可见历史；
  全量事件日志会显著增加复杂度，等需要审计/回放再演进。
- **如何保证 tool_call 与 tool_result 配对？** 执行工具前先落 assistant 步骤；取消/失败时为剩余调用补错误结果；
  加载历史时 `sanitizeHistory` 丢弃没有结果的调用和孤儿结果。
- **worker 在工具执行后、结果落库前崩溃怎么办？** 步骤已落库，结果可能缺；下一轮 sanitize 会清理；
  run 由租约回收标 failed；工具副作用不回滚（这是明确的边界）。
- **重试为什么放在 step 边界而不是流内部？** 流内部续传无法区分“已经发出的 chunk”和“持久历史”，
  重发整个 step 才能保证历史干净。
- **为什么僵尸 run 标 failed 而不是重排队？** `write_file` / `run_shell` 有副作用，重跑可能重复执行；
  让用户重发更安全。
- **压缩怎么保证不丢当前输入？** 永不压缩最后一条 user 消息；切分只落在 user 边界，
  tool_call 与结果不拆开；溢出恢复只压缩“已回答历史”。
- **稳定性怎么测？** 用 fake provider 做确定性故障注入（429/500/断流/超时/空响应/取消），
  真实模型 smoke 只做集成验证；两者分开，避免测试依赖网络。


## 12. thinking 模型的 `reasoning_content` 回传（v10）

DeepSeek / GLM 的 thinking 模式会在流里额外返回 `reasoning_content`（思考原文）。带 `tool_calls` 的多轮请求里，
API 要求把 assistant 上一步的 `reasoning_content` 原样带回去，否则返回 400：

```text
'reasoning_content' in the thinking mode must be passed back to the API
```

v10 之前引擎只看 `delta.content`，`reasoning_content` 直接被丢掉，于是工具调用之后的那次请求、以及「重新生成」都会 400。现在的链路：

```text
OpenAICompatibleProvider.stream
  delta.reasoning_content / delta.reasoning → { type: "reasoning_delta" }
AgentLoop
  累加 stepReasoning（只在内存里，不进事件流，避免事件膨胀）
  → saveAssistantStep({ text, toolCalls, reasoning })   // 落 engine_messages.meta.reasoning
  → conversation.push({ role: "assistant", toolCalls, reasoningContent })
  → 最后一步的 reasoning 写入 assistant 消息的 meta.reasoning（AgentLoopResult.reasoning）
worker.toModelMessage
  MessageDto.meta.reasoning → ModelMessage.reasoningContent
openai.toOpenAIMessage
  assistant 消息有 reasoningContent 时补回 reasoning_content 字段
```

同一份 reasoning 还要在三处回放，否则仍有 400 或「看到的不等于发出的」：

- **上下文压缩**：摘要会把前缀当普通对话重放，不带 `reasoning_content` 同样 400（`CompactionMessage.reasoning`）。
- **轨迹重建请求体**：`trace-service` 重建的 LLM 请求要带 `reasoning_content`，导出的 JSON / curl 才和真实请求一致。
- **前端**：`MessageItem` 用 `meta.reasoning` 渲染默认收起的「思考过程」折叠块。

取舍：

- 只有模型真的返回过思考内容时才带这个字段，普通 OpenAI 兼容模型不会收到未知字段。
- reasoning 不写 `engine_events`（每个 token 一条会把事件表打爆），只随消息存一行 JSONB 的 `meta`。
- 测试：`apps/engine/test/openai-provider.test.ts` 覆盖「流里解析 reasoning_delta」+「assistant 带 tool_calls 时回传 reasoning_content，普通消息不带」。

## 13. 回到进行中的会话：事件回放与已落库步骤去重（v10）

**问题**：run 进行中时切换到别的会话（或刷新页面）再切回来，同一轮执行会被显示成两段：

- `GET /api/conversations/:id/messages` 返回的 `messages` 里，已经包含这次 run 已落库的 assistant 步骤行（`runId === activeRun.id`）；
- 同时 `selectConversation` 会按 `activeRun` 重新订阅事件流，SSE 从 `cursor=0` 回放整轮事件，把同样的过程再重建到 `state.streaming.steps`；
- `ChatView.displayEntries` 会把「messages 里的步骤」和「`__streaming__` 实时块」都渲染出来 → 同一次执行出现两遍（一段「已完成」 + 一段「进行中」）。

**修复**（`apps/web/src/stores/chat.ts` `selectConversation`）：有 `activeRun` 时，先不把这一轮的 assistant 步骤放进 `state.messages`
（保留 user 行；`message.role === "user" || message.runId !== activeRun.id`），整段过程交给事件流回放重建；
run 结束后 `finalizeRun` 会重新 `getMessages`，再一次性显示落库版本。

**验证**：手机视口发 `run_shell sleep 25` → 5s 后切走再切回，`.message` 数量应为 2（user + 一条实时块），
而不是 3（user + 已落库步骤 + 实时块）。

## 14. 模型请求超时 = 空闲超时，而不是总时长（v10）

v4 起 `OpenAICompatibleProvider` 用 `AbortSignal.timeout(MODEL_TIMEOUT_MS)`（默认 180s）包住整个请求。
对 thinking 模型（GLM / DeepSeek 等）这会把「一直在正常出字的长回答」也掐断：思考 1 分钟 + 正文 2 分钟就超时。
而且思考阶段没有 `message.delta` 事件，前端只能干转「正在思考…」，用户会以为卡死。

现在：

- **空闲超时**：每收到一行 SSE 数据就重置计时器；只有连续 `MODEL_TIMEOUT_MS` 没有任何数据才判 `TIMEOUT`（错误文案「模型请求超时（Nms 无响应）」）。
- **前端可感知**：「正在思考…」行超过 3 秒后显示已等待秒数（`MessageItem` 的 `thinking-elapsed`），长时间思考不再像卡死。
- 测试：`apps/engine/test/openai-provider.test.ts` 覆盖「每段间隔 < timeoutMs 但总时长 > timeoutMs 仍成功」和「长时间无数据 → TIMEOUT」。

