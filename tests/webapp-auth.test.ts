import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppConfigSchema } from "../src/config/schema";
import { authorizeWebAppRequest, verifyTelegramInitData } from "../src/webapp/auth";
import { TelegramWebAuthProvider } from "../src/adapters/telegram-web-auth.adapter";
import { resolveInsideWorkspace } from "../src/webapp/workspace-fs";

function buildSignedInitData(
  botToken: string,
  user: { id: number; first_name?: string },
  authDateSec = Math.floor(Date.now() / 1000),
): string {
  const params = new URLSearchParams();
  params.set("auth_date", String(authDateSec));
  params.set("query_id", "AAHdF6IQAAAAAN0XohDhrOrc");
  params.set("user", JSON.stringify(user));

  const pairs = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort();
  const dataCheck = pairs.join("\n");
  const secretKey = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", secretKey).update(dataCheck).digest("hex");
  params.set("hash", hash);
  return params.toString();
}

describe("WebApp initData auth & workspace path sandbox", () => {
  test("Telegram sessions last seven days and renew only with a live, launch-bound refresh proof", () => {
    const botToken = "test:token";
    const config = AppConfigSchema.parse({ telegram: { botToken, allowedUserIds: [42, 43] } });
    const day = 86_400;
    const start = 1_800_000_000;
    const raw = buildSignedInitData(botToken, { id: 42 }, start);
    const other = buildSignedInitData(botToken, { id: 43 }, start);
    const check = (days: number, path: string, headers: Record<string, string> = {}, data = raw) =>
      authorizeWebAppRequest(new Request("https://localhost" + path, {
        method: path === "/api/auth/renew" ? "POST" : "GET",
        headers: { "x-telegram-init-data": data, ...headers },
      }), config, start + days * day);
    const renew = "/api/auth/renew";
    expect(verifyTelegramInitData(raw, botToken, undefined, start + 7 * day).ok).toBe(true);
    expect(check(7, "/api/bootstrap").ok).toBe(true);
    expect(check(8, renew)).toMatchObject({ ok: false, status: 401 });
    const first = check(4, renew);
    if (!first.ok || !first.renewal) throw new Error("missing renewal");
    const { access, refresh } = first.renewal;
    expect(check(8, "/api/bootstrap", { "x-telegram-session": access }).ok).toBe(true);
    expect(check(8, "/ws/terminal?tgSession=" + access).ok).toBe(true);
    expect(check(8, "/ws?tgSession=" + access + "x").ok).toBe(false);
    expect(check(8, renew, { "x-telegram-session": access }).ok).toBe(false);
    expect(check(8, renew, { "x-telegram-refresh": access }).ok).toBe(false);
    expect(check(8, renew, { "x-telegram-refresh": refresh }, other).ok).toBe(false);
    expect(check(12, renew, { "x-telegram-refresh": refresh }).ok).toBe(false);
    let proof = refresh;
    for (const days of [8, 14, 20, 26, 29]) {
      const next = check(days, renew, { "x-telegram-refresh": proof });
      if (!next.ok || !next.renewal) throw new Error("renewal stopped early");
      proof = next.renewal.refresh;
    }
    expect(check(31, renew, { "x-telegram-refresh": proof }).ok).toBe(false);
    config.telegram.allowedUserIds = [43];
    expect(check(8, renew, { "x-telegram-refresh": refresh })).toMatchObject({ ok: false, status: 403 });
  });

  test("Telegram provider respects a shorter configured window and explains expiry in Chinese", () => {
    const botToken = "test:token";
    const config = AppConfigSchema.parse({
      telegram: { botToken, allowedUserIds: [42] }, webapp: { initDataMaxAgeSec: 3600 },
    });
    const raw = buildSignedInitData(botToken, { id: 42 }, Math.floor(Date.now() / 1000) - 7200);
    const request = new Request("https://localhost/ws?initData=" + encodeURIComponent(raw));
    expect(new TelegramWebAuthProvider(config).authenticate(request)).toMatchObject({
      ok: false, status: 401, error: expect.stringContaining("重新打开"),
    });
    expect(AppConfigSchema.safeParse({ ...config, webapp: { initDataMaxAgeSec: 0 } }).success).toBe(false);
  });

  test("verifies valid Telegram HMAC-SHA256 initData and enforces allowedUserIds", () => {
    const token = "123456:ABC-DEF-test-token";
    const cfg = AppConfigSchema.parse({
      telegram: { botToken: token, allowedUserIds: [123456789] },
    });

    const validInit = buildSignedInitData(token, { id: 123456789, first_name: "Alice" });
    const parsed = verifyTelegramInitData(validInit, token);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.data.user.id).toBe(123456789);
    }

    const reqAllowed = new Request("http://127.0.0.1:8788/api/bootstrap", {
      headers: { "x-telegram-init-data": validInit },
    });
    expect(authorizeWebAppRequest(reqAllowed, cfg).ok).toBe(true);

    // Non-allowlisted user -> 403
    const otherInit = buildSignedInitData(token, { id: 99999999, first_name: "Stranger" });
    const reqOther = new Request("http://127.0.0.1:8788/api/bootstrap", {
      headers: { "x-telegram-init-data": otherInit },
    });
    const resOther = authorizeWebAppRequest(reqOther, cfg);
    expect(resOther.ok).toBe(false);
    if (!resOther.ok) expect(resOther.status).toBe(403);

    // Tampered hash -> 401
    const tampered = validInit.replace(/hash=[0-9a-f]+/i, `hash=${"a".repeat(64)}`);
    expect(verifyTelegramInitData(tampered, token).ok).toBe(false);

    // Expired auth_date -> invalid
    const expired = buildSignedInitData(token, { id: 123456789 }, 1_000_000);
    expect(verifyTelegramInitData(expired, token).ok).toBe(false);

    // devBypass is allowed only for pure direct localhost, NEVER behind Cloudflare Tunnel / proxy headers
    const cfgWithBypass = AppConfigSchema.parse({
      telegram: { botToken: token, allowedUserIds: [123456789] },
      webapp: { devBypassUserId: 123456789 },
    });
    const directBypass = new Request("http://127.0.0.1:8788/api/bootstrap", {
      headers: { "x-dev-bypass": "1" },
    });
    expect(authorizeWebAppRequest(directBypass, cfgWithBypass).ok).toBe(true);

    const proxiedBypassCfRay = new Request("http://127.0.0.1:8788/api/bootstrap", {
      headers: { "x-dev-bypass": "1", "cf-ray": "99999-SIN" },
    });
    const resCfRay = authorizeWebAppRequest(proxiedBypassCfRay, cfgWithBypass);
    expect(resCfRay.ok).toBe(false);
    if (!resCfRay.ok) expect(resCfRay.status).toBe(401);

    const proxiedBypassCfIp = new Request("http://127.0.0.1:8788/api/bootstrap", {
      headers: { "x-dev-bypass": "1", "cf-connecting-ip": "203.0.113.10" },
    });
    const resCfIp = authorizeWebAppRequest(proxiedBypassCfIp, cfgWithBypass);
    expect(resCfIp.ok).toBe(false);
    if (!resCfIp.ok) expect(resCfIp.status).toBe(401);
  });

  test("resolveInsideWorkspace blocks directory traversal and escaping symlinks", () => {
    const dir = mkdtempSync(join(tmpdir(), "tele-bot-ws-sec-"));
    try {
      const ws = join(dir, "repo");
      const outside = join(dir, "secret.txt");
      mkdirSync(ws);
      writeFileSync(join(ws, "ok.ts"), "export const ok = 1;\n");
      writeFileSync(outside, "TOP_SECRET");
      symlinkSync(outside, join(ws, "escape-link.txt"));

      expect(resolveInsideWorkspace(ws, "ok.ts")).toBe(join(ws, "ok.ts"));
      expect(() => resolveInsideWorkspace(ws, "../secret.txt")).toThrow(/escapes workspace/);
      expect(() => resolveInsideWorkspace(ws, "escape-link.txt")).toThrow(/escapes workspace/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
