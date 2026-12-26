# HTTP 请求日志（HTTP Request Logs）

相关：[[design-decisions.md|设计取舍]] · [[features/context-compaction.md|上下文压缩]]

## 目标

用一个开关把发给 LLM 的 HTTP 请求完整记录下来（URL、脱敏后的请求头、请求体、响应状态、
响应头、响应体、耗时），便于开发者观察模型请求。表结构保持通用，后续可扩展记录其它类型的
HTTP 请求（`kind` 字段）。**默认关闭；开启后也不能拖慢模型调用**。

## 数据模型：`infra_http_logs`

| 字段 | 说明 |
| --- | --- |
| `id` | `bigserial` 主键 |
| `kind` | 请求类型，当前为 `llm`（预留其它 HTTP 类型） |
| `run_id` / `thread_id` | 关联的运行与会话；不设外键，运行记录删除后日志仍可保留 |
| `method` / `url` | HTTP 方法与地址 |
| `request_headers` | jsonb；`Authorization` / `api-key` / `Cookie` 等已脱敏为 `[redacted]` |
| `request_body` | 请求体文本（超长截断） |
| `response_status` / `response_headers` / `response_body` | 响应信息；流式响应记录 SSE 原文 |
| `duration_ms` | 含流式读取完成的耗时 |
| `truncated` | 请求体或响应体是否被截断 |
| `error` | 网络错误或流式中断信息 |
| `created_at` | 写入时间 |

索引：`(run_id, id DESC)`、`(thread_id, id DESC)`、`(created_at)`。

## 开关与配置

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `HTTP_LOG_ENABLED` | `false` | 总开关；`true` / `1` 开启 |
| `HTTP_LOG_MAX_BODY_CHARS` | `5000000` | 请求体/响应体各自的最大**字符**数（不是 token / 字节）；可配范围 `256` ~ `10000000` |
| `HTTP_LOG_RETENTION_DAYS` | `3` | 保留天数；启动时与每 6 小时清理一次，`0` 表示不清理（与日志开关无关） |

> **单位换算**：这个上限数的是字符（JS `string.length` / PostgreSQL `text` 字符数），不是 token，也不是字节。
> 1 token 对应多少字符取决于 tokenizer 和内容：
> - 英文 / 代码：约 4 字符/token → 1M token 上下文 ≈ 4M 字符（UTF-8 约 4 MB）；
> - 中文：本项目日志实测约 2.4–2.6 字符/token（含 JSON 包装）→ 1M token ≈ 2.5M 字符（UTF-8 约 7.5 MB）。
>
> 默认 `5000000` 字符 = 按 1M token 上下文 + 20% 余量（英文最坏 4.8M 字符）设定；中文内容则够放约 2M token。
> 响应体记录的是 SSE 原文（带 JSON 外壳），实测约 120–500 字符/completion token，比正文大 10–30 倍。

关闭时，`OpenAICompatibleProvider` 不创建任何收集回调，`HttpLogRecorder.record()` 直接返回，
对模型调用没有额外开销。

## 捕获路径

`apps/engine/src/infrastructure/models/openai.ts`：

1. 发送前记录 `method` / `url` / 请求头 / 请求体（请求体本来就是要发给模型的 JSON）。
2. `fetch` 返回后记录状态码与响应头（敏感头脱敏）。
3. 流式响应通过 `readLines` 的 `onText` 回调边解析边收集，最多收集
   `HTTP_LOG_MAX_BODY_CHARS` 个字符；超过上限标记 `truncated`。
4. 在流结束、HTTP 错误、网络异常时调用 `HttpLogRecorder.record()` 落一条记录。

脱敏规则：`authorization`、`proxy-authorization`、`cookie`、`set-cookie`、`x-api-key`、`api-key`
（大小写不敏感）统一替换为 `[redacted]`。

## 性能策略

`apps/engine/src/infrastructure/logging/http-log.ts`：

