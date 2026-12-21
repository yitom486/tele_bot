import { parseTelegramHashInitData } from "./early-bootstrap";
import { applyAppViewportHeight, resolveAppViewportHeight } from "./viewport";

export interface TelegramThemeParams {
  bg_color?: string;
  text_color?: string;
  hint_color?: string;
  link_color?: string;
  button_color?: string;
  button_text_color?: string;
  secondary_bg_color?: string;
  section_bg_color?: string;
  destructive_text_color?: string;
}

interface SafeAreaInset {
  top?: number;
  bottom?: number;
  left?: number;
  right?: number;
}

interface TelegramWebAppApi {
  initData?: string;
  version?: string;
  platform?: string;
  colorScheme?: "light" | "dark";
  isExpanded?: boolean;
  isFullscreen?: boolean;
  viewportHeight?: number;
  viewportStableHeight?: number;
  safeAreaInset?: SafeAreaInset;
  contentSafeAreaInset?: SafeAreaInset;
  themeParams?: TelegramThemeParams;
  ready?: () => void;
  close?: () => void;
  expand?: () => void;
  requestFullscreen?: () => void;
  exitFullscreen?: () => void;
  disableVerticalSwipes?: () => void;
  isVersionAtLeast?: (version: string) => boolean;
  downloadFile?: (
    params: { url: string; file_name: string },
    callback?: (accepted: boolean) => void,
  ) => void;
  openLink?: (url: string) => void;
  showAlert?: (message: string) => void;
  onEvent?: (event: string, handler: () => void) => void;
  offEvent?: (event: string, handler: () => void) => void;
  BackButton?: {
    isVisible?: boolean;
    show: () => void;
    hide: () => void;
    onClick: (handler: () => void) => void;
    offClick: (handler: () => void) => void;
  };
  HapticFeedback?: {
    impactOccurred?: (style: "light" | "medium" | "heavy") => void;
    notificationOccurred?: (type: "success" | "warning" | "error") => void;
  };
}

function getTg(): TelegramWebAppApi | undefined {
  return (window as unknown as { Telegram?: { WebApp?: TelegramWebAppApi } }).Telegram?.WebApp;
}

export function mountTelegramBackButton(handler: () => void): () => void {
  const button = getTg()?.BackButton;
  if (!button) return () => undefined;
  const wasVisible = button.isVisible;
  button.onClick(handler);
  button.show();
  return () => {
    button.offClick(handler);
    if (!wasVisible) button.hide();
  };
}

const fullscreenListeners = new Set<(isFullscreen: boolean) => void>();
const FULLSCREEN_PREF_KEY = "tele_bot:pref:fullscreen:v1";
let telegramInitialized = false;
let sdkLoadHooked = false;
let viewportResyncRaf: number | null = null;
let viewportResyncTimers: number[] = [];

export function detectDarkFromBgHex(bgHex?: string): boolean | null {
  if (!bgHex) return null;
  const match = /^#?([0-9a-fA-F]{6})$/.exec(bgHex.replace(/\s+/g, ""));
  if (!match) return null;
  const rgbInt = parseInt(match[1], 16);
  const r = (rgbInt >> 16) & 255;
  const g = (rgbInt >> 8) & 255;
  const b = rgbInt & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5;
}

function readFullscreenPreference(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(FULLSCREEN_PREF_KEY) === "1";
  } catch {
    return false;
  }
}

function saveFullscreenPreference(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(FULLSCREEN_PREF_KEY, enabled ? "1" : "0");
  } catch {
    // ignore storage errors
  }
}

function notifyFullscreenListeners(): void {
  const fs = isTelegramFullscreen();
  for (const fn of fullscreenListeners) {
    fn(fs);
  }
}

export function isTelegramFullscreen(): boolean {
  return Boolean(getTg()?.isFullscreen);
}

