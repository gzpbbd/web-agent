# 公网部署

web-agent 是公网项目：任何人在自己的机器上运行 `npx -y web-agent-runner …` 就能把这台机器注册为某个 web-agent 实例的设备。本文说明如何把一套 web-agent 部署到公网服务器，以及**上线前必须处理的安全问题**。

## 拓扑

```
浏览器 ──https──▶ 反向代理（Caddy / nginx，终止 TLS）
                   ├─ /            → web 静态文件（apps/web/dist，SPA 回退到 index.html）
                   ├─ /api/*       → admin   127.0.0.1:4300
                   └─ /runner  ────→ gateway 127.0.0.1:4200（WebSocket，wss）

Runner ──wss://<域名>/runner──▶ 反向代理 → gateway → Redis 总线 → engine ×N ──▶ PostgreSQL
admin ──内部 HTTP + x-engine-token──▶ engine
```

原则：**只有反向代理对外监听 443**。admin / engine / gateway / web 继续只绑 `127.0.0.1`（默认值不变），数据库与 Redis 不暴露端口（生产建议 `docker-compose.yml` 里去掉 `ports`，只走容器网络）。

## 前置条件

- 一台 Linux 服务器，一个指向它的域名（如 `agent.example.com`），开放 80 / 443
- Node.js ≥ 24、pnpm 10、Docker（跑 PostgreSQL + Redis）
- 至少一个模型 provider 的 API key（`DEEPSEEK_API_KEY` 或 `GLM_API_KEY`）

## 步骤

### 1. 构建前端

```bash
git clone https://github.com/gzpbbd/web-agent.git && cd web-agent
pnpm install
pnpm --filter @web-agent/web build        # 产物在 apps/web/dist
```

### 2. 配置 `.env`

```bash
cp .env.example .env
```

必须修改 / 填写的项：

| 变量 | 说明 |
| --- | --- |
| `ENGINE_INTERNAL_TOKEN` | admin → engine 的内部凭证，用 `openssl rand -base64 32` 生成 |
| `DEVICE_TOKEN_SECRET` | Runner 设备凭证的签名密钥，用 `openssl rand -base64 32` 生成 |
| `GATEWAY_PUBLIC_URL` | `wss://agent.example.com/runner`。设备对话框里的 `npx` 命令会用它作为 `--server` |
| `DEEPSEEK_API_KEY` / `GLM_API_KEY` | 至少一个 |

可选加固：`ADMIN_HOST` / `ENGINE_HOST` / `GATEWAY_HOST` 保持 `127.0.0.1`（反向代理在同一台机器即可）；若反向代理在别的容器/机器，把对应服务改成 `0.0.0.0` 并用防火墙只放行代理来源。

### 3. 数据库与迁移

```bash
pnpm db:up          # postgres + redis
pnpm db:migrate     # 也可以直接让服务启动时自动迁移
```

### 4. 启动服务

三个后端进程都用进程管理器（systemd / pm2 / docker）常驻，各自目录下 `pnpm start`：

```bash
pnpm --filter @web-agent/engine  start     # 127.0.0.1:4100
pnpm --filter @web-agent/gateway start     # 127.0.0.1:4200
pnpm --filter @web-agent/admin   start     # 127.0.0.1:4300，启动时自动迁移 + seed
```

admin 与 engine 启动时会自动执行迁移；重复启动是幂等的。

### 5. 反向代理（Caddy 示例）

```caddyfile
agent.example.com {
    root * /srv/web-agent/apps/web/dist

    handle /api/* {
        reverse_proxy 127.0.0.1:4300
    }
    handle /runner {
        reverse_proxy 127.0.0.1:4200
    }
    handle {
        try_files {path} /index.html
        file_server
    }
}
```

Caddy 自动申请并续期证书，WebSocket 透传无需额外配置。SSE（`/api/conversations/*/runs/*/events`）默认支持；nginx 用户需关闭该路径的 `proxy_buffering` 并把 `proxy_read_timeout` 调大。

### 6. 注册设备

打开 `https://agent.example.com`，「设备 → 添加设备」，对话框会给出：

```bash
npx -y web-agent-runner --server wss://agent.example.com/runner --token dvt_…
```

在任意一台有 Node.js ≥ 18 的机器上运行即可（首次运行 npx 会自动下载）。容器环境用对话框里的 Docker 方式。

## 上线前必须：登录鉴权

> **当前版本没有登录。** 管理端只靠请求头 `x-user-id` 区分用户，任何人都能冒充任意用户：读取会话、创建设备、**拿到设备 token 后在其 Runner 所在机器上执行 shell**。
>
> 在真正的鉴权落地之前，请**不要**把这套服务直接暴露到公网。可选的临时门禁：
>
> - 只在内网 / VPN（Tailscale、WireGuard）里使用；
> - 或在反向代理层加一层认证：Caddy `basic_auth`、`forward_auth` 接 oauth2-proxy / Authelia，只放行你信任的账号。

真正的登录 / 角色权限在 [[design-decisions.md|设计取舍]] 的下一步清单里。

## 安全清单

- [ ] `ENGINE_INTERNAL_TOKEN`、`DEVICE_TOKEN_SECRET` 已替换为随机值
- [ ] 只开放 443；admin / engine / gateway / postgres / redis 均未直接暴露
- [ ] Runner 走 `wss://`（明文 `ws://` 会泄露设备 token）
- [ ] 反向代理已加认证（或在 VPN 内）
- [ ] `HTTP_LOG_ENABLED=false`（默认；开启会落库提示词与响应原文）
- [ ] Runner 只指向你信任的目录：`run_shell` 不是沙箱，web-agent 的使用者可以在 Runner 所在机器执行命令

## 验证

```bash
curl -s https://agent.example.com/api/health        # {"status":"ok","engine":"up"}
```

页面上添加设备 → 复制 `npx` 命令 → 在另一台机器运行 → 对话框显示「已上线」→ 新建该设备上的工作区 → 发一条消息，工具卡片里应显示「在「<设备名>」」。
