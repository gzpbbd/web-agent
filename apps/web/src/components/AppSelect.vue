<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Check, ChevronDown } from "lucide-vue-next";

export interface SelectOption {
  value: string;
  label: string;
  /** 可选的第二行说明（例如权限模式这样需要解释的选项）。 */
  description?: string;
  disabled?: boolean;
}

const props = defineProps<{
  /** aria-label of the trigger (also used as the listbox label). */
  label: string;
  title?: string;
  modelValue: string;
  options: SelectOption[];
  disabled?: boolean;
  placeholder?: string;
  /** Right-align the menu (for controls on the right edge). */
  align?: "left" | "right";
  /** Colour the value + icon for risk-coded selects (permission mode). */
  tone?: "warn" | "accent" | null;
}>();

const emit = defineEmits<{
  (event: "update:modelValue", value: string): void;
}>();

const open = ref(false);
const root = ref<HTMLElement | null>(null);
const menu = ref<HTMLElement | null>(null);
const trigger = ref<HTMLButtonElement | null>(null);
/** 菜单越出视口时的水平修正量（px）。 */
const menuShift = ref(0);

const current = computed(() => props.options.find((option) => option.value === props.modelValue));

function close(restoreFocus = false): void {
  if (!open.value) return;
  open.value = false;
  menuShift.value = 0;
  if (restoreFocus) trigger.value?.focus();
}

/**
 * 打开后量一下菜单：窄屏上靠右对齐的菜单可能跑到屏幕左边（或反过来），
 * 用独立的 `translate` 属性把它推回视口内（不用 transform，避免覆盖弹出动画）。
 * 注意不能用 margin：右对齐（right: 0）的菜单加 margin-left 会往左跑，方向相反。
 */
function positionMenu(): void {
  menuShift.value = 0;
  const element = menu.value;
  if (!element) return;
  const rect = element.getBoundingClientRect();
  const viewport = document.documentElement.clientWidth;
  const margin = 8;
  let shift = 0;
  if (rect.left < margin) shift = margin - rect.left;
  else if (rect.right > viewport - margin) shift = viewport - margin - rect.right;
  if (shift !== 0) menuShift.value = shift;
}

function toggle(): void {
  if (props.disabled) return;
  open.value = !open.value;
  if (open.value) {
    void nextTick(() => {
      const selected = menu.value?.querySelector<HTMLButtonElement>(".app-select-option.selected");
      const first = menu.value?.querySelector<HTMLButtonElement>(".app-select-option:not(:disabled)");
      (selected ?? first)?.focus();
      positionMenu();
    });
  }
}

function choose(option: SelectOption): void {
  if (option.disabled) return;
  const changed = option.value !== props.modelValue;
  open.value = false;
  trigger.value?.focus();
  if (changed) emit("update:modelValue", option.value);
}

function moveFocus(step: number): void {
  if (!open.value) return;
  const items = [...(menu.value?.querySelectorAll<HTMLButtonElement>(".app-select-option:not(:disabled)") ?? [])];
  if (items.length === 0) return;
  const index = items.indexOf(document.activeElement as HTMLButtonElement);
  const next = (index + step + items.length) % items.length;
  items[next]?.focus();
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    close(true);
  } else if (event.key === "ArrowDown") {
    event.preventDefault();
    if (!open.value) toggle();
    else moveFocus(1);
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    if (!open.value) toggle();
    else moveFocus(-1);
  }
}

function onDocumentClick(event: MouseEvent): void {
  if (!open.value) return;
  if (root.value?.contains(event.target as Node)) return;
  close();
}

onMounted(() => document.addEventListener("click", onDocumentClick));
onBeforeUnmount(() => document.removeEventListener("click", onDocumentClick));

watch(
  () => props.disabled,
  (disabled) => {
    if (disabled) close();
  },
);
</script>