export function supportsTelegramFullscreen(): boolean {
  const tg = getTg();
  if (!tg || !isInsideTelegramWebApp()) return false;
  return (
    typeof tg.requestFullscreen === "function" &&
    (typeof tg.isVersionAtLeast !== "function" || tg.isVersionAtLeast("8.0"))
  );
}

export function toggleTelegramFullscreen(): void {
  const tg = getTg();
  if (!tg) return;
  const nextFullscreen = !Boolean(tg.isFullscreen);
  saveFullscreenPreference(nextFullscreen);
  try {
    if (nextFullscreen) {
      tg.requestFullscreen?.();
    } else {
      tg.exitFullscreen?.();
    }
  } catch {
    // ignore unsupported host
  }
}

export function requestTelegramFullscreen(): void {
  const tg = getTg();
  if (!tg) return;
  saveFullscreenPreference(true);
  try {
    if (supportsTelegramFullscreen()) {
      tg.requestFullscreen?.();
    } else {
      tg.expand?.();
    }
  } catch {
    // ignore unsupported host
  }
}

export function exitTelegramFullscreen(): void {
  const tg = getTg();
  if (!tg) return;
  saveFullscreenPreference(false);
  try {
    tg.exitFullscreen?.();
  } catch {
    // ignore unsupported host
  }
}

export function supportsTelegramClose(): boolean {
  const tg = getTg();
  return Boolean(tg && isInsideTelegramWebApp() && typeof tg.close === "function");
}

export function closeTelegramWebApp(): void {
  try {
    getTg()?.close?.();
  } catch {
    // ignore unsupported host
  }
}

export function subscribeTelegramFullscreen(listener: (isFullscreen: boolean) => void): () => void {
  fullscreenListeners.add(listener);
  return () => {
    fullscreenListeners.delete(listener);
  };
}

export function syncTelegramSafeAreas(): void {
  const tg = getTg();
  const root = document.documentElement;
  if (!tg) return;
  const safeTop = Math.max(0, tg.safeAreaInset?.top ?? 0);
  const safeBottom = Math.max(0, tg.safeAreaInset?.bottom ?? 0);
  const contentTop = Math.max(0, tg.contentSafeAreaInset?.top ?? 0);
  const contentBottom = Math.max(0, tg.contentSafeAreaInset?.bottom ?? 0);

  // Only reserve top safe area when in Telegram fullscreen mode (in sheet/modal mode Telegram renders its own header above WebView)
  const effectiveTop = tg.isFullscreen ? safeTop + contentTop : 0;
  // Always honor bottom safe area inset (Android gesture bar / iOS home indicator)
  const effectiveBottom = Math.max(safeBottom, contentBottom);

  root.style.setProperty("--tg-effective-top-inset", `${effectiveTop}px`);
  root.style.setProperty("--tg-effective-bottom-inset", `${effectiveBottom}px`);
}

export function syncTelegramViewport(): void {
  const tg = getTg();
  const winHeight = typeof window !== "undefined" ? window.innerHeight : 0;
  const resolved = resolveAppViewportHeight({
    windowInnerHeight: winHeight,
    tgViewportStableHeight: tg?.viewportStableHeight,
    tgViewportHeight: tg?.viewportHeight,
    tgIsExpanded: tg?.isExpanded,
    tgIsFullscreen: tg?.isFullscreen,
  });
  applyAppViewportHeight(resolved);
  syncTelegramSafeAreas();
}

function scheduleTelegramViewportResync(): void {
  syncTelegramViewport();
  if (typeof window === "undefined") return;
  if (viewportResyncRaf !== null) {
    window.cancelAnimationFrame(viewportResyncRaf);
    viewportResyncRaf = null;
  }
  for (const timer of viewportResyncTimers) {
    window.clearTimeout(timer);
  }
  viewportResyncTimers = [];

  viewportResyncRaf = window.requestAnimationFrame(() => {
    viewportResyncRaf = null;
    syncTelegramViewport();
  });
  viewportResyncTimers.push(
    window.setTimeout(() => {
      syncTelegramViewport();
    }, 150),
    window.setTimeout(() => {
      syncTelegramViewport();
    }, 400),
  );
}

