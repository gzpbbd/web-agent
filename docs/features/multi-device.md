# 多设备 Agent（Multi-Device）

相关：[[project-overview.md|项目速览]] · [[features/stability.md|稳定性与准确率]] · [[deployment.md|公网部署]]

## 目标

让一个 Agent 会话可以操作多台机器：本机（引擎所在电脑）通过本地设备直接执行，
其它电脑 / 服务器通过 Runner 接入。模型在调用 `read_file` / `write_file` /
`search_files` / `run_shell` 时可以用 `device` 参数选择目标设备，省略时用主设备。

## 架构拓扑

```text
浏览器 ── /api ──▶ admin ── 内部 HTTP + x-engine-token ──▶ engine ×N
                                                        │
                              Redis 设备总线（route key + inbox）
                                                        │
Runner ◀── WebSocket ── gateway ×M ◀── Redis 发布/订阅 ──┘
```

| 组件 | 职责 | 关键文件 |
| --- | --- | --- |
| `apps/runner` | 装在用户电脑 / 服务器上的执行器：出站 WebSocket 连网关，在指定目录运行与引擎相同的文件 / shell 工具；不存状态、不做决策 | `apps/runner/src/index.ts` |
| `apps/gateway` | 持有 Runner 连接：校验设备凭证、维护 socket、把 engine 的 invoke 转给 Runner、把 result 转回 engine | `apps/gateway/src/index.ts`、`runner-connections.ts` |
| `apps/engine` | `RedisDeviceClient`（DeviceInvokePort）+ `DeviceToolRouter`（ToolExecutor）负责路由与调用 | `application/device-router.ts`、`infrastructure/devices/redis-device-client.ts` |
| `apps/admin` | 设备 CRUD、签发/重签凭证、把设备挂到会话、给前端生成可复制的 Runner 启动命令 | `application/device-setup.ts`、`http/server.ts` |

## 数据模型

| 表 | 作用 |
| --- | --- |
| `engine_devices` | 设备：`id`、`user_id`、`name`、`kind`（`local` / `runner`）、`platform`、`default_path`、`revoked_at`、`last_seen_at` |
| `admin_workspaces.device_id` | 工作区 = 某台设备上的一个目录；创建工作区时绑定设备 |
| `engine_thread_devices` | 会话挂载的工作区：`(thread_id, device_id)` 唯一 —— 每台设备在一个会话里只对应一个目录；`is_primary` 为默认目标（主工作区） |

每个用户自动拥有一个本机设备 `dev_local:<userId>`，`kind=local`，无需 Runner。

## 会话的工作区集合（挂载 / 移除）

一个会话 = **主工作区**（创建会话时选的，`is_primary`）+ 若干 **额外工作区**（其它设备各至多一个目录）。

- **挂载**：`POST /api/conversations/:id/devices { workspaceId }` → `engine_thread_devices` 加一行非主记录（工作区带设备，所以挂的是「工作区」而不是抽象的「设备」）。
  同一台设备已经挂过就不能再挂它家的别的目录（主键 `(thread_id, device_id)`）；想换目录只能从会话移除再挂、或新开会话。
- **移除**：`DELETE /api/conversations/:id/devices/:deviceId`（engine `DELETE /v1/threads/:id/devices/:deviceId`）。主工作区是会话的默认目录，移除会被拒绝（409 `PRIMARY_DEVICE_IMMUTABLE`）。
- **列表**：`GET /api/conversations/:id/devices` 返回本会话所有挂载行（`online`、`revoked`），输入区的「工作区」面板据此渲染。
- **侧栏徽标**：bootstrap 时管理端调 `GET /v1/thread-devices?threadIds=…` 批量取各会话的非主行，附在 `ConversationDto.extraWorkspaces`；侧栏在会话标题后显示 `+N`，hover 列出「设备 · 目录」。会话只归在主工作区分组下，不在其它工作区下重复出现。
- **设备离职**：设备被吊销（`revoked_at`）后挂载行仍在，`revoked=true`、`deviceName` 兜底为「已删除的设备」、`online=false`；面板里显示「已删除的设备」，只能移除。
- **模型视角**：系统提示的设备列表带 `（离线）` 标记，并说明「省略 device 的调用发给主设备；主设备离线或要用别的设备时显式传 device 参数，或告诉用户该设备离线」。
- **多端续聊**：会话状态全在服务端，任何浏览器（电脑 / 手机）打开同一个 `/c/:id` 都能接着聊；设备下线不影响对话本身，只影响落到那台设备的工具调用。

