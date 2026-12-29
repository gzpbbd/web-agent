# 每账号模型配置（v6）

相关：[[project-overview.md|项目速览]] · [[features/accounts.md|账号与登录]] · [[features/interaction.md|产品交互]]

v1–v5 的模型来自 `.env` 里的厂商密钥（`DEEPSEEK_API_KEY` / `GLM_API_KEY`），seed 时给每个用户
拷一份 `admin_models` 行。v6 起**模型配置归账号自己**：登录后在「设置 → 模型」里增 / 改 / 删，
用自己的 Base URL + API Key（任意 OpenAI 兼容接口）。

## 数据

沿用 v1 的 `admin_models`（每行属于一个 `user_id`，`api_key` 加密前明文存库，只在服务端读）：

| 字段 | 说明 |
| --- | --- |
| `name` | 前端显示名（如 `DeepSeek-V4.1-Flash`、`GLM-5.4`） |
| `base_url` | OpenAI 兼容根地址，如 `https://api.deepseek.com`、`https://open.bigmodel.cn/api/coding/paas/v4` |
| `model` | 请求体里的 `model` 字段，如 `deepseek-flash`、`glm-5.4` |
| `api_key` | 该账号自己的密钥，**永不出服务端** |
| `context_window` | 上下文窗口 tokens，供压缩阈值 / 前端展示使用 |

- 对外 DTO 永远不含 `apiKey`，只给打码后的 `apiKeyHint`（`sk-…5825`：前 3 后 4，`maskApiKey`）。
- 模型按 `user_id` 隔离：A 账号拿 B 的 `modelId` 调接口一律 404。

## 接口

| 接口 | 作用 |
| --- | --- |
| `GET /api/models` | 当前账号的模型列表（含 `apiKeyHint`） |
| `POST /api/models` | 新增：`name` / `baseUrl`（合法 URL）/ `model` / `apiKey` / `contextWindow`（默认 128000） |
| `PATCH /api/models/:modelId` | 修改；**`apiKey` 留空 = 不改已保存的 key** |
| `DELETE /api/models/:modelId` | 删除；还有会话在用 → 409 `MODEL_IN_USE`（先删/换掉那些会话） |

- `baseUrl` 末尾的 `/` 会被去掉再存，拼接 `/chat/completions` 时不会出现双斜杠。
- 新建后前端 `refreshModels()` 立即刷新输入框的模型下拉；当前选中模型被删时自动落到第一个。
- 新注册账号没有任何模型：首页会出现引导条「还没有模型配置 → 去添加模型」，点开直接落在设置的「模型」页。

## 添加模型：先选厂商，再填 Key（v8 起）

v6 的「添加模型」要手填 名称 / 模型 ID / Base URL / API Key / 上下文窗口 五项；v8 起对齐 cc-switch / dsh 的做法：

1. **选厂商**：`config/model-providers.json` 里的预设（DeepSeek、智谱 BigModel、智谱 GLM Coding Plan、阿里云百炼、
   月之暗面 Kimi、硅基流动、OpenRouter、OpenAI）+「自定义（OpenAI 兼容）」。每张卡片带一句说明；选中后
   Base URL 与默认上下文窗口自动带出。
2. **填 API Key**：只剩这一个必填项（预设卡片旁有「去申请 ↗」链接）。
3. **拉取模型列表**：`POST /api/models/discover` 用这把 key 调厂商的 `GET {baseUrl}/models`（12s 超时）：
   - 成功 → `{ models: [{ id, name?, contextWindow? }], source: "live" }`，前端列出模型（>6 个时带筛选框），
     点一个自动填好 **模型 ID / 显示名称 / 上下文窗口**；
   - 失败（401 / 超时 / 该厂商不支持 `/models`）不抛错：`source: "preset"` 回退到预设里的模型，并把厂商报错放到
     `error` 里，用户仍可手动填模型 ID。
4. 保存仍是 `POST /api/models`；key 只在这一刻落库（discover 用的 key 不保存）。

| 接口 | 作用 |
| --- | --- |
| `GET /api/model-providers` | 预设厂商列表（来自 `config/model-providers.json`，只有公开信息） |
| `POST /api/models/discover` | `{ providerId?, baseUrl, apiKey }` → 调厂商 `/models` 返回可用模型（失败回退预设并带 `error`） |