export function initTelegramWebApp(): void {
  if (telegramInitialized) return;
  const tg = getTg();
  if (!tg) return;
  telegramInitialized = true;
  try {
    tg.ready?.();
    tg.expand?.();
    tg.disableVerticalSwipes?.();

    // Only auto-enter Telegram Bot API 8.0+ fullscreen when the user has explicitly opted in;
    // by default respect Telegram's native expanded window so desktop/mobile aren't forced full-bleed.
    if (
      readFullscreenPreference() &&
      typeof tg.requestFullscreen === "function" &&
      (typeof tg.isVersionAtLeast !== "function" || tg.isVersionAtLeast("8.0")) &&
      !tg.isFullscreen
    ) {
      try {
        tg.requestFullscreen();
      } catch {
        // ignore if host denies fullscreen
      }
    }

    syncTelegramTheme();
    scheduleTelegramViewportResync();
    tg.onEvent?.("themeChanged", syncTelegramTheme);
    tg.onEvent?.("viewportChanged", syncTelegramViewport);
    tg.onEvent?.("safeAreaChanged", syncTelegramSafeAreas);
    tg.onEvent?.("contentSafeAreaChanged", syncTelegramSafeAreas);
    tg.onEvent?.("fullscreenChanged", () => {
      saveFullscreenPreference(isTelegramFullscreen());
      scheduleTelegramViewportResync();
      notifyFullscreenListeners();
    });
    if (typeof window !== "undefined") {
      window.addEventListener("resize", syncTelegramViewport);
      window.addEventListener("orientationchange", scheduleTelegramViewportResync);
      window.addEventListener("pageshow", scheduleTelegramViewportResync);
      window.addEventListener("focus", scheduleTelegramViewportResync);
      window.visualViewport?.addEventListener("resize", syncTelegramViewport);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
          scheduleTelegramViewportResync();
        }
      });
    }
  } catch {
    // ignore outside Telegram host
  }
}

export function ensureTelegramWebAppInit(): void {
  if (getTg()) {
    initTelegramWebApp();
    notifyFullscreenListeners();
    return;
  }
  if (typeof document === "undefined" || sdkLoadHooked) return;
  const scriptEl = document.getElementById("tele-bot-tg-sdk");
  if (!scriptEl) return;
  sdkLoadHooked = true;
  scriptEl.addEventListener(
    "load",
    () => {
      if (getTg()) {
        initTelegramWebApp();
        notifyFullscreenListeners();
      }
    },
    { once: true },
  );
}

export function syncTelegramTheme(): void {
  const tg = getTg();
  const root = document.documentElement;
  if (!tg) return;
  if (tg.colorScheme === "light") {
    root.classList.remove("dark");
  } else {
    root.classList.add("dark");
  }
  const tp = tg.themeParams ?? {};
  const setVar = (name: string, val?: string) => {
    if (val) root.style.setProperty(name, val);
  };
  setVar("--tg-theme-bg-color", tp.bg_color);
  setVar("--tg-theme-text-color", tp.text_color);
  setVar("--tg-theme-hint-color", tp.hint_color);
  setVar("--tg-theme-button-color", tp.button_color);
  setVar("--tg-theme-button-text-color", tp.button_text_color);
  setVar("--tg-theme-secondary-bg-color", tp.secondary_bg_color);
  setVar("--tg-theme-section-bg-color", tp.section_bg_color);
  setVar("--tg-theme-destructive-text-color", tp.destructive_text_color);
}

export function getTelegramInitData(): string {
  const fromSdk = getTg()?.initData?.trim();
  if (fromSdk) return fromSdk;
  if (typeof window !== "undefined") {
    const fromHash = parseTelegramHashInitData(window.location.hash).trim();
    if (fromHash) return fromHash;
    const fromQuery = new URLSearchParams(window.location.search).get("initData")?.trim();
    if (fromQuery) return fromQuery;
  }
  return "";
}

