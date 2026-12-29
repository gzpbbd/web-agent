<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { Check, Copy, LoaderCircle, Monitor, Pencil, Terminal, Trash2, X } from "lucide-vue-next";
import {
  closeDeviceDialog,
  createDevice,
  deviceById,
  renameDevice,
  revokeDevice,
  showDeviceSetup,
  state,
} from "../stores/chat";

const name = ref("");
const createPublic = ref(false);
const isAdmin = computed(() => state.user?.role === "admin");
const editingId = ref<string | null>(null);
const editingName = ref("");
const copiedKey = ref<string | null>(null);
let copiedTimer: ReturnType<typeof setTimeout> | null = null;

const busy = computed(() => state.deviceBusy);
const pendingOnline = computed(
  () => (state.pendingDevice ? deviceById(state.pendingDevice.device.id)?.online ?? false : false),
);
/** 管理端给出的接入信息：仓库路径、网关地址。旧版管理端没有时退回到不带路径的命令。 */
const setup = computed(() => state.pendingDevice?.setup ?? null);
const shortId = computed(() => state.pendingDevice?.device.id.slice(-6) ?? "");

const q = (value: string) => `"${value}"`;

/**
 * 方式一：从公网 npm 直接运行，不需要克隆仓库。`-y` 让 npx 自动安装，首次运行会下载。
 */
function npxCommand(token: string): string {
  const pkg = setup.value?.runnerPackage ?? "web-agent-runner";
  const server = setup.value?.gatewayUrl ?? "ws://127.0.0.1:4200/runner";
  return `npx -y ${pkg} --server ${server} --token ${token}`;
}

/** 开发者备选：直接从本仓库源码运行（`--dir` 让命令在任意目录都能执行）。 */
function sourceCommand(token: string): string {
  const server = setup.value?.gatewayUrl ?? "ws://127.0.0.1:4200/runner";
  const dir = setup.value ? `--dir ${q(setup.value.repoRoot)} ` : "";
  return `pnpm ${dir}--filter @web-agent/runner start -- --server ${server} --token ${token}`;
}

/** 在其它电脑上运行时用的 --server 地址提示。 */
const lanGatewayUrl = computed(() => setup.value?.lanGatewayUrl ?? null);

/** 构建一次 Runner 镜像；用绝对路径，任意目录都能执行。 */
function dockerBuildCommand(): string {
  const image = setup.value?.runnerImage ?? "web-agent-runner";
  const root = setup.value?.repoRoot ?? ".";
  // 公网部署时后端在容器里（repoRoot=/app），用户机器上没有这个路径：给通用命令。
  if (!root || root === "/app" || setup.value?.gatewayUrl?.startsWith("wss://")) {
    return `docker build -t ${image} -f apps/runner/Dockerfile .   # 在 web-agent 源码根目录执行`;
  }
  return `docker build -t ${image} -f ${q(`${root}/apps/runner/Dockerfile`)} ${q(root)}`;
}

/** 把一个 Linux 容器注册为设备。 */
function dockerCommand(token: string): string {
  const image = setup.value?.runnerImage ?? "web-agent-runner";
  const server = setup.value?.gatewayUrl ?? "ws://127.0.0.1:4200/runner";
  // 容器里访问宿主机的网关：本机开发时 docker 用 host.docker.internal，公网部署直接用 wss 地址。
  const inContainer = server.startsWith("ws://127.0.0.1") || server.startsWith("ws://localhost")
    ? "ws://host.docker.internal:4200/runner"
    : server;
  return [
    `docker run -d --name webagent-runner-${shortId.value}`,
    `-e WEBAGENT_RUNNER_SERVER=${inContainer}`,
    `-e WEBAGENT_RUNNER_TOKEN=${token}`,
    `-v webagent_runner_${shortId.value}:/data`,
    image,
  ].join(" ");
}

async function copy(key: string, text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    copiedKey.value = key;
    if (copiedTimer) clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => (copiedKey.value = null), 1600);
  } catch {
    // 剪贴板不可用时用户仍然可以手动选中复制。
  }
}

async function submit(): Promise<void> {
  const visibility = isAdmin.value && createPublic.value ? "public" : "private";
  if (await createDevice(name.value, visibility)) {
    name.value = "";
    createPublic.value = false;
  }
}

async function startRename(deviceId: string, current: string): Promise<void> {
  editingId.value = deviceId;
  editingName.value = current;
  await nextTick();
  // v-for 里的模板 ref 是数组，这里直接按 class 找当前的输入框（修复 focus is not a function）。
  const input = document.querySelector<HTMLInputElement>(".device-rename-input");
  input?.focus();
  input?.select();
}

async function commitRename(): Promise<void> {
  const id = editingId.value;
  if (!id) return;
  const next = editingName.value.trim();
  editingId.value = null;
  if (!next) return;
  const device = deviceById(id);
  if (device && device.name === next) return;
  await renameDevice(id, next);
}

