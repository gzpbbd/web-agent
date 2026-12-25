# 设计取舍

这份文档记录 web-agent v1 在几个“看起来有很多种做法”的地方为什么选了当前方案。目标不是证明它最优，而是把约束、备选和代价写清楚，方便后来者判断什么时候该改。

## 1. 会话 URL：为什么是 `/c/:id`

**问题**：第一版只用 `state.currentId` + `localStorage` 记住当前会话，地址栏永远是 `/`。刷新能恢复，但链接不可分享、不可收藏，浏览器后退失效，也无法在新标签页打开某个会话。

**备选**：

| 方案 | 优点 | 代价 |
| --- | --- | --- |
| 保持 localStorage | 零改动 | 无法分享/收藏，后退失效 |
| `?c=<id>` | 改动最小 | 语义弱，链接不直观 |
| `/c/:id` + `pushState` | 可分享、可收藏、后退可用 | 需要处理 bootstrap / popstate / 分享越权 |
| 引入 vue-router | 标准做法 | 为一个路由引入一层抽象，当前收益不大 |

**决定**：`/c/:id`，不引 vue-router。纯函数 `parseConversationPath` / `buildConversationPath` 负责编解码，`syncConversationUrl` 负责 push/replace，`popstate` 只做“读 URL → 调 store”，store 仍是唯一事实源。分享到别的账号时，bootstrap 发现该会话不属于当前用户，会用 `replaceState` 清回首页，避免停留在错误页面。

## 2. 主键：为什么暂时还是 UUIDv4

**现状**：所有主键都是 `crypto.randomUUID()`，即 UUIDv4；工作区额外用 `ws_` + 12 位 hex。

**常见方案对比**：

| 方案 | 有序性 | 协调成本 | 适用场景 |
| --- | --- | --- | --- |
| 自增 `bigint` | 严格递增 | 无（单库） | 单库 CRUD；会暴露业务量 |
| 雪花 ID | 时间有序 | 需要 worker-id 分配 | 分库分表、高并发写入 |
| UUIDv4 | 无 | 无 | 分布式生成、不想引入协调 |
| UUIDv7 / ULID | 时间有序 | 无 | 分布式 + 希望索引局部性好 |

**参考实现**：

- Codex 的 `ThreadId::new()` / `SessionId::new()` 用 `Uuid::now_v7()`，源码注释明确写 “Codex-generated thread IDs are UUIDv7, and some use cases rely on that.”（`codex/codex-rs/protocol/src/thread_id.rs`）。
- dsh 的 MessageId / RpcId / workspace / session 用 `crypto.randomUUID()`，即 UUIDv4（例如 `packages/llm/llm/src/message.ts`）。

**决定**：v1 保持 UUIDv4。原因不是“v4 更好”，而是当前所有排序都走 `created_at` 或 `engine_messages.ordinal`，UUID 的有序性没有功能价值；而换主键意味着改所有外键、历史数据和对外 URL，风险远大于收益。如果以后新表需要时间有序，直接用 UUIDv7（自写约 30 行生成器即可，Node 的 `crypto.randomUUID()` 只有 v4）。

## 3. 基础字段：为什么没有机械补“五件套”

“五件套”通常指 `id / created_at / updated_at / deleted_at / version`，这是后台 CRUD 系统的惯例，不是数据库规范。逐表看：

| 表 | 现状 | 判断 |
| --- | --- | --- |
| `admin_users` | `created_at` | 种子 upsert 会改用户名/显示名，`updated_at` 可补 |
| `admin_models` / `admin_workspaces` / `admin_conversations` / `engine_threads` | `created_at` + `updated_at` | 合理 |
| `engine_runs` | `created_at` / `started_at` / `finished_at` | 状态机时间戳比 `updated_at` 更准确 |
| `engine_messages` / `engine_events` | 仅 `created_at` | 只追加、不可变，`updated_at` 是噪音 |
| `infra_schema_migrations` | `applied_at` | 语义比 `created_at` 准 |

**决定**：不补 `deleted_at` 和 `version`。软删除只有在需要回收站/审计时才值得加，而且后补意味着回填 + 所有查询加 `deleted_at IS NULL`，所以要么现在加，要么明确不加。v1 选择硬删除 + `ON DELETE CASCADE`。乐观锁在当前并发量下没有收益。

## 4. `engine_events`：为什么合并流式增量

**问题**：模型每吐一个 `text_delta`，worker 就写一条 `message.delta` 事件。OpenAI 兼容流式通常按 token 切，一条 500 token 的回答会产生约 100–300 行、同样次数的 DB 往返；每行连索引约 150–250 字节，1 万次运行约 300–600MB。更实际的代价是每个 token 一次网络往返带来的写放大。

**备选**：

| 方案 | 效果 | 代价 |
| --- | --- | --- |
| 每个 delta 一行 | 事件粒度最细 | 行数、往返、WAL 都最大 |
| 内存合并后批量写 | 行数降 10–50 倍 | 需要 flush 时机与顺序保证 |
| `engine_runs.partial_text` 定期覆盖 | 行数最少 | 丢失事件粒度，改动更大 |
| 按时间分区 | 查询/归档友好 | 当前规模不需要 |

