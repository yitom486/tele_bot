import { createHmac, timingSafeEqual } from "node:crypto";
import type { AppConfig } from "../config/schema";
import type { WebAuthResult } from "../ports/outbound";
import { DEFAULT_INIT_DATA_MAX_AGE_SEC, TELEGRAM_LOGIN_EXPIRED } from "../shared/web-auth";
import {
  formatPrincipalId,
  normalizePrincipalId,
  parsePrincipalId,
  toLegacyNumericId,
} from "../domain/rules";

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
  maxAgeSec = DEFAULT_INIT_DATA_MAX_AGE_SEC,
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
  if (!Number.isSafeInteger(authDateRaw) || authDateRaw <= 0 || authDateRaw > nowSec + 60) {
    return { ok: false, error: "Invalid auth_date" };
  }
  if (maxAgeSec > 0 && nowSec - authDateRaw > maxAgeSec) {
    return { ok: false, error: TELEGRAM_LOGIN_EXPIRED };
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

const MAX_LAUNCH_AGE_SEC = 30 * 86_400;

// Bind proofs to the exact signed launch. An access proof in a socket URL
// cannot be substituted for the refresh proof sent only to the renewal endpoint.
function signProof(
  token: string, purpose: "access" | "refresh", initData: string, issued: number, expires: number,
): string {
  return createHmac("sha256", token)
    .update(`tele-bot/web-session/v1/${purpose}/${issued}/${expires}/${initData}`)
    .digest("hex");
}

function proofExpiry(
  proof: string, token: string, purpose: "access" | "refresh", initData: string, maxAge: number,
): number {
  const parts = /^(\d{1,12})\.(\d{1,12})\.([a-f0-9]{64})$/.exec(proof);
  if (!parts) return 0;
  const issued = Number(parts[1]);
  const expires = Number(parts[2]);
  const expected = signProof(token, purpose, initData, issued, expires);
  return timingSafeEqual(Buffer.from(parts[3]), Buffer.from(expected))
    ? Math.min(issued + maxAge, expires) : 0;
}

export function authorizeTelegramRequest(
  req: Request,
  config: AppConfig,
  nowSec = Math.floor(Date.now() / 1000),
): WebAuthResult | null {
  const url = new URL(req.url);
  const header = req.headers.get("x-telegram-init-data")?.trim();
  const initData = header || url.searchParams.get("initData")?.trim();
  if (!initData) return null;

  const { enabled, botToken, allowedUserIds } = config.telegram;
  if (!enabled || !botToken.trim()) {
    return { ok: false, status: 401, error: "Telegram authentication is disabled" };
  }
  const verified = verifyTelegramInitData(initData, botToken, MAX_LAUNCH_AGE_SEC, nowSec);
  if (!verified.ok) return { ok: false, status: 401, error: verified.error };

  const { authDate, user } = verified.data;
  const maxAge = config.webapp.initDataMaxAgeSec ?? DEFAULT_INIT_DATA_MAX_AGE_SEC;
  const renew = !!header && req.method === "POST" && url.pathname === "/api/auth/renew";
  const proof = renew ? req.headers.get("x-telegram-refresh")
    : req.headers.get("x-telegram-session") || url.searchParams.get("tgSession");
  const absolute = authDate + MAX_LAUNCH_AGE_SEC;
  const renewedUntil = proof
    ? proofExpiry(proof, botToken, renew ? "refresh" : "access", initData, maxAge)
    : 0;
  const expiresAtSec = Math.min(absolute, Math.max(authDate + maxAge, renewedUntil));
  if (nowSec > expiresAtSec || nowSec >= absolute) {
    return { ok: false, status: 401, error: TELEGRAM_LOGIN_EXPIRED };
  }

  const principalId = formatPrincipalId("telegram", user.id);
  if (!allowedUserIds.includes(user.id) && !config.webapp.allowedPrincipals.includes(principalId)) {
    return { ok: false, status: 403, error: "User is not in allowedUserIds" };
  }
  const expires = Math.min(nowSec + maxAge, absolute);
  const issue = (purpose: "access" | "refresh") =>
    `${nowSec}.${expires}.${signProof(botToken, purpose, initData, nowSec, expires)}`;
  return {
    ok: true,
    user: {
      ...user,
      principalId,
      channel: "telegram",
      externalUserId: String(user.id),
      displayName: user.first_name ?? user.username,
    },
    isDevBypass: false,
    expiresAtSec,
    renewal: renew ? {
      access: issue("access"), refresh: issue("refresh"),
      expiresInSec: expires - nowSec, canRenew: expires < absolute,
    } : undefined,
  };
}

export function authorizeWebAppRequest(
  req: Request,
  config: AppConfig,
  nowSec = Math.floor(Date.now() / 1000),
): WebAuthResult {
  const telegram = authorizeTelegramRequest(req, config, nowSec);
  if (telegram) return telegram;
  const url = new URL(req.url);
  const hasTunnelOrProxyHeader =
    req.headers.has("cf-connecting-ip") ||
    req.headers.has("cf-ray") ||
    req.headers.has("x-forwarded-for");

  const devBypassRequested =
    req.headers.get("x-dev-bypass") === "1" || url.searchParams.get("devBypass") === "1";

  if (devBypassRequested && !hasTunnelOrProxyHeader && config.webapp.host === "127.0.0.1") {
    const rawPrincipal =
      config.webapp.devBypassPrincipalId?.trim() ||
      (config.webapp.devBypassUserId
        ? formatPrincipalId("telegram", config.webapp.devBypassUserId)
        : "");
    if (rawPrincipal) {
      const principalId = normalizePrincipalId(rawPrincipal, "telegram");
      const parsed = parsePrincipalId(principalId);
      const numericId = toLegacyNumericId(principalId);
      const allowedByPrincipals = config.webapp.allowedPrincipals.includes(principalId);
      const allowedByTelegram =
        parsed.channel === "telegram" &&
        numericId > 0 &&
        config.telegram.allowedUserIds.includes(numericId);
      if (allowedByPrincipals || allowedByTelegram) {
        return {
          ok: true,
          user: {
            principalId,
            channel: parsed.channel,
            externalUserId: parsed.externalUserId,
            id: numericId,
            displayName: "LocalDev",
            first_name: "LocalDev",
          },
          isDevBypass: true,
        };
      }
    }
  }

  return { ok: false, status: 401, error: "Missing Telegram WebApp initData" };
}
