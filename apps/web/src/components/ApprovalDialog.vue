<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { decideApproval, state } from "../stores/chat";

/** 只处理工具权限审批；ask_user 的提问由输入区的 QuestionComposer 负责。 */
const approval = computed(() => state.pendingApprovals[0] ?? null);
const reason = ref("");
const busy = ref(false);
const denyButton = ref<HTMLButtonElement | null>(null);

/** 风险枚举本地化（read / plan / write / shell / network）。 */
const RISK_LABEL: Record<string, string> = {
  read: "只读",
  plan: "计划",
  write: "写入",
  shell: "命令",
  network: "网络",
};
const riskLabel = computed(() => {
  const risk = approval.value?.risk ?? "";
  return RISK_LABEL[risk] ?? risk;
});

/** Esc = 拒绝这次工具调用（明确按键，不会像点遮罩那样误触）。 */
function onEscape(): void {
  if (busy.value) return;
  void decide(false);
}

// 弹窗出现时把初始焦点放在「拒绝」上（破坏性最小的选项），而不是备注输入框。
watch(
  approval,
  (value) => {
    if (value) void nextTick(() => denyButton.value?.focus({ preventScroll: true }));
  },
  { immediate: true },
);

async function decide(approved: boolean): Promise<void> {
  if (!approval.value || busy.value) return;
  busy.value = true;
  try {
    await decideApproval(approval.value.id, approved, reason.value.trim() || undefined);
    reason.value = "";
    // 决定后弹窗立刻卸载：把焦点还给输入框（用鼠标点「发送」触发的审批，
    // 关闭时焦点原本会掉到 body 上）。
    void nextTick(() => {
      document
        .querySelector<HTMLTextAreaElement>(".composer textarea")
        ?.focus({ preventScroll: true });
    });
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div v-if="approval" class="approval-backdrop">
    <div
      v-focus-trap
      class="approval-modal"
      role="dialog"
      aria-modal="true"
      aria-label="工具审批"
      @keydown.esc.prevent="onEscape"
    >
      <div class="approval-head">
        <div>
          <p class="approval-eyebrow">TOOL APPROVAL</p>
          <h2>需要你的确认</h2>
        </div>
        <span class="approval-risk" :class="`risk-${approval.risk}`">{{ riskLabel }}</span>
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
        <span class="approval-hint">按 Esc 取消这次调用</span>
        <button
          ref="denyButton"
          class="approval-btn secondary"
          type="button"
          :disabled="busy"
          @click="decide(false)"
        >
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
  max-height: 100%;
  overflow-y: auto;
  padding: 22px;
  border-radius: 18px;
  background: var(--paper);
  box-shadow: 0 24px 70px rgba(20, 24, 18, 0.22);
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
  align-items: center;
  gap: 8px;
}

.approval-hint {
  margin-right: auto;
  color: var(--faint);
  font-size: 11px;
}

/* 触屏设备没有 Esc 键，不显示键盘提示。 */
@media (hover: none) {
  .approval-hint {
    display: none;
  }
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

@media (max-width: 640px) {
  .approval-backdrop {
    padding: 12px;
    padding-bottom: calc(12px + var(--safe-bottom, 0px));
  }

  .approval-modal {
    padding: 18px;
    border-radius: 16px;
  }

  .approval-btn {
    padding: 10px 18px;
  }
}
</style>
