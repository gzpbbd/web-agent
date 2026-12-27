# 工具体系（Tools）

相关：[[project-overview.md|项目速览]] · [[features/permissions.md|权限与审批]] · [[features/multi-device.md|多设备]] · [[features/subagents.md|子智能体]] · [[features/interaction.md|交互：轨迹、分叉、附件、提问]]

## 设计原则

- 工具是 agent 的“手”：每个工具只做一件事，返回模型可读的结构化结果。
- 所有路径工具都经过 `realpath` 工作区守卫；设备工具额外支持 `device` 参数。
- 只读工具可并行；写文件、shell、保存记忆保持串行。
- 工具错误带稳定错误码（`TOOL_TIMEOUT` / `EDIT_NOT_FOUND` / `PATH_OUTSIDE_WORKSPACE` 等），模型据此调整。

## 工具目录

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `read_file` | 读 | 带行号读取文本文件，支持行范围 |
| `write_file` | 写 | 新建/覆盖/追加文件，自动建父目录 |
| `edit_file` | 写 | 精确字符串替换；old_string 必须唯一或 replace_all |
| `apply_patch` | 写 | Codex 风格多文件补丁（Update/Add/Delete） |
| `search_files` | 读 | 文件名 + 内容子串搜索 |
| `glob` | 读 | 按 glob 模式找文件（`**/*.ts`） |
| `grep` | 读 | 正则搜索文件内容，返回 path:line:text |
| `run_shell` | shell | 在工作区执行命令，默认 30s、最长 120s；`background=true` 后台运行返回 `processId` |
| `read_process` | shell | 读取后台进程的新输出 / 等待结束（`wait_ms` 最长 30s） |
| `kill_process` | shell | 终止后台进程树并清理记录 |
| `ask_user` | 交互 | 向用户提问 1–3 题并等待回答（`engine_user_questions` + 输入区提问卡），见 [[features/ask-user.md|`ask_user` 提问]] |
| `spawn_agent` | 编排 | 启动子智能体（深度 1、每父最多 3 个并发） |
| `wait_agent` | 编排 | 等待子智能体完成并取回最终回答 |
| `send_input` | 编排 | 向已完成的子智能体续发消息 |
| `close_agent` | 编排 | 关闭子智能体 / 取消其运行 |
| `save_memory` | 记忆 | 保存工作区长期记忆（去重） |
| `search_memories` | 记忆 | 关键词检索长期记忆 |
| `read_tool_output` | 读 | 读取因过长而落盘的工具输出 |
| `todo_write` | 计划 | 维护当前任务的计划/待办清单；写 `engine_threads.plan` 并推 `plan.updated` 事件（UI 实时吸顶显示进度与当前步骤） |
| `skill` | 读（v7） | 按名称加载 `SKILL.md` 全文（目录见上下文消息的「可用技能」段），见 [[features/instructions-skills.md|项目指令与技能]] |
| `mcp__<server>__<tool>` | 外接（v7） | MCP 服务器暴露的工具，由 `@modelcontextprotocol/sdk` 动态发现，见 [[features/mcp.md|MCP]] |
| `schedule_create` / `schedule_list` / `schedule_update` / `schedule_delete` | 定时（v7） | 在当前会话创建 / 列出 / 修改 / 删除定时任务，见 [[features/schedules.md|定时任务]] |

风险分级（决定是否需要审批，见 [[features/permissions.md|权限与审批]]）：`read_file` / `glob` / `grep` / `search_files` / `read_tool_output` / `search_memories` 为 **read**；
`todo_write` / `ask_user` / 四个子智能体工具为 **plan**（任何模式直接放行）；`run_shell` 为 **shell**；其余（含 `read_process` / `kill_process` / `save_memory`）为 **write**。

## 工具结果格式

```ts
{ ok: true, content: "..." }
{ ok: false, content: "模型可读的错误", error: { code: "EDIT_NOT_FOUND", message: "..." } }
```

- `content` 是给模型看的；`error.code` 是稳定语义，便于模型和 harness 判断。
- 超过 `TOOL_OUTPUT_SPILL_CHARS` 的结果落盘到 `engine_tool_outputs`，模型只看头尾 + `read_tool_output(id)`。
- 工具调用轨迹（name/args/ok/resultPreview/durationMs/errorCode）随 assistant 消息持久化到 `meta.tools`。

## 设备路由

`DEVICE_TOOL_NAMES` = `buildBuiltinTools()`（文件 / shell / 后台进程 / glob / grep）在 schema 上多一个 `device` 参数；
`DeviceToolRouter` 按设备名/id 路由：本机设备进程内执行，Runner 设备走网关 + Redis 总线。
后台进程因此活在执行它的进程里（本机 = 引擎，远程 = Runner），`processId` 只在该进程内有效。

## 测试

```powershell
pnpm test   # tools / edit-tools / todo / tool-timeout / shell-background / ask-user / subagent-* 测试
```

## 面试讲解要点

- **为什么有 edit_file 和 apply_patch 两个？** 单处精确替换用 edit_file 更简单；多文件/多段补丁用 apply_patch 更接近 Codex 的工作流。
- **为什么 apply_patch 要两阶段？** 先解析并校验所有文件，再统一写入，避免中途失败留下半套修改。
- **为什么工具结果要结构化错误码？** 让模型能区分“文件不存在/上下文不匹配/权限拒绝/超时”，而不是靠字符串猜。
- **为什么 run_shell 要有 background 模式？** 前台命令有硬超时（最长 120s），`npm install` / dev server 这类命令必须能跨 run 存活，并用读游标按需拉取输出，否则要么超时要么撑爆上下文。
- **为什么 `ask_user` 不再复用审批表？** 审批是“给不给权限”的决策，提问是“用户提供信息”；复用会把状态机、轨迹和界面语义混在一起，所以拆成 `engine_user_questions` + 输入区提问卡（见 [[features/ask-user.md|`ask_user` 提问]]）。
