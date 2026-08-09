# 08 整体执行流程

## 1. 主时序(发消息 → 流式回复)

```mermaid
sequenceDiagram
    participant C as 前端
    participant API as API 服务
    participant Q as Redis 队列
    participant W as Agent Worker
    participant M as 模型
    participant T as 工具/沙箱
    participant DB as PostgreSQL
    participant R as Redis 事件总线

    C->>API: POST /sessions/{id}/messages
    API->>DB: 落库用户消息
    API->>DB: 创建 run(pending)
    API->>Q: XADD run job
    API-->>C: 200 {run_id}
    C->>API: GET /runs/{id}/events(SSE)
    Q-->>W: 消费 job
    W->>W: 组装上下文(窗口+摘要+记忆)
    W->>R: run_started
    R-->>API: 转发
    API-->>C: SSE: run_started
    W->>M: 模型调用(流式)
    M-->>W: 文本/工具调用流
    W->>R: text_block_delta / tool_call_started
    R-->>API: 转发
    API-->>C: SSE 推送
    W->>T: 权限检查 → 执行工具
    T-->>W: 工具结果
    W->>R: tool_call_finished / tool_result
    W->>DB: 持久化消息 + run 状态 + 上下文快照
    W->>R: run_completed
    API-->>C: SSE 关闭
    W->>Q: 入 background(记忆提取/摘要/评测)
```

## 2. Run 状态机

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> running
    running --> awaiting_approval
    awaiting_approval --> running
    running --> awaiting_input
    awaiting_input --> running
    running --> interrupted
    interrupted --> running
    running --> completed
    running --> failed
    running --> cancelled
    completed --> [*]
    failed --> [*]
    cancelled --> [*]
```

| 状态 | 含义 | 进入/离开条件 |
|---|---|---|
| `pending` | 已入队 | 离开:worker 消费 |
| `running` | 循环执行中 | 离开:完成/失败/取消/中断/等待 |
| `awaiting_approval` | 等待工具审批 | 离开:用户决策 |
| `awaiting_input` | 等待用户补充输入(澄清) | 离开:用户回复 |
| `interrupted` | 用户中断,快照已保存 | 离开:resume |
| `completed` / `failed` / `cancelled` | 终态 | - |

## 3. Agent 主循环

```python
async def run(self, ctx: RunContext, sink: EventSink) -> FinalResult:
    await sink.emit(RunStarted(...))

    context = await self.context.assemble(ctx.session, ctx.query)

    while True:
        events = self.model.chat_stream(context.messages, ctx.model_config)
        parsed = await self.parse(events)          # 文本 / 工具调用 / 最终答复

        if parsed.is_final:
            break

        if parsed.tool_calls:
            for call in self.plan_execution(parsed.tool_calls):
                await self.permission.check(call)  # 可能进入 awaiting_approval
                result = await self.tools.execute(call, ctx)
                context.add_result(call, result)
                await sink.emit(ToolResult(...))

        context = await self.context.compress(context)   # 每轮压缩

    await sink.emit(RunCompleted(...))
    return context.to_final_message()
```

要点:

- 每轮一个决策点,模型决定"继续推理/调用工具/输出最终答复"。
- 循环完全无状态:一切上下文来自 `RunContext`(快照),任何 worker 可接管。
- 中间件在钩子上执行:追踪、权限、压缩、记忆、评测采样。

## 4. 事件全生命周期

```text
run_started
  → context_assembled(含 token 明细)
  → memory_retrieved(若有注入)
  → [model_call_start → text_block_* / tool_call_started ...](可多轮)
  → tool_call_finished / tool_result
  → [approval_requested / approval_decided](可选)
  → run_completed | run_failed | run_interrupted | run_cancelled
```

每个事件携带 `run_id` 与 `span_id`,追踪系统按 span 树还原全链路。

## 5. 审批流程

```text
工具调用 permission=dangerous
  → 创建 approval(pending)
  → run 状态 → awaiting_approval
  → 事件 approval_requested(前端弹审批卡片)
  → 用户 POST /approvals/{id}/decide
  → approval 状态更新,事件 approval_decided
  → 恢复消息入队 → run 回到 running → 执行或拒绝该工具
```

## 6. 中断与恢复

- **中断**:`POST /runs/{id}/cancel` → worker 的 `asyncio.Task.cancel()` → 当前模型/工具调用被取消 → `context_state` 快照已持久化 → 状态 `interrupted` → 事件 `run_interrupted`。
- **恢复**:`POST /runs/{id}/resume` → 同一 `run_id` 重新入队 → worker 读快照重建上下文 → 继续循环(系统提示中注明"上次被中断")。
- 恢复的语义:不重放已执行过的工具,从暂停点继续;工具幂等键保证安全。

## 7. 子 agent 流程

```text
父 run 调用工具 spawn_subagent(agent_id, task, inputs)
  → 创建子 run(parent_run_id = 父 run)
  → 入队(与普通 run 相同,由任意 worker 执行)
  → 事件 subagent_started
  → 父 run 等待子 run 结果(订阅事件或查询状态)
  → 子 run 完成 → 结果作为 tool_result 注入父上下文
  → 事件 subagent_finished
```

- 多个子 agent 可并行:每个子 run 是独立任务,worker 池天然并发。
- 子 agent 拥有独立上下文预算,避免拖垮父上下文。
- 深度限制(v1):子 agent 不再派生孙 agent,防止失控。

## 8. 会话复制分叉

```text
POST /sessions/{id}/fork
  → 新会话(fork_from = 原会话)
  → 复制 context_state 快照
  → 复制消息(v1 全量;后续改为引用 + 写时复制)
  → 两个会话此后独立演进,互不影响
```

分叉与中断恢复共享同一套"上下文快照"机制。

## 9. 错误处理与重试

| 故障点 | 策略 |
|---|---|
| 模型调用超时/5xx | 指数退避重试(幂等,无副作用) |
| 工具执行失败 | 按工具 `idempotent` 属性决定是否重试;否则结果标记错误交给模型 |
| 队列消费失败 | 重试至多 N 次,仍失败 → run_failed + 告警 |
| worker 崩溃 | run 状态停留在 `running`;守护进程/健康检查发现后标记 `failed` 或重入队 |
| 审批超时 | approval 可过期(`expired`),run 可选择等待或取消 |

## 10. 钩子点汇总(中间件接口)

| 钩子 | 时机 | 使用方 |
|---|---|---|
| `on_run_start` / `on_run_end` | run 边界 | 追踪、评测、记忆 |
| `before/after_model_call` | 模型调用前后 | 追踪、成本统计、重试 |
| `before/after_tool_call` | 工具执行前后 | 权限、追踪、幂等 |
| `on_event` | 任意事件 | 前端转发、评测采样 |
| `compress_context` | 每轮压缩 | 上下文管理器 |

中间件为可组合列表,顺序可配置,保证主循环不被业务逻辑污染。
