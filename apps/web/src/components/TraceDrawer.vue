<script setup lang="ts">
import { computed, ref, watch } from "vue";
import {
  Check,
  ChevronDown,
  Download,
  ExternalLink,
  FileJson,
  LoaderCircle,
  Terminal,
  X,
} from "lucide-vue-next";
import type { HttpLogDto, RunEvent } from "@web-agent/contracts";
import { copyText } from "../lib/markdown";
import {
  closeTrace,
  currentConversation,
  openSubagentTrace,
  openTrace,
  state,
} from "../stores/chat";

type Tab = "steps" | "messages" | "request" | "http" | "subagents";
const tab = ref<Tab>("steps");

const trace = computed(() => state.trace);
const run = computed(() => {
  const value = trace.value;
  if (!value) return null;
  return value.runs.find((item) => item.id === value.runId) ?? null;
});

const runLabel = computed(() => {
  const value = run.value;
  if (!value) return "没有运行记录";
  const index = trace.value!.runs.indexOf(value) + 1;
  const tokens = value.usage?.totalTokens;
  return `#${index} · ${runStatusLabel(value.status)}${tokens ? ` · ${tokens.toLocaleString("en-US")} tokens` : ""}`;
});

/* v10：轨迹里的枚举值统一显示中文，不把后端字段名直接甩给用户。 */
const RUN_STATUS_LABEL: Record<string, string> = {
  queued: "排队中",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};
const PERMISSION_LABEL: Record<string, string> = {
  auto: "自动审批",
  manual: "手动审批",
  "full-access": "完全访问",
};
const ROLE_LABEL: Record<string, string> = { user: "用户", assistant: "助手", tool: "工具" };
const STEP_KIND_LABEL: Record<string, string> = {
  run: "运行",
  compaction: "压缩",
  approval: "审批",
  subagent: "子智能体",
  plan: "计划",
  tool: "工具",
};

function runStatusLabel(status: string | null | undefined): string {
  return (status && RUN_STATUS_LABEL[status]) || status || "未知";
}

function permissionLabel(mode: string): string {
  return PERMISSION_LABEL[mode] ?? mode;
}

function roleLabel(role: string): string {
  return ROLE_LABEL[role] ?? role;
}

function stepKindLabel(kind: string): string {
  return STEP_KIND_LABEL[kind] ?? kind;
}

const toolCount = computed(
  () => trace.value?.events.filter((event) => event.type === "tool.finished").length ?? 0,
);

const stepCount = computed(() => {
  const messages = trace.value?.messages ?? [];
  const last = [...messages].reverse().find((message) => message.role === "assistant" && message.meta);
  return last?.meta?.steps ?? 0;
});

/* ------------------------------- steps ---------------------------- */

interface StepRow {
  key: string;
  kind: "tool" | "approval" | "subagent" | "compaction" | "plan" | "run";
  title: string;
  detail?: string;
  status?: "running" | "ok" | "failed";
  durationMs?: number;
  arguments?: unknown;
  result?: string;
}

