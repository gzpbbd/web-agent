# 02 前后端接口与数据格式

> 约定:所有接口前缀 `/api/v1`;请求/响应均为 JSON(SSE 除外);时间一律 UTC ISO-8601;ID 统一为字符串前缀 + 随机 ID(如 `run_01J...`)。

## 1. 接口总览

### 1.1 会话与消息

| 方法   | 路径                        | 说明                                  |
| ------ | --------------------------- | ------------------------------------- |
| POST   | `/sessions`               | 创建会话,body:`{agent_id, title?}`  |
| GET    | `/sessions`               | 会话列表(query:`agent_id`, 分页)    |
| GET    | `/sessions/{id}`          | 会话详情(含上下文统计)                |
| POST   | `/sessions/{id}/messages` | 发送用户消息,返回`{run_id}`         |
| GET    | `/sessions/{id}/messages` | 消息历史(query:`before`, `limit`) |
| POST   | `/sessions/{id}/fork`     | 复制分叉会话                          |
| DELETE | `/sessions/{id}`          | 删除会话                              |

### 1.2 运行控制

| 方法 | 路径                  | 说明                                       |
| ---- | --------------------- | ------------------------------------------ |
| GET  | `/runs/{id}/events` | SSE 事件流(`Last-Event-ID` 支持重连回放) |
| POST | `/runs/{id}/cancel` | 取消运行(尽力而为的即时中断)               |
| POST | `/runs/{id}/resume` | 从中断/等待状态恢复运行                    |
| GET  | `/runs/{id}`        | 运行状态查询                               |

### 1.3 审批(HITL)

| 方法 | 路径                          | 说明                                        |
| ---- | ----------------------------- | ------------------------------------------- |
| GET  | `/approvals?status=pending` | 待审批列表                                  |
| POST | `/approvals/{id}/decide`    | 审批决策,body:`{approved: bool, reason?}` |

### 1.4 智能体与工具

| 方法             | 路径             | 说明                               |
| ---------------- | ---------------- | ---------------------------------- |
| GET/POST         | `/agents`      | 自定义 agent 列表/创建             |
| GET/PATCH/DELETE | `/agents/{id}` | agent 详情/修改/删除               |
| GET              | `/tools`       | 可用工具列表(含 Schema 与权限等级) |

## 2. 错误格式

统一错误响应:

```json
{
  "error": {
    "code": "SESSION_NOT_FOUND",
    "message": "会话不存在或无权访问",
    "detail": {}
  }
}
```

常见错误码:

| 错误码                    | HTTP | 场景                 |
| ------------------------- | ---- | -------------------- |
| `UNAUTHORIZED`          | 401  | 未认证/凭证失效      |
| `FORBIDDEN`             | 403  | 无权限访问资源       |
| `NOT_FOUND`             | 404  | 资源不存在           |
| `VALIDATION_ERROR`      | 422  | 参数校验失败         |
| `AGENT_BUSY`            | 409  | 会话已有运行在进行   |
| `RUN_NOT_INTERRUPTIBLE` | 409  | 运行不处于可中断状态 |
| `APPROVAL_DECIDED`      | 409  | 审批已被处理         |
| `RATE_LIMITED`          | 429  | 触发限流/配额        |
| `INTERNAL_ERROR`        | 500  | 服务内部错误         |

## 3. 核心数据格式

### 3.1 Session

```json
{
  "id": "ses_01J...",
  "user_id": "usr_01J...",
  "agent_id": "agt_01J...",
  "title": "股票分析",
  "status": "idle",
  "context_state": {
    "token_usage": 18432,
    "summary": "用户想分析伊利股份的估值...",
    "window_size": 20
  },
  "fork_from": null,
  "created_at": "2026-08-09T02:00:00.000Z",
  "updated_at": "2026-08-09T02:05:12.000Z"
}
```

`status`: `idle | running | awaiting_approval | awaiting_input | interrupted`

### 3.2 Message(内容块结构)

```json
{
  "id": "msg_01J...",
  "session_id": "ses_01J...",
  "role": "assistant",
  "content": [
    {
      "type": "text",
      "text": "我先查询一下行情数据。"
    },
    {
      "type": "tool_call",
      "tool_call_id": "tc_01J...",
      "name": "fetch_stock_kline",
      "arguments": {"symbol": "600887", "period": "daily"}
    },
    {
      "type": "tool_result",
      "tool_call_id": "tc_01J...",
      "content": "{\"close\": [25.1, 25.4, ...]}",
      "ref_id": null,
      "truncated": false
    }
  ],
  "token_count": 1520,
  "created_at": "2026-08-09T02:05:12.000Z"
}
```

内容块类型:

| type            | 说明                                           |
| --------------- | ---------------------------------------------- |
| `text`        | 文本块                                         |
| `image`       | 图片(引用对象存储 URL)                         |
| `tool_call`   | 模型发起的工具调用                             |
| `tool_result` | 工具执行结果;过大时写入`ref_id`,正文只留引用 |

### 3.3 Run

