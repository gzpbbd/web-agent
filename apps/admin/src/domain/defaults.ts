export const DEFAULT_AGENT = {
  name: "通用助手",
  description: "默认通用助手，负责日常对话与问答。",
  systemPrompt:
    "你是 web-agent 的通用助手。请用清晰、准确、友好的中文回答；当用户使用其他语言时，跟随用户的语言。需要时可以使用提供的工具，不要编造你没有得到的信息。",
} as const;

export const NEW_CONVERSATION_TITLE = "新会话";

export function deriveConversationTitle(content: string): string {
  const compact = content.replace(/\s+/g, " ").trim();
  if (!compact) return NEW_CONVERSATION_TITLE;
  const characters = Array.from(compact);
  return characters.length > 28
    ? `${characters.slice(0, 28).join("")}…`
    : compact;
}