- 预设是数据驱动的：加一家厂商只改 `config/model-providers.json`，不改代码。
- 各家 `/models` 返回格式不一致（数组 / `{data: []}` / `{models: []}`，`context_window` / `context_length`…），
  `apps/admin/src/infrastructure/model-providers.ts` 统一解析；DeepSeek 还额外返回 `name` 与 `context_window`，
  正好用来预填显示名和上下文窗口（BigModel 只返回 id，就用预设默认值）。

## 前端

- `SettingsDialog.vue`「模型」页：列表（名称、`model · baseUrl · ctx`、打码 key）+「添加模型」两步表单
  （选厂商 → API Key / 拉取模型列表 / 模型 ID / 显示名称 / Base URL / 上下文窗口）；编辑已有模型仍是五项手填，
  API Key 留空表示不改；删除前 `confirm`。
- 输入框里的模型选择器来自 `state.models`（`bootstrap` 返回 / 设置里改完 `refreshModels()`）。

## 和厂商配置的关系

`.env` 里的 `DEEPSEEK_API_KEY` / `GLM_API_KEY` 仍然保留：首次 seed 时用它给种子账号（alice / bob）
各建一份默认模型（DeepSeek-Flash、GLM-5.4、GLM-5.2）。之后这些行就是普通的账号模型，
可以在设置页改 key / 改模型 / 删掉；**新账号不再自动获得厂商密钥**，必须自己配。

## 测试

`scripts/smoke-auth-models.ts` 覆盖：新增 → 列表含 `apiKeyHint` 且不含 `apiKey` → 改（key 留空不改）→
按账号隔离（bob 看不到 / 改不了 alice 的）→ 删除 → 仍被会话引用的模型删不掉（409）。
`scripts/ui-check-v6.py` 在浏览器里走一遍「设置 → 模型 → 添加 → 列表出现 → 删除」。
`scripts/ui-check-v9-polish.py`（真实 DeepSeek Key）走「选厂商 → 填 Key → 拉取模型列表 → 选中自动填好 → 保存 → 删除」，
并验证错 Key 时回退预设 + 带上厂商报错；`apps/web/test/models.test.ts` 覆盖名称 / 上下文窗口默认值与筛选等纯函数。

## 面试讲解要点

- **为什么 key 只在服务端出站？** 浏览器只要能读到 key，XSS 或用户导出就能拿到；前端只需要 `apiKeyHint`
  让用户确认“配的是哪一把”。
- **为什么编辑时留空不改 key？** 回显完整 key 会把明文发给前端；不填就是不修改，换 key 才填。
- **为什么被引用的模型不让删？** 会话的每一轮都要按 `model_id` 找配置发请求，删了历史会话就无法继续；
  先换模型或删会话，错误信息里直接告诉用户有几个会话在用。

## v10：按厂商归组 + 批量添加 + 每个模型各自的上下文窗口

- `admin_models` 新增 `provider` 列（迁移 `010_model_provider.sql`，老数据按 `base_url` 回填到 deepseek / bigmodel / bigmodel-coding / … 其余归 `custom`）。
  设置页「模型」按厂商分组展示：每组标题是厂商名 + 模型数 + Base URL，下面列出该厂商的模型。
- 「添加模型」拉取到模型列表后可以**多选**（全选 / 清空 / 筛选），一次把同一厂商的一批模型都加进来（前端循环 `POST /api/models`，每个都带 `providerId`）。
- 上下文窗口不再统一一个值：`discover` 返回的 `contextWindow` 优先用厂商 `/models` 返回的（DeepSeek 有 `context_window`），
  没有就查 `config/model-providers.json` 的 `modelContextWindows`（按模型 id），再退回该厂商的 `defaultContextWindow`。
  例如 BigModel 的 glm-4.5 是 128K、glm-4.6/4.7/5.x 用 200K、GLM Coding Plan 的 glm-5.4/5.2 是 1M。
- 拉取模型列表失败（例如 Key 写错返回 401/403）时不再默默地允许保存：预设列表仍会列出来，但点「添加」或「保存」前会
  弹出一次确认（提示「API Key 可能无效或无权限」+ 厂商报错原文），避免建出一批对话时才 401 的模型。