const steps = computed<StepRow[]>(() => {
  const events = trace.value?.events ?? [];
  const rows: StepRow[] = [];
  const open = new Map<string, StepRow>();
  for (const event of events) {
    switch (event.type) {
      case "run.started":
        rows.push({ key: `run-${event.runId}`, kind: "run", title: `运行开始 · ${event.model}` });
        break;
      case "context.compacted":
        rows.push({
          key: `compact-${event.toOrdinal}`,
          kind: "compaction",
          title: `上下文压缩（${event.reason === "overflow" ? "溢出后强制" : "达到阈值"}）`,
          detail: `ordinal ${event.fromOrdinal} → ${event.toOrdinal} · 摘要 ${event.summaryChars} 字`,
        });
        break;
      case "approval.requested":
        rows.push({
          key: `ask-${event.approvalId}`,
          kind: "approval",
          title: `等待审批：${event.toolName}`,
          detail: JSON.stringify(event.args, null, 2),
        });
        break;
      case "question.requested":
        rows.push({
          key: `question-${event.questionId}`,
          kind: "approval",
          title: "向用户提问",
          detail: event.questions
            .map((item) => `${item.header ? `[${item.header}] ` : ""}${item.question}`)
            .join("\n"),
        });
        break;
      case "question.answered":
        rows.push({
          key: `answered-${event.questionId}`,
          kind: "approval",
          title: "用户已回答",
          detail: event.answers
            .map((answer) => {
              const parts: string[] = [];
              if (answer.selected.length) parts.push(answer.selected.join("、"));
              if (answer.custom) parts.push(`补充：${answer.custom}`);
              return `${answer.id}：${parts.join("；") || "未回答"}`;
            })
            .join("\n"),
        });
        break;
      case "question.skipped":
        rows.push({ key: `skipped-${event.questionId}`, kind: "approval", title: "用户跳过了提问" });
        break;
      case "question.expired":
        rows.push({ key: `expired-${event.questionId}`, kind: "approval", title: `提问超时`, detail: event.reason });
        break;
      case "approval.decided":
        rows.push({
          key: `decided-${event.approvalId}`,
          kind: "approval",
          title: event.approved ? "用户已同意" : "用户已拒绝",
          detail: event.reason ?? undefined,
        });
        break;
      case "subagent.spawned":
        rows.push({
          key: `spawn-${event.childThreadId}`,
          kind: "subagent",
          title: `启动子智能体 · ${event.label}`,
          detail: event.task,
          status: "ok",
        });
        break;
      case "plan.updated": {
        const done = event.todos.filter((item) => item.status === "completed").length;
        rows.push({
          key: `plan-${rows.length}`,
          kind: "plan",
          title: `更新计划 · ${done}/${event.todos.length} 完成`,
          detail: event.todos
            .map((item) => `${item.status === "completed" ? "[x]" : item.status === "in_progress" ? "[~]" : "[ ]"} ${item.content}`)
            .join("\n"),
        });
        break;
      }
      case "tool.started": {
        const row: StepRow = {
          key: event.callId,
          kind: "tool",
          title: event.name,
          arguments: event.arguments,
          status: "running",
        };
        rows.push(row);
        open.set(event.callId, row);
        break;
      }
      case "tool.finished": {
        const row = open.get(event.callId);
        if (row) {
          row.status = event.ok ? "ok" : "failed";
          row.durationMs = event.durationMs;
          row.result = event.resultPreview;
          open.delete(event.callId);
        } else {
          rows.push({
            key: event.callId,
            kind: "tool",
            title: event.name,
            status: event.ok ? "ok" : "failed",
            durationMs: event.durationMs,
            result: event.resultPreview,
          });
        }
        break;
      }
      case "run.completed":
        rows.push({
          key: `completed-${event.runId}`,
          kind: "run",
          title: `运行完成${event.usage ? ` · ${event.usage.totalTokens.toLocaleString("en-US")} tokens` : ""}`,
          status: "ok",
        });
        break;
      case "run.failed":
        rows.push({
          key: `failed-${event.runId}`,
          kind: "run",
          title: "运行失败",
          detail: event.error,
          status: "failed",
        });
        break;
      case "run.cancelled":
        rows.push({
          key: `cancelled-${event.runId}`,
          kind: "run",
          title: "运行已取消",
          detail: event.reason ?? undefined,
        });
        break;
      default:
        break;
    }
  }
  return rows;
});

/* ------------------------------ messages -------------------------- */

function preview(text: string, max = 160): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

/* ------------------------------- export --------------------------- */

const copiedKey = ref("");
const selectedLogId = ref<number | null>(null);
const selectedLog = computed(() => {
  const logs = trace.value?.httpLogs ?? [];
  if (selectedLogId.value !== null) {
    return logs.find((log) => log.id === selectedLogId.value) ?? null;
  }
  return logs.at(-1) ?? null;
});

watch(
  () => trace.value?.runId,
  () => {
    selectedLogId.value = null;
  },
);

