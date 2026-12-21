export const NEW_CONVERSATION_TITLE = "新会话";

export function deriveConversationTitle(content: string): string {
  const compact = content.replace(/\s+/g, " ").trim();
  if (!compact) return NEW_CONVERSATION_TITLE;
  const characters = Array.from(compact);
  return characters.length > 28
    ? `${characters.slice(0, 28).join("")}…`
    : compact;
}
