import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcpClient, AcpSessionHandle } from "@yitom/acp-client";
import {
  extractSessionMeta,
  formatAcpErrorWithGuidance,
  isReadOnlyToolCall,
  logoutCompat,
  pickAutoApproveOptionId,
  probeQuotaCompat,
  probeRuntimeCapabilities,
  setConfigOptionCompat,
} from "../src/acp/compatibility";
import { normalizeSessionUpdate } from "../src/acp/event-normalizer";
import { resolveRuntimeInfo } from "../src/acp/runtime-catalog";

describe("ACP compatibility & normalizer", () => {
  test("resolves antigravity-cli custom runtime info on @yitom/acp-client@^0.3.1", () => {
    const rt = resolveRuntimeInfo("antigravity-cli");
    expect(rt).not.toBeNull();
    expect(rt!.id).toBe("antigravity-cli");
    expect(rt!.args).toEqual(["acp"]);
  });

  test("extracts heterogeneous model, thinking/effort, and mode configOptions", () => {
    const meta = extractSessionMeta([
      {
        configId: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gpt-5.4",
        options: [{ value: "gpt-5.4", name: "GPT-5.4" }],
      },
      {
        configId: "reasoning_effort",
        name: "Reasoning Effort",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
      {
        configId: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: "code",
        options: [{ value: "code", name: "Code" }],
      },
    ]);

    expect(meta.modelLabel).toBe("GPT-5.4");
    expect(meta.thinkingLabel).toBe("High");
    expect(meta.modeLabel).toBe("Code");
  });

  test("probes capabilities gracefully when an agent omits optional features", () => {
    const caps = probeRuntimeCapabilities({
      runtimeId: "opencode",
      initResponse: { protocolVersion: 1, agentCapabilities: {} } as any,
      configOptions: [],
      availableCommands: [],
      quotaSupportedHint: false,
    });
    expect(caps.supportsModelSwitch).toBe(false);
    expect(caps.supportsThinkingSwitch).toBe(false);
    expect(caps.supportsResume).toBe(false);
    expect(caps.supportsQuota).toBe(false);
  });

  test("pickAutoApproveOptionId & isReadOnlyToolCall classify tools accurately", () => {
    const optionId = pickAutoApproveOptionId({
      options: [
        { optionId: "reject_once", kind: "reject_once", name: "Deny" },
        { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
      ],
    });
    expect(optionId).toBe("allow_once");
    expect(isReadOnlyToolCall({ kind: "read", title: "Read file" })).toBe(true);
    expect(isReadOnlyToolCall({ kind: "execute", title: "Run shell" })).toBe(false);
  });

  test("normalizes ACP session/update events", () => {
    const ev = normalizeSessionUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "analyzing..." },
      },
    });
    expect(ev).toEqual({ type: "thought_delta", sessionId: "s1", text: "analyzing..." });

    const longCmd =
      "nl -ba node_modules/@yitom/acp-client/docs/api-reference.md | sed -n '49,69p'; rg -n 'codeMode' src/ tests/ | head -n 40";
    const longTool = normalizeSessionUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "t2",
        title: longCmd,
        kind: "execute",
        status: "in_progress",
      },
    });
    expect(longTool?.type).toBe("tool_call");
    if (longTool?.type === "tool_call") {
      expect(longTool.title.length).toBeLessThanOrEqual(92);
      expect(longTool.title.endsWith("…")).toBe(true);
      expect(longTool.detail).toBe(longCmd);
    }
  });

  test("probes 0.2.2 sessionCapabilities (resume/close/delete/list) and formats AppError guidance", () => {
    const caps = probeRuntimeCapabilities({
      runtimeId: "codex-acp",
      initResponse: {
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: {
            resume: {},
            close: {},
            delete: false,
            list: true,
          },
        },
      } as any,
      configOptions: [],
      availableCommands: [],
      quotaSupportedHint: false,
    });

    expect(caps.supportsResume).toBe(true);
    expect(caps.supportsClose).toBe(true);
    expect(caps.supportsDelete).toBe(false);
    expect(caps.supportsListSessions).toBe(true);

    const guided = formatAcpErrorWithGuidance({
      code: "ACP_SESSION_RESTORE_FAILED",
      message: "Session expired",
      stage: "open_session",
      nextAction: "open_new_session",
    });
    expect(guided).toContain("Session expired");
    expect(guided).toContain("/new");

    const plain = formatAcpErrorWithGuidance({
      code: "UNKNOWN",
      message: "Plain failure",
    });
    expect(plain).toBe("Plain failure");
  });

  test("logoutCompat delegates to client.logout() and handles missing method", async () => {
    let called = false;
    const okClient = {
      logout: async () => {
        called = true;
        return { ok: true, value: undefined } as const;
      },
    } as unknown as AcpClient;
    const res1 = await logoutCompat(okClient);
    expect(called).toBe(true);
    expect(res1.ok).toBe(true);

    const unsupportedClient = {} as AcpClient;
    const res2 = await logoutCompat(unsupportedClient);
    expect(res2.ok).toBe(false);
    if (!res2.ok) {
      expect(res2.error.code).toBe("ACP_UNSUPPORTED");
    }
  });

  test("setConfigOptionCompat falls back to handle.setMode on ACP_UNSUPPORTED for mode options", async () => {
    let setModeCalledWith: string | undefined;
    const fakeHandle = {
      setConfigOption: async () => ({
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "unsupported" },
      }),
      setMode: async (modeId: string) => {
        setModeCalledWith = modeId;
        return { ok: true, value: {} };
      },
    } as unknown as AcpSessionHandle;

    const currentOptions = [
      {
        configId: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: "ask",
        options: [
          { value: "ask", name: "Ask" },
          { value: "code", name: "Code" },
        ],
      },
    ];

    const res = await setConfigOptionCompat(fakeHandle, currentOptions, "mode", "code");
    expect(res.ok).toBe(true);
    expect(setModeCalledWith).toBe("code");
    expect(res.updatedOptions[0]?.currentValue).toBe("code");
  });

  test("built-in runtime resolution exposes 0.3.x supportTier metadata", () => {
    expect(resolveRuntimeInfo("codex-acp")?.supportTier).toBe("tier1-verified");
    expect(resolveRuntimeInfo("claude")?.supportTier).toBe("tier2-contract");
    expect(resolveRuntimeInfo("antigravity-cli")?.supportTier).toBe("tier2-contract");
  });

  test("probeQuotaCompat checks `agy login --status` first and never triggers usage or -p /usage when unauthorized", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tele-bot-agy-unauth-"));
    try {
      const sentinel = join(tmp, "should-not-spawn-usage");
      const fakeAgy = join(tmp, "fake-agy");
      writeFileSync(
        fakeAgy,
        `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "login" && args[1] === "--status") {
  console.error("Error: not signed in; run 'agy login' to sign in");
  process.exit(1);
}
writeFileSync(${JSON.stringify(sentinel)}, args.join(" "), "utf8");
process.exit(0);
`,
        "utf8",
      );
      chmodSync(fakeAgy, 0o755);

      const quota = await probeQuotaCompat(null, "antigravity-cli", "s-unauth", {
        env: { AGY_PATH: fakeAgy },
      });
      expect(quota).not.toBeNull();
      expect(quota!.provider).toBe("Antigravity");
      expect(quota!.status).toBe("unauthorized");
      expect(existsSync(sentinel)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("Antigravity quota ignores stale credentials, unexpected exits and ambiguous status without starting a prompt", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tele-bot-agy-safe-"));
    try {
      const sentinel = join(tmp, "unexpected-command");
      const fakeAgy = join(tmp, "fake-agy");
      writeFileSync(fakeAgy, `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
if (process.argv.slice(2).join(" ") !== "login --status") {
  writeFileSync(${JSON.stringify(sentinel)}, process.argv.slice(2).join(" "));
  process.exit(1);
}
console.error(process.env.STATUS_OUTPUT);
process.exit(Number(process.env.STATUS_EXIT));
`, { mode: 0o755 });
      for (const [output, exit, expected] of [
        ["Signed in as sample@example.invalid (Google OAuth).\nError: could not verify saved credentials: EOF", 1, undefined],
        ["Error: could not verify saved credentials: EOF", 1, undefined],
        ["Unknown flag --status", 1, undefined],
        ["", 0, undefined],
        ["Not signed in.", 0, "unauthorized"],
        ["Credentials expired", 1, "unauthorized"],
      ] as const) {
        const quota = await probeQuotaCompat(null, "agy", "status", {
          env: { AGY_PATH: fakeAgy, STATUS_OUTPUT: output, STATUS_EXIT: String(exit) },
        });
        expect(quota?.status).toBe(expected);
        expect(existsSync(sentinel)).toBe(false);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("Antigravity never delegates to a wrapped client that could start interactive OAuth", async () => {
    let calls = 0;
    const client = { getQuota: async () => { calls++; return null; } };
    const quota = await probeQuotaCompat(client, "antigravity-cli", "missing", {
      env: { AGY_PATH: "/nonexistent-tele-bot-test-agy" },
    });
    expect(quota).toBeNull();
    expect(calls).toBe(0);
  });

  test("probeQuotaCompat parses fast `agy usage --json` output when signed in", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tele-bot-agy-ok-"));
    try {
      const fakeAgy = join(tmp, "fake-agy");
      writeFileSync(
        fakeAgy,
        `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args[0] === "login" && args[1] === "--status") {
  console.log("Signed in as test@example.com (Google OAuth).");
  process.exit(0);
}
if (args[0] === "usage" && args[1] === "--json") {
  console.log(JSON.stringify({
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Claude / GPT",
            buckets: [{ name: "5h limit", window: "5h", remaining_fraction: 0.72 }]
          }
        ]
      }
    }
  }));
  process.exit(0);
}
process.exit(1);
`,
        "utf8",
      );
      chmodSync(fakeAgy, 0o755);

      const quota = await probeQuotaCompat(null, "antigravity-cli", "s-ok", {
        env: { AGY_PATH: fakeAgy },
      });
      expect(quota).not.toBeNull();
      expect(quota!.status).toBe("ok");
      expect(quota!.provider).toBe("Antigravity");
      expect(quota!.primaryWindow?.percentLeft).toBe(72);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
