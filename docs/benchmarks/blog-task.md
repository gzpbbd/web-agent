# 复杂任务基准：从零实现并启动一个个人博客

相关：[[project-overview.md|项目速览]] · [[features/subagents.md|子智能体]] · [[features/interaction.md|交互：轨迹、分叉、附件、提问]] · [[features/stability.md|稳定性与准确率]]

## 目的

单元测试和 smoke 只能证明“链路通了”，不能证明 harness 能带模型**完成一件复杂的事**。这个基准给 web-agent 一个接近真实开发的任务——在空工作区里从零实现一个前后端分离的个人博客并在本地启动——用来观察：计划、工具使用、子智能体、长命令、自我纠错、上下文压力、验证闭环，然后针对暴露的问题迭代 harness。

## 任务

脚本：`scripts/benchmark-blog.ts`（任务文本内置）。

- 技术栈：`web/` Vue 3 + Vite，`server/` Node.js + Express，SQLite 或 JSON 持久化；根目录 README。
- 功能：首页文章列表 → Markdown 详情页；`/admin` 登录（admin / admin123）后新建 / 编辑 / 删除文章；预置 ≥3 篇中文文章；端口 3001 / 5175，Vite 代理 `/api`。
- 工作方式要求：先 `todo_write` 计划；可用 `spawn_agent` 并行但自己负责集成；`npm install` 用 `run_shell background=true` + `read_process`；后台启动前后端；用 curl 验证接口；最终回答说明做了什么 / 怎么验证 / 怎么启动。

## 预算与配置

| 项 | 值 |
| --- | --- |
| 步数上限 | 默认不限制（`AGENT_MAX_STEPS=0`，同 Codex / dsh）；基准环境可设 `AGENT_MAX_STEPS=1000` 作为宽预算，脚本只强制 30 分钟 |
| 时间上限 | 30 分钟（脚本超时后 cancel run，记为 `timeout`） |
| 模型 | GLM-5.4（1M 上下文，`config/providers.json` 中的 `glm` provider） |
| 权限 | `full-access`（基准在本机临时目录运行，不需要人工审批） |

## 校验项（脚本自动执行）

| 检查 | 说明 |
| --- | --- |
| `README.md` / `web/package.json` / `server/package.json` 存在 | 结构要求 |
| 后端在 3001 监听 | agent 没启动时由脚本 `npm install && npm start` 兜底，并记录 `started by harness` |
| `GET /api/posts` 200 且 ≥3 篇 | 预置数据 |
| `GET /` 200 HTML、`GET /admin` 200 | 页面路由 |
| `POST /api/posts` 后列表可见 | 写接口 |
| 重启后端后文章仍在 / 数据文件存在 | 持久化 |
| 前端 5175 返回 200、`/api` 代理通 | 前端服务 |
| `npm run build` 成功 | 可构建 |
| 首页 / 文章页 / 后台截图 | Playwright，输出到 `.local-artifacts/benchmark/<run>/screenshots/` |

结果写到 `.local-artifacts/benchmark/<run>/report.json`（工具调用统计、token、用时、校验结果、agent 最终回答）。

## 运行记录

| 运行 | 日期 | 模型 | 结果 | 用时 | 父级步数 / 工具调用 | 父级 tokens | 子智能体 | 校验 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 2026-12-25 | GLM-5.4 | 环境中断（宿主把开发服务与基准进程一起杀掉，非 harness 问题） | ~200s | — | — | — | — |
| 2 | 2026-12-25 | GLM-5.4 | completed | 378s | 53 / 46 | 892k | 未使用 | 16/16（首次 7/15，其余 8 项是基准脚本自身的 IPv6 / 登录 / 字段假设，修正后复验通过） |
| 3 | 2026-12-25 | GLM-5.4 | completed | 758s | 49 / 66 | 1.43M | 2 个（后端 438k tokens · 32 步；前端 583k tokens · 28 步） | 16/16 |

两次完成的运行都远低于 1000 步 / 30 分钟的预算；token 主要花在重复发送越来越长的上下文（GLM-5.4 1M 窗口下没有触发压缩）。

### 运行 2 观察