- `record()` **同步、不抛错、不 await**，只把条目放进内存队列。
- 队列按条数和字符数双重设限（默认 200 条、合计 48,000,000 字符，约 3–5 条打满上限的日志）；超出时丢弃最旧的条目并计数 `dropped`。
  只有条数上限时，200 条 × 5M 字符的 body 在小内存服务器上会吃掉 GB 级内存（JS 字符串按 UTF-16 每个字符 2 字节）。
- 每 20 条或每 200ms 批量 `INSERT` 一次（单条 SQL 多值），避免每个请求一次往返。
- 插入失败只打印错误并丢弃该批，不影响模型调用或引擎进程。
- 保留策略由 `prune(retentionDays)` 执行：启动时 + 每 6 小时一次，分批删除（见下节）。

## 保留与清理

- `HttpLogRecorder.prune(retentionDays)` 在引擎启动时和每 6 小时执行一次，按 `infra_http_logs_created_idx (created_at)`
  删掉过期行；`HTTP_LOG_RETENTION_DAYS=0` 关闭清理。
- **与日志开关无关**：`HTTP_LOG_ENABLED=false` 之后历史数据仍按保留天数删除，不会越积越多。
- **分批删除**：每批 500 行，每次最多 200 批（10 万行）；每批是一条独立的短 `DELETE`，
  避免一条大 `DELETE` 长时间持锁、产生大 WAL。删不完的部分下一轮继续。
- 5M 字符上限下，单行最大约 10M 字符（请求体 + 响应体各 5M），TOAST 压缩后约 2–4 MB/行；
  一次 run 平均约 3 次模型调用（实测 138 行 / 43 个 run = 3.2）。按量级估算：

| 使用强度 | 每天 run | 每天占用 | 3 天（默认） | 7 天 |
| --- | --- | --- | --- | --- |
| 轻（个人，短对话为主） | 20 | 10–40 MB | 30–120 MB | 70–280 MB |
| 中（长上下文会话，10 万 token 输入） | 50 | 100–300 MB | 0.3–0.9 GB | 0.7–2.1 GB |
| 重（自动化 / 压测） | 200 | 0.5–1.5 GB | 1.5–4.5 GB | 3.5–10 GB |

结论（2C4G 轻量服务器，通常 40–60 GB 系统盘）：默认保留 **3 天**，常见负载 0.1–1 GB，最坏 1.5–4.5 GB 只在高频打满 1M 上下文时出现，留有足够余量；
磁盘 ≥ 60 GB 且使用较轻时可以调回 7 天。随时可以用
`SELECT pg_size_pretty(pg_total_relation_size('infra_http_logs'));` 看当前占用。

## 查询接口

`GET /api/http-logs?runId=<runId>&limit=<n>`（需要 `x-user-id`）：

- 通过 `infra_http_logs.thread_id = admin_conversations.id` 关联校验归属，只返回当前用户的日志；
- `limit` 默认 50，最大 200；结果按 `id DESC` 排序；
- 返回 `{ logs: HttpLogDto[] }`。

示例：

```powershell
curl.exe -H "x-user-id: usr_alice" "http://127.0.0.1:4300/api/http-logs?runId=<runId>&limit=5"
```

## 取舍与暂缓

- 默认关闭，避免把提示词/响应内容长期留在库里；开启时应把它当作敏感数据管理。
- 只记录 LLM 调用；`kind` 与表结构已为后续其它 HTTP 请求预留，但目前只有 OpenAI 适配器接入。
- 不做采样、不做前端查看面板（先用 API / SQL 查看）。
- 流式响应记录的是 SSE 原文（包含 text/tool_call 增量），不是拼装后的最终文本。

## 如何验证

```powershell
pnpm test                    # http-log.test.ts：脱敏、截断、批量写入、队列丢弃（条数 / 字符数）、分批清理、关闭时零写入
```

端到端（测试环境）：

```powershell
# .env 中设置 HTTP_LOG_ENABLED=true，然后：
$env:EXPECT_HTTP_LOG = "1"; pnpm test:smoke
```

Smoke 会断言：日志存在、`requestBody` 含模型请求、`responseBody` 含 SSE 数据、
`Authorization` 已脱敏、Bob 读不到 Alice 的日志。
