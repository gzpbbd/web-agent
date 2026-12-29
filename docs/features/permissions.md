# 权限与审批（Permissions）

相关：[[project-overview.md|项目速览]] · [[features/stability.md|稳定性与准确率]] · [[features/multi-device.md|多设备]]

## 目标

让用户在“完全放开”和“每一步都确认”之间选择，同时用命令策略兜底，避免 agent 误删系统文件或执行破坏性命令。审批走数据库，跨实例可恢复；拒绝只影响当前工具调用，不中断整个 run。

## 三种模式

| 模式 | 读操作 | 写文件 / 编辑 | shell | 危险命令 |
| --- | --- | --- | --- | --- |
| `full-access` 完全访问 | 直接执行 | 直接执行 | 直接执行 | 直接执行（仅信任本机） |
| `auto` 自动审批 | 直接执行 | 直接执行 | 安全命令直接执行 | 直接拒绝 |
| `manual` 手动审批 | 直接执行 | 弹窗确认 | 弹窗确认 | 直接拒绝 |

- 模式保存在 `admin_conversations.permission_mode`，创建 run 时快照到 `engine_runs.permission_mode`。
- 前端在输入区底部（工作区、设备旁边）切换；切换只影响后续 run，不追溯已完成的 run。完全访问用警示色、手动审批用强调色区分风险。
- **新会话也能先选**：还没有会话时选择的是草稿值（`state.draftPermissionMode`，默认 auto），发送第一条消息创建会话时随 `POST /api/conversations { permissionMode }` 一起提交并保存到 `admin_conversations.permission_mode`；开始新会话会重置回 auto。
- 危险命令在 auto/manual 下始终拒绝；full-access 是显式选择“无护栏”。

## 决策流程

```text
tool call
  ├─ readOnly / plan → allow
  ├─ full-access → allow
  ├─ run_shell + 危险命令 → deny
  ├─ auto + 非危险 → allow
  └─ manual（或 auto 的其它写操作） → ask
        ├─ INSERT engine_approvals(pending)
        ├─ emit approval.requested
        ├─ 轮询 engine_approvals.status（500ms）
        ├─ 用户批准/拒绝 → emit approval.decided
        └─ 超时 → expired + 拒绝
```

实现位置：

- 策略：`apps/engine/src/domain/permissions.ts`（`decidePermission` / `isDangerousCommand` / `classifyToolRisk`）。
- 执行：`AgentLoop` 在执行非读工具前调用 `permissions.request`；worker 用 `engine_approvals` 落库并轮询。
- 管理 API：`GET /api/approvals`、`POST /api/approvals/:id/decision`、`PATCH /api/conversations/:id {permissionMode}`。
- UI：`Composer` 底部的权限下拉（按当前会话权限着色）+ `ApprovalDialog` 弹窗（轮询 pending 列表）。
- 审批弹窗的交互（v10）：焦点陷阱圈在弹窗内、初始焦点落在「拒绝」；**Esc = 拒绝**（带「按 Esc 取消这次调用」提示）；
  点击遮罩空白不再等于拒绝（避免误触）；右上角风险标签显示中文（只读 / 计划 / 写入 / 命令 / 网络）。

## 审计

`engine_audit_logs` 记录：

| action | 含义 |
| --- | --- |
| `tool.allow` | 策略自动允许 |
| `tool.ask` | 创建审批请求 |
| `tool.deny` | 策略直接拒绝 |
| `approval.granted` | 用户批准 |
| `approval.denied` | 用户拒绝 |

每条包含 run/thread、工具名、参数快照、决定、原因、操作者（policy/user/system）。

## 危险命令策略

默认拦截：`rm -rf /`、`rm -rf /*`、`mkfs*`、`dd if=`、关机/重启、`format X:`、
`del /s /q C:\`、写 `/dev/sd*`、`chmod -R 777 /`、fork bomb、`git reset --hard`、
`git clean -f`、`git checkout -- .`。full-access 不启用该策略。

## 配置

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `APPROVAL_TIMEOUT_MS` | `300000` | 审批等待超时，超时按拒绝处理 |

## 测试

```powershell
pnpm test                      # permissions.test.ts：三档模式、危险命令、风险分级
$env:ADMIN_URL="http://127.0.0.1:4300"; pnpm test:smoke   # manual 审批端到端
```

## 边界与暂缓

- 沙箱是**逻辑沙箱**：工作区路径限制 + 命令策略 + 审批 + 环境变量清理；不是 OS 级隔离。
- 审批参数可能包含敏感信息；当前原样落库，生产环境应做脱敏/加密。
- 没有做细粒度 RBAC（按工具/按路径/按设备），v1 只按会话模式区分。
- OS 级沙箱（Windows sandbox / seatbelt / 容器）留到后续版本。

## 面试讲解要点

- **为什么审批放数据库而不是内存？** worker 可能重启、admin/engine 可能多实例；pending 行 + 轮询让任意实例都能恢复。
- **为什么拒绝不中断 run？** 工具调用失败是模型可读结果；让模型换方案比直接 fail run 更有用。
- **为什么危险命令在 auto/manual 都拒绝？** 这类命令没有“安全执行”的合理场景；full-access 是显式承担风险。
- **审批超时为什么默认拒绝？** 避免永久挂起；用户可以重发。
