import { reactive } from "vue";

/**
 * PWA 小工具：manifest / Service Worker / 安装入口。
 * 纯判断函数单独导出，方便单测；浏览器副作用集中在 initPwa / registerServiceWorker。
 */
export interface PwaState {
  /** Chromium 派发了 beforeinstallprompt（可以弹安装确认框）。 */
  canInstall: boolean;
  /** 当前已经以独立 App（standalone / minimal-ui）形式运行。 */
  standalone: boolean;
  /** iOS / iPadOS Safari：没有 beforeinstallprompt，只能引导“分享 → 添加到主屏幕”。 */
  ios: boolean;
}

export const pwa = reactive<PwaState>({ canInstall: false, standalone: false, ios: false });

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let deferredPrompt: InstallPromptEvent | null = null;

export function isStandaloneMode(displayModeStandalone: boolean, navigatorStandalone: boolean): boolean {
  return displayModeStandalone || navigatorStandalone;
}

/** iPadOS 13+ 的 Safari 会把自己伪装成 Macintosh，用触摸点数区分。 */
export function isIosDevice(userAgent: string, maxTouchPoints: number): boolean {
  if (/iphone|ipad|ipod/i.test(userAgent)) return true;
  return maxTouchPoints > 1 && /macintosh/i.test(userAgent);
}

/** Service Worker 只在生产构建 + 安全上下文（https / localhost）+ 浏览器支持时注册。 */
export function canRegisterServiceWorker(env: {
  prod: boolean;
  hasServiceWorker: boolean;
  secureContext: boolean;
}): boolean {
  return env.prod && env.hasServiceWorker && env.secureContext;
}

export function initPwa(): void {
  if (typeof window === "undefined") return;
  pwa.ios = isIosDevice(navigator.userAgent, navigator.maxTouchPoints ?? 0);

  const media = window.matchMedia?.("(display-mode: standalone)");
  pwa.standalone = isStandaloneMode(
    Boolean(media?.matches),
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone),
  );
  media?.addEventListener?.("change", (event) => {
    pwa.standalone = isStandaloneMode(event.matches, pwa.standalone);
  });

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredPrompt = event as InstallPromptEvent;
    pwa.canInstall = true;
  });
  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    pwa.canInstall = false;
    pwa.standalone = true;
  });
}

/** 触发浏览器安装确认框；没有 beforeinstallprompt 时返回 unavailable。 */
export async function promptInstall(): Promise<"accepted" | "dismissed" | "unavailable"> {
  if (!deferredPrompt) return "unavailable";
  await deferredPrompt.prompt();
  const choice = await deferredPrompt.userChoice;
  deferredPrompt = null;
  pwa.canInstall = false;
  return choice.outcome;
}

/** 注册 Service Worker；失败不影响页面使用。 */
export function registerServiceWorker(): void {
  if (typeof navigator === "undefined" || typeof window === "undefined") return;
  const ok = canRegisterServiceWorker({
    prod: import.meta.env.PROD,
    hasServiceWorker: "serviceWorker" in navigator,
    secureContext: window.isSecureContext,
  });
  if (!ok) return;
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      // Service Worker 只是增强：注册失败（隐私模式等）时页面照常工作。
    });
  });
}