- 开局把文件写在仓库根目录，几步后自己重构成 `web/` + `server/`，符合任务要求。
- 后端用 Express + better-sqlite3 + session cookie，**写接口需要登录**（任务没要求，但更合理）；前端 vue-router + marked + DOMPurify，浅色暖白 + 墨绿配色。
- `npm run build` 失败一次（`router.ts` 相对路径写错），自己修好再构建通过——工具失败 → 读错误 → 修复的闭环成立。
- 一条很长的 `curl … | findstr` 链因为编码问题退出码 1，但请求其实成功了；agent 改用 `node -e fetch(...)` 验证。
- `dir` 输出是 GBK 字节，按 UTF-8 解码后是乱码（见下方 harness 迭代 1）。

### 运行 3 观察

- 父级先 `todo_write`，然后 `spawn_agent` 并行启动 **backend-server** 与 **frontend-web**，自己写根目录 README / `.gitignore` 后 `wait_agent` 等待（两次等待合计约 503s，子智能体并行，墙钟时间由较慢的前端决定）。
- 子智能体的报告包含文件清单、验收结果和“服务已关闭”的说明；父级随后启动前后端（`background=true` + `read_process`）、用 curl / node 验证、`npm run build` 通过。
- 父级对两个子智能体的结果做了整合（`apply_patch` ×3、`read_file` ×22），最终回答包含验证表、启动方式与不足。
- 子智能体内部的工具调用**不会出现在父级的 SSE 流里**，UI 只能看到父级的 `spawn_agent` / `wait_agent`；轨迹抽屉里可以打开子智能体轨迹（见“已知缺口”）。

### 基准暴露的问题与 harness 迭代

| # | 发现 | 处理 |
| --- | --- | --- |
| 1 | Windows 下 `cmd.exe` 内建命令（`dir` / `type`）输出 GBK，`windowsHide` 启动没有控制台，`chcp 65001` 无效，工具结果乱码 | `run_shell` 前台命令改为收集原始字节、退出后再解码：合法 UTF-8 直接用，否则回退到系统 locale 对应的 OEM 代码页（zh-CN → GBK）；后台进程用流式 UTF-8 解码器避免跨 chunk 截断。单测覆盖 GBK 回退与真实 `dir /b` 中文名 |
| 2 | 基准脚本用 `127.0.0.1` 探测端口，而 Vite 在 Windows 上可能只绑定 `::1` | 端口探测与 HTTP 检查改走 `localhost`（双栈） |
| 3 | 基准脚本把页面检查打在 API 端口上、且假设写接口匿名可用 | 页面在 Vite 端口检查；先尝试常见登录端点拿 cookie / token，再用会话创建文章；`--verify-only` 可对已有工作区复验 |
| 4 | 基准只统计父级事件 | 报告追加每个子智能体的步数 / 工具调用 / tokens / 用时 |
| 5 | 子智能体运行中的进度对 UI 不可见 | 已知缺口：后续可让父级 run 转发 `subagent.progress` 事件，或在 UI 中轮询子轨迹 |

### 产物

- 运行 3 工作区：`.local-artifacts/benchmark/blog-20261225T193403/workspace`（Vue 3 + Vite + Express + SQLite），截图：`docs/screenshots/benchmark/blog-home.png`、`blog-article.png`、`blog-admin.png`（后台截图来自运行 2）。
- 运行报告：`.local-artifacts/benchmark/<run>/report.json`、`final-answer.md`。
- 对应会话可在 UI 中打开「Benchmark · 个人博客 …」查看完整执行轨迹与 LLM 请求体。

## 复现

```powershell
# 1. 启动 v5 测试栈（或改用默认端口），确保 .env 里 HTTP_LOG_ENABLED=true；想给基准设步数闸门可加 AGENT_MAX_STEPS=1000
# 2. 运行基准（真实模型，最长 30 分钟）
pnpm tsx scripts/benchmark-blog.ts --max-minutes 30
# 3. 在 UI 里打开会话「Benchmark · 个人博客 …」查看执行轨迹 / LLM 请求体
```

## 面试讲解要点

- **为什么要做基准而不是只看 smoke？** 复杂任务会暴露单步测试看不到的问题：计划漂移、长命令超时、目录结构偏离、忘记验证、上下文被工具输出挤占。
- **预算怎么用？** 步数和时间只是上限；更关键的是观察每一步的工具选择与失败重试，而不是追求“用满预算”。
- **失败怎么处理？** 失败是 harness 的发现：修 harness（提示词 / 工具 / 超时 / 输出处理）后重跑，并记录每次运行与改动。
