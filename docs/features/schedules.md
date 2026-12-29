# 定时任务（Scheduled Tasks）

相关：[[features/instructions-skills.md|项目指令与技能]] · [[features/mcp.md|MCP]] · [[features/stability.md|稳定性]] · [[features/interaction.md|交互]]

## 产品形态：定时任务属于会话

Codex 的自动化任务（Automations）绑定项目 / 线程：到点在该线程里发一条消息并开跑，结果就出现在原来的对话里。
web-agent 采用同一种模型，**定时任务挂在会话（thread）上**，而不是独立的“全局任务列表”：

- 用户在某个会话里说“每天早上 9 点提醒我开站会”，agent 调 `schedule_create` 建任务；
- 到点后引擎在**同一个会话**里以用户身份发一条 `[定时任务] <标题>\n\n<prompt>` 消息，并创建一个普通 run；
- 模型的回答、工具调用、执行轨迹都像正常一轮对话一样留在这个会话里，用户点开会话就能看到；
- 定时任务面板显示在会话顶部（`SchedulePanel.vue`），可以暂停 / 恢复 / 删除。

这样做的理由：任务需要的上下文（工作区、模型、历史对话）本来就在会话里；用户也会自然地在“这件事发生的会话”里找结果。

## 数据模型（`engine_scheduled_tasks`，迁移 `007_v7_schedules.sql`）

| 字段 | 说明 |
| --- | --- |
| `id` | 主键 `sch_<12 位 hex>`（短 id，便于在工具输出和 UI 里阅读） |
| `thread_id` | 所属会话 → `engine_threads(id)`，`ON DELETE CASCADE` |
| `title` / `prompt` | 任务名与到点发给 agent 的指令 |
| `cron` | **5 段** cron：分 时 日 月 周（如 `0 9 * * 1-5`） |
| `timezone` | IANA 时区，默认 `Asia/Shanghai` |
| `enabled` | 是否启用（暂停 = false） |
| `next_run_at` | 下一次触发时间（UTC）；调度器触发后重新计算 |
| `last_run_at` / `last_run_id` | 最近一次触发时间与创建的 run |
| `model_config` | **创建任务时的模型配置快照**（含 apiKey） |
| `permission_mode` | 创建任务时的权限模式快照 |
| `created_at` / `updated_at` | 时间戳 |

索引：`(enabled, next_run_at)` 给调度器扫到期任务；`(thread_id, created_at)` 给会话列任务。

**为什么要快照 `model_config`**：`engine_runs.model_config` 在 run 进入终态时会抹掉 `apiKey`（安全要求，见 [[design-decisions.md|设计取舍]]）。
定时任务在**建任务那一刻**拿到的是当前会话正在用的完整模型配置；如果触发时再去 thread 上找，用户后来换过模型或 key 就找不回来了。
快照存在任务行上，触发时原样传给 `createRunWithUserMessage`。

## cron 与时间（`domain/cron.ts`）

- 自己实现的最小 5 段解析（`parseCron`）：`*`、数字、`a-b` 范围、`,` 列表、`/n` 步长；周日可用 `0` 或 `7`。
- 语义遵循标准 cron：**日与周同时受限时取“或”**（`0 0 1 * 1` = 每月 1 号或每周一）。
- 时区换算用 `Intl.DateTimeFormat` 求某个时刻在目标时区的偏移，逐分钟推进找到第一个匹配时刻（最多找一年；`0 0 31 2 *` 这种永远不匹配的表达式返回 `null`，创建时直接报错，runner 里则把 `next_run_at` 推到一年后避免空转）。
- `assertTimeZone` 用 `Intl` 校验时区名，非法时区在创建 / 更新时被拒绝。

## 调度器（`application/schedule-runner.ts`）

- 引擎启动时 `scheduleRunner.start()`，每 `SCHEDULER_TICK_MS`（默认 **15s**）跑一次 `tick()`，启动时立即跑一次；timer `unref()` 不阻止进程退出；`ticking` 标志防止同一进程内重入。
- **领取（claim）是乐观更新**：`claimScheduledTask(id, expectedNextRunAt)` 执行
  `UPDATE … SET next_run_at = now() + interval '1 hour' WHERE id = $1 AND enabled AND next_run_at = $2 RETURNING *`。
  只有把 `next_run_at` 从旧值改掉的那个调用者拿到行；多引擎实例同时扫到同一条任务也只会触发一次。`+1 小时` 是“领取占位”，防止领取后进程崩溃导致每分钟重复触发。
- **触发（fire）**：
  1. 读 thread；不存在（被删）→ `enabled=false`，不再空转；
  2. `createRunWithUserMessage(threadId, "[定时任务] 标题\n\nprompt", modelConfig, permissionMode)`：写一条 user 消息 + 一个 queued run；
  3. `markScheduledTaskRun(id, next, run.id)` 写 `last_run_at` / `last_run_id` 并把 `next_run_at` 设为**按 cron 算出的下一次**（从 `max(now, 原 next_run_at)` 起算，避免延迟触发后跳过次数）；
  4. `worker.wake()` 立即唤醒 worker；随后 SSE 把这条消息与新的回复推给打开该会话的页面。