<template>
  <div
    ref="root"
    class="app-select"
    :class="[tone ? `tone-${tone}` : '', { open, disabled, 'align-right': align === 'right' }]"
    @keydown="onKeydown"
  >
    <button
      ref="trigger"
      class="app-select-trigger"
      type="button"
      :aria-label="label"
      :aria-expanded="open"
      aria-haspopup="listbox"
      :title="title"
      :disabled="disabled"
      :data-value="modelValue"
      @click="toggle"
    >
      <slot name="lead" />
      <span class="app-select-value">{{ current?.label ?? placeholder ?? "" }}</span>
      <ChevronDown :size="12" class="app-select-chevron" />
    </button>
    <Transition name="pop">
      <ul
        v-if="open"
        ref="menu"
        class="app-select-menu"
        role="listbox"
        :aria-label="label"
        :style="menuShift ? { translate: `${menuShift}px 0` } : undefined"
      >
        <li v-for="option in options" :key="option.value">
          <button
            class="app-select-option"
            type="button"
            role="option"
            :class="{ selected: option.value === modelValue }"
            :aria-selected="option.value === modelValue"
            :disabled="option.disabled"
            @click="choose(option)"
          >
            <span class="app-select-option-body">
              <span class="app-select-option-label">{{ option.label }}</span>
              <span v-if="option.description" class="app-select-option-desc">{{ option.description }}</span>
            </span>
            <Check v-if="option.value === modelValue" :size="13" class="app-select-check" />
          </button>
        </li>
      </ul>
    </Transition>
  </div>
</template>

<style scoped>
.app-select {
  position: relative;
  display: inline-flex;
  min-width: 0;
}

.app-select-trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  max-width: 230px;
  padding: 0 6px 0 8px;
  border-radius: 8px;
  color: var(--muted);
  font-size: 12.5px;
  transition:
    background 0.14s var(--ease),
    color 0.14s var(--ease);
}

.app-select-trigger:hover:not(:disabled),
.app-select.open .app-select-trigger {
  background: rgba(20, 22, 24, 0.055);
}

.app-select-trigger:disabled {
  opacity: 0.5;
  cursor: default;
}

.app-select-value {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--ink);
  font-weight: 500;
}

.app-select-chevron {
  flex: 0 0 auto;
  color: var(--faint);
  transition: transform 0.16s var(--ease);
}

.app-select.open .app-select-chevron {
  transform: rotate(180deg);
}

.app-select.tone-warn .app-select-trigger,
.app-select.tone-warn .app-select-value {
  color: var(--warn);
}

.app-select.tone-accent .app-select-trigger,
.app-select.tone-accent .app-select-value {
  color: var(--accent-ink);
}

.app-select-menu {
  position: absolute;
  bottom: calc(100% + 6px);
  left: 0;
  z-index: 50;
  min-width: 208px;
  max-width: min(380px, 82vw);
  max-height: 320px;
  padding: 4px;
  overflow-y: auto;
  border: 1px solid var(--line-strong);
  border-radius: 12px;
  background: var(--surface);
  box-shadow: var(--shadow-pop);
  list-style: none;
}

.app-select.align-right .app-select-menu {
  right: 0;
  left: auto;
}

.app-select-option {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 8px 7px 10px;
  border-radius: 7px;
  color: var(--ink-soft);
  font-size: 13px;
  text-align: left;
  transition: background 0.12s var(--ease);
}

.app-select-option:hover:not(:disabled),
.app-select-option:focus-visible {
  background: rgba(20, 22, 24, 0.05);
  color: var(--ink);
  outline: none;
}

.app-select-option.selected {
  color: var(--ink);
  font-weight: 600;
}

.app-select-option:disabled {
  opacity: 0.45;
  cursor: default;
}

.app-select-option-body {
  display: flex;
  flex: 1;
  min-width: 0;
  flex-direction: column;
  gap: 1px;
}

.app-select-option-desc {
  color: var(--muted);
  font-size: 11.5px;
  font-weight: 400;
  line-height: 1.45;
  white-space: normal;
}

.app-select-option-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-select-check {
  flex: 0 0 auto;
  color: var(--accent);
}

.pop-enter-active,
.pop-leave-active {
  transition:
    opacity 0.12s var(--ease),
    transform 0.12s var(--ease);
}

.pop-enter-from,
.pop-leave-to {
  opacity: 0;
  transform: translateY(4px);
}

@media (max-width: 700px) {
  .app-select-trigger {
    height: 34px;
    font-size: 13.5px;
  }

  .app-select-menu {
    max-height: min(52vh, 320px);
  }

  .app-select-option {
    padding: 10px 8px 10px 10px;
    font-size: 14px;
  }
}
</style>
