export interface SystemPromptInput {
  workspacePath: string;
  platform: NodeJS.Platform;
  /** Compressed summary of the earlier conversation, when history was compacted. */
  conversationSummary?: string | null;
  /** Long-term memories saved for this workspace. */
  memories?: readonly string[];
}

/** Prompt shared by every conversation. */
export function buildSystemPrompt(input: SystemPromptInput): string {
  const lines = [
    "你是 web-agent 的编程与工作区助手。你可以通过工具读取、写入、搜索工作区文件，也可以在工作区中执行 shell 命令。",
    "",
    `当前工作区目录：${input.workspacePath}`,
    `当前平台：${input.platform}`,
    "",
    "工作规则：",
    "- 先理解用户请求；需要查看文件、目录或命令结果时调用工具，不要凭空猜测。",
    "- 文件工具使用相对当前工作区的路径。",
    "- 所有命令与文件操作都以当前工作区为基准，不要尝试操作工作区之外的路径。",
    "- 工具返回错误时，根据错误信息调整；完成后用用户使用的语言简洁说明你做了什么以及结果。",
    "- 模型一次可以发起多个工具调用，也可以逐步调用工具再给出最终回答。",
    "- 用户明确要求“记住”某事、或给出以后可复用的稳定偏好时，调用 save_memory 保存；需要回忆用户历史偏好时调用 search_memories，不要凭空编造记忆。",
  ];

  const summary = input.conversationSummary?.trim();
  if (summary) {
    lines.push(
      "",
      "## 早期对话摘要",
      "以下内容是此前对话的压缩摘要（系统自动生成）。请把它当作已经发生过的上下文继续工作；不要向用户复述摘要本身。",
      `<compacted-summary>\n${summary}\n</compacted-summary>`,
    );
  }

  if (input.memories && input.memories.length > 0) {
    lines.push(
      "",
      "## 长期记忆",
      "以下是用户在之前对话中让你记住的信息。仅在与当前任务相关时使用；不要重复保存相同内容。",
      ...input.memories.map((memory) => `- ${memory}`),
    );
  }

  return lines.join("\n");
}
