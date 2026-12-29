<script setup lang="ts">
import { Check, ChevronDown, LoaderCircle, X } from "lucide-vue-next";

export interface DisplayTool {
  callId: string;
  name: string;
  arguments: unknown;
  ok: boolean;
  resultPreview?: string;
  durationMs?: number;
  running?: boolean;
  /** 执行这次调用的设备名。 */
  deviceName?: string;
}

/** One assistant step in the transcript: its narration, then its tool cards. */
export interface AssistantStepView {
  text: string;
  tools: DisplayTool[];
  /** 这一步的思考原文（thinking 模型才有）。 */
  reasoning?: string;
}

defineProps<{ tools: DisplayTool[] }>();

function formatArguments(value: unknown): string {
  if (value === undefined) return "{}";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
</script>

<template>
  <div class="tools" aria-label="工具调用">
    <details
      v-for="tool in tools"
      :key="tool.callId"
      class="tool-card"
      :class="{ running: tool.running, failed: !tool.running && !tool.ok }"
    >
      <summary class="tool-summary" :title="tool.deviceName ? `在「${tool.deviceName}」上执行` : undefined">
        <span class="tool-state">
          <LoaderCircle v-if="tool.running" :size="13" class="spin" />
          <Check v-else-if="tool.ok" :size="13" :stroke-width="2.4" />
          <X v-else :size="13" :stroke-width="2.4" />
        </span>
        <span class="tool-name">{{ tool.name }}</span>
        <span class="tool-status">
          {{
            tool.running
              ? "执行中"
              : tool.ok
                ? "调用完成"
                : "调用失败"
          }}<template v-if="tool.durationMs !== undefined">
            · {{ tool.durationMs }} ms</template
          >
          <template v-if="tool.deviceName">
            <span class="tool-device"> · 在「{{ tool.deviceName }}」</span>
          </template>
        </span>
        <ChevronDown :size="13" class="tool-chevron" />
      </summary>
      <div class="tool-detail">
        <div class="tool-row">
          <span class="tool-label">参数</span>
          <pre>{{ formatArguments(tool.arguments) }}</pre>
        </div>
        <div v-if="tool.resultPreview" class="tool-row">
          <span class="tool-label">结果</span>
          <pre>{{ tool.resultPreview }}</pre>
        </div>
      </div>
    </details>
  </div>
</template>

<style scoped>
.tools {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 10px;
}

.tool-card {
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  overflow: hidden;
}

.tool-card.running {
  border-color: #cfdcfb;
  background: #f7f9ff;
}

.tool-summary {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 34px;
  padding: 0 10px;
  list-style: none;
  cursor: pointer;
  user-select: none;
}

.tool-summary::-webkit-details-marker {
  display: none;
}

.tool-state {
  width: 18px;
  height: 18px;
  flex: 0 0 18px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  color: var(--ok);
}

.tool-card.running .tool-state {
  color: var(--accent);
}

.tool-card.failed .tool-state {
  color: var(--danger);
}

.tool-name {
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 600;
  color: var(--ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tool-status {
  margin-left: auto;
  color: var(--muted);
  font-size: 11px;
  white-space: nowrap;
}

.tool-chevron {
  flex: 0 0 auto;
  color: var(--faint);
  transition: transform 0.16s var(--ease);
}

.tool-card[open] .tool-chevron {
  transform: rotate(180deg);
}

.tool-detail {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-top: 1px solid var(--line);
  background: var(--surface);
}

.tool-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.tool-label {
  flex: 0 0 28px;
  padding-top: 1px;
  color: var(--faint);
  font-size: 10.5px;
  letter-spacing: 0.03em;
}

.tool-detail pre {
  flex: 1;
  min-width: 0;
  margin: 0;
  color: var(--ink-soft);
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

@media (max-width: 620px) {
  /* 窄屏下优先保证工具名可读，设备名收进 title。 */
  .tool-device {
    display: none;
  }
}

.spin {
  animation: spin 0.9s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
