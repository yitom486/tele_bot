import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";

export type ThemePreference = "auto" | "light" | "dark";

export const THEME_PREF_KEY = "tele_bot:pref:theme:v1";

export const BUILTIN_THEME_COLORS = {
  light: { bg: "#ffffff", header: "#ffffff" },
  dark: { bg: "#17212b", header: "#1e2c3a" },
} as const;

export interface ThemeTransitionOrigin {
  x?: number;
  y?: number;
  element?: HTMLElement | null;
}

export interface ResolveThemeInput {
  preference: ThemePreference;
  tgBgHex?: string;
  tgColorScheme?: "light" | "dark";
  prefersLightMedia?: boolean;
}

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

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "auto" || value === "light" || value === "dark";
}

export function resolveThemeIsDark(input: ResolveThemeInput): boolean {
  if (input.preference === "dark") return true;
  if (input.preference === "light") return false;
  const fromBg = detectDarkFromBgHex(input.tgBgHex);
  if (fromBg !== null) return fromBg;
  if (input.tgColorScheme === "light") return false;
  if (input.tgColorScheme === "dark") return true;
  if (input.prefersLightMedia) return false;
  return true;
}

function readStoredPreference(): ThemePreference {
  if (typeof window === "undefined") return "auto";
  try {
    const raw = window.localStorage.getItem(THEME_PREF_KEY);
    return isThemePreference(raw) ? raw : "auto";
  } catch {
    return "auto";
  }
}

function saveStoredPreference(pref: ThemePreference): void {
  if (typeof window === "undefined") return;
  try {
    if (pref === "auto") {
      window.localStorage.removeItem(THEME_PREF_KEY);
    } else {
      window.localStorage.setItem(THEME_PREF_KEY, pref);
    }
  } catch {
    // ignore private mode / storage restrictions
  }
}

interface TelegramThemeSource {
  colorScheme?: "light" | "dark";
  themeParams?: { bg_color?: string; secondary_bg_color?: string };
  setHeaderColor?: (color: string) => void;
  setBackgroundColor?: (color: string) => void;
}

function getTelegramHost(): TelegramThemeSource | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { Telegram?: { WebApp?: TelegramThemeSource } }).Telegram?.WebApp;
}

function computeIsDark(preference: ThemePreference): boolean {
  const tg = getTelegramHost();
  const prefersLightMedia =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: light)").matches;
  return resolveThemeIsDark({
    preference,
    tgBgHex: tg?.themeParams?.bg_color,
    tgColorScheme: tg?.colorScheme,
    prefersLightMedia,
  });
}

export interface ThemeSnapshot {
  preference: ThemePreference;
  isDark: boolean;
}

let currentSnapshot: ThemeSnapshot = (() => {
  const preference = readStoredPreference();
  const isDark =
    typeof document !== "undefined" && preference === "auto"
      ? document.documentElement.classList.contains("dark")
      : computeIsDark(preference);
  return { preference, isDark };
})();

const listeners = new Set<() => void>();
let mediaHooked = false;
let transitionSeq = 0;

function emitChange(): void {
  for (const listener of listeners) listener();
}

function syncTelegramChromeColors(preference: ThemePreference, isDark: boolean): void {
  const tg = getTelegramHost();
  if (!tg) return;
  const tp = tg.themeParams ?? {};
  const bg =
    preference === "auto"
      ? tp.bg_color ?? (isDark ? BUILTIN_THEME_COLORS.dark.bg : BUILTIN_THEME_COLORS.light.bg)
      : isDark
        ? BUILTIN_THEME_COLORS.dark.bg
        : BUILTIN_THEME_COLORS.light.bg;
  const header =
    preference === "auto"
      ? tp.secondary_bg_color ?? tp.bg_color ?? bg
      : isDark
        ? BUILTIN_THEME_COLORS.dark.header
        : BUILTIN_THEME_COLORS.light.header;
  try {
    tg.setHeaderColor?.(header);
  } catch {
    // ignore unsupported Telegram WebApp version
  }
  try {
    tg.setBackgroundColor?.(bg);
  } catch {
    // ignore unsupported Telegram WebApp version
  }
}

