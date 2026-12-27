# 安全加固（v9）

相关：[[deployment.md|公网部署]] · [[features/accounts.md|账号与登录]] · [[features/multi-device.md|多设备]] · [[project-overview.md|项目速览]]

v9 把 web-agent 放上公网前的安全基线：**去默认后门、隔离多租户、防爆破、防 SSRF、留审计日志**。
原则：生产环境（`NODE_ENV=production`）里任何一项安全配置没到位，服务**拒绝启动**，而不是“默认不安全地跑起来”。

## 1. 生产环境硬性校验（启动即失败）

| 校验 | 位置 | 说明 |
| --- | --- | --- |
| `ADMIN_ALLOW_HEADER_AUTH` 必须为 `false` | `apps/admin/src/env.ts` | 打开时任何请求带 `x-user-id: usr_xxx` 就能冒充任意用户；生产直接报错 |
| `ADMIN_COOKIE_SECURE` 必须为 `true` | 同上 | 会话 cookie 只走 HTTPS |
| `ENGINE_INTERNAL_TOKEN` ≠ `dev-internal-token` | admin + engine | admin→engine 内部凭证 |
| `DEVICE_TOKEN_SECRET` ≠ `dev-device-secret` | engine + gateway | Runner 设备凭证的 HMAC 密钥 |
| `SEED_DEMO_USERS` 默认 `false` | admin | 不再自动创建 alice / bob（密码 `webagent123`） |
| 管理员账号 | admin 启动 | `ADMIN_BOOTSTRAP_EMAIL/PASSWORD`：库里没有该邮箱时创建 `role=admin` 的账号（密码部署时随机生成） |
| `LOCAL_DEVICE_ENABLED=false` | engine（compose 默认） | 服务器本机不再作为“本机设备”暴露：用户只能用自己注册的 runner 或公开 runner |
| `MCP_ENABLED=false` | engine（compose 默认） | MCP stdio 会在引擎主机上 `spawn` 进程（用户工作区里的 `.mcp.json` 可触发） |

## 2. 限流与暴力破解防护

落库的固定窗口计数器（`admin_rate_limits`，多实例 / 重启都生效），超额返回 `429 RATE_LIMITED`，并写安全事件 `ratelimit.blocked`：

| 维度 | 阈值 | key |
| --- | --- | --- |
| 全站 API（每 IP） | 600 次 / 分钟（跳过 SSE 与 `/api/health`） | `api:ip:<ip>` |
| 登录（每 IP） | 30 次 / 5 分钟 | `login:ip:<ip>` |
| 登录（同账号） | 10 次 / 10 分钟（成功后清零） | `login:acct:<account>` |
| 发验证码（同邮箱） | 5 次 / 小时（另有 60s 冷却） | `code:email:<email>` |
| 发验证码（每 IP） | 20 次 / 小时 | `code:ip:<ip>` |
| 注册（每 IP） | 10 次 / 小时 | `register:ip:<ip>` |
| 重置密码（每 IP） | 10 次 / 小时 | `reset:ip:<ip>` |

- 反向代理后取真实 IP：`ADMIN_TRUST_PROXY=true` → Fastify `trustProxy`（生产默认开；只应让反代能访问 admin 端口，compose 里 admin 绑 `127.0.0.1:4300`）。
- 没有 SMTP 时生产环境**不回显验证码**：发码接口返回 `503 EMAIL_UNAVAILABLE`（开发环境才回显 `devCode`）。
- 邮箱枚举：忘记密码的发码接口无论邮箱是否存在都返回成功；注册的发码接口对已注册邮箱返回 409（取舍：可读性优先，配合 IP 限流）。

## 3. 多租户隔离

