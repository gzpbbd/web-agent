/*
 * web-agent service worker（手写，无依赖）。
 *
 * 目标：让“安装到主屏幕”的 App 壳在弱网 / 离线时也能打开（App shell 缓存），
 * 同时永远不缓存 /api（会话、SSE、审批/提问轮询必须是实时的）。
 *
 * 策略：
 *   - 导航请求：网络优先，失败回退到缓存的 index.html（离线也能看到界面）；
 *   - 同源静态资源（/assets/*、图标、manifest、favicon）：stale-while-revalidate；
 *   - 其它（/api、跨域、非 GET、带 Range 的请求）：直接走网络，不拦截。
 */

const VERSION = "v1";
const SHELL_CACHE = `web-agent-shell-${VERSION}`;
const ASSET_CACHE = `web-agent-assets-${VERSION}`;

const SHELL_URLS = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/favicon.svg",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-512.png",
  "/icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_URLS))
      .catch(() => undefined),
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("web-agent-") && key !== SHELL_CACHE && key !== ASSET_CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
});

/** 同源 GET 且不是接口、SSE、文件下载时才走缓存。 */
function isCacheable(request, url) {
  if (request.method !== "GET") return false;
  if (url.origin !== self.location.origin) return false;
  if (url.pathname.startsWith("/api/")) return false;
  if (request.headers.has("range")) return false;
  if (request.headers.get("accept")?.includes("text/event-stream")) return false;
  return true;
}

async function networkFirstNavigation(request) {
  try {
    const response = await fetch(request);
    if (response && response.ok) {
      const cache = await caches.open(SHELL_CACHE);
      cache.put("/index.html", response.clone());
    }
    return response;
  } catch (error) {
    const cache = await caches.open(SHELL_CACHE);
    const cached = (await cache.match("/index.html")) || (await cache.match("/"));
    if (cached) return cached;
    throw error;
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(ASSET_CACHE);
  const cached = await cache.match(request);
  const network = fetch(request)
    .then((response) => {
      if (response && response.ok && response.type === "basic") cache.put(request, response.clone());
      return response;
    })
    .catch(() => undefined);
  return cached || (await network) || Response.error();
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (!isCacheable(request, url)) return;

  if (request.mode === "navigate") {
    event.respondWith(networkFirstNavigation(request));
    return;
  }

  // Vite 产物是带 hash 的 /assets/*，可长期缓存；其余静态资源用同一策略即可。
  event.respondWith(staleWhileRevalidate(request));
});