## 设备凭证

Runner 连接网关时出示：

```text
dvt_<deviceId>.<hmac-sha256(deviceId, DEVICE_TOKEN_SECRET)>
```

- **无状态、可离线校验**：引擎签发、网关验证，两边只需共享 `DEVICE_TOKEN_SECRET`。
- **吊销靠数据**：`engine_devices.revoked_at` 非空时网关拒绝连接；令牌本身不失效。
- **可重签**：`POST /api/devices/:deviceId/token` 返回同一个确定性 HMAC，对话框关闭后仍能拿回启动命令。
- 令牌只在创建/重签时返回一次，不写入日志。

## Runner 协议（WebSocket JSON 文本帧）

```text
Runner → Gateway: hello {token, name, platform, version, defaultPath}
Gateway → Runner: welcome {deviceId, heartbeatMs} | reject {reason}
Gateway → Runner: invoke {requestId, tool, args, cwd, timeoutMs, runId, threadId}
Runner → Gateway: result {requestId, ok, content, durationMs}
Gateway → Runner: cancel {requestId}
Runner → Gateway: heartbeat {}
```

- 网关收到 `hello` 后用 `verifyDeviceToken` 校验，查 `engine_devices` 是否存在/被吊销，然后 `register`。
- **一个设备同时只保留一条连接**：新 Runner 连接会替换旧连接（旧 socket 关闭）。
- Runner 收到 `invoke` 后在 `cwd` 下执行工具，带 `AbortController` 超时；`cancel` 会 abort 正在执行的调用。
- Runner 断线后指数退避重连（1s→15s + jitter）。

## 路由与调用流程

1. **注册路由**：网关为每个在线设备写 Redis `device:route:<deviceId>` = `gatewayId`，带 TTL（`ROUTE_TTL_SECONDS`），每 10s 续期；断开时删除。
2. **engine 调用**：`RedisDeviceClient.invoke` 先查 route key → 没有 => 返回“设备离线”；有 → 向 `gw:inbox:<gatewayId>` 发布 invoke，`replyTo` 是本引擎的 `engine:inbox:<engineId>`。
3. **网关转发**：网关订阅自己的 inbox，找到设备 socket，记录 `requestId → replyTo`，把 invoke 发给 Runner。
4. **结果回传**：Runner 返回 result → 网关按 `requestId` 找到 replyTo → 发布到引擎 inbox → `RedisDeviceClient` 的 pending map resolve。
5. **取消**：engine abort → 向网关 inbox 发 cancel → 网关遍历 pending 找到 socket → 发 cancel 给 Runner。

**为什么用 Redis 总线**：engine 和 gateway 都可以水平扩展，任意 engine 节点都能调用任意设备，
不需要 sticky session；route key 的 TTL 让网关崩溃后路由自动失效。

## 工具路由（DeviceToolRouter）

- 给 `read_file` / `write_file` / `search_files` / `run_shell` 的 schema 加一个可选 `device` 参数（设备名或 id）。
- `execute` 时解析 `device`：
  - 未传 → 主设备（`engine_thread_devices.is_primary`）。
  - 传了但未知 → 返回工具错误 + 可用设备列表，模型可以换设备，run 不失败。
  - 本机设备（`localDeviceIds`）→ 直接在 engine 进程内执行。
  - Runner 设备 → 走 `DeviceInvokePort`（Redis 总线）。
- 非设备工具（`save_memory` / `search_memories` / `read_tool_output`）始终在主工作区本地执行。
- 返回结果带 `deviceId`，`ToolTrace.deviceId` 和 `tool.started/finished` 事件会记录实际执行设备。

## 故障与边界