function pretty(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** 可直接回放的请求体（model + messages + tools），不含 source / url 这些界面字段。 */
const requestBody = computed(() => {
  const request = trace.value?.llmRequest;
  if (!request) return null;
  return { model: request.model, messages: request.messages, tools: request.tools };
});

const requestBodyText = computed(() => (requestBody.value ? pretty(requestBody.value) : ""));

const curlCommand = computed(() => {
  const request = trace.value?.llmRequest;
  if (!request?.url) return "";
  return [
    `curl ${request.url} \\`,
    `  -H "Authorization: Bearer $LLM_API_KEY" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  --data-binary @llm-request.json`,
  ].join("\n");
});

function download(filename: string, text: string, type = "application/json"): void {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function slug(text: string): string {
  return text.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase().slice(0, 40) || "trace";
}

function exportTrace(): void {
  if (!trace.value) return;
  const conversation = currentConversation.value;
  download(
    `web-agent-trace-${slug(conversation?.title ?? "conversation")}-${(trace.value.runId ?? "thread").slice(0, 8)}.json`,
    pretty(trace.value),
  );
}

function exportRequest(): void {
  if (!requestBody.value) return;
  download("llm-request.json", pretty(requestBody.value));
}

async function copy(text: string, key: string): Promise<void> {
  const ok = await copyText(text);
  if (!ok) return;
  copiedKey.value = key;
  setTimeout(() => {
    if (copiedKey.value === key) copiedKey.value = "";
  }, 1500);
}

function formatDuration(ms?: number | null): string {
  if (ms === undefined || ms === null) return "";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`;
}

function formatLogSize(log: HttpLogDto): string {
  const request = log.requestBody?.length ?? 0;
  const response = log.responseBody?.length ?? 0;
  return `${(request / 1024).toFixed(1)}k / ${(response / 1024).toFixed(1)}k`;
}

const tabs = computed<Array<{ id: Tab; label: string; count?: number }>>(() => [
  { id: "steps" as Tab, label: "时间线", count: steps.value.length },
  { id: "messages" as Tab, label: "消息", count: trace.value?.messages.length },
  { id: "request" as Tab, label: "LLM 请求" },
  { id: "http" as Tab, label: "HTTP", count: trace.value?.httpLogs.length },
  { id: "subagents" as Tab, label: "子智能体", count: trace.value?.children.length },
]);
</script>

<template>
  <Transition name="drawer">
    <aside
      v-if="state.traceOpen"
      v-focus-trap
      class="trace-drawer"
      role="dialog"
      aria-modal="true"
      aria-label="执行轨迹"
      @keydown.esc="closeTrace"
    >
      <header class="drawer-head">
        <div class="drawer-title">
          <p class="eyebrow">EXECUTION TRACE</p>
          <h2>
            <template v-if="state.traceChildId">子智能体轨迹</template>
            <template v-else>执行轨迹</template>
            <span v-if="trace?.agentLabel" class="agent-tag">{{ trace.agentLabel }}</span>
          </h2>
        </div>
        <button class="icon-button" type="button" aria-label="关闭" @click="closeTrace">
          <X :size="16" />
        </button>
      </header>

      <div v-if="trace" class="drawer-toolbar">
        <label v-if="!state.traceChildId && trace.runs.length" class="run-picker">
          <span>运行</span>
          <select :value="trace.runId ?? ''" @change="openTrace(($event.target as HTMLSelectElement).value || null)">
            <option v-for="(item, index) in [...trace.runs].reverse()" :key="item.id" :value="item.id">
              #{{ trace.runs.length - index }} · {{ runStatusLabel(item.status) }} · {{ item.createdAt.slice(11, 19) }}
            </option>
          </select>
          <ChevronDown :size="12" />
        </label>
        <div class="stat-row">
          <span class="stat">{{ runLabel }}</span>
          <span v-if="stepCount" class="stat">{{ stepCount }} 步</span>
          <span class="stat">{{ toolCount }} 次工具</span>
          <span class="stat">{{ trace.deltaEventCount }} 个流式片段</span>
          <span class="stat">{{ permissionLabel(trace.permissionMode) }}</span>
        </div>
      </div>

      <div v-if="trace" class="drawer-tabs" role="tablist">
        <button
          v-for="item in tabs"
          :key="item.id"
          class="tab"
          type="button"
          role="tab"
          :class="{ active: tab === item.id }"
          :aria-selected="tab === item.id"
          @click="tab = item.id"
        >
          {{ item.label }}<template v-if="item.count !== undefined"> · {{ item.count }}</template>
        </button>
      </div>

      <div class="drawer-body">
        <div v-if="state.traceLoading && !trace" class="loading"><LoaderCircle :size="18" class="spin" /> 读取轨迹…</div>

        <template v-else-if="trace">
          <!-- 步骤 -->
          <ol v-if="tab === 'steps'" class="step-list">
            <li
              v-for="(step, index) in steps"
              :key="step.key"
              class="step"
              :class="[`kind-${step.kind}`, step.status ? `status-${step.status}` : '']"
            >
              <div class="step-marker">
                <LoaderCircle v-if="step.status === 'running'" :size="12" class="spin" />
                <Check v-else-if="step.status === 'ok'" :size="12" />
                <X v-else-if="step.status === 'failed'" :size="12" />
                <span v-else class="step-index">{{ index + 1 }}</span>
              </div>
              <details class="step-card" :open="step.kind === 'tool' && step.status === 'failed'">
                <summary>
                  <span class="step-kind">{{ stepKindLabel(step.kind) }}</span>
                  <span class="step-title">{{ step.title }}</span>
                  <span v-if="step.durationMs !== undefined" class="step-meta">{{ formatDuration(step.durationMs) }}</span>
                  <ChevronDown :size="12" class="chevron" />
                </summary>
                <div v-if="step.detail" class="step-block">
                  <span class="label">详情</span>
                  <pre>{{ step.detail }}</pre>
                </div>
                <div v-if="step.arguments !== undefined" class="step-block">
                  <span class="label">参数</span>
                  <pre>{{ typeof step.arguments === 'string' ? step.arguments : pretty(step.arguments) }}</pre>
                </div>
                <div v-if="step.result" class="step-block">
                  <span class="label">结果</span>
                  <pre>{{ step.result }}</pre>
                </div>
              </details>
            </li>
            <li v-if="steps.length === 0" class="empty">这个运行还没有可显示的步骤。</li>
          </ol>

          <!-- 消息 -->
          <ol v-else-if="tab === 'messages'" class="msg-list">
            <li v-for="message in trace.messages" :key="message.id" class="msg" :class="`role-${message.role}`">
              <div class="msg-head">
                <span class="role">{{ roleLabel(message.role) }}</span>
                <span v-if="message.name" class="mono">{{ message.name }}</span>
                <span class="ordinal">#{{ message.ordinal }}</span>
                <span v-if="message.meta?.steps" class="ordinal">{{ message.meta.steps }} 步</span>
                <span v-if="message.usage?.totalTokens" class="ordinal">{{ message.usage.totalTokens.toLocaleString('en-US') }} tok</span>
              </div>
              <pre class="msg-content">{{ message.content || '（无文本）' }}</pre>
              <pre v-if="message.toolCalls?.length" class="msg-calls">{{
                message.toolCalls.map((call) => `${call.name}(${call.arguments})`).join("\n")
              }}</pre>
            </li>
          </ol>

          <!-- LLM 请求 -->
          <div v-else-if="tab === 'request'" class="request-pane">
            <div v-if="!trace.llmRequest" class="empty">这个会话还没有模型请求。</div>
            <template v-else>
              <div class="request-meta">
                <span class="badge" :class="trace.llmRequest.source">
                  {{ trace.llmRequest.source === "http-log" ? "真实请求体（HTTP 日志）" : "由消息重建（HTTP 日志未开启）" }}
                </span>
                <span class="mono">{{ trace.llmRequest.model }}</span>
                <span class="mono url">{{ trace.llmRequest.url ?? "" }}</span>
                <span>{{ trace.llmRequest.messages.length }} 条消息 · {{ trace.llmRequest.tools.length }} 个工具</span>
              </div>
              <div class="request-actions">
                <button class="pill" type="button" @click="exportRequest"><Download :size="13" /> 下载 llm-request.json</button>
                <button class="pill" type="button" @click="copy(requestBodyText, 'request')">
                  <Check v-if="copiedKey === 'request'" :size="13" /><FileJson v-else :size="13" /> 复制 JSON
                </button>
                <button class="pill" type="button" @click="copy(curlCommand, 'curl')">
                  <Check v-if="copiedKey === 'curl'" :size="13" /><Terminal v-else :size="13" /> 复制 curl
                </button>
                <button class="pill" type="button" @click="exportTrace"><Download :size="13" /> 导出完整轨迹</button>
              </div>
              <pre v-if="curlCommand" class="curl">{{ curlCommand }}</pre>
              <pre class="code">{{ requestBodyText }}</pre>
            </template>
          </div>

          <!-- HTTP -->
          <div v-else-if="tab === 'http'" class="http-pane">
            <div v-if="trace.httpLogs.length === 0" class="empty">
              这次运行没有留下 LLM 请求日志。请求日志是部署者决定是否开启的服务端调试功能；
              没开启时可以在「LLM 请求」页看到根据消息重建的请求体。
            </div>
            <template v-else>
              <div class="log-list">
                <button
                  v-for="log in trace.httpLogs"
                  :key="log.id"
                  class="log-row"
                  type="button"
                  :class="{ active: selectedLog?.id === log.id }"
                  @click="selectedLogId = log.id"
                >
                  <span class="log-status" :class="{ bad: (log.responseStatus ?? 500) >= 400 }">#{{ log.id }} · {{ log.responseStatus ?? (log.error ? 'ERR' : '—') }}</span>
                  <span class="mono">{{ formatLogSize(log) }}</span>
                  <span>{{ formatDuration(log.durationMs) }}</span>
                  <span>{{ log.createdAt.slice(11, 23) }}</span>
                </button>
              </div>
              <div v-if="selectedLog" class="log-detail">
                <div class="log-meta">
                  <span class="mono method">{{ selectedLog.method }}</span>
                  <span class="mono url">{{ selectedLog.url }}</span>
                  <span v-if="selectedLog.error" class="error-text">{{ selectedLog.error }}</span>
                  <span v-if="selectedLog.truncated" class="warn-text">正文已截断</span>
                </div>
                <h4>请求体</h4>
                <pre class="code">{{ selectedLog.requestBody ?? "（空）" }}</pre>
                <h4>响应体</h4>
                <pre class="code">{{ selectedLog.responseBody ?? "（空）" }}</pre>
              </div>
            </template>
          </div>

          <!-- 子智能体 -->
          <ul v-else class="child-list">
            <li v-if="trace.children.length === 0" class="empty">这次运行没有启动子智能体。</li>
            <li v-for="child in trace.children" :key="child.threadId" class="child">
              <div class="child-main">
                <span class="child-label">{{ child.label ?? "子智能体" }}</span>
                <span class="badge status">{{ child.status ? runStatusLabel(child.status) : "未开始" }}</span>
                <span class="mono child-id">{{ child.threadId.slice(0, 8) }}</span>
              </div>
              <button class="pill" type="button" @click="openSubagentTrace(child.threadId)">
                <ExternalLink :size="13" /> 查看轨迹
              </button>
            </li>
          </ul>
        </template>
      </div>
    </aside>
  </Transition>
</template>

<style scoped>
.trace-drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 80;
  display: flex;
  flex-direction: column;
  width: min(760px, 100vw);
  border-left: 1px solid var(--line-strong);
  background: var(--paper);
  box-shadow: -24px 0 60px rgba(23, 26, 21, 0.14);
}

.drawer-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 18px 20px 10px;
}

.eyebrow {
  margin: 0 0 2px;
  color: var(--faint);
  font-size: 10px;
  letter-spacing: 0.14em;
}

.drawer-title h2 {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  font-size: 18px;
}

.agent-tag {
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-size: 11px;
  font-weight: 500;
}

.icon-button {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: 8px;
  color: var(--muted);
}

.icon-button:hover {
  background: rgba(27, 29, 27, 0.055);
  color: var(--ink);
}

.drawer-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 14px;
  padding: 0 20px 10px;
}

.run-picker {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px 3px 10px;
  border: 1px solid var(--line);
  border-radius: 999px;
  color: var(--muted);
  font-size: 11.5px;
}

.run-picker select {
  max-width: 220px;
  border: 0;
  outline: 0;
  appearance: none;
  background: transparent;
  color: var(--ink-soft);
  font: inherit;
  font-weight: 500;
  cursor: pointer;
}

.stat-row {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  color: var(--muted);
  font-size: 11.5px;
}

.stat + .stat::before {
  content: "·";
  margin-right: 10px;
  color: var(--faint);
}

.drawer-tabs {
  display: flex;
  gap: 2px;
  padding: 0 14px;
  border-bottom: 1px solid var(--line);
  overflow-x: auto;
  scrollbar-width: none;
  -webkit-overflow-scrolling: touch;
}

.drawer-tabs::-webkit-scrollbar {
  display: none;
}

.tab {
  flex: 0 0 auto;
  padding: 8px 10px 9px;
  border-bottom: 2px solid transparent;
  color: var(--muted);
  font-size: 12.5px;
  font-weight: 500;
  white-space: nowrap;
}

.tab:hover {
  color: var(--ink);
}

.tab.active {
  border-bottom-color: var(--ink);
  color: var(--ink);
}

.drawer-body {
  flex: 1;
  min-height: 0;
  padding: 14px 20px 24px;
  overflow-y: auto;
}

.loading,
.empty {
  padding: 28px 0;
  color: var(--muted);
  font-size: 12.5px;
  text-align: center;
}

.loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
}

/* steps */
.step-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.step {
  display: flex;
  align-items: stretch;
  gap: 10px;
}

.step-marker {
  display: flex;
  flex-direction: column;
  align-items: center;
  width: 22px;
  flex: 0 0 22px;
  padding-top: 8px;
  color: var(--ok);
}

.step-marker::after {
  content: "";
  flex: 1;
  width: 1px;
  margin-top: 6px;
  background: var(--line);
}

.step:last-child .step-marker::after {
  display: none;
}

.step.status-failed .step-marker {
  color: var(--danger);
}

.step.status-running .step-marker {
  color: var(--accent);
}

.step-index {
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--code-bg);
  color: var(--muted);
  font-size: 10px;
  font-family: var(--font-mono);
}

.step-card {
  flex: 1;
  min-width: 0;
  margin-bottom: 8px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
}

.step-card summary {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  cursor: pointer;
  list-style: none;
}

.step-card summary::-webkit-details-marker {
  display: none;
}

.step-kind {
  flex: 0 0 auto;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--code-bg);
  color: var(--muted);
  font-family: var(--font-mono);
  font-size: 9.5px;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}

.kind-subagent .step-kind {
  background: var(--accent-soft);
  color: var(--accent-ink);
}

.kind-plan .step-kind {
  background: #e6f1ea;
  color: var(--ok);
}

.kind-approval .step-kind {
  background: #fcf1e2;
  color: var(--warn);
}

.step-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--ink-soft);
  font-size: 12.5px;
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.kind-tool .step-title {
  font-family: var(--font-mono);
}

.step-meta {
  flex: 0 0 auto;
  color: var(--faint);
  font-size: 10.5px;
}

.chevron {
  flex: 0 0 auto;
  color: var(--faint);
  transition: transform 0.16s var(--ease);
}

.step-card[open] .chevron {
  transform: rotate(180deg);
}

.step-block {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 6px 11px;
  border-top: 1px solid var(--line);
}

.step-block .label {
  flex: 0 0 28px;
  padding-top: 1px;
  color: var(--faint);
  font-size: 10.5px;
}

pre {
  margin: 0;
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.step-block pre {
  flex: 1;
  min-width: 0;
  max-height: 320px;
  overflow: auto;
  color: var(--ink-soft);
}

/* messages */
.msg-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.msg {
  margin-bottom: 8px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
}

.msg.role-user {
  border-color: rgba(49, 94, 231, 0.18);
}

.msg.role-tool {
  background: #fafaf7;
}

.msg-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--line);
  color: var(--muted);
  font-size: 10.5px;
}

.role {
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--code-bg);
  font-family: var(--font-mono);
  font-size: 10px;
  text-transform: uppercase;
}

.msg.role-user .role {
  background: var(--accent-soft);
  color: var(--accent-ink);
}

.ordinal {
  margin-left: auto;
  color: var(--faint);
}

.mono {
  font-family: var(--font-mono);
  font-size: 11px;
}

.msg-content {
  display: block;
  max-height: 260px;
  padding: 9px 11px;
  overflow: auto;
  color: var(--ink-soft);
}

.msg-calls {
  display: block;
  max-height: 180px;
  padding: 0 11px 10px;
  overflow: auto;
  color: var(--accent-ink);
}

/* request */
.request-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  margin-bottom: 10px;
  color: var(--muted);
  font-size: 11.5px;
}

.badge {
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--code-bg);
  color: var(--muted);
  font-size: 11px;
}

.badge.http-log {
  background: #e6f1ea;
  color: var(--ok);
}

.badge.reconstructed {
  background: #fcf1e2;
  color: var(--warn);
}

.badge.status {
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-family: var(--font-mono);
  font-size: 10.5px;
}

.url {
  max-width: 100%;
  overflow-wrap: anywhere;
}

.request-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 10px;
}

.pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border: 1px solid var(--line-strong);
  border-radius: 999px;
  background: var(--surface);
  color: var(--ink-soft);
  font-size: 11.5px;
  font-weight: 500;
}

.pill:hover {
  border-color: #b8c4ea;
  color: var(--accent-ink);
}

.curl {
  margin-bottom: 10px;
  padding: 10px 12px;
  border-radius: 10px;
  background: #1f2420;
  color: #e6e9e2;
}

.code {
  display: block;
  max-height: 560px;
  padding: 10px 12px;
  overflow: auto;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--code-bg);
  color: var(--ink-soft);
}

/* http */
.log-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 12px;
}

.log-row {
  display: grid;
  grid-template-columns: 110px 110px 70px 1fr;
  gap: 8px;
  padding: 6px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  color: var(--muted);
  font-size: 11.5px;
  text-align: left;
}

.log-row:hover,
.log-row.active {
  border-color: #b8c4ea;
  background: #f6f8ff;
}

.log-status.bad {
  color: var(--danger);
}

.log-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  margin-bottom: 8px;
  color: var(--muted);
  font-size: 11.5px;
}

.method {
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--code-bg);
  font-weight: 600;
}

.error-text {
  color: var(--danger);
}

.warn-text {
  color: var(--warn);
}

.log-detail h4 {
  margin: 10px 0 5px;
  color: var(--faint);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}

/* children */
.child-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.child {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 8px;
  padding: 9px 11px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
}

.child-main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.child-label {
  color: var(--ink);
  font-size: 13px;
  font-weight: 500;
}

.child-id {
  color: var(--faint);
}

.spin {
  animation: spin 0.9s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.drawer-enter-active,
.drawer-leave-active {
  transition: transform 0.24s var(--ease);
}

.drawer-enter-from,
.drawer-leave-to {
  transform: translateX(24px);
  opacity: 0.6;
}

@media (max-width: 720px) {
  .trace-drawer {
    width: 100vw;
    border-left: 0;
  }

  .drawer-head {
    padding: calc(14px + var(--safe-top, 0px)) 14px 8px;
  }

  .drawer-tabs {
    padding: 0 8px;
  }

  .drawer-body {
    padding: 12px 14px calc(20px + var(--safe-bottom, 0px));
  }

  .log-row {
    grid-template-columns: 1fr 1fr;
  }

  /* 触屏：关闭按钮 40×40、tab 加高到 44，方便点按。 */
  .icon-button {
    width: 40px;
    height: 40px;
  }

  .tab {
    min-height: 44px;
    display: inline-flex;
    align-items: center;
  }
}
</style>
