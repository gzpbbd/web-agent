# 06 上下文管理与会话压缩

## 1. 上下文组成

每次 run 组装上下文时,按固定顺序拼接:

```text
1. system(系统提示 + 环境感知)
2. memory(长期记忆检索注入块)
3. summary(更早历史的滚动摘要)
4. window(最近 N 条消息,滑动窗口)
5. tool_results(工具结果,超限时以引用代替)
```

| 区块 | 默认预算 | 来源 |
|---|---|---|
| system | 1k token | `agents.system_prompt` + 时间/任务/上下文用量注入 |
| memory | 2k token | `memory_entries` 检索 top-k(见 [07-memory.md](07-memory.md)) |
| summary | 2k token | `sessions.context_state.summary` 滚动摘要 |
| window | 20k token | `messages` 表最近消息 |
| reserve | 4k token | 保留给模型输出 |

默认总预算 32k token,由 `agents.context_config.max_tokens` 覆盖。

## 2. Token 记账

- 每条消息落库 `token_count`;模型返回的 `usage` 为准,缺失时用字符近似估算。
- 组装时先估算总 token,超预算触发压缩(见下),再发起模型调用。
- 压缩前后都产生事件(`context_assembled` 带 token 明细),供前端与评测观测。

## 3. 压缩方法(由轻到重)

### 3.1 滑动窗口

- 只保留最近 `window_size` 条消息(默认 20)。
- 窗口内但超预算时,优先丢弃"低价值"消息(如已总结过的早期工具结果)。

### 3.2 滚动摘要

- 被窗口挤出的消息进入摘要管线:
  - 同步路径(预算压力大时):对最旧区块做一次快速摘要,替换为一条 `summary` 区块;
  - 异步路径(推荐):run 结束后入后台队列,由摘要 worker 精炼,更新 `context_state.summary`。
- 摘要内容随时间重写(增量合并),不是简单 append。

### 3.3 工具结果卸载

- 单条工具结果超过阈值(如 2k token)时,正文替换为引用块,完整结果写对象存储。
- 模型需要细节时主动调用 `read_tool_result(ref_id)`(见 [05-tools.md](05-tools.md))。

### 3.4 检索注入(主动召回)

- 超出窗口的历史,不再线性保留,而是**按需检索**:
  - 长期记忆检索(语义);
  - 会话内历史检索(把窗口外消息切成块入临时索引,RAG)。
- v1 先做长期记忆检索,会话内 RAG 作为下一迭代。

### 3.5 硬截断兜底

- 仍超预算时,按"重要性"裁剪:system 与最新消息不可裁剪,其次摘要,最后窗口。

## 4. 压缩触发与恢复

```text
组装上下文
  → token 估算
  → 超预算?
     ├─ 先窗口收缩
     ├─ 再摘要化(同步快速版)
     ├─ 再卸载工具结果
     └─ 最后硬截断
  → 输出最终上下文 + context_assembled 事件
```

- 每轮循环结束后更新 `context_state`(token 用量、摘要、窗口游标),作为可恢复快照。
- **恢复**:中断/分叉/恢复运行时,worker 直接读快照重建上下文,不需要重放全部历史。

## 5. 中间件挂载点(上下文相关)

```text
on_run_start
  → assemble_context      (system → memory → summary → window)
  → before_model_call
  → after_model_call
  → parse
  → before_tool_call / after_tool_call
  → compress_context      (每轮末尾)
  → on_run_end
```

压缩、记忆注入、权限、追踪、评测都以中间件形式挂在这些钩子上,互不侵入主循环。

## 6. 开放问题

- 会话内历史 RAG 的块大小与索引策略。
- 摘要的评测标准(信息保真率)。
- token 估算的本地化(是否引入 tiktoken 依赖)。
