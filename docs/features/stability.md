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
- UI 的 `listThreadMessages` 默认过滤 `tool` 行和带 `tool_calls` 的中间 assistant 步骤，只显示 user + 最终回答；工具卡片仍来自 `meta.tools`。
- 构造模型历史时 `sanitizeHistory()` 会丢弃“没有对应结果的 tool_call”和孤儿 tool 结果，防止崩溃后下一轮请求被 provider 拒绝。

## 4. maxSteps 优雅停止

**问题**：达到 `AGENT_MAX_STEPS` 时直接 `throw`，已生成的回答、usage、工具轨迹全部丢失，run 变 failed。

**实现**：`AgentLoop` 返回 `stopReason: "max_steps"`；worker 把部分回答 + `meta.stopReason` 作为正常 assistant 消息落库，run 状态为 `completed`。前端在消息下方显示“已达到最大推理步数”。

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
