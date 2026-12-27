# MCP（Model Context Protocol）

相关：[[features/instructions-skills.md|项目指令与技能]] · [[features/tools.md|工具体系]] · [[features/permissions.md|权限与审批]]

## 目标

让 web-agent 作为 **MCP Client** 接入社区已有的 MCP 服务器（文件系统、GitHub、数据库、浏览器…），
把服务器暴露的工具变成模型可调用的 `mcp__<server>__<tool>` 工具；配置直接读 Codex / Claude Code / Cursor / VS Code 已经在用的文件。

## 用官方 SDK，不自己实现协议

MCP 是一个有状态的双向协议（stdio 上的 JSON-RPC 分包、`initialize` 握手、能力协商、`tools/list`、`tools/call`、
Streamable HTTP 的会话与 SSE 流），自己实现意味着持续跟进协议版本与边界情况。因此 v7 直接依赖 **官方 SDK**
`@modelcontextprotocol/sdk`（v1.32.3）：

- stdio 传输：`StdioClientTransport` + `getDefaultEnvironment()`（只透传安全的环境变量，避免把宿主密钥全部泄漏给子进程）；
- HTTP 传输：`StreamableHTTPClientTransport`（鉴权放在请求头里）；
- 客户端：`Client` 的 `listTools()` / `callTool()`。

Codex 用 Rust 自己实现了 MCP 客户端（`codex-rs` 的 mcp-client），dsh 也自带客户端；对我们来说官方 TS SDK
是最省事、最不易错的选择，也是“不要重复造协议栈”的合理取舍。额外的解析依赖只有 `smol-toml`（读 Codex 的 `config.toml`）。

## 配置发现（`mcp-manager.ts` · `discoverMcpServers`）

| 层级 | 文件 | 格式 |
| --- | --- | --- |
| 用户 | `~/.claude.json` | `{ "mcpServers": { name: { command, args, env, cwd } 或 { url, headers } } }` |
| 用户 | `~/.codex/config.toml` | `[mcp_servers.<name>]`：`command` / `args` / `env` / `cwd`，或 `url` / `http_headers` / `bearer_token_env_var` |
| 用户 | `~/.cursor/mcp.json` | `mcpServers`（或 `servers`） |
| 项目 | `<工作区>/.mcp.json` | `mcpServers`（Claude Code 项目级） |
| 项目 | `<工作区>/.cursor/mcp.json` | `mcpServers` / `servers` |
| 项目 | `<工作区>/.vscode/mcp.json` | `servers` |

- **合并规则**：按“用户 → 项目”顺序读入，**同名服务器项目级覆盖用户级**。
- **传输类型**：有 `url` 走 `http`（Streamable HTTP），有 `command` 走 `stdio`。
- Codex 的 `bearer_token_env_var` 会在引擎进程环境里取该变量的值，拼成 `Authorization: Bearer <token>` 请求头。
- `enabled: false` / `disabled: true` 的条目跳过。

## 连接与调用（`McpManager`）

- **按需连接、进程复用**：`prepare(workspacePath)` 在每次 run 开始前调用；连接按 `(server.name, 配置 JSON)` 缓存，
  多次 run 复用同一个 MCP 服务器进程（stdio 进程不会每轮重启）。
- **连接失败不缓存**：失败的 Promise 会从缓存里移除，下一次 run 重试；失败原因写进 `notes`，
  由 `buildContextMessage` 以 `## MCP 服务器` 段落告知模型“这个服务器当前不可用”，避免模型反复尝试。
- **命名空间**：工具名 `mcp__<server>__<tool>`，server / tool 里非 `[A-Za-z0-9_-]` 的字符替换为 `_`；与 dsh 的命名一致。
- **输入 schema 归一化**：服务器给的 `inputSchema` 缺 `type` 时补 `type: "object"`，保证符合 OpenAI function calling 的要求。
- **结果格式化**：`content` 里的 `text` 直接拼接；`image` / `audio` / `resource` 用 `[image mimeType]` 之类的占位描述；`structuredContent` 序列化为 JSON；`isError: true` 视为工具失败（`ok: false`）。
- **超时**：连接 15s，单次调用 60s，并透传 run 的 `AbortSignal`（用户停止生成时调用会被取消）。
- **工具执行包装**：`McpToolExecutor` 包在原有执行器（设备路由）外面：`tools` 列表追加 MCP 工具，`mcp__*` 的调用转给 `scope.call`，
  其余调用原样下沉。MCP 工具默认按非只读处理：`auto` 模式自动放行、`manual` 模式逐次审批（`mcp__` 属于 `network` 风险类）。

### 代码位置

| 文件 | 职责 |
| --- | --- |
| `apps/engine/src/application/mcp-manager.ts` | 配置发现、连接缓存、工具列表、调用与结果格式化 |
| `apps/engine/src/application/run-worker.ts` | 每次 run `prepare(workspace)`，用 `McpToolExecutor` 包装执行器，把 `notes` 交给上下文消息 |
| `apps/engine/src/index.ts` | 进程级 `McpManager`，关闭时 `close()` 所有连接 |
| `apps/engine/test/fixtures/mcp-echo-server.mjs` | 测试用的 MCP 服务器（官方 SDK 的 `McpServer`，暴露 `echo` / `fail`） |

## 边界与取舍

- 只接入 MCP 的 **tools** 能力（`tools/list` + `tools/call`）；resources / prompts / sampling 暂不支持。
- MCP 服务器配置随**工作区**读取（即会话挂载的设备 / 目录）；用户级配置来自引擎进程所在机器的 `$HOME`。
- 子智能体不单独 `prepare`，沿用父 run 的工具集。
- 每次 run 的 `tools/list` 结果不落库缓存（连接缓存在进程内），换取配置修改后立即生效。

## 验证

- `apps/engine/test/mcp-manager.test.ts`：`.mcp.json` / `~/.claude.json` / `~/.codex/config.toml`（含 `bearer_token_env_var`）/ `.vscode/mcp.json` 的发现与“项目覆盖用户”；
  stdio 连接真实 MCP 服务器、`echo` 调用成功、`fail` 返回 `isError`、坏配置进 `notes` 不影响其它服务器。
- `scripts/smoke-v6.ts`：真实模型调用 `mcp__echo__echo`，工具结果 `echo:hi` 被模型复述；`trace.llmRequest.tools` 中出现 `mcp__echo__echo`。

## 面试要点

- **为什么用官方 SDK**：协议本身复杂且在演进（stdio 帧、Streamable HTTP 会话、能力协商），官方 SDK 把“接入”变成“配置 + 两次调用”。
- **连接缓存 key 为什么带配置 JSON**：改了配置（换命令 / 换 URL）应该连到新服务器，而不是复用旧进程。
- **失败为什么不缓存**：MCP 服务器常常是“还没装好 / 还没启动”，缓存失败会让用户修好后仍然不可用，直到重启引擎。
- **工具名为什么带 server 前缀**：多个服务器可能都有 `search` 工具，命名空间避免冲突，也让审批提示能追溯到服务器。