export function applyTheme(preference: ThemePreference = currentSnapshot.preference): ThemeSnapshot {
  const isDark = computeIsDark(preference);
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    root.dataset.themeMode = preference;
    root.classList.toggle("dark", isDark);
    root.style.colorScheme = isDark ? "dark" : "light";
  }
  syncTelegramChromeColors(preference, isDark);

  if (currentSnapshot.preference !== preference || currentSnapshot.isDark !== isDark) {
    currentSnapshot = { preference, isDark };
    emitChange();
  }
  return currentSnapshot;
}

export function initTheme(): void {
  const pref = readStoredPreference();
  applyTheme(pref);
  if (typeof window === "undefined" || mediaHooked || typeof window.matchMedia !== "function") {
    return;
  }
  mediaHooked = true;
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  const onMediaChange = () => {
    if (currentSnapshot.preference === "auto") {
      applyTheme("auto");
    }
  };
  media.addEventListener("change", onMediaChange);
}

function resolveOriginPoint(origin?: ThemeTransitionOrigin): { x: number; y: number } {
  const fallbackX = typeof window !== "undefined" ? window.innerWidth - 36 : 0;
  const fallbackY = 24;
  if (!origin) return { x: fallbackX, y: fallbackY };
  if (
    typeof origin.x === "number" &&
    typeof origin.y === "number" &&
    Number.isFinite(origin.x) &&
    Number.isFinite(origin.y) &&
    (origin.x > 0 || origin.y > 0)
  ) {
    return { x: origin.x, y: origin.y };
  }
  if (origin.element) {
    const rect = origin.element.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) {
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
  }
  return { x: fallbackX, y: fallbackY };
}

interface ViewTransitionLike {
  ready: Promise<void>;
  finished: Promise<void>;
}

type DocumentWithViewTransition = Document & {
  startViewTransition?: (update: () => void | Promise<void>) => ViewTransitionLike;
};

export function setThemePreference(
  nextPreference: ThemePreference,
  origin?: ThemeTransitionOrigin,
): void {
  saveStoredPreference(nextPreference);
  const prevDark = currentSnapshot.isDark;
  const nextDark = computeIsDark(nextPreference);

  const reducedMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const doc = typeof document !== "undefined" ? (document as DocumentWithViewTransition) : null;
  const startViewTransition = doc?.startViewTransition?.bind(doc);

  if (!doc || !startViewTransition || reducedMotion || prevDark === nextDark) {
    applyTheme(nextPreference);
    return;
  }

  const { x, y } = resolveOriginPoint(origin);
  const endRadius = Math.hypot(
    Math.max(x, window.innerWidth - x),
    Math.max(y, window.innerHeight - y),
  );
  const root = doc.documentElement;
  const seq = ++transitionSeq;
  root.dataset.themeTransition = "true";

  const transition = startViewTransition(() => {
    flushSync(() => {
      applyTheme(nextPreference);
    });
  });

  void transition.ready
    .then(() => {
      if (transitionSeq !== seq) return;
      root.animate(
        {
          clipPath: [
            `circle(0px at ${x}px ${y}px)`,
            `circle(${endRadius}px at ${x}px ${y}px)`,
          ],
        },
        {
          duration: 420,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
          pseudoElement: "::view-transition-new(root)",
        },
      );
    })
    .catch(() => undefined);

  void transition.finished
    .catch(() => undefined)
    .finally(() => {
      if (transitionSeq === seq) {
        delete root.dataset.themeTransition;
      }
    });
}

export function toggleTheme(origin?: ThemeTransitionOrigin): void {
  setThemePreference(currentSnapshot.isDark ? "light" : "dark", origin);
}

export function getThemeSnapshot(): ThemeSnapshot {
  return currentSnapshot;
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useTheme(): ThemeSnapshot {
  return useSyncExternalStore(subscribeTheme, getThemeSnapshot, getThemeSnapshot);
}
