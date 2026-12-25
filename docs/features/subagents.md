# 子智能体（Subagents）

相关：[[project-overview.md|项目速览]] · [[features/tools.md|工具体系]] · [[features/permissions.md|权限与审批]] · [[features/interaction.md|交互：轨迹、分叉、附件、提问]]

## 目标

让主 agent 可以把独立、可并行的子任务（调研、独立实现、验证）交给子智能体，各自拥有独立上下文，完成后只把**结论**返回给父级，避免父级上下文被大量工具输出撑爆。参考 Codex 的 `spawn_agent` / `wait_agent` / `send_input` / `close_agent` 与 dsh 的子任务机制。

## 模型

```text
父线程（可见会话）
  └─ spawn_agent(task)  ──► 子线程（hidden，parent_thread_id = 父，agent_label = 标签）
                              └─ 自己的 run（继承父 run 的 modelConfig + permissionMode）
  └─ wait_agent(id)     ◄── 子 run 结束后：最后一条无 tool_calls 的 assistant 消息
  └─ send_input(id, msg) ─► 在子线程上创建新的 run，继续其上下文
  └─ close_agent(id)    ──► cancel 子 run（abort 正在执行的 run）
```

- **深度限制 1 层**：子线程不能再 spawn（`SubagentService.spawn` 检查 `parentThreadId`；子智能体的系统提示也明确禁止）。
- **并发上限 3 / 父**：超过时 `spawn_agent` 返回 `SPAWN_FAILED`，模型需先 `wait_agent` / `close_agent`。
- **同进程执行**：子 run 由 `RunWorker.executeInProcess` 直接执行，不走 claim 队列。原因：`ENGINE_WORKER_CONCURRENCY=1` 时父 run 正阻塞在 `wait_agent`，如果子 run 还要排队等 worker，就会死锁。
- **隐藏线程**：`engine_threads.hidden = true`，不出现在侧栏；父会话结束时不删除，轨迹里可以看到。
- **父子事件**：父 run 写入 `subagent.spawned {childThreadId,label,task}`，轨迹抽屉据此列出子智能体并能跳到子轨迹。

## 组件

| 位置 | 职责 |
| --- | --- |
| `apps/engine/src/application/subagent-service.ts` | 线程/run 创建、并发与深度限制、等待、续聊、关闭、父 run 结束时清理 |
| `apps/engine/src/infrastructure/tools/subagent.ts` | 四个工具的 schema 与参数校验，通过 `SubagentPort` 调用 service |
| `apps/engine/src/index.ts` | late-bound port：worker 需要工具注册表，service 需要 worker |
| `apps/engine/src/domain/system-prompt.ts` | `agentLabel` 存在时切换为“子智能体角色 / 汇报规则” |
| `apps/engine/src/infrastructure/tools/ask-user.ts` | 子线程调用 `ask_user` 直接返回 `ASK_USER_FORBIDDEN` |

## 生命周期与清理

- `RunWorker` 在每个 run 结束（完成/失败/取消）后调用 `onRunSettled` → `SubagentService.onParentRunSettled(parentThreadId)`：**仍在运行的子智能体被取消**（父级已经不再等待它），**已完成的保留**，供下一轮 `send_input` 继续对话；每个父最多保留 12 个已完成的子智能体记录。
- 子 run 同样有租约与心跳；引擎进程崩溃后由 reaper 标记失败。进程内的 `children` 注册表不跨进程/不跨重启，重启后的子线程只能通过轨迹查看，不能再 `send_input`。

## 权限

子智能体**继承父 run 的权限模式**，所以它们发出的每个写文件 / shell 调用仍然走同一套策略与审批（manual 模式下子智能体的写操作同样弹窗）。编排类工具（`spawn_agent` / `wait_agent` / `send_input` / `close_agent` / `ask_user`）归为 `plan` 风险，任何模式下都不需要审批。

## 等待语义

`wait_agent(agentId, timeoutMs)` 轮询子 run 状态（250ms），返回：

```text
状态：completed / failed / cancelled / running（超时时）
<子智能体最终回答>
```

- 父 run 的信号被取消时等待立即返回 `WAIT_FAILED`。
- 工具自身超时上限 30 分钟；父 run 在等待期间持续心跳，不会被 reaper 回收。

## 测试

```powershell
pnpm --filter @web-agent/engine test       # subagent-tools / subagent-service 单测（fake store + fake worker）
$env:ADMIN_URL="http://127.0.0.1:4301"; pnpm tsx scripts/smoke-subagents.ts   # 真模型：spawn → wait → 转述
```

## 边界与暂缓

- 子智能体不能向用户提问（`ask_user` 被禁止），需要在报告里列出问题。
- 没有做子智能体之间的直接通信、也没有子智能体优先级/成本预算。
- 远程设备上的子智能体仍由引擎进程调度，只是工具调用会被路由到挂载的设备。

## 面试讲解要点

- **为什么子 run 不走队列？** 父 run 在 `wait_agent` 里阻塞占着唯一 worker；子 run 入队会形成“等自己”的死锁。进程内直接执行是最小可行方案，代价是子智能体不能跨引擎实例伸缩。
- **为什么限制深度 1、并发 3？** 成本和可观测性：更深的树很难向用户解释，并发过多会争抢同一个工作区产生写冲突。
- **父 run 结束时为什么取消仍在运行的子智能体？** 父级已不再等待，继续跑只是浪费 token；已完成的保留下来支持“追问”。
- **如何防止子智能体绕过审批？** 它继承父级模式，并且 `spawn_agent` 等编排工具本身不触发审批，但子级发出的写操作会按同一策略审批。