import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertWebhookSecretPolicy,
  interpolateEnvPlaceholders,
  loadConfig,
  validateWorkspacePath,
} from "../src/config/loader";
import { AppConfigSchema } from "../src/config/schema";

describe("config schema & loader", () => {
  test("applies expected defaults including auto_all approval and 5 primary runtimes", () => {
    const cfg = AppConfigSchema.parse({
      telegram: {
        botToken: "test-token",
        allowedUserIds: [1001],
      },
    });
    expect(cfg.session.defaultApprovalMode).toBe("auto_all");
    expect(cfg.session.requestTimeoutMs).toBe(120_000);
    expect(cfg.session.promptIdleTimeoutMs).toBe(1_800_000);
    expect(cfg.session.promptMaxDurationMs).toBe(0);
    expect(cfg.session.showThinkingDefault).toBe(false);
    expect(cfg.session.showToolsDefault).toBe(false);
    expect(cfg.runtimes.defaultRuntime).toBe("antigravity-cli");
    expect(cfg.runtimes.enabled).toEqual([
      "antigravity-cli",
      "opencode",
      "codex-native",
      "claude",
      "cursor-cli",
    ]);
    expect(cfg.telegram.enableTopicSidebar).toBe(true);
    expect(cfg.telegram.preferRichMessages).toBe(true);
    expect(cfg.telegram.preferWidgetPanel).toBe(true);
    expect(cfg.telegram.draftHeartbeatMs).toBe(15_000);

    // Omitting telegram or setting telegram.enabled=false parses cleanly for headless/non-TG channels
    const headlessCfg = AppConfigSchema.parse({});
    expect(headlessCfg.telegram.enabled).toBe(false);

    const disabledTgCfg = AppConfigSchema.parse({ telegram: { enabled: false } });
    expect(disabledTgCfg.telegram.enabled).toBe(false);

    // Enabling telegram without botToken / allowedUserIds still fails validation
    expect(() => AppConfigSchema.parse({ telegram: { enabled: true } })).toThrow(/botToken/);
  });

  test("interpolates env vars and loads YAML config", () => {
    const dir = mkdtempSync(join(tmpdir(), "tele-bot-cfg-"));
    try {
      const wsDir = join(dir, "repo");
      mkdirSync(wsDir);
      const cfgFile = join(dir, "config.yaml");
      writeFileSync(
        cfgFile,
        `
telegram:
  botToken: "\${TEST_BOT_TOKEN}"
  allowedUserIds: [42]
workspaces:
  defaultWorkspace: "${wsDir}"
  presets:
    main: "${wsDir}"
  allowCustomPaths: false
  allowedRoots: ["${dir}"]
`,
      );

      const loaded = loadConfig({
        configPath: cfgFile,
        cwd: dir,
        env: { TEST_BOT_TOKEN: "secret-123" },
      });

      expect(loaded.telegram.botToken).toBe("secret-123");
      expect(loaded.telegram.allowedUserIds).toEqual([42]);
      expect(validateWorkspacePath("main", loaded)).toEqual({ ok: true, path: realpathSync(wsDir) });
      expect(validateWorkspacePath("/tmp", loaded).ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("interpolateEnvPlaceholders handles fallback values", () => {
    const res = interpolateEnvPlaceholders(
      { a: "${MISSING_KEY:-fallback}", b: "${PRESENT}" },
      { PRESENT: "ok" },
    );
    expect(res).toEqual({ a: "fallback", b: "ok" });
  });

  test("validateWorkspacePath rejects symlinks inside allowedRoots that escape outside", () => {
    const dir = mkdtempSync(join(tmpdir(), "tele-bot-cfg-sym-"));
    try {
      const allowedRoot = join(dir, "allowed");
      const outside = join(dir, "outside");
      mkdirSync(allowedRoot, { recursive: true });
      mkdirSync(outside, { recursive: true });
      const escapeLink = join(allowedRoot, "escape-ws");
      symlinkSync(outside, escapeLink);

      const cfg = AppConfigSchema.parse({
        telegram: { botToken: "test-token", allowedUserIds: [42] },
        workspaces: {
          defaultWorkspace: allowedRoot,
          allowCustomPaths: true,
          allowedRoots: [allowedRoot],
        },
      });

      expect(validateWorkspacePath(allowedRoot, cfg).ok).toBe(true);
      const escaped = validateWorkspacePath(escapeLink, cfg);
      expect(escaped.ok).toBe(false);

      const missingRoots = AppConfigSchema.parse({
        telegram: { botToken: "t", allowedUserIds: [1] },
        workspaces: {
          defaultWorkspace: allowedRoot,
          allowedRoots: [join(dir, "missing-root")],
          allowCustomPaths: true,
        },
      });
      expect(validateWorkspacePath(allowedRoot, missingRoots).ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("supports TELE_BOT_WEBHOOK_SECRET override and enforces secret only when standalone webhook is enabled", () => {
    const dir = mkdtempSync(join(tmpdir(), "tele-bot-cfg-wh-"));
    try {
      const wsDir = join(dir, "repo");
      mkdirSync(wsDir);
      const cfgFile = join(dir, "config.yaml");
      writeFileSync(
        cfgFile,
        `
telegram:
  botToken: "token"
  allowedUserIds: [42]
workspaces:
  defaultWorkspace: "${wsDir}"
webapp:
  publicUrl: "https://agent.example.com"
`,
      );

      // HTTPS Mini App without standalone webhook must NOT block startup (endpoint fails closed with 401)
      const httpsNoSecret = loadConfig({ configPath: cfgFile, cwd: dir, env: {} });
      expect(httpsNoSecret.notifications.webhook.secret).toBeUndefined();

      // Direct TELE_BOT_WEBHOOK_SECRET env override works without YAML placeholder
      const withEnvSecret = loadConfig({
        configPath: cfgFile,
        cwd: dir,
        env: { TELE_BOT_WEBHOOK_SECRET: "from-env" },
      });
      expect(withEnvSecret.notifications.webhook.secret).toBe("from-env");

      // Standalone webhook enabled without secret fails fast
      const standalone = AppConfigSchema.parse({
        telegram: { botToken: "t", allowedUserIds: [1] },
        notifications: { webhook: { enabled: true } },
      });
      expect(() => assertWebhookSecretPolicy(standalone)).toThrow(/webhook\.enabled/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("validateWorkspacePath allows defaultWorkspace and preset paths even when allowCustomPaths is false", () => {
    const dir = mkdtempSync(join(tmpdir(), "tele-bot-cfg-restricted-"));
    try {
      const defaultWs = join(dir, "default-ws");
      const presetWs = join(dir, "preset-ws");
      const otherWs = join(dir, "other-ws");
      mkdirSync(defaultWs);
      mkdirSync(presetWs);
      mkdirSync(otherWs);

      const sandboxOnlyCfg = AppConfigSchema.parse({
        telegram: { enabled: false },
        workspaces: {
          defaultWorkspace: defaultWs,
          presets: {},
          allowCustomPaths: false,
          allowedRoots: [defaultWs],
        },
      });
      expect(validateWorkspacePath(defaultWs, sandboxOnlyCfg)).toEqual({
        ok: true,
        path: realpathSync(defaultWs),
      });
      const rejected = validateWorkspacePath(otherWs, sandboxOnlyCfg);
      expect(rejected.ok).toBe(false);

      const presetCfg = AppConfigSchema.parse({
        telegram: { enabled: false },
        workspaces: {
          defaultWorkspace: defaultWs,
          presets: { app: presetWs },
          allowCustomPaths: false,
          allowedRoots: [defaultWs],
        },
      });
      expect(validateWorkspacePath("app", presetCfg)).toEqual({
        ok: true,
        path: realpathSync(presetWs),
      });
      expect(validateWorkspacePath(presetWs, presetCfg)).toEqual({
        ok: true,
        path: realpathSync(presetWs),
      });
      expect(validateWorkspacePath(otherWs, presetCfg).ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
