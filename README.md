# web-agent

按 [架构文档.txt](./架构文档.txt) 重新分层实现的 agent 平台。第一版目标只有一个：**跑通一个简单、可回放的 agent 对话**，并把四层边界立住。

旧原型完整保存在 `archive/web-agent-v0.1` 分支；当前 `master` 是重新开始的实现。

![对话界面：Markdown 代码块与流式回复](docs/screenshots/chat.png)

## 当前进度（v0.2）

- **四层分开**：管理端、Harness 引擎端、设备接入端都用 Node.js + TypeScript；前端用 Vue 3 + TypeScript。
- **简单 ReAct 循环**：模型流式输出 → 工具调用 → 工具结果回填模型 → 最终回复；内置只读工具 `get_current_time`。
- **对话持久化**：会话、消息、运行、事件、token 用量全部写入 PostgreSQL；刷新页面、切走再回来可以续上正在生成的回复。
- **SSE 事件流**：引擎事件表 `engine_events` 的 `bigserial` id 作为 SSE id，支持 `Last-Event-ID` 断点重放；终态与终态事件在同一事务提交。
- **管理端边界**：管理端只读写 `admin_*` 表；harness 数据一律通过引擎的 HTTP 接口读取，不直连引擎表。
- **匿名本地账号**：首次访问自动创建用户、默认 Agent 与会话 Cookie（HttpOnly），每个浏览器用户的数据互相隔离。密码登录 / 多租户权限留待后续。
- **模型可替换**：默认无需密钥的本地演示模型；改 `.env` 即可切换任意 OpenAI 兼容的 `/chat/completions` 流式接口。
- **DSH 风格界面**：左侧工作区 / 会话列表，中间阅读列，顶部「对话 / 轨迹 / 统计」标签，底部圆角输入区与模型标识；适配移动端。
- **最小设备接入端**：注册设备、上报心跳（工具路由到设备是下一个里程碑）。

### 这一步刻意没做的

- 权限体系、写入 / 执行类工具（当前只有只读的 `get_current_time`）
- 指定工作目录（界面上的 `web-agent` 目前只是工作区名称）
- MCP、Skill、插件管理
- 记忆（memory）、做梦机制、上下文压缩
- 设备端执行 `shell` / `grep` / 文件工具
- 正式登录、角色权限、生产部署；`ENGINE_INTERNAL_TOKEN` 的默认值是开发用值

这些都在架构文档的后续清单里，接口与目录已经为它们留位置。

## 分层架构

```text
┌──────────────────────────────────────────────────────────────────────┐
│ apps/web · Vue 3 + TypeScript（127.0.0.1:5173）                      │
│   会话侧栏 / 流式对话 / 轨迹 / 统计 / 重命名 / 删除 / 停止生成       │
└───────────────────────────────┬──────────────────────────────────────┘
                                │ /api/*  (Cookie 会话，Vite 代理到管理端)
┌───────────────────────────────▼──────────────────────────────────────┐
│ apps/admin · 管理端 Fastify（127.0.0.1:4300）                        │
│   admin_users / admin_sessions / admin_agents / admin_conversations  │
│   账号、Agent 定义、会话索引、公共 BFF、SSE 透传                       │
└───────────────────────────────┬──────────────────────────────────────┘
                                │ 内部 HTTP + x-engine-token
┌───────────────────────────────▼──────────────────────────────────────┐
│ apps/engine · Harness 引擎端 Fastify（127.0.0.1:4100）               │
│   AgentLoop（domain）→ ModelProvider / ToolRegistry                  │
│   RunWorker：SKIP LOCKED 领取任务，事件写库，SSE 回放                 │
│   engine_threads / engine_runs / engine_messages / engine_events     │
└───────────────────────────────▲──────────────────────────────────────┘
                                │ 注册 + 心跳
┌───────────────────────────────┴──────────────────────────────────────┐
│ apps/device-agent · 设备接入端（Windows / macOS / Linux 客户端）      │
└──────────────────────────────────────────────────────────────────────┘
                                │
                     PostgreSQL 16（单一实例，表前缀隔离）
```

| 包 | 职责 |
| --- | --- |
| `apps/admin` | 用户、会话 Cookie、默认 Agent、`admin_conversations` 索引；调用引擎接口并透传 SSE |
| `apps/engine` | ReAct 循环、模型适配、工具注册表、运行队列、事件流、线程/消息持久化、设备注册表 |
| `apps/device-agent` | 设备注册、周期心跳；仅上报 `heartbeat` capability |
| `apps/web` | Vue 3 + TypeScript UI，所有请求走同源 `/api` |
| `packages/contracts` | 前后端与引擎共享的 DTO、Zod 请求校验、SSE 事件类型 |
| `packages/database` | 连接池、SQL 迁移、advisory lock 迁移运行器 |

### 一次对话的数据流

