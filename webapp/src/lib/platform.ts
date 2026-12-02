import {
  ensureTelegramWebAppInit,
  getDeepLinkParams as getTelegramDeepLinkParams,
  getTelegramCacheUserKey,
  getTelegramInitData,
  haptic as telegramHaptic,
  isDevBypassEnabled,
  isInsideTelegramWebApp,
  isTelegramFullscreen,
  mountTelegramBackButton,
  subscribeTelegramFullscreen,
  supportsTelegramFullscreen,
  toggleTelegramFullscreen,
  triggerPlatformDownload as triggerTelegramOrBrowserDownload,
} from "./telegram";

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
  const h = window.innerHeight;
  if (h > 0) {
    document.documentElement.style.setProperty("--tg-viewport-stable-height", `${Math.floor(h)}px`);
  }
}

export function initHostPlatform(): void {
  if (typeof window !== "undefined") {
    syncGenericViewport();
    if (!genericViewportHooked) {
      genericViewportHooked = true;
      window.addEventListener("resize", syncGenericViewport);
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
  }
  if (isDevBypassEnabled()) {
    headers["x-dev-bypass"] = "1";
  }
  return headers;
}

export function appendAuthQueryParams(params: URLSearchParams): void {
  const initData = getTelegramInitData();
  if (initData) params.set("initData", initData);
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
): Promise<{ ok: boolean; method: "telegram" | "browser" | "unsupported" }> {
  return triggerTelegramOrBrowserDownload(downloadUrl, fileName);
}

export function isPlatformFullscreen(): boolean {
  return isTelegramFullscreen();
}

export function supportsPlatformFullscreen(): boolean {
  return supportsTelegramFullscreen();
}

export function togglePlatformFullscreen(): void {
  toggleTelegramFullscreen();
}

export function subscribePlatformFullscreen(listener: (isFullscreen: boolean) => void): () => void {
  return subscribeTelegramFullscreen(listener);
}

export function mountPlatformBackButton(handler: () => void): () => void {
  return getHostPlatformName() === "telegram" ? mountTelegramBackButton(handler) : () => undefined;
}

export { isDevBypassEnabled };