function cancelRename(): void {
  editingId.value = null;
  editingName.value = "";
}

function kindLabel(kind: "local" | "runner"): string {
  return kind === "local" ? "本机" : "Runner";
}

function platformLabel(platform: string | null, kind: "local" | "runner"): string {
  if (platform === "win32") return "Windows";
  if (platform === "linux") return "Linux";
  if (platform === "darwin") return "macOS";
  return kind === "local" ? "引擎所在电脑" : "未知平台";
}

function lastSeen(value: string | null): string {
  if (!value) return "从未连接";
  const minutes = Math.round((Date.now() - new Date(value).getTime()) / 60_000);
  return minutes < 1 ? "刚刚在线" : `${minutes} 分钟前在线`;
}
</script>

<template>
  <Transition name="fade">
    <div v-if="state.deviceDialogOpen" class="modal-backdrop" @click.self="closeDeviceDialog">
      <div
        v-focus-trap
        class="modal device-modal"
        role="dialog"
        aria-modal="true"
        aria-label="设备"
        @keydown.esc="closeDeviceDialog"
      >
        <div class="modal-head">
          <div class="modal-title">
            <Monitor :size="16" />
            <h2>设备</h2>
          </div>
          <button class="modal-close" type="button" aria-label="关闭" @click="closeDeviceDialog">
            <X :size="16" />
          </button>
        </div>
        <p class="modal-copy">
          设备是 Agent 可以操作的一台机器：你的电脑、一台服务器，或一个 Docker 容器。添加后在目标机器上启动
          Runner，它会主动连到网关，不需要开放任何入站端口。
        </p>

        <ul class="device-list" aria-label="已注册的设备">
          <li v-for="device in state.devices" :key="device.id" class="device-row">
            <span class="device-dot" :class="{ on: device.online }" aria-hidden="true"></span>
            <div class="device-info">
              <div class="device-name-line">
                <template v-if="editingId === device.id">
                  <input
                    v-model="editingName"
                    class="device-rename-input"
                    type="text"
                    maxlength="40"
                    aria-label="设备新名称"
                    @keydown.enter.prevent="commitRename"
                    @keydown.esc.prevent.stop="cancelRename"
                    @blur="commitRename"
                  />
                </template>
                <template v-else>
                  <span class="device-name">{{ device.name }}</span>
                  <button
                    v-if="device.owned"
                    class="device-rename"
                    type="button"
                    :aria-label="`重命名设备 ${device.name}`"
                    title="重命名设备"
                    @click="startRename(device.id, device.name)"
                  >
                    <Pencil :size="12" />
                  </button>
                </template>
                <span class="device-kind">{{ kindLabel(device.kind) }}</span>
                <span v-if="device.visibility === 'public'" class="device-kind public">公开</span>
              </div>
              <div class="device-sub">
                {{ platformLabel(device.platform, device.kind) }}
                <template v-if="device.kind === 'runner'"> · {{ device.online ? "在线" : lastSeen(device.lastSeenAt) }}</template>
                <template v-if="device.defaultPath"> · {{ device.defaultPath }}</template>
              </div>
            </div>
            <button
              v-if="device.kind === 'runner' && device.owned"
              class="device-launch"
              type="button"
              :aria-label="`查看设备 ${device.name} 的启动命令`"
              title="查看 Runner 启动命令"
              @click="showDeviceSetup(device.id)"
            >
              <Terminal :size="14" />
            </button>
            <button
              v-if="device.kind === 'runner' && device.owned"
              class="device-delete"
              type="button"
              :aria-label="`删除设备 ${device.name}`"
              title="删除设备（吊销凭证）"
              @click="revokeDevice(device.id)"
            >
              <Trash2 :size="14" />
            </button>
          </li>
        </ul>

        <form class="device-add" @submit.prevent="submit">
          <input
            v-model="name"
            class="device-input"
            type="text"
            maxlength="40"
            placeholder="新设备名称，例如：我的笔记本 / 生产服务器 / docker-linux"
            aria-label="新设备名称"
          />
          <button class="btn primary" type="submit" :disabled="busy || !name.trim()">
            {{ busy ? "创建中…" : "添加设备" }}
          </button>
        </form>
        <label v-if="isAdmin" class="device-public-toggle">
          <input v-model="createPublic" type="checkbox" />
          <span>公开设备（所有用户都能用它干活，各自在 <code>&lt;工作区&gt;/&lt;用户名&gt;</code> 子目录里；仅管理员可建）</span>
        </label>
        <p v-if="state.deviceError" class="modal-error" role="alert">{{ state.deviceError }}</p>

        <section v-if="state.pendingDevice" class="runner-setup">
          <div class="setup-head">
            <LoaderCircle v-if="!pendingOnline" :size="14" class="spin" />
            <Check v-else :size="14" />
            <strong>{{ state.pendingDevice.device.name }}</strong>
            <span class="setup-status">
              {{ pendingOnline ? "已上线，可以在工作区里选择这台设备了" : "等待设备上线…" }}
            </span>
          </div>
          <p class="setup-copy">
            在目标机器上运行下面任一方式启动 Runner。Runner 上线后这里会自动变成已上线；之后随时可以在设备列表里点
            <Terminal :size="11" /> 重新查看这些命令。
          </p>

          <div class="command-block">
            <div class="command-head">
              <span>方式一：电脑 / 服务器（需要 Node.js ≥ 18）</span>
              <button class="copy-button" type="button" @click="copy('local', npxCommand(state.pendingDevice.token))">
                <Check v-if="copiedKey === 'local'" :size="13" />
                <Copy v-else :size="13" />
                {{ copiedKey === "local" ? "已复制" : "复制" }}
              </button>
            </div>
            <pre>{{ npxCommand(state.pendingDevice.token) }}</pre>
            <span class="command-hint">
              在目标机器上直接运行即可（不需要克隆仓库，npx 会自动下载 Runner）。
            </span>
            <span v-if="lanGatewayUrl" class="command-hint">
              要在局域网里另一台电脑上运行：把 <code>--server</code> 换成
              <code>{{ lanGatewayUrl }}</code>（本机检测到的局域网地址；公网部署请配置 GATEWAY_PUBLIC_URL）。
            </span>
            <details class="command-details">
              <summary>从本仓库源码运行（开发者）</summary>
              <pre>{{ sourceCommand(state.pendingDevice.token) }}</pre>
            </details>
          </div>

          <div class="command-block">
            <div class="command-head">
              <span>方式二：Docker 容器（Linux）</span>
              <button class="copy-button" type="button" @click="copy('docker', dockerCommand(state.pendingDevice.token))">
                <Check v-if="copiedKey === 'docker'" :size="13" />
                <Copy v-else :size="13" />
                {{ copiedKey === "docker" ? "已复制" : "复制" }}
              </button>
            </div>
            <div class="command-step">① 构建镜像（只需一次）</div>
            <pre>{{ dockerBuildCommand() }}</pre>
            <button class="copy-button step-copy" type="button" @click="copy('build', dockerBuildCommand())">
              <Check v-if="copiedKey === 'build'" :size="13" />
              <Copy v-else :size="13" />
              {{ copiedKey === "build" ? "已复制" : "复制构建命令" }}
            </button>
            <div class="command-step">② 启动 Runner</div>
            <pre>{{ dockerCommand(state.pendingDevice.token) }}</pre>
            <span class="command-hint">
              拉不到 Docker Hub 时，给 build 命令加 <code>--build-arg NODE_IMAGE=&lt;可用的 node 镜像&gt;</code>；提示容器名已存在时先
              <code>docker rm -f webagent-runner-{{ shortId }}</code>。容器里的 <code>/data</code> 就是这台设备的工作目录。
            </span>
          </div>
        </section>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 90;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
  background: rgba(16, 18, 22, 0.34);
  backdrop-filter: blur(4px);
}

