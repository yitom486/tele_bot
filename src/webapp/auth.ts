import { createHmac, timingSafeEqual } from "node:crypto";
import type { AppConfig } from "../config/schema";

export interface TelegramWebAppUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface VerifiedInitData {
  user: TelegramWebAppUser;
  authDate: number;
  queryId?: string;
  startParam?: string;
}

export function verifyTelegramInitData(
  initData: string,
  botToken: string,
  maxAgeSec = 86_400,
  nowSec = Math.floor(Date.now() / 1000),
): { ok: true; data: VerifiedInitData } | { ok: false; error: string } {
  const raw = initData.trim();
  if (!raw) return { ok: false, error: "Missing initData" };

  const params = new URLSearchParams(raw);
  const hash = params.get("hash");
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) {
    return { ok: false, error: "Invalid initData hash format" };
  }

  const pairs: string[] = [];
  for (const [key, value] of params.entries()) {
    if (key === "hash") continue;
    pairs.push(`${key}=${value}`);
  }
  pairs.sort();
  const dataCheckString = pairs.join("\n");

  const secretKey = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expectedHex = createHmac("sha256", secretKey).update(dataCheckString).digest("hex");

  const actualBuf = Buffer.from(hash.toLowerCase(), "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return { ok: false, error: "initData signature mismatch" };
  }

  const authDateRaw = Number(params.get("auth_date") ?? "0");
  if (!Number.isFinite(authDateRaw) || authDateRaw <= 0) {
    return { ok: false, error: "Invalid auth_date" };
  }
  if (maxAgeSec > 0 && nowSec - authDateRaw > maxAgeSec) {
    return { ok: false, error: "initData expired" };
  }

  const userStr = params.get("user");
  if (!userStr) {
    return { ok: false, error: "Missing user in initData" };
  }

  let user: TelegramWebAppUser;
  try {
    user = JSON.parse(userStr) as TelegramWebAppUser;
  } catch {
    return { ok: false, error: "Malformed user JSON" };
  }

  if (!user || !Number.isInteger(user.id) || user.id <= 0) {
    return { ok: false, error: "Invalid user id in initData" };
  }

  return {
    ok: true,
    data: {
      user,
      authDate: authDateRaw,
      queryId: params.get("query_id") ?? undefined,
      startParam: params.get("start_param") ?? undefined,
    },
  };
}

export function authorizeWebAppRequest(
  req: Request,
  config: AppConfig,
):
  | { ok: true; user: TelegramWebAppUser; isDevBypass: boolean }
  | { ok: false; status: 401 | 403; error: string } {
  const url = new URL(req.url);
  const initData =
    req.headers.get("x-telegram-init-data")?.trim() || url.searchParams.get("initData")?.trim() || "";

  if (initData) {
    const verified = verifyTelegramInitData(initData, config.telegram.botToken);
    if (!verified.ok) {
      return { ok: false, status: 401, error: verified.error };
    }
    if (!config.telegram.allowedUserIds.includes(verified.data.user.id)) {
      return { ok: false, status: 403, error: "User is not in allowedUserIds" };
    }
    return { ok: true, user: verified.data.user, isDevBypass: false };
  }

  const hasTunnelOrProxyHeader =
    req.headers.has("cf-connecting-ip") ||
    req.headers.has("cf-ray") ||
    req.headers.has("x-forwarded-for");

  const devBypassRequested =
    req.headers.get("x-dev-bypass") === "1" || url.searchParams.get("devBypass") === "1";
  if (
    devBypassRequested &&
    !hasTunnelOrProxyHeader &&
    config.webapp.host === "127.0.0.1" &&
    config.webapp.devBypassUserId &&
    config.telegram.allowedUserIds.includes(config.webapp.devBypassUserId)
  ) {
    return {
      ok: true,
      user: { id: config.webapp.devBypassUserId, first_name: "LocalDev" },
      isDevBypass: true,
    };
  }

  return { ok: false, status: 401, error: "Missing Telegram WebApp initData" };
}
