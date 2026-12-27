# 公网部署（v9）

给两类人看：**自己把 web-agent 部署到一台服务器**（有域名或没有域名都行），以及**把服务器部署好以后，用户在自己电脑上跑 device runner 连上来**。

## 拓扑

```text
浏览器 ──https──▶ 反代（宿主机 nginx 或 compose 里的 caddy，80/443）
                   ├─ /          → web 容器（静态 dist，带 CSP）
                   ├─ /api/*     → admin  127.0.0.1:4300（容器内网 / docker 网络）
                   └─ /runner    → gateway 127.0.0.1:4200（WebSocket，wss）

admin ──x-engine-token──▶ engine ×N（并发消费 DB run 队列） ──▶ postgres / redis（仅容器网络）

runner-public（容器，按账号 uid 隔离 + 资源限额）──wss──▶ gateway
用户自己的电脑：npx -y web-agent-runner --server wss://<域名>/runner --token dvt_…  → 注册成私有设备
```

- 只有反代对外；admin / gateway 只绑 `127.0.0.1`，engine / postgres / redis 不发布端口。
- 引擎可以水平扩：`ENGINE_REPLICAS`（默认 2），RunWorker 用 `FOR UPDATE SKIP LOCKED` 抢 run，多节点并发安全。

## 步骤（单机 Docker Compose）

前置：Linux 服务器、Docker + compose v2、域名（可选，见下）、开放 80/443。

```bash
# 1. 代码放到服务器（git clone 或 rsync 上传）
cd /srv/webagent/app

# 2. 配置
cp .env.production.example deploy/.env
vim deploy/.env      # 按注释填：POSTGRES_PASSWORD / ENGINE_INTERNAL_TOKEN / DEVICE_TOKEN_SECRET /
                     # ADMIN_BOOTSTRAP_* / SMTP_* / DOMAIN / GATEWAY_PUBLIC_URL / RUNNER_PUBLIC_TOKEN

# 3. 起服务（构建 + 迁移自动执行 + 健康检查）
bash scripts/deploy.sh
```

启动后 admin 会在空库里创建管理员账号（`ADMIN_BOOTSTRAP_EMAIL` / 密码 = `ADMIN_BOOTSTRAP_PASSWORD`）。

### 入口：两种反代

**A. 宿主机已有 nginx（本项目的服务器就是这样）**

```bash
sudo cp deploy/nginx-agent.conf /etc/nginx/sites-available/agent.bemessage.cn.conf
sudo ln -sf /etc/nginx/sites-available/agent.bemessage.cn.conf /etc/nginx/sites-enabled/
sudo mkdir -p /var/www/certbot
sudo nginx -t && sudo systemctl reload nginx
sudo apt-get install -y certbot
sudo certbot certonly --webroot -w /var/www/certbot -d agent.bemessage.cn   # 首次签证书
sudo nginx -t && sudo systemctl reload nginx
```

**B. 没有 nginx：用 compose 自带的 caddy（自动 HTTPS）**

```bash
# deploy/.env: DOMAIN=agent.example.com（有域名） 或留空（纯 HTTP :80，无域名内测）
sudo docker compose --env-file .env --profile caddy up -d --build
```

无域名时（`DOMAIN=` 空）也能部署：页面走 `http://<服务器IP>`；但 **PWA 安装、Service Worker、`wss://` runner、Secure Cookie 都用不了**（浏览器只在 HTTPS/localhost 允许），只适合内测。

### 公开 runner（给没有自己设备的用户用）

1. 管理员登录 → 「设备 → 添加设备」勾选「公开设备」→ 拿到 `dvt_...`；
2. 填到 `deploy/.env` 的 `RUNNER_PUBLIC_TOKEN`，`sudo docker compose --env-file .env up -d runner-public`；
3. 公开设备的工作区由管理员在工作区里创建（例如路径根 `/workspace`）；普通用户选择它时，实际目录 = `/workspace/<用户名>`（服务端自动创建并隔离）。

隔离与限额：容器内每个账号对应独立 Linux uid（`run_shell` 以该 uid 执行、目录 700），容器 `cpus 1.0 / memory 1g / pids 256`，workspace 在独立 volume。

### 私有 runner（示例：服务器上再挂两台给管理员账号）

```bash
# 在页面里创建两台私有设备，把 token 填到 RUNNER_PRIVATE1_TOKEN / RUNNER_PRIVATE2_TOKEN
sudo docker compose --env-file .env --profile private-runners up -d
```

用户自己的电脑（Mac / Windows / Linux）直接：

```bash
npx -y web-agent-runner --server wss://agent.bemessage.cn/runner --token dvt_…
# 一个进程连多个账号（每个 token = 该账号下一个独立私有设备）：
npx -y web-agent-runner --server wss://agent.bemessage.cn/runner --token dvt_a --token dvt_b
# 或者用配置文件：--config runner.json（{ "connections": [{ "server": "...", "token": "...", "name": "..." }] }）
```

## 运维

- 健康检查：`curl -s https://agent.bemessage.cn/api/health` → `{"status":"ok","engine":"up"}`
- 日志：`sudo docker compose logs -f admin`（json-file 10m×4 自动轮转）；nginx 访问日志 `/var/log/nginx/agent.access.log`
- 备份：每日 `pg_dump`（`/etc/cron.d/webagent-backup` → `/var/backups/webagent/`，保留 7 天）
- 升级：`git pull && bash scripts/deploy.sh`（迁移在服务启动时自动执行，幂等）
- 安全：见 [[security.md|安全加固]] 的检查清单（限流、审计事件、SSRF、安全头、SSH 密钥）

## 安全提示

- 生产环境 `ADMIN_ALLOW_HEADER_AUTH=false`（否则任何人可以伪造 `x-user-id`）；`ADMIN_COOKIE_SECURE=true`。
- 服务器本机默认**不是**可操作设备（`LOCAL_DEVICE_ENABLED=false`）：要用文件 / shell，请用户在自己电脑上跑 runner，或用公开 runner。
- `HTTP_LOG_ENABLED=false`（默认）；开启会落库提示词与响应原文。
- `run_shell` 不是 OS 级沙箱：私有 runner 跑在用户自己的机器上，风险由用户承担；公开 runner 用 uid 隔离 + 资源限额，但仍是共享体验环境，深度使用建议让用户注册自己的私有设备。
