# `ask_user` 提问（输入区提问卡）

相关：[[project-overview.md|项目速览]] · [[features/interaction.md|交互：轨迹、分叉、附件、提问]] · [[features/permissions.md|权限与审批]] · [[features/tools.md|工具体系]]

`ask_user` 让 agent 在执行中途向用户提出 1–3 个结构化问题并阻塞等待回答；答案是这次工具调用的返回值，拿不到就按“跳过 / 超时”的约定继续。它是 v5 加入的工具，v7 之后按 dsh / codex 的做法重做了交互：**提问不再复用审批表与审批弹窗**，而是独立的 `engine_user_questions` 表 + 占住输入区的提问卡（`QuestionComposer.vue`）。

## 参考实现

| | codex（`request_user_input`） | dsh（`ask_user_question`） | web-agent（`ask_user`） |
| --- | --- | --- | --- |
| 工具位置 | `message_user.request_user_input`（另有 async 版本） | `@deepseek-ai/dsh-tool-ask-user` | `apps/engine/src/infrastructure/tools/ask-user.ts` |
| 何时可见 | 默认只在 Plan 模式暴露（Default 模式需 feature flag） | 常驻工具 | 常驻工具（子智能体禁用） |
| 参数 | `questions[1–3]`：id / header / question / options[2–3]{label, description}；“Other” 由客户端自动补 | `questions[]`：id / question / header / options{label, description} / multi_select；默认阻塞，可选 timed | `questions[1–3]`：id / header / question / options[label, description] / multiSelect（也接受 `multi_select`） |
| 答案 | 结构化（选中项 + 备注） | `{id, selected[], custom}` | `{id, selected[], custom}` |
| 界面 | TUI 底部输入区 overlay：选项 + Add notes，多题分页 | Web “question composer”：占输入区、可折叠、前后翻页、Skip / Submit | 输入区提问卡：一题一屏 + `1 / N`、选项带描述、多选、自由输入“其他”、跳过提问 / 上一题 / 下一题 / 提交回答 |
| 普通提问 | 不带工具，直接用 assistant 文本问，用户在下一条 user 消息里答 | 同左 | 同左（系统提示写明：只是同步 / 澄清就直接说，不要调 `ask_user`） |

两个结论：

1. “工具式提问”只用来解决**不回答就没法继续执行**的阻塞确认；一般性澄清、进度同步仍走普通对话。
2. 提问界面都放在**输入区**而不是全屏弹窗：回答问题时用户还要看上下文。

## 数据模型（`engine_user_questions`，迁移 `008_user_questions.sql`）

| 列 | 说明 |
| --- | --- |
| `id` | UUID 主键 |
| `run_id` | 发起提问的 run（`question.*` 事件也挂在这个 run 的 SSE 流上） |
| `thread_id` | 会话 id，`ON DELETE CASCADE`，随会话删除 |
| `questions` | jsonb：`[{ id, question, header?, options?: [{ label, description? }], multiSelect? }]` |
| `answers` | jsonb：`[{ id, selected: string[], custom? }]`，未回答为 null |
| `status` | `pending` → `answered` / `skipped` / `expired` |
| `reason` | `expired` 时的原因（`提问超时` / `运行已取消`） |
| `created_at` / `answered_at` | 时间戳 |

索引：`(thread_id, created_at DESC)` 与 `(status, created_at) WHERE status = 'pending'`（轮询只关心 pending）。

## 一次提问的完整链路

```text
ask_user({ questions: [...] })
  → 校验 / 规范化（1–3 题、id 去重、options 去重、单题最多 6 个选项）
  → INSERT engine_user_questions(status = pending)
  → event question.requested { questionId, questions }
  → 工具每 500ms 轮询该行（总超时复用 APPROVAL_TIMEOUT_MS，默认 300s）
       ├─ 用户回答：UPDATE status = answered, answers = [...]
       │    → event question.answered
       │    → 工具返回「用户回答了你的问题：\n- 口味：川湘辣味（补充：不吃香菜）\n- 第二题：未回答（用户跳过）」
       ├─ 用户跳过：UPDATE status = skipped → event question.skipped
       │    → 工具返回 ok：「用户跳过了这些问题（没有回答）。请基于已有信息继续，并明确说明你采用的假设。」
       └─ 超时 / 运行取消：UPDATE status = expired + reason → event question.expired
            → 工具返回 ASK_USER_TIMEOUT / ASK_USER_CANCELLED
```

- 审计：`ask_user`（decision=`ask`）与 `ask_user.answered`（decision=`answered` / `skipped`）。
- 子智能体调用直接返回 `ASK_USER_FORBIDDEN`（系统提示要求把问题写进报告）。
- `ask_user` 归为 `plan` 风险：任何权限模式都不审批它本身。
- `selected` 为空且 `custom` 为空白（或整批没答）按跳过处理，避免模型收到空答案。

## 工具参数与返回

