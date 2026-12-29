# 移动端与 PWA

相关：[[project-overview.md|项目速览]] · [[features/interaction.md|交互：轨迹、分叉、附件、提问]] · [[deployment.md|公网部署]]

v8 的目标：**同一套 Vue 代码同时服务 PC 和手机浏览器**，并且可以“安装到主屏幕”当 App 用（PWA）。
不新增依赖：manifest 是静态 JSON，Service Worker 是手写的几十行 `public/sw.js`，图标用 Pillow 脚本生成。

## 响应式断点

| 断点 | 变化 |
| --- | --- |
| `≤ 900px` | 侧栏变成抽屉（`position: fixed` + `translateX(-102%)`，点遮罩关闭）；`ChatHeader` 出现汉堡按钮；标题不再被 `40vw` 截断 |
| `≤ 720px` | 输入区换成「胶囊 chip 一行 + 右侧固定发送」（见下）；`textarea / input` 字号 16px（iOS Safari 聚焦小于 16px 的输入框会放大页面）；轨迹抽屉 tab 横向滚动不换行；设置弹窗变成底部卡片（bottom sheet）+ 顶部横排 tab |
| `≤ 620px` | 助手消息底部拆成两行：元信息（时间 · 模型 · token · 步数）一行，操作按钮（复制 / 重新生成 / 分叉 / 轨迹）另一行靠右，`white-space: nowrap` 防止「复制」被挤成竖排；操作按钮常显（触屏没有 hover） |

其它触屏细节：

- 触控目标放大：头部图标 40×40、发送/附件 36×36、弹层按钮 36–40 高；`touch-action: manipulation` 去掉 300ms 点击延迟；`-webkit-tap-highlight-color: transparent`。
- 安全区：`--safe-top / --safe-bottom / --safe-left / --safe-right` 四个 CSS 变量（`env(safe-area-inset-*)`），用在头部、输入区、侧栏抽屉、设置/审批/提问弹层——独立 App 全屏时不会被刘海和 Home 条压住。
- 视口高度：`.app-shell` 用 `height: 100dvh`（移动浏览器地址栏显隐会改变 `100vh`）。
- 软键盘：viewport meta 加 `viewport-fit=cover, interactive-widget=resizes-content`，Android Chrome 弹键盘时压缩布局而不是盖住输入框。

## 输入区（参考 DeepSeek 移动端 App）

```text
┌──────────────────────────────────────────┐
│ 给 web-agent 发送消息…                    │  ← textarea（16px，iOS 聚焦不放大）
│  [📎]  [📁 Smoke 工作区 ⌄]  [● DeepSeek-V4.1… ⌄]  ( [🛡 自动审批 ⌄] … )  ( ↑ )
└──────────────────────────────────────────┘
   圆钮        浅灰胶囊 chip（横滑，右侧渐隐）                 固定右侧
```

- 桌面端保持原样：`附件 / 工作区 / 权限 ……（靠右）模型 / 发送` 一行（`.toolbar-permission { display: contents }` 透明包装）。
- 手机上所有控件收进 `.composer-tools` 一个横向滚动容器（隐藏滚动条 + 右缘渐隐），发送按钮在容器外、永远贴右。
- chip 的视觉顺序用 flex `order` 排成 `附件 → 工作区 → 模型 → 权限`：390px 宽下 `附件 + 工作区 + 模型` 完整可见，最不常改的权限 chip 滑一下才出现。
- chip 规格：高 32、圆角 999、`var(--bubble)` 底色、字号 12.5、文本上限 96px 省略号；附件是 32px 圆形按钮（同 DeepSeek 的 “+” 圆钮）。
- 输入区下方的 token 汇总行（`.composer-foot`）在手机上隐藏，减少噪音。

## 计划条（`todo_write`）挂在输入区上方

`PlanPanel` 不再占对话顶部，而是放进 `ChatView` 的 `.plan-dock`（紧贴输入区上方，`flex: 0 0 auto`）：

