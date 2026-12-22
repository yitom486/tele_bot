import { describe, expect, test } from "bun:test";
import { sessionControls } from "@yitom/acp-client";
import type { AcpAgentCapabilities, AcpClientOptions, AcpSessionHandle } from "@yitom/acp-client";
import {
  applyModelVariantFamilies,
  getRuntimeModelVariantFamilies,
  mergeSessionModesIntoConfigOptions,
  MODEL_VARIANT_EFFORT_CONFIG_ID,
  probeRuntimeCapabilities,
  setConfigOptionCompat,
} from "../src/acp/compatibility";
import { normalizeAcpSessionEvent, normalizeSessionUpdate } from "../src/acp/event-normalizer";
import { isCodexFamilyRuntime, runtimeSupportsQuota } from "../src/acp/runtime-catalog";
import { SessionManager, type AcpClientLike } from "../src/acp/session-manager";
import { AcpRuntimeAdapter } from "../src/adapters/acp-runtime.adapter";
import { AppEventBus } from "../src/application/event-bus";
import { PermissionCoordinator } from "../src/application/permission-coordinator";
import { SessionService } from "../src/application/session-service";
import { TurnService } from "../src/application/turn-service";
import { TurnStreamCoordinator } from "../src/application/turn-stream-coordinator";
import { AppConfigSchema } from "../src/config/schema";
import { createSqliteRepository } from "../src/adapters/sqlite-repository.adapter";
import { LocalWorkspaceFsAdapter } from "../src/adapters/local-workspace.adapter";

function makeBaseConfig() {
  return AppConfigSchema.parse({
    telegram: { botToken: "test-token", allowedUserIds: [1] },
    workspaces: { defaultWorkspace: process.cwd() },
    runtimes: {
      defaultRuntime: "codex-native",
      enabled: ["antigravity-cli", "codex-native", "codex-acp", "claude-native"],
    },
  });
}

