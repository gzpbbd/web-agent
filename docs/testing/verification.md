# 自动验收流程（verify）

相关：[[testing/scenarios.md|产品场景清单]] · [[testing/qa-runbook.md|QA 子智能体说明书]] · [[benchmarks/blog-task.md|复杂任务基准]]

目标：**人只定场景，机器负责回归。** 改完代码后不需要人手工点一遍，而是跑一条命令：

```bash
pnpm verify:fast        # 硬编码层：类型检查 + 文档校验 + 单测 + 前端构建
pnpm verify:qa          # AI 场景验收：起本地栈 → codex exec 起 QA 子智能体 → 按场景清单点浏览器 → 报告
pnpm verify             # = fast → qa
```

## 为什么分两层

| 层 | 跑什么 | 特点 | 耗时 |
| --- | --- | --- | --- |
| `verify:fast` | `pnpm typecheck`、`pnpm docs:check`、`pnpm -r test`、`pnpm --filter @web-agent/web build` | 确定性、无外部依赖、任何改动都能跑 | 1–2 分钟 |
| `verify:qa` | 一个独立的 `codex exec` 子智能体，按 `docs/testing/scenarios.md` 用 Playwright 真点浏览器 | 覆盖"硬编码测不到"的东西：像用户一样操作、看界面、看流程 | 5–15 分钟（会调真模型） |

硬编码测试只能证明"函数没坏"；它测不到"点开设置 → 模型按厂商分组了吗 / 手机上输入区被裁了吗 / 登录页控制台还在报 401 吗"。
这一层本来是你（人）每次要自己点一遍的，现在交给 **QA 子智能体**。

`verify:qa` 背后做的事（`scripts/verify/verify.mjs`）：

1. 检查 `http://127.0.0.1:4300/api/health` 与 `http://127.0.0.1:5173`；没起就先起数据库容器（`docker start webagent-postgres webagent-redis`，不行再 `docker compose up -d --wait postgres redis`），再逐个 app 后台起 `pnpm --filter <app> start` / `pnpm --filter @web-agent/web dev`（日志在 `stack/<app>.log`），轮询健康。
2. 拼 prompt：`docs/testing/qa-runbook.md` + `docs/testing/scenarios.md` + 本次变更摘要（最近一次提交改了哪些文件、工作区是否脏）。
3. `codex exec -C <repo> -s danger-full-access --json -o <last-message> -`（prompt 走 stdin），stdout 落 `qa-agent.jsonl`。
4. 从最后一条消息里解析 ```json 块 → 写 `qa-report.json`，并打印结论。
5. 结论 `fail`（有 P0 / P1 问题，或 P0 场景没 PASS）→ 退出码 2。

## 什么时候跑什么

| 改动类型 | 必跑 |
| --- | --- |
| 任何代码 / 文档改动 | `pnpm verify:fast` |
| 改了界面、交互、接口、流程、权限、模型配置 | `pnpm verify:fast` + `pnpm verify:qa` |
| 只是改文案 / 注释 | `pnpm verify:fast`（`docs:check` 会看文档） |

**Done 的定义**：`verify:fast` 全绿 → `verify:qa` 的 `verdict == pass`（0 个 P0/P1 问题，P0 场景全 PASS）→ 报告留档。
`verify:qa` 报 `fail` 时：读报告里 `issues[]` 的 `steps / expected / actual / evidence`，修完**重新跑一遍**，直到 pass。
同一处修了两次还不过 → 停下来把报告贴给人看，别硬怼。

## 产出（都在 `.local-artifacts/verify/<stamp>/`，已 gitignore）

```
fast/
  fast.json            # {"ok": true, "steps": [{"name": "typecheck", "ok": true, "ms": 1234}, ...]}
  fast.log
qa/
  qa-prompt.md         # 喂给 QA 子智能体的完整 prompt（可复现）
  qa-agent.jsonl       # codex exec --json 事件流
  qa-agent.stderr.log
  qa-last-message.md   # QA 子智能体最终回复
  qa-report.md         # 人读报告（QA 子智能体写）
  qa-report.json       # 机器读：verdict / counts / scenarios[] / issues[]
  shots/               # 截图证据
```

## 参数 / 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `VERIFY_STAMP` | 当前时间 `YYYYMMDD-HHmmss` | 输出目录名，便于固定 |
| `VERIFY_SKIP_STACK` | 空 | 设 `1` 时 `verify:qa` 不自动起栈（你自己已经有服务在跑） |
| `QA_TIMEOUT_MIN` | `25` | QA 子智能体超时（分钟），超时后杀掉并判 fail |
| `QA_MODEL` | 空（用 codex 默认） | 透传 `codex exec -m`，想省钱/换模型可设 |
| `QA_EFFORT` | 空 | 透传 `codex exec --effort` |

## 日常怎么用（给 coding agent 的指令模板）

```text
改完这一处后：
1. pnpm verify:fast 全绿
2. pnpm verify:qa → 读 .local-artifacts/verify/<stamp>/qa/qa-report.md
3. 有 P0/P1 → 修 → 重新 verify:qa；直到 verdict=pass
```

`AGENTS.md` 里已经写了这条「改动后的自验收」约定，codex / dsh 的 session 会照做。

## 和 Anthropic 的做法的对应

- **"give Claude a way to verify its work"** → 这两层就是给 coding agent 的"验证手段"：它能自己跑、自己读结果、自己修。
- **人做决策不做重复劳动** → 人只维护 `docs/testing/scenarios.md`（产品场景 = 产品契约），执行交给机器。
- **独立子智能体做 review** → QA 子智能体是独立上下文（不背 coding session 的包袱），只看产品与文档。
- **可审计** → 每次的 prompt、事件流、报告、截图都留档，可对比两轮之间的变化。

## 与旧脚本的关系

`scripts/smoke*.ts` / `scripts/ui-check*.py` 是 v1–v9 期间的手工回归脚本，**保留但不作为主流程**：
它们断言得太具体、维护成本高。`verify:qa` 里的 QA 子智能体按场景清单自由操作，更接近真人，也不怕 UI 改版。
稳定下来的 P0 场景可以在之后脚本化，脚本的结果再汇总进 `verify:fast`。

## 已知坑（Windows 本机，2026-12 实测）

- **别用 `pnpm dev` 起栈给验收用**：它带 `--parallel --stream`，本机实测 `tsx watch` 在那种管道下起不来
  （engine 进程活着但一直不监听、也没有输出）。`verify:stack` 改成逐个 app 起 `pnpm --filter <app> start`（= 不带 watch 的 tsx）。
- **Windows 上 detached 子进程拿不到 shell 重定向的输出**（日志是 0 字节）；不 detached 又会在父进程退出时被收走。
  所以有个 `scripts/verify/app-runner.mjs` 小包装：detached 的是它，它读子进程 pipe 写文件。
- 脚本结尾不要 `process.exit()`（Windows 上会触发 libuv 断言崩溃），用 `process.exitCode = …` 自然退出。
- 本地 postgres / redis 是固定容器名 `webagent-postgres` / `webagent-redis`，**多个 worktree 共用同一份数据**。
  `verify:stack` 用 `docker start` 而不是 `docker compose up`（不同目录名 = 不同 compose project，会报 container name conflict）。
- Docker Desktop 没启动时栈起不来：先手动开 Docker Desktop 再跑 `pnpm verify:stack`。
- 本地 dev 数据里可能残留很多旧工作区（`Smoke 工作区` 等），QA 子智能体的自由探索里会提到——那是测试残留，不是产品缺陷。