- 收起时是一条 34px 胶囊条：`◐ 计划 1/3 · 当前步骤`（运行中显示 `in_progress` 的条目，全部完成显示「全部完成」）；
- 点一下**向上**展开完整清单（`flex-direction: column-reverse`，`max-height: min(38vh, 320px)` 可滚动），再点收起；
- 切会话 / 计划更新时自动收起；不在对话流里，所以对话滚到哪都看得到进度，也不会把消息顶下去。

## PWA

| 文件 | 作用 |
| --- | --- |
| `apps/web/public/manifest.webmanifest` | `name / short_name / start_url / scope / display: standalone / theme_color (#f6f6f3) / background_color` + 三个图标（192、512、512 maskable） |
| `apps/web/public/icons/*` | 由 `scripts/make-pwa-icons.py` 按 `favicon.svg` 的几何生成：`icon-192.png`、`icon-512.png`、`icon-maskable-512.png`（全出血）、`apple-touch-icon.png`（180，全出血） |
| `apps/web/public/sw.js` | 手写 Service Worker（无依赖），见下 |
| `apps/web/index.html` | `rel="manifest"`、`theme-color`、`apple-touch-icon`、`apple-mobile-web-app-*`、`viewport-fit=cover` |
| `apps/web/src/lib/pwa.ts` | 纯判断函数（可单测）+ `initPwa()`（记录 `beforeinstallprompt`、`display-mode: standalone`、iOS 判定）+ `registerServiceWorker()` + `promptInstall()` |
| `apps/web/src/components/AppSidebar.vue` | 账号菜单里的安装入口：Chromium 显示「安装到主屏幕」，iOS Safari 显示「添加到主屏幕…」（提示 分享 → 添加到主屏幕） |

### Service Worker 策略（`public/sw.js`）

```text
导航请求（request.mode === "navigate"）
  → network-first：成功则顺手更新缓存的 index.html；断网则回退到缓存的 index.html（离线仍能看到 App 外壳）
同源静态资源（/assets/*、图标、manifest、favicon）
  → stale-while-revalidate：先给缓存，后台更新
/api/*、跨域、非 GET、带 Range 或 Accept: text/event-stream 的请求
  → 直接放行，永不缓存（会话列表、SSE 流、审批/提问轮询必须是实时的）
activate → 删除旧版本（web-agent-*）缓存并 clients.claim()
```

### 注册条件与离线体验

- 只在 **生产构建 + 安全上下文（`https` 或 `localhost`）+ 浏览器支持** 时注册（`canRegisterServiceWorker()`）。
  开发服务器不注册，避免把 Vite 模块缓存成脏数据；所以本地验证 PWA 要用 `pnpm --filter @web-agent/web build` + `vite preview`。
- 离线打开时 `bootstrap()` 失败：`App.vue` 检测 `navigator.onLine === false`，把“无法连接（确认 PostgreSQL 已启动）”换成
  “当前处于离线状态 · 应用外壳已经从缓存打开”，并在 `online` 事件触发时自动 `bootstrap()` 重连。
- **安装到主屏幕 / Service Worker / Web Push 需要 HTTPS**（localhost 例外）。局域网 `http://<IP>:5173` 可以直接用页面，但
  “安装成 App”要走 [[deployment.md|公网部署]] 里的 Caddy HTTPS；iOS 的“添加到主屏幕”在 HTTP 下也能全屏打开，但没有离线缓存与推送。

## 手机访问（局域网开发）

```powershell
# 1) 默认只监听 127.0.0.1；要让手机访问，用 WEB_HOST=0.0.0.0 启动前端
$env:WEB_HOST = "0.0.0.0"; pnpm --filter @web-agent/web dev
# 2) 手机与电脑在同一 Wi-Fi / 热点下，打开 http://<电脑的 WLAN IP>:5173
```

- 管理端（4300）和网关（4200）仍只监听 `127.0.0.1`：手机请求 `/api/*` 由 Vite 代理转发，不需要把它们暴露到局域网。
- 打不开时先看 Windows 防火墙有没有放行 `node.exe` / 5173 端口；`WEB_PORT` 可改端口。
- 手机浏览器可以直接登录（`wa_session` cookie 同源），上传文件会弹系统的“拍照 / 相册 / 文件”选择器。

## v10 触屏尺寸与常显操作

窄屏（≤900px）按触屏标准放大点按目标，并让原本只在 hover 出现的行内操作常显（触屏没有 hover）：

