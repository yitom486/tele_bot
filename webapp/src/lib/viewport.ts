export const APP_VIEWPORT_HEIGHT_VAR = "--app-viewport-height";
export const MIN_USABLE_VIEWPORT_HEIGHT_PX = 240;

export interface ViewportHeightInput {
  windowInnerHeight: number;
  tgViewportStableHeight?: number | null;
  tgViewportHeight?: number | null;
  tgIsExpanded?: boolean | null;
  tgIsFullscreen?: boolean | null;
}

function isUsableHeight(value: number | null | undefined): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= MIN_USABLE_VIEWPORT_HEIGHT_PX
  );
}

/**
 * Resolves a safe CSS pixel height for `--app-viewport-height`, guarding against Android Telegram
 * WebView transient/minimized heights (~70px) while clamping expanded/fullscreen heights to the
 * visible window so the bottom navigation bar is never clipped off-screen.
 */
export function resolveAppViewportHeight(input: ViewportHeightInput): number | null {
  const win = isUsableHeight(input.windowInnerHeight) ? input.windowInnerHeight : null;
  const tgStable = isUsableHeight(input.tgViewportStableHeight)
    ? input.tgViewportStableHeight
    : null;
  const tgLive = isUsableHeight(input.tgViewportHeight) ? input.tgViewportHeight : null;
  const tg = tgStable ?? tgLive;

  if (win === null && tg === null) return null;
  if (win === null) return Math.floor(tg!);
  if (tg === null) return Math.floor(win);

  if ((input.tgIsExpanded || input.tgIsFullscreen) && tg < win * 0.7) {
    return Math.floor(win);
  }

  return Math.floor(Math.min(tg, win));
}

/**
 * Applies or removes `--app-viewport-height` on the root element without colliding with Telegram SDK's
 * own viewport CSS variable.
 */
export function applyAppViewportHeight(
  heightPx: number | null,
  root: HTMLElement | null = typeof document !== "undefined" ? document.documentElement : null,
): void {
  if (!root) return;
  if (heightPx === null) {
    root.style.removeProperty(APP_VIEWPORT_HEIGHT_VAR);
    return;
  }
  root.style.setProperty(APP_VIEWPORT_HEIGHT_VAR, `${heightPx}px`);
}
