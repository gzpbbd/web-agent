# 01 总体架构

## 1. 设计目标与约束

- **高并发、水平扩展**:API 与 Worker 全部无状态,通过"状态外部化 + 任务队列 + 事件总线"横向扩容。
- **多用户、多自定义 agent**:会话/运行/记忆全部按用户与 agent 隔离。
- **学习优先**:核心机制(循环、队列消费、记忆、追踪、评测)自研,MCP 等协议集成使用官方 SDK,框架只做粘合。
- **v1 克制**:先保证单条链路完整可观测,再叠加复杂度。

## 2. 组件总览

```mermaid
flowchart LR
    subgraph Client
        UI[Web 前端]
    end

    subgraph Edge
        API[FastAPI 网关/编排入口]
        AUTH[认证与权限中间件]
    end

    subgraph Data
        PG[(PostgreSQL\n状态/消息/追踪)]
        REDIS[(Redis\n队列/事件总线/缓存)]
        VEC[(pgvector\n向量记忆)]
        OBJ[(对象存储\n本地 FS / MinIO)]
    end

    subgraph Workers
        W1[Agent Worker 1]
        W2[Agent Worker 2]
        WN[Agent Worker N]
    end

    subgraph Tools
        REG[工具注册表]
        MCPC[MCP 客户端]
        SB[沙箱执行器\nDocker / 本地]
    end

    UI -->|REST + SSE| API
    API --> AUTH
    API --> PG
    API --> REDIS
    REDIS -->|任务分发 XREADGROUP| W1
    REDIS -->|任务分发| W2
    REDIS -->|任务分发| WN
    W1 --> PG
    W2 --> PG
    WN --> PG
    W1 --> VEC
    W2 --> VEC
    WN --> VEC
    W1 --> REG
    W2 --> REG
    REG --> MCPC
    REG --> SB
    W1 --> OBJ
```

## 3. 组件职责

| 组件           | 职责                                                          | 有状态?              |
| -------------- | ------------------------------------------------------------- | -------------------- |
| Web 前端       | 会话 UI、消息发送、SSE 事件渲染、审批交互                     | 否                   |
| API 服务       | 认证、REST 接口、SSE 连接管理、run 的创建与恢复入口           | 否(SSE 连接归属节点) |
| Agent Worker   | 消费 run 任务,执行 agent 主循环(模型调用、工具调用、记忆读写) | 否                   |
| PostgreSQL     | 权威状态:用户/会话/消息/运行/审批/配置/追踪/记忆元数据        | 是                   |
| Redis          | 任务队列(Streams)、事件总线(pub/sub)、热状态缓存、限流        | 是                   |
| pgvector       | 长期记忆与 RAG 的向量索引                                     | 是                   |
| 工具注册表     | 内置工具、MCP 工具、Skill 的统一注册与 Schema 管理            | 否                   |
| 沙箱执行器     | 按策略隔离执行工具(本地开发 / Docker 容器)                    | 否                   |
| 对象存储       | 大文件、工具结果卸载、artifact 持久化                         | 是                   |
| 评测服务(后续) | 消费 run 事件与结果,跑 golden set 与回归                      | 否                   |

## 4. 数据流

### 4.1 同步请求流(建会话、发消息、查历史)

前端 → API → PostgreSQL → 前端

### 4.2 流式执行流(核心)

1. 前端 `POST /sessions/{id}/messages`,API 落库用户消息,创建 `run`(状态 `pending`),写入 Redis Stream。
2. API 返回 `run_id`,前端建立 SSE 连接 `GET /runs/{run_id}/events`。
3. Worker 消费任务,执行 agent 循环,每步产生事件。
4. Worker 将事件发布到 Redis 事件总线(`events:{run_id}`)。
5. SSE 连接所在节点订阅该频道并推给前端;若连接断开,前端用 `Last-Event-ID` 重连,从流中回放。
6. 循环结束后,Worker 持久化消息与运行状态,发布 `run_completed`,SSE 关闭。

### 4.3 异步后台流(记忆蒸馏、评测、摘要)

run 结束后触发后置任务(Redis Stream 另一条流),由独立 worker 消费:记忆提取、上下文摘要、评测采样、trace 归档。

## 5. 水平扩展策略

| 维度      | 策略                                                                                          |
| --------- | --------------------------------------------------------------------------------------------- |
| API 层    | 无状态,多副本 + 负载均衡;SSE 连接粘在某一节点,事件经 Redis 广播                               |
| Worker 层 | 无状态,多副本消费同一 Stream 的不同 consumer group / 分片;按 run_id 哈希分区保证同一 run 串行 |
| 会话状态  | 上下文快照、消息、运行状态全部在 PG/Redis,任何 worker 可接管                                  |
| 队列      | v1 用 Redis Streams consumer group;预留 Kafka 替换(接口抽象`TaskQueue`)                     |
| 数据库    | 起步单实例;后续按 user_id 分片或读写分离                                                      |
| 记忆      | 向量索引在 pgvector;检索按 user_id + agent_id 过滤                                            |
| 幂等      | 每个 run/工具调用带幂等键,重试不产生重复副作用                                                |

> 会话亲和性说明:同一会话的消息处理不需要固定 worker——上下文状态已外部化,任何 worker 都能从快照恢复执行。SSE 连接只与 API 节点亲和,与执行节点解耦。

## 6. 关键技术决策(ADR 摘要)

| 编号    | 决策                                            | 理由                                    |
| ------- | ----------------------------------------------- | --------------------------------------- |
| ADR-001 | 自研 agent 最小核心,不依赖 LangGraph/AgentScope | 学习目标;以 AgentScope 源码为参考       |
| ADR-002 | FastAPI + asyncio;v1 流式用 SSE                 | 实现简单、协议友好;事件协议先于传输定型 |
| ADR-003 | 状态外部化:PG 权威 + Redis 热数据               | 水平扩展前提,worker 可随时替换          |
| ADR-004 | 任务队列用 Redis Streams,v1 不引 Kafka          | 减少组件;`TaskQueue` 接口预留替换     |
| ADR-005 | 记忆用 pgvector,自研提取/蒸馏流水线             | 学习记忆机制本身,不依赖 Mem0            |
| ADR-006 | 沙箱抽象为`ToolExecutor`,v1 Docker + 本地     | 可插拔,后续接 E2B/OpenSandbox           |
| ADR-007 | MCP 客户端使用官方 SDK(`mcp` 2.x)并做轻量封装 | 协议细节多且迭代快,自研 ROI 低;读源码理解协议 |
| ADR-008 | 评测自研 harness + golden set + LLM-judge       | 评测方法论是学习重点                    |
| ADR-009 | 追踪自研 span 存储,可选 OTel 导出               | 链路结构自己定义,语义更贴合             |

## 7. 部署拓扑

### 7.1 单机开发(起步)

```text
[前端 dev server] ── [API 进程] ── [Worker 进程 xN]
       │                 │
   Docker Compose: PostgreSQL(带 pgvector) / Redis / 可选 MinIO
```

### 7.2 多节点生产(目标)

```text
[LB] ── API 副本 xN(无状态,SSE 亲和)
        │
   [Redis 集群]  ← 队列 + 事件总线
        │
   [Worker 副本 xN]  ← 水平扩容的主要手段
        │
   [PostgreSQL 主从] + [对象存储]
```

## 8. 边界与后续

- v1 不实现:WebSocket 推送、Kafka、K8s、多租户精细配额——接口预留。
- 每个组件必须有明确的"替换接口",保证后续演进不动领域层。