| 位置 | 尺寸 |
| --- | --- |
| 侧栏：搜索 / 新建工作区按钮 | 36×36 |
| 侧栏：工作区「+」「改名」、会话「改名」「删除」 | 36×36，且 `opacity: 1` 常显 |
| 侧栏：新会话、会话行 | 高 42px |
| 侧栏：工作区标题行、设备入口、搜索框、账号菜单项 | 高 40px |
| 设备弹窗：关闭 / 改名 / 展开启动命令 | 40×40 |
| 设备弹窗：删除设备 | 40×40 |
| 输入区：附件按钮 40×40、发送按钮 44×44、胶囊 chip 高 36 |
| 消息操作：复制 / 重新生成 / 分叉（窄屏 ≤620px） | 高 36px（用户消息 32px） |
| 消息：「思考过程」折叠块 summary | 高 40px，带 chevron 展开指示 |
| 执行轨迹抽屉：关闭按钮 40×40、tab 高 44 | 触屏 |
| 设置底部卡片：按钮、图标按钮、分类 tab | 高 40px |

同时把输入区下拉（权限 / 模型 / 工作区）从「横向滚动」改成「自动换行」，避免向上弹出的菜单被 `overflow-x: auto` 裁掉。

## 验证

- 前端单测 `apps/web/test/pwa.test.ts`（3 项）：`isStandaloneMode`、`isIosDevice`（含 iPadOS 伪装 Mac 的触摸点判断）、`canRegisterServiceWorker`。
- 浏览器检查 `scripts/ui-check-v8-mobile.py`（9 项）：
  - 手机视口 390×844：无横向溢出；输入区控件同一行且发送按钮贴右；侧栏抽屉点遮罩关闭；消息底部操作独立成行（复制按钮不被挤竖排）；轨迹 tab 一行可横滑；设置底部卡片 + 顶部横排 tab；`ask_user` 提问卡占住输入区且答案写入数据库。
  - PWA（`vite preview` 生产构建）：manifest 字段 / 图标可访问 / theme-color / apple-touch-icon / `viewport-fit=cover`；Service Worker 注册并接管页面；断网刷新仍能打开 App 外壳且恢复网络后自动重连。
- 桌面 1280×800 回归：输入区工具条仍是单行（`display: contents`）。
- `scripts/ui-check-v9-polish.py`（4 项，390×844）：输入区四个控件同一行；计划条贴输入区上方（默认收起、点开向上展开、不在对话顶部）；选厂商 → 填 Key → 真实拉取模型列表 → 选中自动填好 → 保存 → 删除；错 Key 回退预设并带上厂商报错。

![手机端对话（截图，随界面调整可能过期）](../screenshots/mobile-conversation.png)

![手机端设置底部卡片（截图，随界面调整可能过期）](../screenshots/mobile-settings.png)

## 面试讲解要点

- **为什么用 PWA 而不是原生 App？** 自托管、单用户、同一地址多端共享会话；PWA 一套代码两端生效，不用上架/签名/发版；差距（锁屏推送、后台执行）用 Web Push 或外部通知（飞书/Telegram 机器人）补。
- **Service Worker 为什么只缓存导航和静态资源、绝不缓存 `/api`？** 页面外壳可以旧，数据不能旧；SSE 流和 1.5s 轮询的审批/提问如果被缓存会直接卡死会话。
- **为什么只在生产构建注册 SW？** 开发时模块实时变化，SW 缓存会让人误以为代码没生效；生产构建里资源是带 hash 的 `/assets/*`，缓存在语义上才成立。
- **为什么给输入框设 16px？** iOS Safari 在聚焦 `font-size < 16px` 的输入框时会自动放大页面，导致布局跳动。
- **为什么用 `100dvh` 和 `viewport-fit=cover`？** 移动浏览器的地址栏和刘海会让 `100vh` 与实际可视区不一致；`dvh` 跟随动态视口，安全区变量避免内容被刘海/Home 条压住。
- **窄屏工具栏为什么要包一层 `display: contents` 的两组？** 桌面端保持单行不变（子项直接参与外层 flex），窄屏时两组各自成行，不用写两套模板。