1. 浏览器把消息发给管理端的 `/api/conversations/:id/runs`；管理端校验会话归属和 `admin_*` 索引。
2. 管理端调用引擎 `POST /v1/threads/:id/runs`。引擎在**同一个事务**里写入 `engine_runs(queued)` 和用户消息；部分唯一索引保证一个会话同时只有一个活动 run。
3. 引擎进程里的 `RunWorker` 用 `FOR UPDATE SKIP LOCKED` 领取 queued run，调用 `AgentLoop`。模型增量以 `message.delta` 事件追加到 `engine_events`。
4. 若模型发出工具调用，`AgentLoop` 通过 `ToolRegistry` 执行工具，把 `tool.started` / `tool.finished` 写库，再把工具结果回填给模型继续下一步。
5. 浏览器通过同源 `GET /api/conversations/:id/runs/:runId/events` 订阅。管理端原样代理引擎 SSE；事件没有 `event:` 字段（全部走 `EventSource.onmessage`），`id:` 是 `engine_events.id`。
6. 断线或刷新后，浏览器带着 `Last-Event-ID` 重连，引擎只回放更大的事件 id；页面刷新时会从消息接口的 `activeRun` 自动续上正在进行的回复。
7. 完成时，assistant 消息、run 状态和 `run.completed` 事件在同一事务提交。取消时保留已生成的部分回复，并标记 `interrupted`。

> 引擎进程不持有会话状态，只保留当前 run 的 `AbortController`；所有可恢复数据在 PostgreSQL。多引擎实例可同时领取不同 run（已实现 DB 级抢占；未做多实例压测）。进程崩溃时 queued run 会保留，但 running run 的租约恢复尚未实现，优雅关闭会把当前 run 标为 `failed`。

### 数据库表

| 前缀 | 表 | 归属 |
| --- | --- | --- |
| `admin_` | `admin_users`、`admin_sessions`、`admin_agents`、`admin_conversations` | 管理端业务数据 |
| `engine_` | `engine_threads`、`engine_messages`、`engine_runs`、`engine_events`、`engine_devices` | Harness 引擎运行态数据 |
| `infra_` | `infra_schema_migrations` | 迁移记录 |

## 快速开始

环境要求：Node.js ≥ 24、pnpm 10、Docker Desktop（或可连接的 PostgreSQL 16）。数据库镜像使用本机常见的 `pgvector/pgvector:pg16`。

```powershell
cd D:\code\agent-project\web-agent

pnpm install
pnpm db:up                        # 启动 webagent-postgres（Docker Desktop 需先运行）
Copy-Item .env.example .env       # 首次；bash 用 cp

pnpm dev                          # 跑迁移，然后并行启动 engine / admin / web
```

打开 **http://127.0.0.1:5173**。默认端口：web `5173`、admin `4300`、engine `4100`、Postgres `5432`。

```powershell
pnpm db:down                      # 停掉 Postgres（数据卷保留）
```

- Windows 可能把 `4000` 端口留给 Hyper-V；因此管理端默认用 `4300`。如果修改 `ADMIN_PORT`，同时把 `ADMIN_PROXY_TARGET=http://127.0.0.1:<新端口>` 传给 Vite。
- `pnpm dev` 会自动执行迁移。数据库不可用时先确认 `pnpm db:up` 成功、`5432` 没有被占用。
- 想单独起进程：`pnpm --filter @web-agent/engine start`、`pnpm --filter @web-agent/admin start`、`pnpm --filter @web-agent/web dev`。

## 接入真实模型

默认 `MODEL_PROVIDER=demo` 使用本地演示模型（固定规则、可流式、无需密钥），足够跑通界面、工具循环和持久化；回答本身不是真实模型能力。

编辑 `.env`：

```dotenv
MODEL_PROVIDER=openai
MODEL_BASE_URL=https://api.deepseek.com/v1
MODEL_API_KEY=sk-...
MODEL_NAME=deepseek-chat
```

或任意 OpenAI 兼容端点（OpenAI、Qwen、vLLM、Ollama 等）。重启后端生效，不改代码。适配器会发送 `stream: true` 与 `stream_options.include_usage`，支持增量文本、`tool_calls` 增量聚合、usage 与错误响应。

常用环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DATABASE_URL` | `postgresql://webagent:webagent@127.0.0.1:5432/webagent` | 管理端与引擎共用 |
| `ADMIN_PORT` / `ENGINE_PORT` | `4300` / `4100` | 本地监听端口（只绑 `127.0.0.1`） |
| `ENGINE_INTERNAL_TOKEN` | `dev-internal-token` | 管理端、设备端调用引擎的内部凭证；生产必须替换 |
| `WORKSPACE_NAME` | `web-agent` | 侧栏显示的工作区名（不是工作目录） |
| `MODEL_PROVIDER` | `demo` | `demo` 或 `openai` |
| `MODEL_LABEL` | 自动 | 界面显示的模型名称（可选） |
| `AGENT_MAX_STEPS` | `6` | ReAct 循环最大步数 |
| `DEMO_STREAM_DELAY_MS` | `18` | 演示模型每段增量的延迟，测试时可设 `0` |
| `ENGINE_WORKER_CONCURRENCY` | `1` | 单个引擎进程内并发 worker 数 |

