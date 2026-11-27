import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppConfigSchema } from "../src/config/schema";
import { authorizeWebAppRequest, verifyTelegramInitData } from "../src/webapp/auth";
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
  test("verifies valid Telegram HMAC-SHA256 initData and enforces allowedUserIds", () => {
    const token = "123456:ABC-DEF-test-token";
    const cfg = AppConfigSchema.parse({
      telegram: { botToken: token, allowedUserIds: [5700217151] },
    });

    const validInit = buildSignedInitData(token, { id: 5700217151, first_name: "Tom" });
    const parsed = verifyTelegramInitData(validInit, token);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.data.user.id).toBe(5700217151);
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
    const expired = buildSignedInitData(token, { id: 5700217151 }, 1_000_000);
    expect(verifyTelegramInitData(expired, token).ok).toBe(false);

    // devBypass is allowed only for pure direct localhost, NEVER behind Cloudflare Tunnel / proxy headers
    const cfgWithBypass = AppConfigSchema.parse({
      telegram: { botToken: token, allowedUserIds: [5700217151] },
      webapp: { devBypassUserId: 5700217151 },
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
