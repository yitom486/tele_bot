import { describe, expect, test } from "bun:test";
import {
  extractSessionMeta,
  formatAcpErrorWithGuidance,
  isReadOnlyToolCall,
  pickAutoApproveOptionId,
  probeRuntimeCapabilities,
} from "../src/acp/compatibility";
import { normalizeSessionUpdate } from "../src/acp/event-normalizer";
import { resolveRuntimeInfo } from "../src/acp/runtime-catalog";

describe("ACP compatibility & normalizer", () => {
  test("resolves antigravity-cli custom runtime info on @yitom/acp-client@0.1.14", () => {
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
});
