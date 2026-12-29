# 账号与登录（v6）

相关：[[project-overview.md|项目速览]] · [[features/models.md|每账号模型配置]] · [[features/interaction.md|产品交互]] · [[deployment.md|公网部署]]

v1–v5 用请求头 `x-user-id` 模拟“切换用户”（种子用户 alice / bob）。v6 要开源、给其他人用，
账号成了一等公民：**邮箱验证码注册 → 用户名或邮箱 + 密码登录 → HttpOnly 会话 cookie**，
并提供退出登录、修改密码、忘记密码（邮箱验证码重置）。

## 数据表（`packages/database/src/migrations/006_v6_auth.sql`）

```text
admin_users        追加 email / password_hash / email_verified_at
                   UNIQUE (lower(email))：邮箱大小写不敏感唯一
admin_sessions     id = sha256(token) 主键，user_id，expires_at，created_at
admin_email_codes  email，purpose(register|reset)，code_hash，attempts，
                   expires_at，consumed_at，created_at
```

- **只存哈希**：密码用 scrypt（随机盐 + `timingSafeEqual`）；会话 token、邮箱验证码同样只存 sha256。
  数据库被拖走也拿不到明文密码 / 可用会话 / 验证码。
- **验证码规则**：6 位数字，10 分钟有效，60 秒内不能重发，最多试 5 次，用后即焚（`consumed_at`）。
- **会话 cookie**：`wa_session=<token>; Path=/; HttpOnly; SameSite=Lax; Max-Age=30 天`；
  服务端只按 `sha256(token)` 查 `admin_sessions`，过期行在登录时顺带清理。
  `ADMIN_SESSION_DAYS` 可调有效期，HTTPS 下把 `ADMIN_COOKIE_SECURE=true` 打开 `Secure`。

## 接口

| 接口 | 作用 |
| --- | --- |
| `POST /api/auth/register/code` | 给未注册邮箱发注册验证码（已注册返回 409 `EMAIL_TAKEN`） |
| `POST /api/auth/register` | 用户名 + 邮箱 + 验证码 + 密码 → 建号并直接登录（写 cookie，201） |
| `POST /api/auth/login` | `account` 可以是用户名或邮箱（大小写不敏感）+ 密码 → 写 cookie |
| `POST /api/auth/logout` | 删除当前会话行并清 cookie |
| `GET /api/auth/me` | 当前登录用户；**始终 200**，未登录时 `{ user: null }`（v10：前端首屏用它判断登录态，不再去撞 `/api/bootstrap` 的 401） |
| `POST /api/auth/password/code` | 给注册邮箱发重置验证码（**邮箱不存在也返回成功**，避免枚举账号） |
| `POST /api/auth/password/reset` | 邮箱 + 验证码 + 新密码 → 重置并吊销该账号全部会话 |
| `POST /api/auth/password/change` | 当前密码 + 新密码 → 修改并吊销全部会话（前端回到登录页） |

- **登录限流**：同一账号 10 分钟内连续失败 10 次后返回 429（进程内计数，够单机部署用）。
- **忘记密码不泄漏账号**：未知邮箱的响应与已知邮箱一致（只是不发邮件、不落验证码）。
- **改密 / 重置后吊销全部会话**：旧的 cookie 立刻失效，必须重新登录。

## 请求鉴权：cookie 优先，脚本兼容

```text
currentUser(request) = 会话 cookie 对应的 user
                     ?? (ADMIN_ALLOW_HEADER_AUTH 打开时) x-user-id 头
                     ?? 401 UNAUTHENTICATED
```

- SSE（`/api/conversations/:id/runs/:runId/events`）浏览器会自动带 cookie；`?userId=` 只在
  `ADMIN_ALLOW_HEADER_AUTH` 打开时生效（给 EventSource 风格的脚本用）。
- `ADMIN_ALLOW_HEADER_AUTH` 默认 `true`（`smoke*.ts` 等脚本仍用 `x-user-id`）；**公网部署请设 `false`**，
  否则任何人都能伪造头冒充别人。默认的 `bootstrap` 只回当前账号（`users: [user]`），不再列出全站用户。

## 邮件发送：有 SMTP 真发，没配就 dev 回显

`apps/admin/src/infrastructure/mail.ts`：

```text
SMTP_HOST 已配置 → nodemailer 发信（SMTP_PORT / SMTP_SECURE / SMTP_USER / SMTP_PASS / MAIL_FROM）
SMTP_HOST 为空   → dev 模式：验证码打印到 admin 日志，并在接口响应里回显 devCode
```

- 前端注册 / 忘记密码页在 dev 模式下直接把 `devCode` 显示出来并填好，本地开发不需要邮箱。
- 生产环境配好 SMTP 后，响应里不再包含 `devCode`。

## 种子账号

`seed-service` 每次启动兜底创建两个账号（已存在则保留其密码）：

| 用户名 | 邮箱 | 初始密码 |
| --- | --- | --- |
| `alice` | `alice@web-agent.local` | `webagent123` |
| `bob` | `bob@web-agent.local` | `webagent123` |

## 前端

- `AuthView.vue`：登录 / 注册 / 忘记密码三态卡片；登录框支持用户名或邮箱。
- `stores/chat.ts`：`state.auth = "unknown" | "signed-in" | "signed-out"`；`bootstrap()` 收到 401 视为
  未登录（显示登录页，而不是报错页）；`signIn / signOut / forceSignedOut`。
- `AppSidebar.vue` 底部账号菜单：显示名 + 邮箱 → 设置 / 退出登录。
- `SettingsDialog.vue` 账号页：用户名、显示名、邮箱（已验证标记）+ 修改密码表单。

## 测试

```powershell
$env:ADMIN_URL="http://127.0.0.1:4310"; pnpm tsx scripts/smoke-auth-models.ts   # 8 项接口检查
$env:WEB_URL="http://127.0.0.1:5174"; python scripts/ui-check-v6.py               # 14 项 Playwright 检查
```

## 面试讲解要点

- **为什么会话 cookie 存 HttpOnly，而不是 localStorage 里的 token？** XSS 拿不到；SameSite=Lax 挡掉跨站
  表单型 CSRF；Vite 开发服务器把 `/api` 代理到同源，所以 cookie 天然同源可用。
- **为什么数据库只存 token / 验证码的 sha256？** 读库即可用（会话）或被暴力枚举（6 位验证码）的凭据不能长期存在；
  验证码再加 10 分钟 TTL + 5 次尝试上限 + 用后即焚。
- **为什么改密 / 重置要吊销全部会话？** 密码可能已经泄漏，旧会话必须一起失效；只吊销当前会话无法止损。
- **为什么“忘记密码”对未知邮箱也返回成功？** 否则接口变成“这个邮箱有没有注册”的探测器（账号枚举）。
- **为什么保留 `x-user-id` 兼容开关？** 脚本 / 自动化测试不想先走登录；但这是可被伪造的鉴权，默认只适合本地，公网关掉。