## 设备接入端

```powershell
# 需要引擎已启动；一次性注册 + 心跳后退出
pnpm --filter @web-agent/device-agent once

# 常驻，每 15 秒心跳
pnpm --filter @web-agent/device-agent start
```

设备信息写入 `engine_devices`。目前只实现注册 / 心跳 / 列表；`shell`、`grep`、文件工具到设备的任务分发和回传是下一里程碑。

## 验证

先确保数据库、管理员端、引擎端在运行（`pnpm dev`）：

```powershell
pnpm typecheck       # 全部包的 tsc / vue-tsc
pnpm test            # 引擎单元测试（ReAct 循环、演示模型、OpenAI 适配器）
pnpm test:smoke      # API 端到端（13 项）
pnpm test:ui         # 浏览器端到端（需要本机 Python + Playwright，12 项）
```

最近一次结果：`typecheck` 通过；引擎单元测试 **12/12**；API smoke **13/13**；Playwright UI **12/12**（含流式、工具调用、代码块复制、刷新恢复、运行中切换 / 刷新续传、停止生成、重命名、删除、移动端抽屉）。UI 截图输出到 `.local-artifacts/ui/`。

`scripts/smoke.ts` 与 `scripts/ui-check.py` 是端到端测试，会创建测试用户和会话；测试后不会污染已有用户，因为每个新 Cookie 都是一个独立用户。

## 目录速览

```text
web-agent/
├─ 架构文档.txt
├─ docker-compose.yml
├─ .env.example
├─ apps/
│  ├─ admin/src/
│  │  ├─ application/   auth-service.ts · conversation-service.ts
│  │  ├─ domain/        errors.ts · defaults.ts
│  │  ├─ http/          server.ts · auth.ts · validation.ts
│  │  ├─ infrastructure/ admin-store.ts · engine-client.ts
│  │  └─ index.ts
│  ├─ engine/src/
│  │  ├─ domain/        agent-loop.ts · tools.ts · model.ts
│  │  ├─ application/   run-worker.ts · thread-service.ts
│  │  ├─ infrastructure/ models/ · persistence/store.ts · tools/builtin.ts
│  │  ├─ http/          server.ts · errors.ts
│  │  ├─ env.ts · index.ts
│  │  └─ test/          agent-loop · demo-provider · openai-provider
│  ├─ device-agent/src/ index.ts
│  └─ web/src/
│     ├─ api/client.ts
│     ├─ stores/chat.ts
│     ├─ components/    AppSidebar · ChatHeader · ChatView · MessageItem ·
│     │                 Composer · TracePanel · StatsPanel · EmptyState · ...
│     ├─ lib/markdown.ts
│     ├─ styles/main.css
│     └─ App.vue
├─ packages/
│  ├─ contracts/        DTO、Zod schema、SSE 事件联合类型
│  └─ database/         pg 连接池、001_init.sql、迁移 CLI
├─ scripts/             smoke.ts · ui-check.py
└─ docs/screenshots/    README 使用的界面截图
```

### 主要 HTTP 接口（公共，管理端）

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/health` | 管理端健康 + 引擎在线状态 |
| GET | `/api/bootstrap` | 当前用户、默认 Agent、会话列表、引擎信息；首次访问下发 Cookie |
| GET / POST | `/api/conversations` | 列出 / 新建会话（新建时同时在引擎创建 thread） |
| GET | `/api/conversations/:id/messages` | 历史消息 + 当前 `activeRun` |
| POST | `/api/conversations/:id/runs` | 发送消息并创建 run |
| GET | `/api/conversations/:id/runs/:runId/events` | SSE 事件流（透传引擎，支持 `Last-Event-ID`） |
| POST | `/api/conversations/:id/runs/:runId/cancel` | 停止生成 |
| PATCH / DELETE | `/api/conversations/:id` | 重命名 / 删除会话 |

引擎端 `/v1/*`（`POST /v1/threads`、`GET /v1/threads/:id/messages`、`POST /v1/threads/:id/runs`、`GET /v1/runs/:id/events`、设备接口等）仅供管理端与设备端带 `x-engine-token` 调用，不直接暴露给浏览器。

## 下一里程碑

1. **权限 + 工作目录 + 设备工具**：把 `get_current_time` 扩展成可审批的工具调用；目录约束落到引擎与设备端；设备执行 `shell` / `grep` / 文件操作。
2. **MCP / Skill / 插件**：管理端做配置与安装，引擎端通过 `ToolRegistry` 接入。
3. **记忆 / 做梦 / 上下文压缩**：在 `engine_messages`、`engine_runs` 之上增加摘要、记忆、整理任务。
4. **账号体系与部署**：密码 / OAuth 登录、真正的多租户权限、运行租约与崩溃恢复、独立构建产物部署。
