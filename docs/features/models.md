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

## 前端

- `SettingsDialog.vue`「模型」页：列表（名称、`model · baseUrl · ctx`、打码 key）+ 「添加模型」表单
  （名称 / 模型 ID / Base URL / API Key / 上下文窗口）；编辑时 API Key 留空表示不改；删除前 `confirm`。
- 输入框右下角的模型选择器来自 `state.models`（`bootstrap` 返回 / 设置里改完 `refreshModels()`）。

## 和厂商配置的关系

`.env` 里的 `DEEPSEEK_API_KEY` / `GLM_API_KEY` 仍然保留：首次 seed 时用它给种子账号（alice / bob）
各建一份默认模型（DeepSeek-Flash、GLM-5.4、GLM-5.2）。之后这些行就是普通的账号模型，
可以在设置页改 key / 改模型 / 删掉；**新账号不再自动获得厂商密钥**，必须自己配。

## 测试

`scripts/smoke-auth-models.ts` 覆盖：新增 → 列表含 `apiKeyHint` 且不含 `apiKey` → 改（key 留空不改）→
按账号隔离（bob 看不到 / 改不了 alice 的）→ 删除 → 仍被会话引用的模型删不掉（409）。
`scripts/ui-check-v6.py` 在浏览器里走一遍「设置 → 模型 → 添加 → 列表出现 → 删除」。

## 面试讲解要点

- **为什么 key 只在服务端出站？** 浏览器只要能读到 key，XSS 或用户导出就能拿到；前端只需要 `apiKeyHint`
  让用户确认“配的是哪一把”。
- **为什么编辑时留空不改 key？** 回显完整 key 会把明文发给前端；不填就是不修改，换 key 才填。
- **为什么被引用的模型不让删？** 会话的每一轮都要按 `model_id` 找配置发请求，删了历史会话就无法继续；
  先换模型或删会话，错误信息里直接告诉用户有几个会话在用。
