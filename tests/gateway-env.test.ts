import { describe, expect, test } from "bun:test";
import {
  acpClientEnvWithGatewaySecretsRemoved,
  isGatewaySecretEnvKey,
  listGatewaySecretKeys,
  omitGatewaySecretEnv,
} from "../src/shared/gateway-env";

describe("gateway env sanitization", () => {
  test("classifies gateway and deploy secrets without touching runtime API keys", () => {
    expect(isGatewaySecretEnvKey("TELEGRAM_BOT_TOKEN")).toBe(true);
    expect(isGatewaySecretEnvKey("TELE_BOT_WEBHOOK_SECRET")).toBe(true);
    expect(isGatewaySecretEnvKey("TELE_BOT_WEBAPP_URL")).toBe(true);
    expect(isGatewaySecretEnvKey("TUNNEL_TOKEN")).toBe(true);
    expect(isGatewaySecretEnvKey("CLOUDFLARE_TUNNEL_TOKEN")).toBe(true);
    expect(isGatewaySecretEnvKey("OPENAI_API_KEY")).toBe(false);
    expect(isGatewaySecretEnvKey("ANTHROPIC_API_KEY")).toBe(false);
    expect(isGatewaySecretEnvKey("CURSOR_API_KEY")).toBe(false);
    expect(isGatewaySecretEnvKey("PATH")).toBe(false);
  });

  test("omits gateway secrets and keeps runtime API keys", () => {
    const sanitized = omitGatewaySecretEnv({
      PATH: "/usr/bin",
      TELEGRAM_BOT_TOKEN: "bot-secret",
      TELE_BOT_WEBHOOK_SECRET: "hook-secret",
      TUNNEL_TOKEN: "tunnel-secret",
      OPENAI_API_KEY: "openai-keep",
      ANTHROPIC_API_KEY: "anthropic-keep",
      CURSOR_API_KEY: "cursor-keep",
    });
    expect(sanitized.PATH).toBe("/usr/bin");
    expect(sanitized.OPENAI_API_KEY).toBe("openai-keep");
    expect(sanitized.ANTHROPIC_API_KEY).toBe("anthropic-keep");
    expect(sanitized.CURSOR_API_KEY).toBe("cursor-keep");
    expect(sanitized).not.toHaveProperty("TELEGRAM_BOT_TOKEN");
    expect(sanitized).not.toHaveProperty("TELE_BOT_WEBHOOK_SECRET");
    expect(sanitized).not.toHaveProperty("TUNNEL_TOKEN");
  });

  test("AcpClient env bag keeps extra runtime keys and unsets gateway secrets after process.env merge", () => {
    const inherited = {
      TELEGRAM_BOT_TOKEN: "bot-secret",
      TELE_BOT_WEBHOOK_SECRET: "hook-secret",
      TUNNEL_TOKEN: "tunnel-secret",
      OPENAI_API_KEY: "inherited-openai",
    };
    const extra = {
      OPENAI_API_KEY: "override-openai",
      CURSOR_API_KEY: "cursor-keep",
      TELEGRAM_BOT_TOKEN: "should-not-leak",
    };
    const bag = acpClientEnvWithGatewaySecretsRemoved(extra, inherited);
    expect(bag.OPENAI_API_KEY).toBe("override-openai");
    expect(bag.CURSOR_API_KEY).toBe("cursor-keep");
    expect(bag.TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(bag.TELE_BOT_WEBHOOK_SECRET).toBeUndefined();
    expect(bag.TUNNEL_TOKEN).toBeUndefined();

    // Simulate @yitom/acp-client process-manager merge, then Bun/Node omitting undefined.
    const merged: Record<string, string | undefined> = { ...inherited, ...bag };
    const spawned: Record<string, string> = {};
    for (const [key, value] of Object.entries(merged)) {
      if (value !== undefined) spawned[key] = value;
    }
    expect(spawned.OPENAI_API_KEY).toBe("override-openai");
    expect(spawned.CURSOR_API_KEY).toBe("cursor-keep");
    expect(spawned).not.toHaveProperty("TELEGRAM_BOT_TOKEN");
    expect(spawned).not.toHaveProperty("TELE_BOT_WEBHOOK_SECRET");
    expect(spawned).not.toHaveProperty("TUNNEL_TOKEN");
    expect(listGatewaySecretKeys(inherited).length).toBeGreaterThan(0);
  });
});