export function isDevBypassEnabled(): boolean {
  return new URLSearchParams(window.location.search).get("devBypass") === "1";
}

export function getDeepLinkParams(): { sessionId?: string; turnId?: string } {
  const sp = new URLSearchParams(window.location.search);
  return {
    sessionId: sp.get("session") ?? undefined,
    turnId: sp.get("turn") ?? undefined,
  };
}

export function getTelegramCacheUserKey(): string {
  const unsafeId = (
    window as unknown as { Telegram?: { WebApp?: { initDataUnsafe?: { user?: { id?: number } } } } }
  ).Telegram?.WebApp?.initDataUnsafe?.user?.id;
  if (typeof unsafeId === "number" && Number.isFinite(unsafeId)) {
    return String(unsafeId);
  }
  if (typeof window !== "undefined") {
    const hashInitData = parseTelegramHashInitData(window.location.hash).trim();
    if (hashInitData) {
      try {
        const userRaw = new URLSearchParams(hashInitData).get("user");
        if (userRaw) {
          const parsed = JSON.parse(userRaw) as { id?: number };
          if (typeof parsed.id === "number" && Number.isFinite(parsed.id)) {
            return String(parsed.id);
          }
        }
      } catch {
        // ignore malformed hash user JSON
      }
    }
  }
  return isDevBypassEnabled() ? "dev" : "anon";
}

export function haptic(kind: "light" | "medium" | "success" | "error" = "light"): void {
  const hf = getTg()?.HapticFeedback;
  if (!hf) return;
  if (kind === "success" || kind === "error") {
    hf.notificationOccurred?.(kind);
  } else {
    hf.impactOccurred?.(kind);
  }
}

export function isInsideTelegramWebApp(
  win:
    | {
        Telegram?: { WebApp?: TelegramWebAppApi };
        location?: { hash?: string };
      }
    | undefined = typeof window !== "undefined" ? window : undefined,
): boolean {
  const tg = win?.Telegram?.WebApp;
  if (tg && (tg.initData || (tg.platform && tg.platform !== "unknown"))) {
    return true;
  }
  const hash = win?.location?.hash ?? "";
  return Boolean(parseTelegramHashInitData(hash).trim()) || /(?:^|[#&])tgWebAppPlatform=/.test(hash);
}

/**
 * Triggers a native Telegram Bot API 8.0+ WebApp.downloadFile() download when inside
 * Telegram, or a real HTTPS <a download> click in regular browsers.
 */
export async function triggerPlatformDownload(
  url: string,
  fileName: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; method: "telegram" | "browser" | "unsupported" | "unconfirmed" }> {
  if (signal?.aborted) throw signal.reason;
  const absUrl = new URL(url, window.location.origin).toString();
  const tg = getTg();

  if (isInsideTelegramWebApp()) {
    const canNativeDownload =
      typeof tg?.downloadFile === "function" &&
      (typeof tg.isVersionAtLeast !== "function" || tg.isVersionAtLeast("8.0"));
    if (canNativeDownload && tg?.downloadFile) {
      return new Promise((resolve, reject) => {
        // Telegram owns the OS prompt. A closed reader must stop waiting for its callback.
        let settled = false;
        const cleanup = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
        };
        const cancel = () => {
          cleanup();
          reject(signal?.reason);
        };
        const timer = window.setTimeout(() => {
          cleanup();
          resolve({ ok: false, method: "unconfirmed" });
        }, 30_000);
        signal?.addEventListener("abort", cancel, { once: true });
        try {
          tg.downloadFile!({ url: absUrl, file_name: fileName }, (accepted) => {
            cleanup();
            resolve({ ok: accepted === true, method: "telegram" });
          });
        } catch {
          cleanup();
          resolve({ ok: false, method: "unsupported" });
        }
      });
    }
    return { ok: false, method: "unsupported" };
  }

  const a = document.createElement("a");
  a.href = absUrl;
  a.download = fileName;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  return { ok: true, method: "browser" };
}
