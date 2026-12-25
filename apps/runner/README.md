# web-agent-runner

把一台机器（你的电脑、一台服务器、一个容器）注册为 [web-agent](https://github.com/gzpbbd/web-agent) 的**设备**，让 Agent 能在这台机器的指定目录里读写文件、搜索、执行 shell 命令。

Runner 是一个无状态的常驻小程序：它**主动**通过 WebSocket 连到 web-agent 的设备网关，不需要在这台机器上开放任何端口，也不保存任何数据。所有工具都在服务端下发的工作目录里执行。

## 快速开始

需要 Node.js ≥ 18。在 web-agent 页面「设备 → 添加设备」拿到凭证后，在目标机器上运行：

```bash
npx -y web-agent-runner --server wss://your-web-agent.example.com/runner --token dvt_xxx
```

看到 `[runner] 已连接网关，设备 dev_xxx` 就上线了，页面上会自动变为「已上线」。

也可以全局安装：

```bash
npm install -g web-agent-runner
web-agent-runner --server wss://your-web-agent.example.com/runner --token dvt_xxx
```

## 参数

| 参数 | 环境变量 | 说明 |
| --- | --- | --- |
| `--server <url>` | `WEBAGENT_RUNNER_SERVER` | 网关地址，默认 `ws://127.0.0.1:4200/runner`；公网请用 `wss://` |
| `--token <dvt_...>` | `WEBAGENT_RUNNER_TOKEN` | 设备凭证（必填），在 web-agent 页面创建设备时生成 |
| `--name <名称>` | `WEBAGENT_RUNNER_NAME` | 设备显示名，默认 `<主机名> (<平台>)` |
| `--default-path <目录>` | `WEBAGENT_RUNNER_DEFAULT_PATH` | 新建工作区时预填的目录，默认用户主目录；容器里通常是 `/data` |

## 安全提示

Runner 会让 web-agent 的使用者在**运行 Runner 的这台机器**上执行任意 shell 命令（限定在所选工作目录内启动，但不是沙箱）。只连接你信任的 web-agent，只指向你信任的目录。凭证等同于这台设备的钥匙，不要公开分享；在页面上删除设备即可吊销。

## 开发

仓库内源码在 `apps/runner`，与引擎共用同一套内置工具：

```bash
pnpm runner:build          # esbuild 打包到 apps/runner/dist（单文件 + 独立 package.json）
pnpm runner:pack           # 打包并 npm pack 到 .local-artifacts/
pnpm --filter @web-agent/runner test   # 构建并验证产物可独立运行
```

发新版走 GitHub Actions Trusted Publishing：改本包 `version` → 推送 → 打 `runner-v<version>` tag，CI 用 OIDC 身份发布并附带 provenance，不需要任何 npm token。详见仓库根目录 README。
