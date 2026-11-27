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
  colorScheme?: "light" | "dark";
  viewportStableHeight?: number;
  themeParams?: TelegramThemeParams;
  ready?: () => void;
  expand?: () => void;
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

export function haptic(kind: "light" | "medium" | "success" | "error" = "light"): void {
  const hf = getTg()?.HapticFeedback;
  if (!hf) return;
  if (kind === "success" || kind === "error") {
    hf.notificationOccurred?.(kind);
  } else {
    hf.impactOccurred?.(kind);
  }
}