.modal {
  width: min(100%, 560px);
  max-height: calc(100vh - 36px);
  overflow: auto;
  padding: 18px 18px 16px;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--surface);
  box-shadow: var(--shadow-pop);
}

.modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.modal-title {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--ink);
}

.modal-head h2 {
  margin: 0;
  font-family: var(--font-display);
  font-size: 16.5px;
  font-weight: 650;
  letter-spacing: -0.015em;
}

.modal-close {
  width: 28px;
  height: 28px;
  display: grid;
  place-items: center;
  border-radius: 8px;
  color: var(--muted);
}

.modal-close:hover {
  background: rgba(27, 29, 27, 0.055);
  color: var(--ink);
}

.modal-copy {
  margin: 12px 0 0;
  color: var(--muted);
  font-size: 12.5px;
  line-height: 1.7;
}

.device-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 14px 0 0;
  padding: 0;
  list-style: none;
}

.device-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: #fafaf7;
}

.device-dot {
  width: 8px;
  height: 8px;
  flex: 0 0 8px;
  border-radius: 50%;
  background: #c6c8be;
}

.device-dot.on {
  background: var(--ok);
  box-shadow: 0 0 0 3px rgba(60, 130, 90, 0.14);
}

.device-info {
  flex: 1;
  min-width: 0;
}

.device-name-line {
  display: flex;
  align-items: center;
  gap: 7px;
}

.device-name {
  color: var(--ink);
  font-size: 13px;
  font-weight: 600;
}

.device-kind {
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(27, 29, 27, 0.05);
  color: var(--muted);
  font-family: var(--font-mono);
  font-size: 9.5px;
  letter-spacing: 0.04em;
}

