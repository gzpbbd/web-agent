/**
 * Conversation URL helpers.
 *
 * The chat store is the source of truth; the address bar is a shareable
 * projection of `state.currentId`. `/` is the empty "new chat" home, while
 * `/c/<conversationId>` opens one conversation directly (bookmark, share,
 * browser back/forward).
 */
const CONVERSATION_PATH = /^\/c\/([^/]+)\/?$/;

export type UrlSyncMode = "push" | "replace" | "none";

/** Returns the conversation id encoded in a pathname, or null for the home. */
export function parseConversationPath(pathname: string): string | null {
  const match = CONVERSATION_PATH.exec(pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
}

/** Inverse of parseConversationPath. */
export function buildConversationPath(conversationId: string | null): string {
  return conversationId ? `/c/${encodeURIComponent(conversationId)}` : "/";
}

export function currentConversationIdFromUrl(): string | null {
  if (typeof window === "undefined") return null;
  return parseConversationPath(window.location.pathname);
}

/**
 * Pushes a history entry when the user navigates, or replaces it when the
 * store is being initialized from an existing URL.
 */
export function syncConversationUrl(
  conversationId: string | null,
  mode: UrlSyncMode = "push",
): void {
  if (mode === "none" || typeof window === "undefined") return;
  const next = buildConversationPath(conversationId);
  if (window.location.pathname === next) return;
  if (mode === "replace") window.history.replaceState({}, "", next);
  else window.history.pushState({}, "", next);
}

/** Subscribes to back/forward navigation. Returns an unsubscribe function. */
export function onConversationUrlChange(
  handler: (conversationId: string | null) => void,
): () => void {
  const listener = () => handler(currentConversationIdFromUrl());
  window.addEventListener("popstate", listener);
  return () => window.removeEventListener("popstate", listener);
}
