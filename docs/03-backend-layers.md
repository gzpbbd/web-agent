# 03 后端分层设计

## 1. 分层模型

```mermaid
flowchart TB
    subgraph API["presentation / api"]
        R1[Routers]
        S1[Pydantic Schemas]
        S2[SSE 端点]
        M1[Auth 中间件]
    end
    subgraph APP["application 应用层"]
        U1[SessionService]
        U2[RunOrchestrator]
        U3[ApprovalService]
        U4[MemoryService]
        U5[AgentService]
    end
    subgraph DOM["domain 领域层"]
        D1[AgentLoop 核心]
        D2[事件/实体]
        D3[接口: 工具/记忆/上下文/模型/队列]
    end
    subgraph INF["infrastructure 基础设施层"]
        I1[Postgres Repositories]
        I2[Redis / TaskQueue]
        I3[ModelAdapters]
        I4[Sandbox Executor]
        I5[MCP 客户端]
        I6[TraceStore]
    end

    API --> APP
    APP --> DOM
    DOM -.实现依赖.-> INF
```

**依赖规则**:依赖只能从上往下,`domain` 只定义接口与核心逻辑,不 import 任何框架或基础设施;`infrastructure` 实现 `domain` 的接口,通过依赖注入装配。

## 2. 各层职责

| 层 | 职责 | 禁止 |
|---|---|---|
| presentation/api | HTTP 入参出参、SSE、认证、限流 | 业务逻辑、直接访问存储 |
| application | 用例编排:发消息→建 run→入队;审批决策;记忆读写用例 | 框架耦合、SQL |
| domain | AgentLoop、事件模型、实体、接口(工具/记忆/上下文/模型/队列/沙箱) | 依赖 FastAPI/存储客户端 |
| infrastructure | PG/Redis 实现、模型适配、沙箱、MCP、追踪、对象存储 | 业务规则 |

## 3. 目录结构

```text
web-agent/
├── docs/                     # 本文档目录
├── src/webagent/
│   ├── main.py               # FastAPI 装配入口
│   ├── config.py             # pydantic-settings 配置
│   ├── api/
│   │   ├── deps.py           # 依赖注入
│   │   ├── errors.py         # 异常→错误码映射
│   │   ├── routers/
│   │   │   ├── sessions.py
│   │   │   ├── runs.py       # 含 SSE
│   │   │   ├── approvals.py
│   │   │   ├── agents.py
│   │   │   └── tools.py
│   │   └── schemas/          # Pydantic 请求/响应模型
│   ├── application/
│   │   ├── session_service.py
│   │   ├── run_orchestrator.py   # 建 run/入队/恢复/取消
│   │   ├── approval_service.py
│   │   ├── memory_service.py
│   │   └── agent_service.py
│   ├── domain/
│   │   ├── agent_loop.py     # 推理-行动循环核心
│   │   ├── events.py         # 事件类型定义
│   │   ├── entities.py       # Session/Run/Message/Agent/Approval
│   │   ├── context.py        # 上下文管理器接口
│   │   ├── memory.py         # MemoryStore 接口
│   │   ├── tools.py          # Tool/Toolkit 接口
│   │   ├── model.py          # ModelAdapter 接口
│   │   ├── queue.py          # TaskQueue 接口
│   │   └── sandbox.py        # ToolExecutor 接口
│   └── infrastructure/
│       ├── db/               # SQLAlchemy/Alembic、Repositories
│       ├── redis/            # 缓存、pub/sub、Streams 实现
│       ├── model/            # OpenAI 兼容 / DashScope / Ollama 适配
│       ├── sandbox/          # LocalExecutor / DockerExecutor
│       ├── mcp/              # MCP 客户端(基于官方 SDK 封装)
│       ├── memory/           # pgvector MemoryStore 实现
│       └── trace/            # TraceStore(span 落库)
├── tests/
├── scripts/
├── docker-compose.yml
└── pyproject.toml
```

## 4. 核心接口(领域层,伪代码)

```python
# domain/agent_loop.py —— 唯一的"编排核心"
class AgentLoop:
    """无状态推理-行动循环。每次 run 新建实例,状态来自外部。"""
    async def run(self, ctx: RunContext, sink: EventSink) -> FinalResult:
        ...


# domain/events.py
class EventSink(Protocol):
    async def emit(self, event: AgentEvent) -> None: ...


# domain/context.py
class ContextManager(Protocol):
    async def assemble(self, session: SessionState, query: str) -> Context: ...
    async def compress(self, ctx: Context) -> Context: ...


# domain/memory.py
class MemoryStore(Protocol):
    async def add(self, entry: MemoryEntry) -> str: ...
    async def query(self, embedding: Vector, top_k: int, filters: dict) -> list[MemoryEntry]: ...
    async def delete(self, entry_id: str) -> None: ...


# domain/tools.py
class Tool(Protocol):
    name: str
    description: str
    parameters_schema: dict          # JSON Schema
    permission: PermissionLevel      # read_only / write / dangerous
    async def execute(self, args: dict, ctx: ToolContext) -> ToolResult: ...


# domain/model.py
class ModelAdapter(Protocol):
    async def chat_stream(self, messages: list[dict], model: str) -> AsyncIterator[ModelEvent]:
        ...
    async def embed(self, text: str) -> Vector: ...


# domain/queue.py
class TaskQueue(Protocol):
    async def enqueue(self, job: RunJob) -> None: ...
    async def poll(self, group: str, timeout: float) -> RunJob | None: ...
    async def ack(self, job_id: str) -> None: ...


# domain/sandbox.py
class ToolExecutor(Protocol):
    async def execute(self, call: ToolCall, policy: SandboxPolicy) -> ToolResult: ...
```

## 5. 依赖注入与装配

- `config.py` 用 pydantic-settings 读取环境变量(数据库、Redis、模型凭证)。
- `api/deps.py` 提供依赖:仓库、队列、事件总线、记忆、模型工厂。
- `main.py` 组装 FastAPI 应用并启动后台 worker(开发模式进程内);生产模式 worker 独立进程运行。
- Worker 与 API 共享同一套 `RunOrchestrator` 与领域核心,保证行为一致。

## 6. 与水平扩展的关系

- API 进程只做:入参校验、落库、入队、SSE 转发。不执行循环。
- Worker 进程只做:消费任务、执行循环、写结果。不持有连接态。
- 领域核心不持有任何"每会话常驻内存状态",所有状态经 `RunContext` 传入,天然支持多 worker。
- 队列、事件总线、存储全部走接口,单机进程内实现与分布式实现可互相替换(便于测试与教学)。
