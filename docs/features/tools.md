# 工具体系（Tools）

相关：[[project-overview.md|项目速览]] · [[features/permissions.md|权限与审批]] · [[features/multi-device.md|多设备]]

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
| `run_shell` | shell | 在工作区执行命令，带超时与输出上限 |
| `save_memory` | 记忆 | 保存工作区长期记忆（去重） |
| `search_memories` | 记忆 | 关键词检索长期记忆 |
| `read_tool_output` | 读 | 读取因过长而落盘的工具输出 |
| `todo_write` | 计划 | 维护当前任务的计划/待办清单 |

> 子智能体工具（`spawn_agent` / `wait_agent` / `send_input` / `close_agent`）在 v5 后续批次加入。

## 工具结果格式

```ts
{ ok: true, content: "..." }
{ ok: false, content: "模型可读的错误", error: { code: "EDIT_NOT_FOUND", message: "..." } }
```

- `content` 是给模型看的；`error.code` 是稳定语义，便于模型和 harness 判断。
- 超过 `TOOL_OUTPUT_SPILL_CHARS` 的结果落盘到 `engine_tool_outputs`，模型只看头尾 + `read_tool_output(id)`。
- 工具调用轨迹（name/args/ok/resultPreview/durationMs/errorCode）随 assistant 消息持久化到 `meta.tools`。

## 设备路由

`DEVICE_TOOL_NAMES` 里的工具（文件/shell/glob/grep）在 schema 上多一个 `device` 参数；
`DeviceToolRouter` 按设备名/id 路由：本机设备进程内执行，Runner 设备走网关 + Redis 总线。

## 测试

```powershell
pnpm test   # tools.test.ts / edit-tools.test.ts / todo.test.ts / tool-timeout.test.ts
```

## 面试讲解要点

- **为什么有 edit_file 和 apply_patch 两个？** 单处精确替换用 edit_file 更简单；多文件/多段补丁用 apply_patch 更接近 Codex 的工作流。
- **为什么 apply_patch 要两阶段？** 先解析并校验所有文件，再统一写入，避免中途失败留下半套修改。
- **为什么工具结果要结构化错误码？** 让模型能区分“文件不存在/上下文不匹配/权限拒绝/超时”，而不是靠字符串猜。
