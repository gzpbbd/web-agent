# 上下文压缩（Context Compaction）

相关：[[design-decisions.md|设计取舍]] · [[features/memory.md|长期记忆]] · [[features/http-request-logs.md|HTTP 请求日志]]

> v4 更新：压缩现在会处理 `tool` 消息与 `tool_calls`，只按 user 消息边界切分；新增溢出恢复（`CONTEXT_WINDOW_EXCEEDED` 强制压缩一次）、摘要失败熔断（默认 3 次）和工具结果剪枝。详见 [[features/stability.md|稳定性与准确率]]。

## 要解决的问题

一个会话的 `engine_messages` 会无限增长，而模型上下文窗口有限。直接截断会丢掉
早期决策和约束；把全部历史发给模型最终会超出窗口。压缩的做法是：**在压力达到阈值时，
把较早的“已回答历史”交给模型总结成一份检查点摘要，后续只发送摘要 + 最近的消息**。

## 参考实现

- **dsh `compaction-basic`**：事件日志式会话，`compaction/start → compaction/summary → compaction/end`
  把一段已回答历史替换为 checkpoint 用户消息（`<compacted-summary>` + `<recent-messages>`）；
  阈值 `min(W×0.8, W−输出上限−余量)`；支持保留近期原文尾部、`CONTEXT_WINDOW_EXCEEDED` 溢出重试、
  `/compact` 手动压缩；摘要请求复用原对话前缀以命中 KV cache；可选工具结果修剪器。
- **Codex `core/src/compact.rs`**：把历史 + 摘要 prompt 发给模型，用 `CompactionSummary` 项替换历史；
  按 token 预算保留/截断用户消息；配置 `model_auto_compact_token_limit`、
  `model_post_turn_compact_threshold_percent`、`async_compaction_threshold_percent`、`compact_prompt`；
  另有不调模型的 token-budget fallback。

两者共同点：**阈值触发 → 摘要旧历史 → 保留近期 → 失败/溢出可重试**。

## 本项目的实现

### 数据模型

| 位置 | 字段 | 作用 |
| --- | --- | --- |
| `admin_models` | `context_window` | 模型窗口大小（token），由 `config/providers.json` 的 `contextWindow` 种子写入；默认 128000 |
| `engine_messages` | `ordinal` | 全局递增序号；压缩按它划定“已覆盖到哪条消息” |
| `engine_threads` | `compaction_summary` | 检查点摘要文本 |
| `engine_threads` | `compacted_through_ordinal` | 摘要覆盖到的最大 `ordinal`；构造上下文时跳过 `ordinal <= 该值` 的消息 |

### 触发与选择（`apps/engine/src/domain/compaction.ts`）

每次 run 开始、构造模型消息之前：

1. 取 `ordinal > compacted_through_ordinal` 的活跃历史，用 `estimateTokens` 估算 token
   （ASCII 约 4 字符/token，CJK 约 1 字/token，另加每条消息 4 token 开销）。
2. 阈值为 `floor(contextWindow × COMPACT_THRESHOLD_RATIO) − COMPACT_RESERVE_TOKENS`；
   `COMPACT_TRIGGER_TOKENS > 0` 时直接使用该绝对值（调试/测试用）。
3. `planCompaction` 只压缩“已回答历史”（最后一条 assistant 及之前），
   保留最近 `COMPACT_RETAIN_MESSAGES` 条原文；**不会把 user/assistant 一轮拆开**，
   也不会碰当前最后一条 user 消息。
4. 没有可安全压缩的范围（例如只有一轮对话）时返回 `null`，本次不压缩。

### 摘要请求

- 复用当前 run 的模型配置，消息为：原 system prompt + 被压缩的那段原始消息 +
  最后一条 `COMPACTION_INSTRUCTION`（改编自 dsh 的 checkpoint 指令）。
- 如果之前已有摘要，会以 `<previous-summary>` 附在指令里，要求模型“保留仍成立的事实并合并新信息”，
  而不是简单叠加。
- 摘要调用失败或返回空文本：记录日志并继续本次 run（不阻断对话）。

### 注入与后续运行

- 摘要写入 `engine_threads.compaction_summary`，并把 `compacted_through_ordinal` 推进到
  被压缩段的最后一条消息。
- 构造本次上下文时，把摘要放进 system prompt 的 `## 早期对话摘要` 段（`<compacted-summary>` 包裹），
  历史只保留 `ordinal > compacted_through_ordinal` 的消息。
- 本次 run 追加一条 `context.compacted` SSE 事件：
  `{ fromOrdinal, toOrdinal, summaryChars, beforeTokens }`，便于观察。

### 配置

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `COMPACT_THRESHOLD_RATIO` | `0.8` | 触发比例（0.1–0.95） |
| `COMPACT_RESERVE_TOKENS` | `8192` | 预留余量，从阈值里扣掉 |
| `COMPACT_RETAIN_MESSAGES` | `6` | 保留最近多少条已回答消息原文 |
| `COMPACT_TRIGGER_TOKENS` | `0` | 大于 0 时用绝对阈值覆盖比例公式 |

## 取舍与暂缓

- token 估算是启发式，不是精确 tokenizer；预留余量和 0.8 比例用于吸收误差。
- 没有实现手动 `/compact`、溢出错误重试、工具结果修剪器、保留原文尾部模式；
  这些是 dsh/Codex 的进阶能力，当前规模不需要。
- 摘要只覆盖“已回答”的消息；未回答的当前输入永远不会被摘要。
- 摘要质量取决于模型；prompt 已要求只输出 checkpoint 文本、不调用工具。

## 如何验证

```powershell
pnpm test                          # compaction.test.ts：范围选择、轮次边界、提示注入
```

强制压缩的端到端验证（测试环境）：

```powershell
# .env 中设置：
#   COMPACT_TRIGGER_TOKENS=1
#   COMPACT_RETAIN_MESSAGES=0
# 然后跑 smoke，并设置 EXPECT_COMPACTION=1
$env:EXPECT_COMPACTION = "1"; pnpm test:smoke
```

Smoke 会断言第二轮 run 的 SSE 事件里出现 `context.compacted`。也可以直接查库：

```sql
SELECT id, compaction_summary IS NOT NULL AS compacted, compacted_through_ordinal
FROM engine_threads
ORDER BY updated_at DESC
LIMIT 5;
```
