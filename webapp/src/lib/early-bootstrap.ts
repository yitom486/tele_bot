export interface EarlyBootstrapEntry<T = unknown> {
  url: string;
  initData: string;
  devBypass: boolean;
  promise: Promise<T | null>;
}

declare global {
  interface Window {
    __teleBotEarlyBootstrap?: EarlyBootstrapEntry;
  }
}

/**
 * Extracts `tgWebAppData` from `location.hash` using `decodeURIComponent` so
 * literal `+` characters inside Telegram initData are preserved verbatim.
 */
export function parseTelegramHashInitData(hash: string): string {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!raw) return "";
  for (const part of raw.split("&")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq);
    if (key !== "tgWebAppData") continue;
    try {
      return decodeURIComponent(part.slice(eq + 1));
    } catch {
      return "";
    }
  }
  return "";
}

export function resolveEarlyBootstrapTarget(
  loc: { search: string; hash: string },
  sdkInitData?: string,
): { url: string; initData: string; devBypass: boolean } | null {
  const sp = new URLSearchParams(loc.search);
  const initData =
    sdkInitData?.trim() ||
    parseTelegramHashInitData(loc.hash).trim() ||
    sp.get("initData")?.trim() ||
    "";
  const devBypass = sp.get("devBypass") === "1";
  if (!initData && !devBypass) return null;

  const sessionId = sp.get("session")?.trim() || "";
  const url = sessionId
    ? `/api/bootstrap?sessionId=${encodeURIComponent(sessionId)}`
    : "/api/bootstrap";
  return { url, initData, devBypass };
}

export function consumeEarlyBootstrap<T>(
  requestedUrl: string,
  currentInitData: string,
  currentDevBypass: boolean,
  win: { __teleBotEarlyBootstrap?: EarlyBootstrapEntry } | undefined =
    typeof window !== "undefined" ? window : undefined,
): Promise<T | null> | null {
  const entry = win?.__teleBotEarlyBootstrap;
  if (!entry) return null;
  win.__teleBotEarlyBootstrap = undefined;
  if (
    entry.url !== requestedUrl ||
    entry.initData !== currentInitData ||
    entry.devBypass !== currentDevBypass
  ) {
    return null;
  }
  return entry.promise as Promise<T | null>;
}
