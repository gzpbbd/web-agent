# 04 数据表与存储设计

> 以下 DDL 为 **v0.1 草案**,用于确定字段与关系;正式迁移用 Alembic 管理。所有表使用 `TEXT` 主键(前缀 ID),时间统一 `TIMESTAMPTZ`。

## 1. 存储选型总览

| 存储 | 用途 | 数据 |
|---|---|---|
| PostgreSQL | 权威状态、关系与事务 | 用户/agent/会话/消息/运行/审批/工具/追踪/记忆元数据 |
| Redis | 热数据与队列 | 上下文快照缓存、事件总线、任务队列、限流计数、分布式锁、幂等键 |
| pgvector | 向量索引 | 记忆与 RAG 的 embedding |
| 对象存储 | 大对象 | 文件、工具结果卸载、artifact(本地 FS / MinIO) |

## 2. 关系表设计(DDL 草案)

### 2.1 users

```sql
CREATE TABLE users (
    id            TEXT PRIMARY KEY,            -- 'usr_...'
    username      TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL DEFAULT 'user', -- user / admin
    quota         JSONB NOT NULL DEFAULT '{}',  -- rpm/tpm/预算
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

### 2.2 agents(自定义 agent)

```sql
CREATE TABLE agents (
    id                  TEXT PRIMARY KEY,      -- 'agt_...'
    user_id             TEXT NOT NULL REFERENCES users(id),
    name                TEXT NOT NULL,
    description         TEXT NOT NULL DEFAULT '',
    system_prompt       TEXT NOT NULL,
    model_config        JSONB NOT NULL,
    tool_ids            JSONB NOT NULL DEFAULT '[]',
    memory_config       JSONB NOT NULL DEFAULT '{}',
    context_config      JSONB NOT NULL DEFAULT '{}',
    permission_defaults JSONB NOT NULL DEFAULT '{}',
    version             INT NOT NULL DEFAULT 1,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_agents_user ON agents(user_id);
```

### 2.3 sessions

```sql
CREATE TABLE sessions (
    id            TEXT PRIMARY KEY,             -- 'ses_...'
    user_id       TEXT NOT NULL REFERENCES users(id),
    agent_id      TEXT NOT NULL REFERENCES agents(id),
    title         TEXT NOT NULL DEFAULT '新会话',
    status        TEXT NOT NULL DEFAULT 'idle', -- idle/running/awaiting_approval/awaiting_input/interrupted
    context_state JSONB NOT NULL DEFAULT '{}',  -- 摘要/滑动窗口/token 用量/卸载引用
    fork_from     TEXT REFERENCES sessions(id),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_sessions_user_updated ON sessions(user_id, updated_at DESC);
```

`context_state` 是**可恢复快照**:任何 worker 读它即可继续执行,是实现中断恢复与会话分叉的关键。

### 2.4 messages

```sql
CREATE TABLE messages (
    id          TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL REFERENCES sessions(id),
    role        TEXT NOT NULL,                  -- user/assistant/system/tool
    content     JSONB NOT NULL,                 -- content blocks(见 02-api.md)
    token_count INT NOT NULL DEFAULT 0,
    run_id      TEXT,                           -- 产生该消息的 run
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_messages_session ON messages(session_id, created_at);
```

### 2.5 runs

```sql
CREATE TABLE runs (
    id            TEXT PRIMARY KEY,
    session_id    TEXT NOT NULL REFERENCES sessions(id),
    parent_run_id TEXT REFERENCES runs(id),     -- 子 agent 关联
    status        TEXT NOT NULL DEFAULT 'pending',
    triggered_by  TEXT NOT NULL DEFAULT 'user', -- user/approval_resume/subagent/background
    trace_id      TEXT,
    error         JSONB,
    started_at    TIMESTAMPTZ,
    finished_at   TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_runs_session ON runs(session_id, created_at DESC);
CREATE INDEX idx_runs_status ON runs(status);
```

### 2.6 approvals

```sql
CREATE TABLE approvals (
    id           TEXT PRIMARY KEY,
    run_id       TEXT NOT NULL REFERENCES runs(id),
    tool_name    TEXT NOT NULL,
    arguments    JSONB NOT NULL,
    reason       TEXT,
    status       TEXT NOT NULL DEFAULT 'pending', -- pending/approved/rejected/expired
    requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    decided_at   TIMESTAMPTZ,
    decided_by   TEXT
);
CREATE INDEX idx_approvals_run ON approvals(run_id);
CREATE INDEX idx_approvals_pending ON approvals(status) WHERE status = 'pending';
```

### 2.7 tools(注册表)

```sql
CREATE TABLE tools (
    id                TEXT PRIMARY KEY,
    name              TEXT NOT NULL UNIQUE,
    description       TEXT NOT NULL,
    parameters_schema JSONB NOT NULL,           -- JSON Schema
    source            TEXT NOT NULL,            -- builtin / mcp / skill
    permission        TEXT NOT NULL DEFAULT 'write', -- read_only / write / dangerous
    sandbox_policy    JSONB NOT NULL DEFAULT '{}',
    parallel_safe     BOOLEAN NOT NULL DEFAULT TRUE,
    enabled           BOOLEAN NOT NULL DEFAULT TRUE,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

### 2.8 memory_entries

```sql
CREATE TABLE memory_entries (
    id               TEXT PRIMARY KEY,
    user_id          TEXT NOT NULL REFERENCES users(id),
    agent_id         TEXT,
    kind             TEXT NOT NULL,             -- episodic / semantic / preference / profile
    content          TEXT NOT NULL,
    embedding        VECTOR(1536),              -- 维度随嵌入模型配置
    importance       FLOAT NOT NULL DEFAULT 0.5,
    metadata         JSONB NOT NULL DEFAULT '{}', -- 来源 run_id、访问次数、来源时间
    last_accessed_at TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_memory_user_kind ON memory_entries(user_id, kind);
CREATE INDEX idx_memory_embedding
    ON memory_entries USING hnsw (embedding vector_cosine_ops);
```

### 2.9 trace_spans(执行链路跟踪)

```sql
CREATE TABLE trace_spans (
    id             TEXT PRIMARY KEY,
    run_id         TEXT NOT NULL REFERENCES runs(id),
    parent_span_id TEXT,
    name           TEXT NOT NULL,
    kind           TEXT NOT NULL,               -- loop/model/tool/memory/approval/subagent
    start_ts       TIMESTAMPTZ NOT NULL,
    end_ts         TIMESTAMPTZ,
    duration_ms    INT,
    attrs          JSONB NOT NULL DEFAULT '{}',
    status         TEXT NOT NULL DEFAULT 'ok'
);
CREATE INDEX idx_trace_run ON trace_spans(run_id, start_ts);
```

### 2.10 artifacts

```sql
CREATE TABLE artifacts (
    id          TEXT PRIMARY KEY,
    session_id  TEXT,
    run_id      TEXT,
    filename    TEXT NOT NULL,
    storage_key TEXT NOT NULL,                  -- 对象存储 key
    size        BIGINT NOT NULL,
    mime_type   TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

## 3. Redis 用途明细

| Key 模式 | 用途 | 说明 |
|---|---|---|
| `run:queue` | 任务队列 | Stream + consumer group,`XADD/XREADGROUP` |
| `background:queue` | 后台任务(记忆/摘要/评测) | 独立流,worker 分离 |
| `events:{run_id}` | 事件流 | SSE 回放(`XRANGE`),按 TTL 清理 |
| `run:{run_id}:lock` | 分布式锁 | 防止同一 run 被并发消费 |
| `idem:{key}` | 幂等键 | 工具调用/入队幂等 |
| `rate:{user_id}` | 限流计数 | 滑动窗口 |
| `ctx:{session_id}` | 上下文快照缓存 | 加速 worker 启动;以 PG 为准 |

## 4. 数据一致性策略

1. **run 状态机事务化**:状态变更在 PG 单事务内完成(乐观锁 `version` 或 `UPDATE ... WHERE status=old`),Redis 中的状态仅为加速查询。
2. **至少一次投递 + 消费幂等**:队列消息可能重复,worker 消费前查 `idem:{job_id}`,已处理则直接 ack。
3. **事件至少一次 + 回放幂等**:SSE 重连从游标回放;事件 id 单调递增,消费方(追踪/评测)按 id 去重。
4. **上下文快照的写顺序**:run 开始时读快照,结束时写新快照;同一会话串行执行(v1),避免并发写冲突。
5. **记忆写入幂等**:提取出的记忆先查相似度,高相似(≥0.9)则合并更新而非重复插入。

## 5. 迁移与演进

- 引入 Alembic,`scripts/` 下提供 `migrate` 命令。
- `context_state`、`model_config` 等 JSONB 字段不建宽表,结构演进靠应用版本兼容字段。
- 分表/分片策略预留:`sessions`、`messages` 按 `user_id` 分片(后续文档)。

## 6. 开放问题

- 嵌入模型与向量维度(默认 1536,OpenAI-compatible embedding)。
- 消息表是否做按会话归档/冷热分离(v1 不涉及)。
- 审批是否支持 TTL 自动过期(v1 支持 `expired` 状态)。
