<script setup lang="ts">
import { ArrowUpRight, FilePlus2, FolderPlus, Search, Terminal } from "lucide-vue-next";
import BrandMark from "./BrandMark.vue";

defineProps<{
  disabled?: boolean;
  hasWorkspace: boolean;
  workspaceName?: string;
  modelName?: string;
}>();

const emit = defineEmits<{ suggest: [prompt: string]; "create-workspace": [] }>();

const suggestions = [
  {
    title: "看看这个工作区",
    hint: "让 agent 调用 shell / 文件工具",
    prompt: "请用工具查看当前工作区里有哪些文件，然后用一句话总结这个工作区。",
    icon: Terminal,
  },
  {
    title: "新建 hello.txt",
    hint: "调用 write_file + read_file",
    prompt:
      "请在当前工作区创建一个 hello.txt 文件，内容写 Hello from web-agent，然后读回文件确认内容。",
    icon: FilePlus2,
  },
  {
    title: "搜索一个关键词",
    hint: "调用 search_files",
    prompt: "请用 search_files 在当前工作区搜索 agent，并告诉我匹配到的文件和行号。",
    icon: Search,
  },
] as const;
</script>

<template>
  <section class="empty">
    <div class="empty-mark">
      <BrandMark :size="46" />
    </div>
    <p class="eyebrow">WEB-AGENT / 新会话</p>

    <template v-if="!hasWorkspace">
      <h2 class="empty-title">先建一个工作区。</h2>
      <p class="lede">
        工作区对应本机的一个目录。建好之后，Agent 的读写文件、搜索和 shell 命令都会在这个目录里执行。
      </p>
      <button class="create-workspace" type="button" @click="emit('create-workspace')">
        <FolderPlus :size="16" />
        新建工作区
      </button>
      <p class="empty-note">
        <template v-if="disabled">Harness 引擎暂时离线，启动后就可以开始对话。</template>
        <template v-else-if="modelName">当前模型：{{ modelName }}（可在下方输入框切换）</template>
      </p>
    </template>

    <template v-else>
      <h2 class="empty-title">从一句话开始。</h2>
      <p class="lede">
        当前工作区是「{{ workspaceName }}」。Agent 会按需调用 read_file、write_file、search_files、run_shell
        来完成任务；每一步工具调用都实时显示在对话里。
      </p>

      <div class="suggestions" aria-label="试试这些">
        <button
          v-for="item in suggestions"
          :key="item.prompt"
          type="button"
          class="suggestion"
          :disabled="disabled"
          @click="emit('suggest', item.prompt)"
        >
          <span class="suggestion-icon"><component :is="item.icon" :size="16" /></span>
          <span class="suggestion-copy">
            <span class="suggestion-title">{{ item.title }}</span>
            <span class="suggestion-hint">{{ item.hint }}</span>
          </span>
          <ArrowUpRight :size="14" class="suggestion-arrow" />
        </button>
      </div>

      <p class="empty-note">
        <template v-if="disabled">Harness 引擎暂时离线，启动后就可以开始对话。</template>
        <template v-else>
          当前模型：{{ modelName ?? "未选择" }} · 工作区：{{ workspaceName }}
        </template>
      </p>
    </template>
  </section>
</template>

<style scoped>
.empty {
  width: 100%;
  margin: 0;
  padding: clamp(34px, 8vh, 86px) 0 26px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
}

.empty-mark {
  width: 64px;
  height: 64px;
  display: grid;
  place-items: center;
  border-radius: 19px;
  background: #f0f0e9;
  border: 1px solid var(--line);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.75);
  margin-bottom: 25px;
}

.eyebrow {
  margin: 0 0 13px;
  color: var(--faint);
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-weight: 500;
  letter-spacing: 0.12em;
}

.empty-title {
  margin: 0;
  color: var(--ink);
  font-family: var(--font-display);
  font-size: clamp(32px, 4.2vw, 46px);
  font-weight: 640;
  letter-spacing: -0.04em;
  line-height: 1.13;
}

.lede {
  max-width: 690px;
  margin: 15px 0 0;
  color: var(--muted);
  font-size: 14px;
  line-height: 1.78;
}

.create-workspace {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-top: 28px;
  padding: 10px 16px;
  border-radius: 11px;
  background: var(--accent);
  color: #fff;
  font-size: 13px;
  font-weight: 600;
  box-shadow: 0 6px 18px rgba(49, 94, 231, 0.18);
  transition:
    background 0.15s var(--ease),
    transform 0.15s var(--ease);
}

.create-workspace:hover {
  background: var(--accent-strong);
  transform: translateY(-1px);
}

.suggestions {
  width: 100%;
  max-width: 820px;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  margin-top: 36px;
}

.suggestion {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  min-width: 0;
  padding: 13px 12px 13px 13px;
  border: 1px solid var(--line);
  border-radius: 13px;
  background: rgba(255, 255, 255, 0.65);
  text-align: left;
  transition:
    transform 0.16s var(--ease),
    border-color 0.16s var(--ease),
    box-shadow 0.16s var(--ease),
    background 0.16s var(--ease);
}

.suggestion:hover:not(:disabled) {
  transform: translateY(-2px);
  border-color: #cfd4e8;
  background: var(--surface);
  box-shadow: 0 8px 20px rgba(28, 35, 25, 0.055);
}

.suggestion:disabled {
  opacity: 0.5;
}

.suggestion-icon {
  flex: 0 0 26px;
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  border-radius: 8px;
  background: var(--accent-soft);
  color: var(--accent-ink);
}

.suggestion-copy {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1;
}

.suggestion-title {
  color: var(--ink);
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.45;
}

.suggestion-hint {
  color: var(--faint);
  font-size: 10.5px;
  line-height: 1.45;
}

.suggestion-arrow {
  flex: 0 0 auto;
  margin-top: 2px;
  color: var(--faint);
  transition:
    color 0.15s var(--ease),
    transform 0.15s var(--ease);
}

.suggestion:hover:not(:disabled) .suggestion-arrow {
  color: var(--accent);
  transform: translate(1px, -1px);
}

.empty-note {
  margin: 17px 0 0;
  color: var(--faint);
  font-size: 11px;
  line-height: 1.6;
}

@media (max-width: 760px) {
  .empty {
    padding-top: 30px;
    align-items: stretch;
  }

  .empty-title {
    font-size: 32px;
  }

  .suggestions {
    grid-template-columns: 1fr;
    margin-top: 24px;
  }

  .create-workspace {
    align-self: flex-start;
  }
}
</style>
