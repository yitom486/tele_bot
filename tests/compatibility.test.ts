import { describe, expect, test } from "bun:test";
import type { AcpClient, AcpSessionHandle } from "@yitom/acp-client";
import {
  extractSessionMeta,
  formatAcpErrorWithGuidance,
  isReadOnlyToolCall,
  logoutCompat,
  pickAutoApproveOptionId,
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
});
