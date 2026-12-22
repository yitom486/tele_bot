import {
  closeTelegramWebApp,
  ensureTelegramWebAppInit,
  exitTelegramFullscreen,
  getDeepLinkParams as getTelegramDeepLinkParams,
  getTelegramCacheUserKey,
  getTelegramInitData,
  haptic as telegramHaptic,
  isDevBypassEnabled,
  isInsideTelegramWebApp,
  isTelegramFullscreen,
  mountTelegramBackButton,
  requestTelegramFullscreen,
  subscribeTelegramFullscreen,
  supportsTelegramClose,
  supportsTelegramFullscreen,
  toggleTelegramFullscreen,
  triggerPlatformDownload as triggerTelegramOrBrowserDownload,
} from "./telegram";
import { telegramSession } from "./telegram-session";
import { initTheme } from "./theme";
import { applyAppViewportHeight, resolveAppViewportHeight } from "./viewport";

export type HostPlatformName = "telegram" | "wecom" | "web";

export function getHostPlatformName(): HostPlatformName {
  if (isInsideTelegramWebApp()) {
    return "telegram";
  }
  if (typeof navigator !== "undefined" && /wxwork/i.test(navigator.userAgent)) {
    return "wecom";
  }
  return "web";
}

let genericViewportHooked = false;

function syncGenericViewport(): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const tgViewport = (
    window as unknown as {
      Telegram?: { WebApp?: { viewportStableHeight?: number; viewportHeight?: number } };
    }
  ).Telegram?.WebApp;
  if (typeof (tgViewport?.viewportStableHeight ?? tgViewport?.viewportHeight) === "number") {
    return;
  }
  const resolved = resolveAppViewportHeight({
    windowInnerHeight: window.innerHeight,
  });
  applyAppViewportHeight(resolved);
}

export function initHostPlatform(): void {
  initTheme();
  if (typeof window !== "undefined") {
    syncGenericViewport();
    if (!genericViewportHooked) {
      genericViewportHooked = true;
      window.addEventListener("resize", syncGenericViewport);
      window.addEventListener("pageshow", syncGenericViewport);
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible") {
            syncGenericViewport();
          }
        });
      }
    }
  }
  if (getHostPlatformName() === "telegram") {
    ensureTelegramWebAppInit();
  }
}

export function getAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  const initData = getTelegramInitData();
  if (initData) {
    headers["x-telegram-init-data"] = initData;
    const access = telegramSession.accessFor(initData);
    if (access) headers["x-telegram-session"] = access;
  }
  if (isDevBypassEnabled()) {
    headers["x-dev-bypass"] = "1";
  }
  return headers;
}

export function appendAuthQueryParams(params: URLSearchParams): void {
  const initData = getTelegramInitData();
  if (initData) {
    params.set("initData", initData);
    const access = telegramSession.accessFor(initData);
    if (access) params.set("tgSession", access);
  }
  if (isDevBypassEnabled()) params.set("devBypass", "1");
}

export function getPlatformCacheUserKey(): string {
  const host = getHostPlatformName();
  if (host === "telegram") {
    return getTelegramCacheUserKey();
  }
  return host;
}

export function getDeepLinkParams(): { sessionId?: string; turnId?: string } {
  return getTelegramDeepLinkParams();
}

export function haptic(kind: "light" | "medium" | "success" | "error" = "light"): void {
  telegramHaptic(kind);
}

export function triggerPlatformDownload(
  downloadUrl: string,
  fileName: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; method: "telegram" | "browser" | "unsupported" | "unconfirmed" }> {
  return triggerTelegramOrBrowserDownload(downloadUrl, fileName, signal);
}

export function openExternalUrl(url: string): void {
  if (typeof window === "undefined" || !/^https?:\/\//i.test(url)) return;
  const tgWebApp = (
    window as unknown as {
      Telegram?: { WebApp?: { openLink?: (href: string) => void } };
    }
  ).Telegram?.WebApp;
  if (typeof tgWebApp?.openLink === "function") {
    tgWebApp.openLink(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

export function isPlatformFullscreen(): boolean {
  if (getHostPlatformName() === "telegram") {
    return isTelegramFullscreen();
  }
  return typeof document !== "undefined" && Boolean(document.fullscreenElement);
}

export function supportsPlatformFullscreen(): boolean {
  if (getHostPlatformName() === "telegram") {
    return supportsTelegramFullscreen();
  }
  return (
    typeof document !== "undefined" &&
    Boolean(document.fullscreenEnabled && document.documentElement?.requestFullscreen)
  );
}

export function requestPlatformFullscreen(): void {
  if (getHostPlatformName() === "telegram") {
    requestTelegramFullscreen();
    return;
  }
  if (typeof document !== "undefined" && !document.fullscreenElement) {
    void document.documentElement.requestFullscreen?.().catch(() => undefined);
  }
}

export function exitPlatformFullscreen(): void {
  if (getHostPlatformName() === "telegram") {
    exitTelegramFullscreen();
    return;
  }
  if (typeof document !== "undefined" && document.fullscreenElement) {
    void document.exitFullscreen?.().catch(() => undefined);
  }
}

export function togglePlatformFullscreen(): void {
  if (getHostPlatformName() === "telegram") {
    toggleTelegramFullscreen();
    return;
  }
  if (isPlatformFullscreen()) {
    exitPlatformFullscreen();
  } else {
    requestPlatformFullscreen();
  }
}

export function supportsPlatformClose(): boolean {
  return getHostPlatformName() === "telegram" && supportsTelegramClose();
}

export function closePlatformApp(): void {
  if (getHostPlatformName() === "telegram") {
    closeTelegramWebApp();
    return;
  }
  if (typeof window !== "undefined") {
    window.close();
  }
}

export function subscribePlatformFullscreen(listener: (isFullscreen: boolean) => void): () => void {
  if (getHostPlatformName() === "telegram") {
    return subscribeTelegramFullscreen(listener);
  }
  if (typeof document === "undefined") return () => undefined;
  const onChange = () => listener(Boolean(document.fullscreenElement));
  document.addEventListener("fullscreenchange", onChange);
  return () => document.removeEventListener("fullscreenchange", onChange);
}

export function mountPlatformBackButton(handler: () => void): () => void {
  return getHostPlatformName() === "telegram" ? mountTelegramBackButton(handler) : () => undefined;
}

export { isDevBypassEnabled };
