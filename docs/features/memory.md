# 长期记忆（Memory）

相关：[[design-decisions.md|设计取舍]] · [[features/context-compaction.md|上下文压缩]]

## 目标

让用户在某个工作区里明确要求记住的稳定事实/偏好，跨会话生效：
会话 A 说“记住：我最喜欢的饮料是乌龙茶”，会话 B 里问“我最喜欢什么”时能回答出来。

## 参考实现

- **dsh**：没有内置记忆。它通过 MCP 接入第三方记忆服务器（Memorix / MCP Reference Memory / Engram），
  把服务器工具暴露成 `mcp__<server>__<tool>`，再用一句提示词告诉模型“该写就写、该查就查”。
- **Codex**：内置两阶段流水线。Phase 1 按 rollout 并行抽取结构化记忆（写回 state DB、脱敏）；
  Phase 2 单锁全局合并到 `~/.codex/memories`（`MEMORY.md`、`memory_summary.md`、`raw_memories.md`、
  `rollout_summaries/`），再由读路径把记忆作为 developer 指令注入或用专用工具访问。
  开关是 `generate_memories` / `use_memories`。

## 本项目的实现（薄切片）

采用“**显式工具 + 系统提示注入**”：

### 数据模型

`engine_memories`（按工作区隔离）：

| 字段 | 说明 |
| --- | --- |
| `id` | UUID 主键 |
| `workspace_id` | 工作区快照 ID（`engine_threads.workspace_id`），同一工作区的所有会话共享 |
| `content` | 一条简洁、独立的事实/偏好，最多 500 字 |
| `source_run_id` | 写入它的 run → `engine_runs.id`（运行删除时置空） |
| `created_at` / `updated_at` / `last_used_at` | 时间戳；`last_used_at` 用于排序和后续淘汰 |

唯一索引 `(workspace_id, content)` 用于去重：重复保存同一条内容只会刷新 `updated_at`。

### 写入：工具 `save_memory`

- 参数：`{ content: string }`（必填，trim 后非空，≤500 字）。
- 模型在用户明确说“记住…”或给出可复用的稳定偏好时调用；系统提示里也写明了这条规则。
- 返回“已记住”或“这条记忆已存在”。

### 读取：注入 + 工具 `search_memories`

- **每次运行前**：`listMemoriesForPrompt(workspaceId, limit=12, maxChars=4000)` 按
  `COALESCE(last_used_at, updated_at)` 倒序取记忆，注入 system prompt 的 `## 长期记忆` 段，
  同时刷新这些记忆的 `last_used_at`。
- **工具检索**：`search_memories({ query?, limit? })` 做 `ILIKE` 关键词匹配（`%`/`_` 已转义），
  `query` 为空时返回最近使用的记忆；同样刷新 `last_used_at`。

### 隔离与边界

- 记忆按 **workspace** 隔离（`engine_threads` 的快照 ID），不跨工作区；同一用户不同工作区互不可见。
- 不保存密码、令牌等敏感凭据；系统提示和工具描述都明确要求不要保存。
- 目前**不做后台自动抽取**（避免每轮额外一次模型调用）；也不做记忆管理 UI。

### 配置

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `MEMORY_PROMPT_LIMIT` | `12` | 每次注入的最多记忆条数 |
| `MEMORY_PROMPT_MAX_CHARS` | `4000` | 注入内容的最大字符数 |

## 后续可做

- Codex 式 Phase 1 后台抽取（每轮结束异步提炼候选记忆）+ Phase 2 合并去重。
- 记忆列表/删除的前端管理界面。
- 基于使用频率的淘汰（`last_used_at` 已经在记录）。

## 如何验证

```powershell
pnpm test                 # memory-tools.test.ts：保存、去重、输入校验、搜索
```

端到端（真实模型，见 `scripts/smoke.ts`）：

1. 新会话 A 发消息要求调用 `save_memory` 记住“我最喜欢的饮料是乌龙茶”，断言工具调用成功；
2. 新建会话 B（同一工作区）问“我最喜欢的饮料是什么”，断言回答包含“乌龙茶”（说明记忆已注入）。

直接查库：

```sql
SELECT workspace_id, content, last_used_at FROM engine_memories ORDER BY updated_at DESC;
```