- **会话正忙**（`ThreadBusyError`，上一轮还在跑）：不排队堆积，`next_run_at` 设为 **60 秒后**重试，`last_run_id` 不动。
- 其它异常：记日志，`next_run_at` 照常推进到下一次（不因为一次失败每分钟重试打扰用户）。

## 模型工具（`infrastructure/tools/schedule.ts`）

| 工具 | 参数 | 说明 |
| --- | --- | --- |
| `schedule_create` | `title`, `prompt`, `cron`, `timezone?` | 在当前会话创建任务；校验标题 / prompt / cron / 时区；模型与权限取当前 run 的快照 |
| `schedule_list` | — | 列出当前会话的任务（只读工具） |
| `schedule_update` | `id`, `cron?`, `enabled?` | 改 cron 或暂停 / 恢复；cron 变化或从暂停恢复时重新计算 `next_run_at` |
| `schedule_delete` | `id` | 删除当前会话的任务；不是本会话的任务返回 `SCHEDULE_NOT_FOUND` |

所有工具都按 `run.threadId` 限定作用域，模型无法操作别的会话的任务。

## HTTP API 与前端

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/conversations/:id/schedules` | 管理端：列出会话的定时任务（校验会话归属） |
| `PATCH` | `/api/schedules/:id` | 管理端：`{ enabled?, cron?, timezone?, title?, prompt? }` |
| `DELETE` | `/api/schedules/:id` | 管理端：删除（204） |
| `GET` | `/v1/threads/:threadId/schedules` | 引擎端内部接口（管理端代理调用） |
| `GET` / `PATCH` / `DELETE` | `/v1/schedules/:id` | 引擎端内部接口 |

前端 `SchedulePanel.vue`（`ChatView.vue` 中紧跟 `PlanPanel`）：

- 可折叠卡片：`定时任务 · 启用数/总数 · 下次：MM/DD HH:mm · 任务名`；
- 每个任务一行：标题、`cron · 时区 · 下次 …（· 上次 …）`，右侧暂停 / 恢复与删除图标按钮（删除先 confirm 二次确认，删后不再触发）；暂停的任务名加删除线；
- 数据在 `selectConversation` 时加载，一轮 run 结束后刷新，agent 调用了 `schedule_*` 工具（`tool.finished` 事件）也会立即重新拉取；
- 前端 `stores/chat.ts`：`state.schedules`、`loadSchedules`、`toggleSchedule`、`removeSchedule`。

## 配置

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `SCHEDULER_TICK_MS` | `15000` | 调度器扫描间隔（1000–600000） |

## 边界与取舍

- 只支持 5 段 cron，不支持秒级 / `@daily` 之类的宏；时区按任务单独存。
- 没有独立的“任务中心”页面：任务列表在会话里，跨会话的总览暂不做。
- 调度器内嵌在引擎进程里，多实例靠乐观 claim 互斥；没有单独的小时级调度服务（当前规模足够）。
- 触发时使用任务创建时的模型 / 权限快照，而不是会话“当前”的模型——修改模型请重建任务（UI 或 `schedule_update` 暂不改模型）。

## 验证

- `apps/engine/test/cron.test.ts`（6 个）：解析与校验、步长 / 列表 / 范围、日与周“或”语义、时区（`Asia/Shanghai` / `UTC` / 夏令时时区）、永不匹配返回 `null`。
- `apps/engine/test/schedule.test.ts`（4 个）：创建校验与模型快照、列表 / 更新 / 删除的会话作用域、runner 到期触发并重排下次时间、会话忙碌时 60 秒后重试。
- `scripts/smoke-v6.ts`（真实模型 GLM-5.4）：`schedule_create` 创建任务 → `schedule_update` 改成 `* * * * *` → 一分钟内该会话出现 `[定时任务] …` 用户消息并触发 run → 暂停 / 删除接口生效。
- UI：`SchedulePanel` 的暂停 / 恢复 / 删除按钮在浏览器里实测（暂停后再次调用返回 `enabled=false`，恢复后 `next_run_at` 重算，删除后列表减少）。

## 面试要点

- **为什么定时任务绑会话**：上下文、模型、历史都在会话里；结果与执行过程自然落在用户预期的地方，不需要新造“任务结果页”。
- **为什么用 `next_run_at` 乐观更新领取**：没有额外锁表 / 分布式锁，一条带条件的 `UPDATE` 就保证同一时刻只触发一次；占位 `+1h` 是崩溃兜底。
- **为什么要存模型快照**：run 终态会抹掉 apiKey，任务必须在创建时自己留一份完整配置。
- **为什么会话忙要延后 60 秒**：不打断用户正在进行的一轮对话，也不堆多个排队 run；一分钟后重试即可。
