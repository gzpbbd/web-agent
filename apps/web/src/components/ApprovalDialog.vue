<script setup lang="ts">
import { computed, ref } from "vue";
import { MessageCircleQuestion, SkipForward } from "lucide-vue-next";
import { decideApproval, state } from "../stores/chat";

const approval = computed(() => state.pendingApprovals[0] ?? null);
const reason = ref("");
const busy = ref(false);

/** ask_user arrives as a risk=question approval: reason carries the answer. */
const question = computed(() => {
  const item = approval.value;
  if (!item || item.toolName !== "ask_user") return null;
  const args = item.args as { question?: unknown; options?: unknown };
  const options = Array.isArray(args.options)
    ? args.options.filter((entry): entry is string => typeof entry === "string")
    : [];
  return {
    text: typeof args.question === "string" ? args.question : "",
    options,
  };
});

async function decide(approved: boolean): Promise<void> {
  if (!approval.value || busy.value) return;
  busy.value = true;
  try {
    await decideApproval(approval.value.id, approved, reason.value.trim() || undefined);
    reason.value = "";
  } finally {
    busy.value = false;
  }
}

function choose(option: string): void {
  reason.value = option;
}
</script>

<template>
  <div
    v-if="approval && question"
    class="approval-backdrop"
    @click.self="decide(false)"
  >
    <div class="approval-modal question" role="dialog" aria-modal="true" aria-label="Agent 提问">
      <div class="approval-head">
        <div>
          <p class="approval-eyebrow">AGENT QUESTION</p>
          <h2>Agent 需要你的决定</h2>
        </div>
        <span class="approval-risk risk-question">
          <MessageCircleQuestion :size="12" />
          提问
        </span>
      </div>
      <p class="question-text">{{ question.text }}</p>
      <div v-if="question.options.length" class="question-options">
        <button
          v-for="option in question.options"
          :key="option"
          class="question-option"
          type="button"
          :class="{ selected: reason === option }"
          @click="choose(option)"
        >
          {{ option }}
        </button>
      </div>
      <label class="approval-field">
        <span>你的回答{{ question.options.length ? "（可以选上面的选项，也可以自由输入）" : "" }}</span>
        <textarea
          v-model="reason"
          rows="3"
          placeholder="写下你的回答或补充说明…"
          @keydown.enter.exact.prevent="decide(true)"
        />
      </label>
      <div class="approval-actions">
        <button class="approval-btn secondary" type="button" :disabled="busy" @click="decide(false)">
          <SkipForward :size="13" />
          跳过，让它自己决定
        </button>
        <button
          class="approval-btn primary"
          type="button"
          :disabled="busy || !reason.trim()"
          @click="decide(true)"
        >
          回答
        </button>
      </div>
    </div>
  </div>

  <div v-else-if="approval" class="approval-backdrop" @click.self="decide(false)">
    <div class="approval-modal" role="dialog" aria-modal="true" aria-label="工具审批">
      <div class="approval-head">
        <div>
          <p class="approval-eyebrow">TOOL APPROVAL</p>
          <h2>需要你的确认</h2>
        </div>
        <span class="approval-risk" :class="`risk-${approval.risk}`">{{ approval.risk }}</span>
      </div>
      <p class="approval-copy">
        Agent 想执行 <code>{{ approval.toolName }}</code>。允许后会继续执行；拒绝不会中断会话，
        工具会收到“用户拒绝”的结果。
      </p>
      <pre class="approval-args">{{ JSON.stringify(approval.args, null, 2) }}</pre>
      <label class="approval-field">
        <span>备注（可选）</span>
        <input v-model="reason" placeholder="例如：只允许这一条命令" />
      </label>
      <div class="approval-actions">
        <button class="approval-btn secondary" type="button" :disabled="busy" @click="decide(false)">
          拒绝
        </button>
        <button class="approval-btn primary" type="button" :disabled="busy" @click="decide(true)">
          允许
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.approval-backdrop {
  position: fixed;
  inset: 0;
  z-index: 90;
  display: grid;
  place-items: center;
  padding: 20px;
  background: rgba(20, 24, 18, 0.28);
  backdrop-filter: blur(3px);
}

.approval-modal {
  width: min(520px, 100%);
  padding: 22px;
  border-radius: 18px;
  background: var(--paper);
  box-shadow: 0 24px 70px rgba(20, 24, 18, 0.22);
}

.approval-modal.question {
  width: min(560px, 100%);
}

.approval-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.approval-eyebrow {
  margin: 0 0 4px;
  color: var(--faint);
  font-size: 10px;
  letter-spacing: 0.14em;
}

.approval-head h2 {
  margin: 0;
  font-size: 20px;
}

.approval-risk {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 9px;
  border-radius: 999px;
  background: rgba(27, 29, 27, 0.06);
  color: var(--muted);
  font-size: 11px;
  text-transform: uppercase;
}

.approval-risk.risk-shell,
.approval-risk.risk-network {
  background: #fcf1e2;
  color: var(--warn);
}

.approval-risk.risk-question {
  background: var(--accent-soft);
  color: var(--accent-ink);
  text-transform: none;
}

.question-text {
  margin: 14px 0 10px;
  color: var(--ink);
  font-size: 15px;
  line-height: 1.65;
  white-space: pre-wrap;
}

.question-options {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 12px;
}

.question-option {
  padding: 6px 11px;
  border: 1px solid var(--line-strong);
  border-radius: 999px;
  background: var(--surface);
  color: var(--ink-soft);
  font-size: 12.5px;
  cursor: pointer;
  transition:
    border-color 0.14s var(--ease),
    background 0.14s var(--ease);
}

.question-option:hover {
  border-color: #b8c4ea;
}

.question-option.selected {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-ink);
}

.approval-copy {
  margin: 14px 0 10px;
  color: var(--muted);
  font-size: 13px;
  line-height: 1.7;
}

.approval-copy code {
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(27, 29, 27, 0.06);
  color: var(--ink);
  font-family: var(--font-mono);
  font-size: 12px;
}

.approval-args {
  max-height: 220px;
  margin: 0 0 14px;
  padding: 12px;
  overflow: auto;
  border-radius: 10px;
  background: rgba(27, 29, 27, 0.045);
  color: var(--ink-soft);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}

.approval-field {
  display: block;
  margin-bottom: 16px;
}

.approval-field span {
  display: block;
  margin-bottom: 5px;
  color: var(--faint);
  font-size: 11px;
}

.approval-field input,
.approval-field textarea {
  width: 100%;
  padding: 9px 11px;
  border: 1px solid var(--line);
  border-radius: 9px;
  outline: 0;
  background: var(--surface);
  color: var(--ink);
  font: inherit;
  font-size: 13px;
  line-height: 1.55;
  resize: vertical;
}

.approval-field input:focus,
.approval-field textarea:focus {
  border-color: var(--accent);
}

.approval-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.approval-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 9px 18px;
  border: 0;
  border-radius: 9px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}

.approval-btn.secondary {
  background: rgba(27, 29, 27, 0.06);
  color: var(--ink-soft);
}

.approval-btn.primary {
  background: var(--ink);
  color: var(--surface);
}

.approval-btn:disabled {
  opacity: 0.55;
  cursor: default;
}
</style>