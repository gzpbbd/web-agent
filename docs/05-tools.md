# 05 工具集合

## 1. 工具抽象

工具是 agent 与外部世界交互的唯一通道。一个工具包含:

```python
@dataclass
class Tool:
    name: str
    description: str
    parameters_schema: dict            # JSON Schema
    permission: PermissionLevel        # read_only / write / dangerous
    parallel_safe: bool = True         # 是否可与其他工具并发
    sandbox_policy: SandboxPolicy | None = None
    source: Literal["builtin", "mcp", "skill"] = "builtin"

    async def execute(self, args: dict, ctx: ToolContext) -> ToolResult: ...
```

`ToolContext` 携带:会话 id、用户 id、幂等键、运行 id、审批回调、事件发射器。

**工具生命周期**:

```text
注册(内置/MCP 发现/Skill 安装)
  → 入注册表 + tools 表持久化
  → 运行时:参数校验 → 权限检查 → (审批) → 沙箱执行 → 结果后处理(截断/卸载/落库)
  → 事件:tool_call_started / tool_call_finished / tool_result
```

## 2. 内置工具清单(v1)

| 工具 | 权限 | 沙箱 | 说明 |
|---|---|---|---|
| `datetime_now` | read_only | 无 | 当前时间(注入环境感知) |
| `calculator` | read_only | 无 | 表达式计算 |
| `http_get` | read_only | network=on | 抓取 URL 文本,限大小 |
| `http_post` | write | network=on | 谨慎:默认需审批 |
| `file_read` | read_only | local/docker | 读取工作区文件 |
| `file_write` / `file_edit` | write | docker | 写文件,默认工作区隔离 |
| `grep` / `glob` | read_only | local/docker | 搜索 |
| `bash` | dangerous | docker | 任意命令,必须审批 |
| `python_exec` | dangerous | docker | Python 沙箱执行 |
| `search` | read_only | network=on | 可插拔搜索后端(v1 可 stub) |
| `read_tool_result` | read_only | 无 | 按 `ref_id` 按需读回卸载的大结果 |
| `spawn_subagent` | write | 无 | 创建子 agent 运行(见 08) |
| `memory_search` | read_only | 无 | 主动检索长期记忆(可选注入) |

> 每个内置工具都要给出 `parameters_schema`,并配有单测样例(评测用 golden set 的一部分)。

## 3. 工具注册表

- 进程内注册表:启动时加载内置工具 + 从 `tools` 表加载持久化工具。
- 动态注册:MCP 工具在连接后 `tools/list` 发现,写入注册表与 DB。
- 工具对 agent 的可见性:由 `agents.tool_ids` 控制;未授权工具不会出现在模型可调用列表中。
- 权限等级:agent 的 `permission_defaults` 可覆盖单个工具的默认策略(如"该 agent 的 bash 直接拒绝")。

## 4. MCP 客户端(官方 SDK 封装)

使用官方 MCP Python SDK(`mcp` 2.x,仓库 `modelcontextprotocol/python-sdk`,由 Anthropic 发起并维护),在其上做一层轻量封装,不重复实现协议。

官方 SDK 已提供:

- `initialize` 握手与能力协商、协议版本协商;
- stdio / streamable HTTP / SSE 三种传输;
- `tools/list`(含分页)、`tools/call`、进度通知等协议能力;
- 会话管理与错误码映射。

```text
Initialize 握手 → tools/list(发现) → tools/call(调用) → 通知/日志
```

我们只封装 `MCPClientManager`,负责:

- MCP server 的配置、启动与连接池管理,失败自动重连;
- 工具发现:连接后 `tools/list` 注册进工具注册表与 DB;
- 每次 `tools/call` 带超时与取消;
- 工具结果走统一的"截断/卸载"管线(与内置工具一致)。

> 学习方式:不重复造轮子,改为读官方 SDK 源码理解握手、传输与会话管理;可选做最小 spike(仅 stdio 传输 + `tools/list`/`tools/call`)验证理解,但不接入主项目。

## 5. Skill(后续)

- 形态:目录 = `SKILL.md`(指令/说明) + 可选 `scripts/` + `assets/`。
- 安装后包装成一个或多个工具暴露给 agent。
- v1 先支持"指令注入"型 skill;脚本型 skill 通过沙箱执行。

## 6. 沙箱执行策略

```python
@dataclass
class SandboxPolicy:
    isolation: Literal["local", "docker"] = "local"
    network: Literal["off", "on"] = "off"
    read_only: bool = False
    cpu_limit: float = 1.0
    mem_limit_mb: int = 512
    timeout_s: int = 30
```

执行器接口(domain):

```python
class ToolExecutor(Protocol):
    async def execute(self, call: ToolCall, policy: SandboxPolicy) -> ToolResult: ...
```

- `LocalExecutor`:开发模式,直接进程内执行只读工具;写/危险工具强制走 Docker。
- `DockerExecutor`:按会话复用容器(隔离粒度:user/agent/session),执行命令或文件操作。
- 沙箱三要素:文件系统隔离、网络策略、资源上限(CPU/内存/超时)。
- 后续可替换:E2B、OpenSandbox、Daytona(AgentScope 同款思路)。

## 7. 权限与审批集成

```text
工具调用
  → permission == read_only        → 直接执行
  → permission == write            → 直接执行(受 agent 默认策略约束)
  → permission == dangerous        → 创建 approval → run 暂停 → 等待用户决策
  → 用户拒绝                       → 结果替换为拒绝信息,模型继续
```

审批数据落 `approvals` 表,事件 `approval_requested` 推给前端;决策后通过队列消息恢复 run。

## 8. 工具并发执行

- 模型一轮可能返回多个工具调用。
- `parallel_safe=true` 的工具成批并发执行(受全局并发上限限制,如 8);`false` 的串行。
- 每个工具调用独立产生 `tool_call_started/finished` 事件,便于追踪"是否真的并行"。
- 依赖关系:v1 不做工具间依赖建模(即模型自行把依赖拆成多轮);预留 DAG 执行器。

## 9. 幂等与重试

- 每个工具调用带全局唯一 `tool_call_id`,执行前写入幂等键 `idem:tool:{tool_call_id}`。
- 网络类故障(超时/连接重置):仅对声明 `idempotent=true` 的工具自动重试(指数退避)。
- 有副作用的工具(写文件/下单)不自动重试,交给模型决策或用户确认。

## 10. 大结果处理

- 结果 token 数 > 阈值(如 2k)时:
  - 正文替换为引用块 `{"type": "tool_result", "ref_id": "...", "truncated": true}`;
  - 完整结果写对象存储/`artifacts` 表;
  - 模型需要时调用 `read_tool_result(ref_id)` 读取。
- 结果超限保护:无论是否卸载,都截断到硬上限(如 32k token)。