**决定**：`DeltaBatcher` 按 80ms 或 256 字符合并；工具事件、终态事件前强制 flush；用 Promise 链保证写入顺序，失败会传播到下一次 `flush`，不会静默丢事件。SSE 的 `Last-Event-ID` 回放语义不变，只是每个 `message.delta` 更大。后续如果事件表继续增长，再加“终态后删除 delta、保留生命周期事件”的清理策略。

## 5. 终态为什么清空 `model_config.apiKey`

**问题**：每个 run 都保存一份模型配置快照，其中包含 apiKey 明文。快照是必要的——它让“改配置不影响历史运行”，也让引擎无状态；但 run 结束后这个 key 就没有用了，留着只会扩大泄露面。

**决定**：在 `completed` / `failed` / `cancelled` 的同一条 UPDATE 里把 `apiKey` 置空，保留 `baseUrl` / `model` 便于追溯。放在同一条 UPDATE 是为了避免“状态已终态、key 还在”的中间态。`admin_models.api_key` 仍然是明文（运行时需要），这是 v1 的已知边界：数据库本身要按敏感资源保护，日志不得打印它。

## 6. 多模型：为什么用 provider catalog，而不是直接搬 dsh 的代码

**评估过的复用对象**：

- **dsh 的 `@deepseek-ai/dsh-llm-pi-ai`**：MIT，但它是一个 Cordis 插件，peerDependencies 指向 8 个 dsh 包（`dsh-llm`、`dsh-settings`、`dsh-credentials`、`dsh-attachment`、`dsh-invariants`、`dsh-timeout`、`dsh-launch-environment`、`cordis`），还依赖 `@earendil-works/pi-ai`；而 pi-ai 自身又带 Anthropic、AWS Bedrock、Google GenAI、Mistral、OpenAI 五个厂商 SDK。搬过来等于把 dsh 的插件体系和五个 SDK 一起搬进来，对一个“手写 ReAct + 手写 OpenAI 适配器”的学习项目是负资产。
- **cc-switch**：Tauri + Rust 的桌面配置切换器，核心是 provider 配置的增删改查和写配置文件，不是可复用的 HTTP 客户端。它的价值是“provider preset”这个数据形状，不是代码。
- **cc-haha**：Claude Code 的本地可运行版本，支持自定义端点，但同样是完整产品，不是模型层库。

**决定**：复用**配置形状**，不复用运行时。`config/providers.json` 采用和 dsh `providers` 一致的结构——`baseUrl` + `apiKeyEnv` + `models`，密钥只以环境变量名引用，不进入仓库；运行时继续用项目里已有的 `OpenAICompatibleProvider`。这样：

- 零新增运行时依赖，DeepSeek / GLM 都是 OpenAI Chat Completions 兼容，一个适配器足够。
- 新增 provider 只改 JSON + `.env`，不改代码；缺少某个 key 时该 provider 被跳过，单 key 也能启动。
- 保留了“我自己实现了流式解析、工具调用聚合、ReAct 循环”的学习/面试价值。

**什么时候该改为直接用 pi-ai 或 dsh 插件**：需要 Anthropic / Gemini / Bedrock 原生协议、OAuth 登录、自动模型发现、厂商特有的工具调用兼容，或者项目从“学习”转为“产品”且愿意接受依赖树时。

## 7. 取舍清单

| 决策 | 当前选择 | 重新评估的触发条件 |
| --- | --- | --- |
| 会话 URL | `/c/:id`，无 vue-router | 路由变多、需要嵌套路由/守卫 |
| 主键 | UUIDv4 | 需要按 id 时间排序、或分库分表 |
| 软删除 | 不做 | 需要回收站、审计、误删恢复 |
| 事件存储 | 合并 delta，单表 | 事件量级再涨 10 倍，或需要长期审计 |
| 模型配置 | provider catalog + 手写 OpenAI 适配器 | 需要多协议、OAuth、自动模型发现 |
| 终态 key | 置空 | 需要按历史 key 复现请求（不建议） |

## 8. v2 相关文档

- [[features/context-compaction.md|上下文压缩]]：自动摘要旧历史、检查点与 `context.compacted` 事件
- [[features/memory.md|长期记忆]]：`save_memory` / `search_memories` 工具与系统提示注入
- [[features/http-request-logs.md|HTTP 请求日志]]：可开关、脱敏、异步批量的请求/响应落库
- [[features/stability.md|稳定性与准确率]]：v4 租约/回收、step 重试、步骤级消息、工具管线

## 9. v3 / v4 相关文档

- [[features/multi-device.md|多设备]]：Runner + 网关 + Redis 总线、设备凭证、会话挂载与路由
- [[features/stability.md|稳定性与准确率]]：租约、step 重试、步骤级消息、工具管线、压缩补强
- [[project-overview.md|项目速览]]：面试/讲解用的架构、数据流与关键取舍