- **私有设备（默认）**：用户注册的 runner 只有自己可见可用；设备 token 只能由主人（或管理员对自己名下设备）重新签发 / 吊销。
- **公开 runner（管理员注册）**：`engine_devices.visibility = 'public'`，所有用户可见；用户在自己的账号下创建工作区时，服务端自动分配 `<device.default_path>/<username>` 子目录（幂等）。**只有管理员**能建公开设备。
- **公开 runner 的账号级隔离（容器内按 Linux uid）**：容器里 runner 以 root 运行，但每个账号的工具调用（`read_file` / `write_file` / `run_shell` …）都交给该账号专属 uid 的常驻 worker 子进程执行（uid = 21000 + hash(用户名) % 20000，目录 `chown -R uid`，权限 700）。`run_shell` 以该 uid 运行 → 读不了别人目录；文件工具本来就锁死在各自 workspace 路径内。
- **资源限额**（`deploy/docker-compose.yml`）：公开 runner 容器 `cpus 1.0 / memory 1g / pids 256`；私有 runner 示例 `0.5 / 256m / 128`；workspace 在独立 docker volume。
- 模型 `baseUrl` 与 `/api/models/discover`：**SSRF 防护**（`apps/admin/src/domain/outbound-guard.ts`）——只允许 `https`，解析 DNS 后拒绝私网 / 环回 / 链路本地（含 `169.254.169.254` 云元数据）/ CGNAT 地址；`OUTBOUND_ALLOW_PRIVATE=true` 仅本地开发放行 mock。

## 4. 响应头与 Cookie

- 反向代理（`deploy/nginx-agent.conf` / `deploy/Caddyfile`）：HSTS、`X-Content-Type-Options: nosniff`、`Referrer-Policy`、`X-Frame-Options: DENY`、`Permissions-Policy`、TLS1.2+。
- 前端静态站点（`deploy/web.nginx.conf`）：CSP `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' wss: ws:; frame-ancestors 'none'` …。
- admin API 层（Fastify `onSend`）：`nosniff` / `referrer-policy` / `x-frame-options` / `permissions-policy` / `content-security-policy: default-src 'none'; frame-ancestors 'none'`。
- 会话 cookie：`HttpOnly; SameSite=Lax; Secure`（生产强制）；服务端只存 `sha256(token)`。
- 上传 20MB / 10 个文件上限；错误响应统一 `{error:{code,message}}`，500 不回显堆栈。

## 5. 日志与审计

| 去处 | 内容 |
| --- | --- |
| 容器 stdout（`docker logs`，json-file 10m×4 轮转） | Fastify/pino 结构化日志：请求行（method/url/status/耗时/IP）、错误 |
| `admin_security_events` 表 | `auth.login.ok` / `auth.login.failed` / `auth.login.blocked` / `auth.code.sent` / `auth.mail.failed` / `auth.register` / `auth.password.changed` / `auth.password.reset` / `ratelimit.blocked`（含 IP、账号、detail jsonb） |
| 管理员接口 | `GET /api/security-events?limit=100`（仅 `role=admin`） |
| nginx | `/var/log/nginx/agent.access.log`、`agent.error.log` |
| 引擎 `engine_audit_logs` | 审批 / ask_user 等工具级审计（v5 起） |

常用排查 SQL：

```sql
-- 最近被限流的对象（疑似爆破）
select at, ip, account, detail->>'scope' as scope, detail->>'retryAfterSeconds' as retry
from admin_security_events where type = 'ratelimit.blocked' order by at desc limit 50;
-- 某 IP 的登录失败 / 成功
select at, type, account, ip from admin_security_events
where type like 'auth.login%' and ip = '1.2.3.4' order by at desc limit 100;
```

## 6. 上线前检查清单

- [ ] `.env` 里 `ENGINE_INTERNAL_TOKEN` / `DEVICE_TOKEN_SECRET` / `POSTGRES_PASSWORD` / `ADMIN_BOOTSTRAP_PASSWORD` 都是随机强值
- [ ] `ADMIN_ALLOW_HEADER_AUTH=false`、`ADMIN_COOKIE_SECURE=true`、`SEED_DEMO_USERS=false`、`OUTBOUND_ALLOW_PRIVATE=false`
- [ ] 只对外开 80/443（+ SSH 限来源）；admin 4300 / gateway 4200 只绑 `127.0.0.1`；postgres / redis 不 publish
- [ ] HTTPS 证书有效、HSTS 生效、`http://` 跳转 `https://`
- [ ] 服务器 SSH 改成密钥登录并禁用密码（v9 首次部署时完成）
- [ ] 管理员密码是强密码且只在服务器 `.env`；登录后到「设置 → 账号」可改
- [ ] 公开 runner 容器资源限额生效（`docker stats` / compose `deploy.resources.limits`）
- [ ] 每日 `pg_dump` 备份 cron 已装（见 [[deployment.md]]）