| 场景 | 行为 |
| --- | --- |
| 设备离线 / 路由过期 | 工具返回“设备离线”，模型可换设备或稍后重试；run 继续 |
| 未知设备 | 工具返回可用设备列表，不中断 run |
| 网关崩溃 | route key 到 TTL 后失效；Runner 重连到另一个网关后恢复 |
| Runner 崩溃 | socket 关闭，网关删除 route；在线状态变 false |
| 远程调用超时 | `REMOTE_TOOL_TIMEOUT_MS`（默认 60s）后引擎返回超时错误；Runner 侧也会 abort |
| 引擎在远程调用中崩溃 | run 由租约回收标 failed；Runner 可能已经执行了工具（副作用不回滚） |
| 同一设备重复连接 | 新连接替换旧连接，避免双执行 |

**不做**：远程调用的持久化队列 / 自动重试（工具副作用不适合盲目重放）、跨设备文件传输、
设备端沙箱（Runner 在用户机器上以用户权限运行，必须只连接可信实例）。

## 配置

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `REDIS_URL` | `redis://127.0.0.1:6379` | engine / gateway 共用的设备总线 |
| `DEVICE_TOKEN_SECRET` | `dev-device-secret` | 设备凭证 HMAC 密钥；engine 与 gateway 必须一致 |
| `REMOTE_TOOL_TIMEOUT_MS` | `60000` | 远程工具调用超时 |
| `GATEWAY_PUBLIC_URL` | 空 | 公网部署时的 `wss://.../runner`；设备对话框用它生成 npx 命令 |
| `GATEWAY_PORT` | `4200` | 网关 WebSocket 端口 |
| `ROUTE_TTL_SECONDS` | `30` | 设备路由 TTL，网关每 10s 续期 |

## 如何验证

```powershell
pnpm --filter @web-agent/engine smoke:devices   # 多设备路由 / 离线 / 取消
pnpm test:ui                                   # 设备对话框与 Runner 命令
```

手工：设备对话框创建 Runner 设备 → 复制 `npx -y web-agent-runner --server ... --token ...`
→ 在另一台机器运行 → 侧栏设备在线 → 会话里让模型 `read_file` 指定该设备。

两个 docker runner 实测「一个会话挂多个工作区」（本机无 node 环境也能跑）：

```powershell
# 每个 runner 先在「设备」对话框里建一个设备拿 token，然后各起一个容器
docker run -d --name runner-a -e WEBAGENT_RUNNER_SERVER=ws://host.docker.internal:4200/runner `
  -e WEBAGENT_RUNNER_TOKEN=<token-a> -e WEBAGENT_RUNNER_NAME=runner-a -v runner_a_data:/data web-agent-runner
# 建工作区：POST /api/workspaces { path: "/data", deviceId: <device-a-id> }
# 会话输入区「工作区」菜单 → 挂载工作区… → 选 runner-a 的 /data；侧栏会话标题出现 +1
# 让模型用 run_shell device=runner-a 写文件；docker stop runner-a 后菜单显示「离线」，模型也会在系统提示里看到（离线）
# 「工作区」菜单里点 × 移除 → 侧栏 +1 消失；主工作区没有移除按钮（接口返回 409 PRIMARY_DEVICE_IMMUTABLE）
```

## 面试讲解要点

- **一句话**：把“工具在哪里执行”从 engine 进程内抽象成 `ToolExecutor`，本地设备走 registry，
  远程设备走 gateway + Redis 总线，模型只用一个 `device` 参数。
- **为什么 gateway 独立**：Runner 需要长连接，engine 适合无状态水平扩展；分开后 gateway 持有连接、
  engine 只通过总线发消息，任意 engine 节点都能调用任意设备。
- **为什么 Redis**：需要跨进程的路由表 + 请求/响应信道；route key 带 TTL 天然处理网关崩溃。
- **凭证设计**：HMAC 无状态校验 + `revoked_at` 吊销 + 可重签；不把 token 存库。
- **故障语义**：离线/未知设备是工具错误，不是 run 失败；远程调用有超时和取消；副作用不自动重放。
- **可扩展点**：更多设备类型、设备端沙箱、远程文件传输、调用队列/重试策略。
