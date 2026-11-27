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

interface TelegramWebAppApi {
  initData?: string;
  version?: string;
  platform?: string;
  colorScheme?: "light" | "dark";
  viewportStableHeight?: number;
  themeParams?: TelegramThemeParams;
  ready?: () => void;
  expand?: () => void;
  isVersionAtLeast?: (version: string) => boolean;
  downloadFile?: (
    params: { url: string; file_name: string },
    callback?: (accepted: boolean) => void,
  ) => void;
  openLink?: (url: string) => void;
  showAlert?: (message: string) => void;
  onEvent?: (event: string, handler: () => void) => void;
  HapticFeedback?: {
    impactOccurred?: (style: "light" | "medium" | "heavy") => void;
    notificationOccurred?: (type: "success" | "warning" | "error") => void;
  };
}

function getTg(): TelegramWebAppApi | undefined {
  return (window as unknown as { Telegram?: { WebApp?: TelegramWebAppApi } }).Telegram?.WebApp;
}

export function syncTelegramViewport(): void {
  const tg = getTg();
  const h = tg?.viewportStableHeight;
  if (typeof h === "number" && h > 100) {
    document.documentElement.style.setProperty("--tg-viewport-stable-height", `${h}px`);
  }
}

export function initTelegramWebApp(): void {
  const tg = getTg();
  if (!tg) return;
  try {
    tg.ready?.();
    tg.expand?.();
    syncTelegramTheme();
    syncTelegramViewport();
    tg.onEvent?.("themeChanged", syncTelegramTheme);
    tg.onEvent?.("viewportChanged", syncTelegramViewport);
  } catch {
    // ignore outside Telegram host
  }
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
  const fromQuery = new URLSearchParams(window.location.search).get("initData")?.trim();
  return fromQuery ?? "";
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

export function isInsideTelegramWebApp(): boolean {
  const tg = getTg();
  return Boolean(tg && (tg.initData || (tg.platform && tg.platform !== "unknown")));
}

/**
 * Triggers a native Telegram Bot API 8.0+ WebApp.downloadFile() download when inside
 * Telegram, or a real HTTPS <a download> click in regular browsers.
 */
export async function triggerPlatformDownload(
  url: string,
  fileName: string,
): Promise<{ ok: boolean; method: "telegram" | "browser" | "unsupported" }> {
  const absUrl = new URL(url, window.location.origin).toString();
  const tg = getTg();

  if (isInsideTelegramWebApp()) {
    const canNativeDownload =
      typeof tg?.downloadFile === "function" &&
      (typeof tg.isVersionAtLeast !== "function" || tg.isVersionAtLeast("8.0"));
    if (canNativeDownload && tg?.downloadFile) {
      return await new Promise((resolve) => {
        let settled = false;
        const timer = window.setTimeout(() => {
          if (!settled) {
            settled = true;
            resolve({ ok: true, method: "telegram" });
          }
        }, 4000);
        try {
          tg.downloadFile!({ url: absUrl, file_name: fileName }, (accepted) => {
            if (!settled) {
              settled = true;
              window.clearTimeout(timer);
              resolve({ ok: accepted, method: "telegram" });
            }
          });
        } catch {
          if (!settled) {
            settled = true;
            window.clearTimeout(timer);
            resolve({ ok: false, method: "unsupported" });
          }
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