参数（`additionalProperties: false`，`questions` 必填，1–3 题）：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `questions[].question` | 是 | 一句话说清要决定的点 |
| `questions[].id` | 否 | 稳定 id（snake_case）；省略时按 `q1`、`q2` 生成；重复报 `INVALID_ARGS` |
| `questions[].header` | 否 | 短标题（≤40 字符），显示在问题上方，也用作回答回显的标签 |
| `questions[].options[]` | 否 | `{ label, description? }` 或纯字符串；去重、单题最多 6 个；推荐项放第一个并加“（推荐）” |
| `questions[].multiSelect` | 否 | 是否多选（兼容 dsh 的 `multi_select` 写法） |

题面永远允许自由输入：选项只是快捷方式，不需要（也不应该）让模型列出“其他”选项。

## 管理端接口（BFF）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/questions` | 当前用户所有 `pending` 提问（按 `admin_conversations.user_id` 过滤归属） |
| `POST` | `/api/questions/:questionId/reply` | `{ action: "answer", answers: [{id, selected[], custom?}] }` 或 `{ action: "skip" }` |

- 只能回答自己会话的提问：别人的问题 404 `QUESTION_NOT_FOUND`；已处理 409 `QUESTION_ALREADY_ANSWERED`（乐观 `UPDATE ... WHERE status = 'pending'`）。
- 回答里的 `id` 只接受这道题出现过的 id；空答案 400 `EMPTY_ANSWER`。

## 前端（`QuestionComposer.vue`）

- 输入区被提问卡**接管**（`ChatView` 里 `QuestionComposer v-if="currentQuestion"`，否则渲染 `Composer`）：不是全屏遮罩，上文和回答始终可见。
- 一题一屏：多题时显示 `1 / N`，`下一题` / `上一题` 切换；最后一题的按钮才是 `提交回答`（至少回答一题才可用）。
- 选项是 `role=radio` / `role=checkbox` 的行（label + 一句 description），`aria-checked` 跟随选中；下面是永远存在的自由输入框（“其他回答或补充说明”）。
- 底部：`跳过提问`（整批跳过，Agent 按合理假设继续）、`上一题`、`下一题` / `提交回答`；`Enter` 提交或进下一题，`Shift + Enter` 换行。
- 卡片右上角在 run 仍在执行时给一个 `停止` 按钮（取消 run 会把提问置为 `expired`）。
- store：`pendingQuestions` 与审批共用 1.5s 轮询；`currentQuestion` 只看当前会话；提交时先本地移除（乐观），失败重新拉取并提示。
- 轨迹抽屉：`question.requested` →「向用户提问」，`question.answered` →「用户已回答」，`question.skipped` / `question.expired` 同样列出。

![ask_user 输入区提问卡（截图，随界面调整可能过期）](../screenshots/ask-user-composer.png)

![多题：多选 + 自由输入（截图，随界面调整可能过期）](../screenshots/ask-user-composer-multi.png)

## 关键取舍（面试讲解）

| 问题 | 选择 | 理由 |
| --- | --- | --- |
| 提问 vs 审批 | 拆成 `engine_user_questions`，不复用 `engine_approvals` | 审批是“给不给权限”，提问是“用户提供信息”；混用会让状态机、轨迹和界面语义拧在一起（旧版把答案塞在审批 `reason` 里，点遮罩还会误触发跳过） |
| 阻塞等待 vs 新 user turn | 工具内轮询阻塞当前 run | 答案要回到同一轮上下文里的 tool result；否则模型要么丢上下文、要么重新规划 |
| 工具 schema | 结构化 `questions[]` + `options[{label, description}]` | 对齐 dsh / codex：选项带说明、支持多选、答案能对回问题；纯文本问答交给普通对话 |
| 界面位置 | 输入区卡片，不是全屏弹窗 | 回答时要看上文；dsh 的 question composer 与 codex 的 bottom pane overlay 都是这样 |
| 跳过语义 | `ok: true` + “请基于已有信息继续并说明假设” | 跳过不是错误；硬失败会让模型重试提问，用户更烦 |
| 超时 | 复用 `APPROVAL_TIMEOUT_MS`（300s），`expired` + `ASK_USER_TIMEOUT` | 与审批同一份等待预算；超时后模型必须带假设继续 |

## 验证

- 引擎单测 `apps/engine/test/ask-user.test.ts`（8 项）：结构化提问与答案格式、`options` 纯字符串 / 去重 / `multi_select`、跳过、空答案算跳过、部分回答把未答题目标出来、超时 expire + `question.expired`、非法参数在落库前拒绝、子智能体禁止。
- 前端单测 `apps/web/test/question.test.ts`（4 项）：单选替换 / 再点取消、多选切换、`collectAnswers` 去空白且只带有内容的题目、`hasAnswer`。
- 浏览器端到端 `scripts/ui-check-ask-user.py`（5 项，真实 GLM-5.4）：输入区提问卡（无弹窗、对话可见）、选项提交后答案回到回复、轨迹抽屉的提问 / 回答步骤、多题分页 + 多选 + 自由输入写入结构化 `answers`、跳过写入 `skipped`。
- 隔离：bob 的 `GET /api/questions` 看不到 alice 的提问，回答返回 404；重复回答 409。