.device-sub {
  margin-top: 1px;
  overflow: hidden;
  color: var(--faint);
  font-size: 10.5px;
  line-height: 1.5;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.device-delete {
  width: 28px;
  height: 28px;
  flex: 0 0 28px;
  display: grid;
  place-items: center;
  border-radius: 7px;
  color: var(--faint);
}

.device-delete:hover {
  background: #fbece9;
  color: var(--danger);
}

.device-add {
  display: flex;
  gap: 8px;
  margin-top: 12px;
}

.device-input {
  flex: 1;
  min-width: 0;
  padding: 9px 11px;
  border: 1px solid var(--line-strong);
  border-radius: 9px;
  outline: 0;
  background: var(--paper);
  font-size: 13px;
}

.device-input:focus {
  border-color: #a9b9e8;
  box-shadow: 0 0 0 4px rgba(49, 94, 231, 0.08);
}

.btn {
  padding: 8px 14px;
  border-radius: 9px;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.45;
}

.btn:disabled {
  opacity: 0.5;
}

.btn.primary {
  background: var(--ink);
  color: #fff;
}

.btn.primary:hover:not(:disabled) {
  background: #000;
}

.modal-error {
  margin: 11px 0 0;
  padding: 8px 10px;
  border: 1px solid #f0d6cf;
  border-radius: 8px;
  background: #fdf5f2;
  color: #8d3c31;
  font-size: 12px;
  line-height: 1.55;
}

.runner-setup {
  margin-top: 14px;
  padding: 12px;
  border: 1px solid #cdd9fb;
  border-radius: 12px;
  background: #f6f8ff;
}

.setup-head {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--ink);
  font-size: 13px;
}

.setup-status {
  color: var(--muted);
  font-size: 12px;
}

.setup-copy {
  margin: 6px 0 0;
  color: var(--muted);
  font-size: 11.5px;
  line-height: 1.65;
}

.command-block {
  margin-top: 9px;
}

.command-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 4px;
  color: var(--ink-soft);
  font-size: 11px;
  font-weight: 600;
}

.copy-button {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--surface);
  color: var(--ink-soft);
  font-size: 10.5px;
  font-weight: 600;
}

.copy-button:hover {
  border-color: var(--line-strong);
}

.command-block pre {
  margin: 0;
  padding: 8px 10px;
  overflow: auto;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  color: var(--ink-soft);
  font-family: var(--font-mono);
  font-size: 10.5px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: all;
}

.command-hint {
  display: block;
  margin-top: 4px;
  color: var(--faint);
  font-size: 10px;
  line-height: 1.5;
}

.spin {
  animation: spin 0.9s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
.device-launch {
  width: 28px;
  height: 28px;
  flex: 0 0 28px;
  display: grid;
  place-items: center;
  border-radius: 7px;
  color: var(--faint);
}

.device-launch:hover {
  background: rgba(49, 94, 231, 0.08);
  color: var(--accent);
}

.command-step {
  margin: 8px 0 4px;
  color: var(--ink-soft);
  font-size: 11px;
  font-weight: 600;
}

.step-copy {
  margin-top: 4px;
}

.command-details {
  margin-top: 6px;
  color: var(--faint);
  font-size: 10px;
}

.command-details summary {
  cursor: pointer;
  user-select: none;
}

.command-details pre {
  margin-top: 4px;
}

.command-hint code {
  padding: 0 3px;
  border-radius: 4px;
  background: rgba(27, 29, 27, 0.05);
  font-family: var(--font-mono);
  font-size: 9.5px;
}

.device-rename {
  display: inline-grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  color: var(--faint);
}

.device-rename:hover {
  background: rgba(20, 22, 24, 0.06);
  color: var(--ink);
}

.device-rename-input {
  height: 26px;
  padding: 0 6px;
  border: 1px solid var(--line-strong);
  border-radius: 7px;
  font-size: 13px;
}

.device-kind.public {
  background: #eef3ff;
  color: var(--accent-ink);
}

.device-public-toggle {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-top: 8px;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.5;
}

@media (max-width: 720px) {
  .modal-backdrop {
    padding: 10px;
  }

  .modal {
    max-height: calc(100vh - 20px);
    padding: 16px 14px 14px;
  }

  /* 触屏：关闭、重命名、展开命令这些图标按钮放大到好点按的尺寸。 */
  .modal-close,
  .device-rename {
    width: 40px;
    height: 40px;
  }

  .device-launch {
    flex: 0 0 40px;
    width: 40px;
    height: 40px;
  }

  .device-delete {
    flex: 0 0 40px;
    width: 40px;
    height: 40px;
  }

  .device-row {
    padding: 10px;
  }

  .copy-button {
    min-height: 36px;
    padding: 6px 12px;
    font-size: 12px;
  }
}
</style>