describe("@yitom/acp-client@0.4.1 integration", () => {
  test("removes hardcoded runtime allowlists using plugin metadata & family helpers", () => {
    expect(isCodexFamilyRuntime("codex-acp")).toBe(true);
    expect(isCodexFamilyRuntime("codex-native")).toBe(true);
    expect(isCodexFamilyRuntime("codex-app-server")).toBe(true);
    expect(isCodexFamilyRuntime("claude-native")).toBe(false);

    expect(runtimeSupportsQuota("codex-acp")).toBe(true);
    expect(runtimeSupportsQuota("codex-native")).toBe(true);
    expect(runtimeSupportsQuota("antigravity-cli")).toBe(true);
    expect(runtimeSupportsQuota("unknown-custom-runtime")).toBe(false);
  });

  test("maps 0.4.1 AcpAgentCapabilities and synthesizes mode configOption from handle.modes", () => {
    const merged = mergeSessionModesIntoConfigOptions([], {
      currentModeId: "plan",
      availableModes: [
        { id: "default", name: "Default" },
        { id: "plan", name: "Plan Mode" },
      ],
    });
    expect(merged).toHaveLength(1);
    expect(merged[0]?.configId).toBe("mode");
    expect(merged[0]?.currentValue).toBe("plan");
    expect(merged[0]?.options?.map((o) => o.value)).toEqual(["default", "plan"]);

    const nativeCaps: AcpAgentCapabilities = {
      loadSession: true,
      resumeSession: true,
      listSessions: true,
      closeSession: true,
      deleteSession: false,
      mcpHttp: true,
      imagePrompts: true,
      audioPrompts: false,
      embeddedContext: true,
      steering: "inject",
      compaction: true,
      compactionInstructions: true,
      fork: "checkpoint",
      rewind: true,
      approvalEnforcement: "provider",
    };

    const probed = probeRuntimeCapabilities({
      runtimeId: "codex-native",
      initResponse: { protocolVersion: 1, agentCapabilities: {} } as any,
      configOptions: [],
      agentCapabilities: nativeCaps,
      modes: {
        currentModeId: "plan",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "plan", name: "Plan Mode" },
        ],
      },
    });

    expect(probed.supportsModeSwitch).toBe(true);
    expect(probed.supportsNativeSteer).toBe(true);
    expect(probed.steering).toBe("inject");
    expect(probed.supportsCompact).toBe(true);
    expect(probed.supportsCompactionInstructions).toBe(true);
    expect(probed.supportsRewind).toBe(true);
    expect(probed.supportsFork).toBe(true);
    expect(probed.supportsQuota).toBe(true);
  });

  test("normalizes 0.4.1 context_usage, provider_notice, plan_proposed, thread_goal, and subagent_update", () => {
    expect(
      normalizeSessionUpdate({
        sessionId: "s1",
        update: {
          sessionUpdate: "context_usage",
          usedTokens: 42000,
          maxTokens: 200000,
          cachedReadTokens: 15000,
          costUsd: 0.0123,
        },
      }),
    ).toEqual({
      type: "usage_updated",
      sessionId: "s1",
      usage: {
        sessionUpdate: "context_usage",
        usedTokens: 42000,
        maxTokens: 200000,
        cachedReadTokens: 15000,
        costUsd: 0.0123,
      },
    });

    expect(
      normalizeSessionUpdate({
        sessionId: "s1",
        update: {
          sessionUpdate: "provider_notice",
          kind: "quota",
          message: "Rate limit approaching",
          detail: "resets in 10m",
        },
      }),
    ).toEqual({
      type: "notice",
      sessionId: "s1",
      text: "Rate limit approaching (resets in 10m)",
      level: "quota",
    });

    expect(
      normalizeSessionUpdate({
        sessionId: "s1",
        update: { sessionUpdate: "plan_proposed", text: "1. Audit\n2. Patch" },
      }),
    ).toEqual({
      type: "plan_proposed",
      sessionId: "s1",
      text: "1. Audit\n2. Patch",
    });

    expect(
      normalizeSessionUpdate({
        sessionId: "s1",
        update: { sessionUpdate: "thread_goal", state: "active", goal: "Ship 0.4.1 integration" },
      }),
    ).toEqual({
      type: "thread_goal_updated",
      sessionId: "s1",
      state: "active",
      goal: { objective: "Ship 0.4.1 integration" },
    });

    const sub = normalizeSessionUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "subagent_update",
        agentId: "worker-1",
        label: "Code Reviewer",
        state: "running",
        summary: "Checking security boundaries",
        tokens: 1800,
      },
    });
    expect(sub).toEqual({
      type: "subagent_update",
      sessionId: "s1",
      agentId: "worker-1",
      label: "Code Reviewer",
      state: "running",
      summary: "Checking security boundaries",
      error: undefined,
      parentAgentId: undefined,
      tokens: 1800,
    });

    const deltas: any[] = [];
    const coord = new TurnStreamCoordinator({
      view: {
        record: { id: "sess-1", showThinking: true, showTools: true, approvalMode: "auto_all" },
        runtimeName: "Codex (Native)",
        meta: { modelLabel: "gpt-5", thinkingLabel: "high", modeLabel: "default" },
        contextUsage: null,
      } as any,
      userPrompt: "test",
      onLiveDelta: (d) => deltas.push(d),
    });
    if (sub) coord.onEvent(sub);
    expect(deltas.length).toBeGreaterThan(0);
    const last = deltas[deltas.length - 1];
    expect(last.tools).toHaveLength(1);
    expect(last.tools[0]).toMatchObject({
      id: "subagent:worker-1",
      title: "子代理：Code Reviewer",
      kind: "subagent",
      status: "in_progress",
    });
  });

  test("never auto-approves nonAutoApprovable / question requests even in auto_all mode", async () => {
    const { db, repo } = createSqliteRepository(":memory:");
    const config = makeBaseConfig();
    const eventBus = new AppEventBus();
    const coordinator = new PermissionCoordinator({ repo, eventBus });

    let capturedCallbacks: AcpClientOptions["callbacks"] | undefined;
    const sessionManager = new SessionManager(
      config,
      repo,
      {
        onPermissionPrompt: (req) => coordinator.promptUser(req),
      },
      (opts): AcpClientLike => {
        capturedCallbacks = opts.callbacks;
        return {
          isConnected: true,
          currentStatus: "connected",
          initializeResponse: { protocolVersion: 1, agentCapabilities: {} } as any,
          resourceReport: null,
          connect: async () => ({
            ok: true,
            value: {
              status: "connected",
              init: { protocolVersion: 1, agentCapabilities: {} } as any,
            },
          }),
          createSession: async () => ({
            ok: true,
            value: {
              sessionId: "acp-q-1",
              restoreMethod: "new",
              configOptions: [],
              availableCommands: [],
              prompt: async () => ({ ok: true, value: {} }),
              cancel: async () => ({ ok: true, value: undefined }),
              setConfigOption: async () => ({ ok: true, value: {} }),
              getQuota: async () => null,
            } as unknown as AcpSessionHandle,
          }),
          getQuota: async () => null,
          getAvailableCommands: () => [],
          disconnect: async () => undefined,
        };
      },
    );

    const record = repo.createSessionRecord({
      chatId: 1,
      threadId: 0,
      ownerUserId: 1,
      runtimeId: "codex-native",
      workspaceRoot: process.cwd(),
      title: "Question Guard",
      approvalMode: "auto_all",
    });

    const opened = await sessionManager.openOrRestoreSession(record.id);
    expect(opened.ok).toBe(true);
    expect(capturedCallbacks?.onPermissionRequest).toBeDefined();

    // Emit a nonAutoApprovable question permission request
    const ac = new AbortController();
    const pendingPromise = capturedCallbacks!.onPermissionRequest!({
      sessionId: "acp-q-1",
      toolCall: { id: "interaction_7", title: "选择部署环境", kind: "other" },
      params: {
        options: [
          { optionId: "staging", name: "Staging", kind: "allow_once" },
          { optionId: "prod", name: "Production", kind: "allow_once" },
        ],
      },
      signal: ac.signal,
      kind: "question",
      nonAutoApprovable: true,
      securityWarning: { title: "生产环境变更", message: "需要人工明确选择" },
    });

    // Must remain pending (NOT auto-approved!)
    await Bun.sleep(20);
    const pendingList = coordinator.listPendingForSession(record.id);
    expect(pendingList).toHaveLength(1);
    expect(pendingList[0]?.requestKind).toBe("question");
    expect(pendingList[0]?.nonAutoApprovable).toBe(true);
    expect(pendingList[0]?.securityWarning).toEqual({
      title: "生产环境变更",
      message: "需要人工明确选择",
    });

    // User explicitly selects "prod"
    const resolved = coordinator.resolvePermission(pendingList[0]!.token, { optionId: "prod" });
    expect(resolved.ok).toBe(true);

    const outcome = await pendingPromise;
    expect(outcome).toEqual({ outcome: "selected", optionId: "prod" });

    // Contrast: normal tool permission in auto_all still auto-approves immediately
    const normalOutcome = await capturedCallbacks!.onPermissionRequest!({
      sessionId: "acp-q-1",
      toolCall: { id: "cmd_1", title: "git status", kind: "execute" },
      params: {
        options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
      },
      signal: ac.signal,
    });
    expect(normalOutcome).toEqual({ outcome: "selected", optionId: "allow_once" });

    await sessionManager.disposeAll();
    db.close();
  });

  test("native steer injects mid-turn without cancelling, and compact/rewind execute through SessionService", async () => {
    const { db, repo } = createSqliteRepository(":memory:");
    const config = makeBaseConfig();
    const eventBus = new AppEventBus();

    const steerCalls: string[] = [];
    const compactCalls: Array<{ instructions?: string } | undefined> = [];
    const rewindCalls: Array<{ numTurns?: number; dryRun?: boolean } | undefined> = [];
    let checkpoint: "turn" | "message" | undefined = "turn";
    let cancelCount = 0;
    let releasePrompt: (() => void) | null = null;
    let capturedCallbacks: AcpClientOptions["callbacks"] | undefined;

    const nativeCaps: AcpAgentCapabilities = {
      loadSession: true,
      resumeSession: true,
      listSessions: true,
      closeSession: true,
      deleteSession: false,
      mcpHttp: true,
      imagePrompts: true,
      audioPrompts: false,
      embeddedContext: true,
      steering: "inject",
      compaction: true,
      compactionInstructions: true,
      fork: "checkpoint",
      rewind: true,
      approvalEnforcement: "provider",
    };

    const sessionManager = new SessionManager(
      config,
      repo,
      {},
      (opts): AcpClientLike => {
        capturedCallbacks = opts.callbacks;
        return {
          isConnected: true,
          currentStatus: "connected",
          initializeResponse: { protocolVersion: 1, agentCapabilities: {} } as any,
          resourceReport: null,
          capabilities: nativeCaps,
          connect: async () => ({
            ok: true,
            value: {
              status: "connected",
              init: { protocolVersion: 1, agentCapabilities: {} } as any,
            },
          }),
          createSession: async () => ({
            ok: true,
            value: {
              sessionId: "acp-native-1",
              get controls() {
                return sessionControls(nativeCaps, checkpoint);
              },
              restoreMethod: "new",
              configOptions: [],
              availableCommands: [],
              prompt: async () => {
                capturedCallbacks?.onSessionUpdate?.({
                  sessionId: "acp-native-1",
                  update: {
                    sessionUpdate: "context_usage",
                    usedTokens: 12000,
                    maxTokens: 128000,
                    cachedReadTokens: 4000,
                    costUsd: 0.025,
                  },
                });
                await new Promise<void>((resolve) => {
                  releasePrompt = resolve;
                });
                return { ok: true, value: { stopReason: "end_turn" } };
              },
              steer: async (text: string) => {
                steerCalls.push(text);
                return { ok: true, value: {} };
              },
              compact: async (cOpts?: { instructions?: string }) => {
                compactCalls.push(cOpts);
                capturedCallbacks?.onNativeNotification?.({
                  method: "thread/compacted", sessionId: "acp-native-1", params: {},
                });
                return { ok: true, value: {} };
              },
              rewind: async (rOpts?: { numTurns?: number; dryRun?: boolean }) => {
                rewindCalls.push(rOpts);
                return { ok: true, value: { rewound: true } };
              },
              cancel: async () => {
                cancelCount += 1;
                releasePrompt?.();
                return { ok: true, value: undefined };
              },
              setConfigOption: async () => ({ ok: true, value: {} }),
              getQuota: async () => null,
            } as unknown as AcpSessionHandle,
          }),
          getQuota: async () => null,
          getAvailableCommands: () => [],
          disconnect: async () => undefined,
        };
      },
    );

    const runtime = new AcpRuntimeAdapter(config, sessionManager);
    const sessionService = new SessionService({
      config,
      repo,
      runtime,
      workspace: new LocalWorkspaceFsAdapter(config),
      eventBus,
    });
    const turnService = new TurnService({
      repo,
      runtime,
      eventBus,
    });

    const record = repo.createSessionRecord({
      chatId: 1,
      threadId: 0,
      ownerUserId: 1,
      runtimeId: "codex-native",
      workspaceRoot: process.cwd(),
      title: "Native Steer Test",
    });

    // Start first turn (stays open until releasePrompt)
    const first = await turnService.submitPrompt({
      sessionId: record.id,
      promptText: "Run long audit",
    });
    expect(first.status).toBe("started");

    // Wait until prompt is active inside handle.prompt
    for (let i = 0; i < 40 && !releasePrompt; i++) {
      await Bun.sleep(10);
    }
    expect(releasePrompt).not.toBeNull();

    // Mid-turn steer should inject natively WITHOUT cancelling or queueing
    const steered = await turnService.submitPrompt({
      sessionId: record.id,
      promptText: "Focus on auth files first",
      whenBusy: "steer",
    });
    expect(steered).toEqual({ status: "steered" });
    expect(steerCalls).toEqual(["Focus on auth files first"]);
    expect(cancelCount).toBe(0);
    expect(turnService.listQueuedPrompts(record.id)).toHaveLength(0);

    // Check context_usage fields were stored on runtime view
    const midView = sessionManager.getRuntimeView(record.id);
    expect(midView?.contextUsage).toEqual({
      used: 12000,
      size: 128000,
      cachedReadTokens: 4000,
      costUsd: 0.025,
    });

    // Finish active turn
    releasePrompt!();
    for (let i = 0; i < 40 && turnService.isSessionTurnRunning(record.id); i++) {
      await Bun.sleep(10);
    }

    // Compact & Rewind through SessionService
    const compactRes = await sessionService.compactSession(record.id, {
      instructions: "Keep auth findings",
    });
    expect(compactRes.ok).toBe(true);
    expect(compactCalls).toEqual([{ instructions: "Keep auth findings" }]);

    const rewindRes = await sessionService.rewindSession(record.id, { numTurns: 2 });
    expect(rewindRes.ok).toBe(true);
    expect(rewindCalls).toEqual([{ numTurns: 2 }]);

    for (const dialect of ["message", undefined] as const) {
      checkpoint = dialect;
      expect(sessionManager.getRuntimeView(record.id)?.capabilities.supportsRewind).toBe(false);
      expect((await sessionService.rewindSession(record.id, { numTurns: 1 })).ok).toBe(false);
    }
    expect(rewindCalls).toHaveLength(1);

    await sessionManager.disposeAll();
    db.close();
  });

  test("Antigravity dialect: collapses <family>:<level> model variants and resolves setConfigOption back to raw model ID", async () => {
    const families = getRuntimeModelVariantFamilies("antigravity-cli");
    expect(families).toBeDefined();

    const rawOptions = [
      {
        configId: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-3-pro:low",
        options: [
          { value: "gemini-3-pro:low", name: "Gemini 3 Pro (Low)" },
          { value: "gemini-3-pro:medium", name: "Gemini 3 Pro (Medium)" },
          { value: "gemini-3-pro:high", name: "Gemini 3 Pro (High)" },
          { value: "claude-sonnet:low", name: "Claude Sonnet (Low)" },
          { value: "claude-sonnet:high", name: "Claude Sonnet (High)" },
        ],
      },
    ];

    const collapsed = applyModelVariantFamilies(rawOptions, families);
    expect(collapsed).toHaveLength(2);
    expect(collapsed[0]?.configId).toBe("model");
    expect(collapsed[0]?.currentValue).toBe("gemini-3-pro");
    expect(collapsed[0]?.options?.map((o) => o.value)).toEqual(["gemini-3-pro", "claude-sonnet"]);

    const effortOpt = collapsed.find((o) => o.configId === MODEL_VARIANT_EFFORT_CONFIG_ID);
    expect(effortOpt).toBeDefined();
    expect(effortOpt?.category).toBe("thought_level");
    expect(effortOpt?.currentValue).toBe("low");
    expect(effortOpt?.options?.map((o) => o.value)).toEqual(["low", "medium", "high"]);

    const sentCalls: Array<{ configId: string; value: string | boolean }> = [];
    const fakeHandle = {
      setConfigOption: async (configId: string, value: string | boolean) => {
        sentCalls.push({ configId, value });
        return { ok: true, value: {} };
      },
    } as unknown as AcpSessionHandle;

    // Switching synthesized effort resolves to exact raw `<family>:<level>` model ID
    const res1 = await setConfigOptionCompat(
      fakeHandle,
      rawOptions,
      MODEL_VARIANT_EFFORT_CONFIG_ID,
      "high",
      { runtimeId: "antigravity-cli" },
    );
    expect(res1.ok).toBe(true);
    expect(sentCalls[0]).toEqual({ configId: "model", value: "gemini-3-pro:high" });

    // Switching collapsed model family preserves current effort ("high") when available
    const res2 = await setConfigOptionCompat(
      fakeHandle,
      res1.updatedOptions,
      "model",
      "claude-sonnet",
      { runtimeId: "antigravity-cli" },
    );
    expect(res2.ok).toBe(true);
    expect(sentCalls[1]).toEqual({ configId: "model", value: "claude-sonnet:high" });
  });

  test("Antigravity & Codex dialects: handles onSessionEvent provider_notice, childUpdate subagents, normalized command I/O, and dedup", async () => {
    // Normalized command rawInput/rawOutput formatting
    const cmdStart = normalizeSessionUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "cmd-1",
        title: "run_command",
        kind: "execute",
        status: "in_progress",
        rawInput: { command: "git status -sb", cwd: "/repo" },
      },
    });
    expect(cmdStart).toMatchObject({
      type: "tool_call",
      detail: "$ git status -sb\n(cwd: /repo)",
    });

    const cmdEnd = normalizeSessionUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "cmd-1",
        status: "failed",
        rawOutput: { stdout: "fatal: not a git repo\n", exitCode: 128 },
      },
    });
    expect(cmdEnd).toMatchObject({
      type: "tool_call_update",
      detail: "[exit 128]\nfatal: not a git repo",
    });

    // Antigravity child_update -> subagent_update with nested childUpdate
    const subEvent = normalizeAcpSessionEvent({
      type: "subagent_update",
      sessionId: "s1",
      agentId: "child-1",
      parentAgentId: "root-1",
      label: "Researcher",
      childUpdate: {
        sessionUpdate: "tool_call",
        title: "grep_search",
        status: "in_progress",
      },
      raw: {},
    });
    expect(subEvent).toMatchObject({
      type: "subagent_update",
      agentId: "child-1",
      parentAgentId: "root-1",
      childActivity: "grep_search (in_progress)",
    });

    // SessionManager hooks onSessionEvent -> quota_warning alert & deduplicates shared raw payload
    const { db, repo } = createSqliteRepository(":memory:");
    const config = makeBaseConfig();
    const alerts: Array<{ kind: string; message: string }> = [];
    let capturedCallbacks: AcpClientOptions["callbacks"] | undefined;

    const sessionManager = new SessionManager(
      config,
      repo,
      {
        onAsyncAlert: (a) => {
          alerts.push({ kind: a.kind, message: a.message });
        },
      },
      (opts): AcpClientLike => {
        capturedCallbacks = opts.callbacks;
        return {
          isConnected: true,
          currentStatus: "connected",
          initializeResponse: { protocolVersion: 1, agentCapabilities: {} } as any,
          resourceReport: null,
          connect: async () => ({
            ok: true,
            value: { status: "connected", init: { protocolVersion: 1, agentCapabilities: {} } as any },
          }),
          createSession: async () => ({
            ok: true,
            value: {
              sessionId: "acp-agy-1",
              restoreMethod: "new",
              configOptions: [],
              availableCommands: [],
              prompt: async () => ({ ok: true, value: {} }),
              cancel: async () => ({ ok: true, value: undefined }),
              setConfigOption: async () => ({ ok: true, value: {} }),
              getQuota: async () => null,
            } as unknown as AcpSessionHandle,
          }),
          getQuota: async () => null,
          getAvailableCommands: () => [],
          disconnect: async () => undefined,
        };
      },
    );

    const record = repo.createSessionRecord({
      chatId: 1,
      threadId: 0,
      ownerUserId: 1,
      runtimeId: "antigravity-cli",
      workspaceRoot: process.cwd(),
      title: "Antigravity Dialect Test",
    });
    await sessionManager.openOrRestoreSession(record.id);
    expect(capturedCallbacks?.onSessionEvent).toBeDefined();

    // Emit dialect-synthesized quota provider_notice via onSessionEvent
    const resetsAt = Date.now() + 90 * 60_000;
    capturedCallbacks!.onSessionEvent!({
      type: "provider_notice",
      sessionId: "acp-agy-1",
      kind: "quota",
      message: "Individual quota reached on this model",
      resetsAt,
      raw: { sessionId: "acp-agy-1", update: { sessionUpdate: "agent_message_chunk" } },
    });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.kind).toBe("quota_warning");
    expect(alerts[0]?.message).toContain("Individual quota reached");
    expect(alerts[0]?.message).toContain("后重置");

    // Emit context_usage via onSessionEvent (e.g. PromptResponse.usage) and verify dedup with onSessionUpdate
    const sharedRaw = {
      sessionId: "acp-agy-1",
      update: { sessionUpdate: "context_usage", usedTokens: 5500, maxTokens: 100000 },
    };
    let sinkCalls = 0;
    const managed = (sessionManager as any).managed.get(record.id);
    managed.activeTurnSink = {
      onEvent: () => {
        sinkCalls += 1;
      },
    };
    capturedCallbacks!.onSessionEvent!({
      type: "context_usage",
      sessionId: "acp-agy-1",
      usedTokens: 5500,
      maxTokens: 100000,
      cachedReadTokens: 1200,
      raw: sharedRaw,
    });
    capturedCallbacks!.onSessionUpdate!(sharedRaw);
    expect(sinkCalls).toBe(1);
    expect(sessionManager.getRuntimeView(record.id)?.contextUsage).toMatchObject({
      used: 5500,
      size: 100000,
      cachedReadTokens: 1200,
    });

    await sessionManager.disposeAll();
    db.close();
  });

  test("forkSession creates a strictly isolated new SessionRecord with its own AcpClient without archiving parent", async () => {
    const { db, repo } = createSqliteRepository(":memory:");
    const config = makeBaseConfig();
    const eventBus = new AppEventBus();

    const spawnedClients: Array<{ resumeSessionId?: string | null; closedIds: string[] }> = [];
    const forkCalls: Array<Record<string, unknown> | undefined> = [];

    const nativeCaps: AcpAgentCapabilities = {
      loadSession: true,
      resumeSession: true,
      listSessions: true,
      closeSession: true,
      deleteSession: false,
      mcpHttp: true,
      imagePrompts: true,
      audioPrompts: false,
      embeddedContext: true,
      steering: "inject",
      compaction: true,
      compactionInstructions: false,
      fork: "checkpoint",
      rewind: true,
      approvalEnforcement: "provider",
    };

    const sessionManager = new SessionManager(
      config,
      repo,
      {},
      (): AcpClientLike => {
        const tracker: { resumeSessionId?: string | null; closedIds: string[] } = { closedIds: [] };
        spawnedClients.push(tracker);
        return {
          isConnected: true,
          currentStatus: "connected",
          initializeResponse: { protocolVersion: 1, agentCapabilities: {} } as any,
          resourceReport: null,
          capabilities: nativeCaps,
          connect: async () => ({
            ok: true,
            value: { status: "connected", init: { protocolVersion: 1, agentCapabilities: {} } as any },
          }),
          createSession: async (opts) => {
            tracker.resumeSessionId = opts?.resumeSessionId;
            const id = opts?.resumeSessionId ?? `acp-src-${spawnedClients.length}`;
            return {
              ok: true,
              value: {
                sessionId: id,
                restoreMethod: opts?.resumeSessionId ? "resume" : "new",
                configOptions: [],
                availableCommands: [],
                prompt: async () => ({ ok: true, value: {} }),
                cancel: async () => ({ ok: true, value: undefined }),
                setConfigOption: async () => ({ ok: true, value: {} }),
                getQuota: async () => null,
                fork: async (fOpts?: Record<string, unknown>) => {
                  forkCalls.push(fOpts);
                  return {
                    ok: true,
                    value: { sessionId: "acp-forked-99" } as unknown as AcpSessionHandle,
                  };
                },
              } as unknown as AcpSessionHandle,
            };
          },
          closeSession: async (id: string) => {
            tracker.closedIds.push(id);
            return { ok: true, value: undefined };
          },
          getQuota: async () => null,
          getAvailableCommands: () => [],
          disconnect: async () => undefined,
        };
      },
    );

    const runtime = new AcpRuntimeAdapter(config, sessionManager);
    const sessionService = new SessionService({
      config,
      repo,
      runtime,
      workspace: new LocalWorkspaceFsAdapter(config),
      eventBus,
    });

    const source = repo.createSessionRecord({
      chatId: 1,
      threadId: 0,
      ownerUserId: 1,
      runtimeId: "codex-native",
      workspaceRoot: process.cwd(),
      title: "Main Plan",
    });

    const forked = await sessionService.forkSession(source.id, {
      title: "Alt Plan",
      beforeTurnId: "turn-3",
      notifyChannel: false,
    });
    expect(forked.ok).toBe(true);
    if (!forked.ok) throw new Error(forked.error);

    // Fork call forwarded boundary options
    expect(forkCalls).toEqual([{ cwd: process.cwd(), beforeTurnId: "turn-3" }]);
    // Source client closed the forked handle without touching source
    expect(spawnedClients[0]?.closedIds).toEqual(["acp-forked-99"]);
    // Forked session opened in its own isolated AcpClient resuming "acp-forked-99"
    expect(spawnedClients).toHaveLength(2);
    expect(spawnedClients[1]?.resumeSessionId).toBe("acp-forked-99");
    // Source session remains intact & non-archived
    expect(repo.getSessionById(source.id)?.archived).toBe(false);
    expect(forked.record.id).not.toBe(source.id);
    expect(forked.record.acpSessionId).toBe("acp-forked-99");
    expect(forked.record.customTitle).toBe("Alt Plan");

    await sessionManager.disposeAll();
    db.close();
  });

  test("Codex native polish: streams rawOutput.delta incrementally, parses Codex plan & plan delta, preserves option description, and runs /goal + /review RPCs", async () => {
    // 1. Codex incremental outputDelta + TurnStreamCoordinator append
    const d1 = normalizeSessionUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "cmd-stream-1",
        status: "in_progress",
        rawOutput: { delta: "step 1 ok\n" },
      },
    });
    const d2 = normalizeSessionUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "cmd-stream-1",
        status: "in_progress",
        rawOutput: { delta: "step 2 ok\n" },
      },
    });
    expect(d1).toMatchObject({ type: "tool_call_update", detailDelta: "step 1 ok\n" });

    const deltas: any[] = [];
    const coord = new TurnStreamCoordinator({
      view: {
        record: { id: "sess-codex", showThinking: true, showTools: true, approvalMode: "auto_all" },
        runtimeName: "Codex (Native)",
        meta: { modelLabel: "gpt-5", thinkingLabel: "high", modeLabel: "default" },
        contextUsage: null,
      } as any,
      userPrompt: "run tests",
      onLiveDelta: (d) => deltas.push(d),
    });
    if (d1) coord.onEvent(d1);
    if (d2) coord.onEvent(d2);
    expect(deltas[deltas.length - 1]?.tools?.[0]?.detail).toBe("step 1 ok\nstep 2 ok\n");

    // 2. Codex TurnPlanUpdatedNotification (plan: [{ step, status }]) + PlanDeltaNotification
    expect(
      normalizeSessionUpdate({
        sessionId: "s1",
        update: {
          sessionUpdate: "plan",
          plan: [
            { step: "Inspect schemas", status: "completed" },
            { step: "Add RPC routes", status: "in_progress" },
          ],
        },
      }),
    ).toEqual({
      type: "plan_update",
      sessionId: "s1",
      entries: [
        { content: "Inspect schemas", status: "completed", priority: undefined },
        { content: "Add RPC routes", status: "in_progress", priority: undefined },
      ],
    });
    expect(
      normalizeSessionUpdate({
        sessionId: "s1",
        update: { sessionUpdate: "plan", delta: "Refining plan..." },
      }),
    ).toEqual({
      type: "thought_delta",
      sessionId: "s1",
      text: "Refining plan...",
    });

    // 3. Option description preserved through PermissionCoordinator
    const { db, repo } = createSqliteRepository(":memory:");
    const config = makeBaseConfig();
    const eventBus = new AppEventBus();
    const permCoordinator = new PermissionCoordinator({ repo, eventBus });

    const rpcCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const sessionManager = new SessionManager(
      config,
      repo,
      { onPermissionPrompt: (req) => permCoordinator.promptUser(req) },
      (): AcpClientLike => ({
        isConnected: true,
        currentStatus: "connected",
        initializeResponse: { protocolVersion: 1, agentCapabilities: {} } as any,
        resourceReport: null,
        connect: async () => ({
          ok: true,
          value: { status: "connected", init: { protocolVersion: 1, agentCapabilities: {} } as any },
        }),
        createSession: async () => ({
          ok: true,
          value: {
            sessionId: "codex-thread-42",
            restoreMethod: "new",
            configOptions: [],
            availableCommands: [],
            prompt: async () => ({ ok: true, value: {} }),
            cancel: async () => ({ ok: true, value: undefined }),
            setConfigOption: async () => ({ ok: true, value: {} }),
            getQuota: async () => null,
          } as unknown as AcpSessionHandle,
        }),
        requestAgent: async (method: string, params?: Record<string, unknown>) => {
          rpcCalls.push({ method, params });
          if (method === "thread/goal/set") {
            return {
              ok: true,
              value: { goal: { objective: String(params?.objective ?? ""), status: "active" } },
            };
          }
          if (method === "thread/goal/get") {
            return {
              ok: true,
              value: { goal: { objective: "Ship review", status: "active" } },
            };
          }
          if (method === "thread/goal/clear") {
            return { ok: true, value: { cleared: true } };
          }
          if (method === "review/start") {
            return { ok: true, value: { started: true } };
          }
          return { ok: false, error: { code: "ACP_UNSUPPORTED", message: "unsupported" } };
        },
        getQuota: async () => null,
        getAvailableCommands: () => [],
        disconnect: async () => undefined,
      }),
    );

    const runtime = new AcpRuntimeAdapter(config, sessionManager);
    const sessionService = new SessionService({
      config,
      repo,
      runtime,
      workspace: new LocalWorkspaceFsAdapter(config),
      eventBus,
    });

    const record = repo.createSessionRecord({
      chatId: 1,
      threadId: 0,
      ownerUserId: 1,
      runtimeId: "codex-native",
      workspaceRoot: process.cwd(),
      title: "Codex Native RPCs",
    });

    // Verify option description on interactive question
    const ac = new AbortController();
    const p = permCoordinator.promptUser({
      sessionId: record.id,
      toolCall: { id: "interaction_9", title: "Pick DB", kind: "other" },
      params: {
        options: [
          { optionId: "sqlite", name: "SQLite", description: "Embedded zero-config file DB" },
          { optionId: "pg", name: "Postgres", description: "Networked relational server" },
        ],
      },
      signal: ac.signal,
      requestKind: "question",
      nonAutoApprovable: true,
    });
    const pending = permCoordinator.listPendingForSession(record.id);
    expect(pending[0]?.options[0]?.description).toBe("Embedded zero-config file DB");
    permCoordinator.resolvePermission(pending[0]!.token, { optionId: "sqlite" });
    expect(await p).toEqual({ outcome: "selected", optionId: "sqlite" });

    // Verify /goal set, get, clear & /review RPC payloads match Codex 0.173.0 schema
    const setRes = await sessionService.setThreadGoal(record.id, { objective: "Ship review" });
    expect(setRes.ok).toBe(true);
    if (setRes.ok) {
      expect(setRes.goal?.objective).toBe("Ship review");
      expect(setRes.view?.threadGoal?.objective).toBe("Ship review");
    }

    const getRes = await sessionService.getThreadGoal(record.id);
    expect(getRes.ok).toBe(true);

    const clearRes = await sessionService.clearThreadGoal(record.id);
    expect(clearRes.ok).toBe(true);
    if (clearRes.ok) {
      expect(clearRes.view?.threadGoal).toBeNull();
    }

    const revRes = await sessionService.startCodeReview(record.id, {
      type: "baseBranch",
      branch: "main",
    });
    expect(revRes.ok).toBe(true);

    expect(rpcCalls).toEqual([
      {
        method: "thread/goal/set",
        params: { threadId: "codex-thread-42", origin: "user", objective: "Ship review" },
      },
      {
        method: "thread/goal/get",
        params: { threadId: "codex-thread-42" },
      },
      {
        method: "thread/goal/clear",
        params: { threadId: "codex-thread-42", origin: "user" },
      },
      {
        method: "review/start",
        params: {
          threadId: "codex-thread-42",
          target: { type: "baseBranch", branch: "main" },
          delivery: "inline",
        },
      },
    ]);

    await sessionManager.disposeAll();
    db.close();
  });
});