```json
{
  "id": "run_01J...",
  "session_id": "ses_01J...",
  "status": "running",
  "triggered_by": "user",
  "parent_run_id": null,
  "trace_id": "trc_01J...",
  "error": null,
  "started_at": "2026-08-09T02:05:12.000Z",
  "finished_at": null
}
```

`status` 状态机:`pending → running → awaiting_approval/awaiting_input → completed/failed/interrupted/cancelled`,详见 [08-execution-flow.md](08-execution-flow.md)。

### 3.4 Agent 定义

```json
{
  "id": "agt_01J...",
  "user_id": "usr_01J...",
  "name": "股票研究助手",
  "description": "查询行情、读取财报并生成分析",
  "system_prompt": "你是一名专业的 A 股研究助理...",
  "model_config": {
    "provider": "dashscope",
    "model": "qwen-plus",
    "temperature": 0.3,
    "max_tokens": 4096
  },
  "tool_ids": ["fetch_stock_kline", "search_reports", "shell"],
  "memory_config": {"enabled": true, "retrieval_top_k": 5},
  "context_config": {"max_tokens": 32000, "window_size": 20},
  "permission_defaults": {"dangerous_tools": "approve"},
  "version": 1,
  "created_at": "2026-08-09T02:00:00.000Z"
}
```

## 4. SSE 事件流

端点:`GET /api/v1/runs/{run_id}/events`

- 支持 `Last-Event-ID` 重连,服务端从 `events:{run_id}` 流回放。
- 每 30s 发送 `heartbeat` 事件保活。
- 事件 `id` 单调递增,即回放游标。

### 4.1 事件通用结构

```json
{
  "id": "evt_01J...",
  "run_id": "run_01J...",
  "session_id": "ses_01J...",
  "type": "text_block_delta",
  "ts": "2026-08-09T02:05:13.000Z",
  "span_id": "sp_01J...",
  "data": {"delta": "你好"}
}
```

### 4.2 事件类型表

| type                                                             | data 关键字段                                             | 触发时机         |
| ---------------------------------------------------------------- | --------------------------------------------------------- | ---------------- |
| `run_started`                                                  | `agent_id`                                              | 运行开始         |
| `run_completed`                                                | `final_message_id`, `token_usage`                     | 正常运行结束     |
| `run_failed`                                                   | `error`                                                 | 运行失败         |
| `run_interrupted`                                              | `reason`                                                | 中断             |
| `run_cancelled`                                                | -                                                         | 用户取消         |
| `context_assembled`                                            | `token_usage`, `sources`                              | 上下文组装完成   |
| `memory_retrieved`                                             | `count`, `entries`                                    | 长期记忆检索注入 |
| `model_call_start`                                             | `model`, `messages_len`                               | 模型调用开始     |
| `model_call_end`                                               | `usage`                                                 | 模型调用结束     |
| `text_block_start` / `text_block_delta` / `text_block_end` | `text`/`delta`                                        | 流式文本         |
| `tool_call_started`                                            | `tool_call_id`, `name`, `arguments`                 | 工具执行开始     |
| `tool_call_finished`                                           | `tool_call_id`, `status`, `duration_ms`             | 工具执行结束     |
| `tool_result`                                                  | `tool_call_id`, `content` 或 `ref_id`               | 工具结果就绪     |
| `approval_requested`                                           | `approval_id`, `tool_name`, `arguments`, `reason` | 触发审批         |
| `approval_decided`                                             | `approval_id`, `approved`                             | 审批结果         |
| `subagent_started`                                             | `child_run_id`, `agent_id`, `task`                  | 子 agent 启动    |
| `subagent_finished`                                            | `child_run_id`, `status`                              | 子 agent 结束    |
| `memory_written`                                               | `entry_id`, `kind`                                    | 记忆写入         |
| `heartbeat`                                                    | -                                                         | 保活             |

### 4.3 事件消费方

| 消费方   | 关注事件                                                             |
| -------- | -------------------------------------------------------------------- |
| 前端     | `text_block_*`、`tool_call_*`、`approval_requested`、`run_*` |
| 追踪系统 | 全部(带`span_id` 关联)                                             |
| 评测系统 | `run_completed`、`tool_call_*`、`model_call_*`                 |
| 记忆系统 | `run_completed` 触发异步提取                                       |

## 5. 调用时序示例

```text
POST /sessions/ses_1/messages
  body: {"content": "帮我分析伊利股份"}
  → 200 {"run_id": "run_1"}

GET /runs/run_1/events   (SSE,持续到 run_completed)

  event: run_started
  event: context_assembled
  event: memory_retrieved
  event: model_call_start
  event: text_block_delta  xN
  event: tool_call_started  (fetch_stock_kline)
  event: tool_call_finished
  event: tool_result
  event: model_call_start
  event: text_block_delta  xN
  event: run_completed
```

## 6. 开放问题

- 认证头格式与登录流程(见 `10-auth.md`,暂以 `X-User-Id` 调试头占位)。
- 消息历史分页游标格式。
- 多个 run 并发作用于同一会话时是否允许(v1:禁止,返回 `AGENT_BUSY`)。
