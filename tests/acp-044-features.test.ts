import { describe, expect, test } from "bun:test";
import type { AcpAgentQuota, AcpClientOptions, AcpSessionHandle } from "@yitom/acp-client";
import {
  extractSessionMeta,
  probeQuotaCompat,
  setConfigOptionCompat,
} from "../src/acp/compatibility";
import { checkRuntimeAvailability } from "../src/acp/runtime-catalog";
import { SessionManager, type AcpClientLike } from "../src/acp/session-manager";
import { AcpRuntimeAdapter } from "../src/adapters/acp-runtime.adapter";
import { LocalWorkspaceFsAdapter } from "../src/adapters/local-workspace.adapter";
import { createSqliteRepository } from "../src/adapters/sqlite-repository.adapter";
import { AppEventBus } from "../src/application/event-bus";
import { SessionService } from "../src/application/session-service";
import { AppConfigSchema } from "../src/config/schema";
import {
  formatQuotaResetTime,
  formatQuotaStatusLabel,
  formatQuotaWindowTitle,
  parseResetTimestampMs,
} from "../src/shared/quota-format";
import { buildQuotaRichMessage, buildStatusRichMessage } from "../src/telegram/rich-renderer";
import { encodeWidgetState, measureControlPanelWidget } from "../src/telegram/widget-panel";

function makeBaseConfig() {
  return AppConfigSchema.parse({
    telegram: { botToken: "test-token", allowedUserIds: [1] },
    workspaces: { defaultWorkspace: process.cwd() },
    runtimes: {
      defaultRuntime: "codex-native",
      enabled: ["antigravity-cli", "codex-native", "claude-native", "opencode-v2"],
    },
  });
}

describe("@yitom/acp-client@0.4.4 upgrade integration", () => {
  test("quota-format parses ISO/RFC/Unix resetsAt and preserves legacy strings", () => {
    const now = Date.parse("2026-12-04T08:00:00.000Z");

    expect(parseResetTimestampMs("2026-12-04T08:00:30.000Z")).toBe(now + 30_000);
    expect(parseResetTimestampMs(Math.floor((now + 30_000) / 1000))).toBe(now + 30_000);
    expect(parseResetTimestampMs(now + 90_000)).toBe(now + 90_000);
    expect(parseResetTimestampMs("14:30")).toBeNull();
    expect(parseResetTimestampMs("Resets in 2h 15m")).toBeNull();
    expect(parseResetTimestampMs(0)).toBeNull();

    expect(formatQuotaResetTime("2026-12-04T08:00:30.000Z", { compact: true, nowMs: now })).toBe(
      "<1m",
    );
    expect(formatQuotaResetTime("2026-12-04T08:00:30.000Z", { nowMs: now })).toBe("1分钟内重置");

    expect(formatQuotaResetTime("2026-12-04T10:15:00.000Z", { compact: true, nowMs: now })).toBe(
      "2h15m",
    );
    expect(formatQuotaResetTime("2026-12-04T10:15:00.000Z", { nowMs: now })).toContain("2h15m后 (");

    expect(formatQuotaResetTime("2026-12-07T14:00:00.000Z", { compact: true, nowMs: now })).toBe(
      "3d6h",
    );
    expect(formatQuotaResetTime("2026-12-07T14:00:00.000Z", { nowMs: now })).toContain(
      "3天6小时后 (",
    );

    expect(formatQuotaResetTime("2026-12-04T07:59:00.000Z", { compact: true, nowMs: now })).toBe(
      "已重置",
    );
    expect(formatQuotaResetTime("2026-12-04T07:59:00.000Z", { nowMs: now })).toBe("即将重置");
    expect(formatQuotaResetTime("Resets in 2h 15m", { compact: true, nowMs: now })).toBe(
      "Resets in 2h 15m",
    );

    expect(formatQuotaWindowTitle({ label: "5h limit" })).toBe("5h limit");
    expect(formatQuotaWindowTitle({ group: "Gemini Models", label: "5h limit" })).toBe(
      "Gemini Models · 5h limit",
    );
    expect(formatQuotaStatusLabel("unavailable")).toBe("暂不可用");
    expect(formatQuotaStatusLabel("warning")).toBe("预警");
    expect(formatQuotaStatusLabel("exhausted")).toBe("已耗尽");
  });

  test("0.4.2 native modes: routes synthesized mode via setMode first and preserves mode on model change", async () => {
    const calls: string[] = [];
    const sessionModes = {
      currentModeId: "auto",
      availableModes: [
        { id: "read-only", name: "Read Only" },
        { id: "auto", name: "Auto" },
        { id: "full-access", name: "Full Access" },
      ],
    };

    const fakeHandle = {
      sessionId: "codex-thread-1",
      restoreMethod: "new",
      modes: sessionModes,
      configOptions: [
        {
          configId: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "gpt-5.4",
          options: [
            { value: "gpt-5.4", name: "GPT-5.4" },
            { value: "gpt-5.3-codex", name: "GPT-5.3 Codex" },
          ],
        },
        {
          configId: "fast",
          name: "Fast",
          type: "boolean",
          currentValue: false,
        },
        {
          configId: "collaboration_mode",
          name: "Collaboration Mode",
          type: "select",
          currentValue: "default",
          options: [
            { value: "default", name: "Code" },
            { value: "plan", name: "Plan" },
          ],
        },
      ],
      availableCommands: [],
      prompt: async () => ({ ok: true, value: {} }),
      cancel: async () => ({ ok: true, value: undefined }),
      setMode: async (modeId: string) => {
        calls.push(`setMode:${modeId}`);
        return { ok: true, value: {} };
      },
      setConfigOption: async (configId: string, value: string | boolean) => {
        calls.push(`setConfigOption:${configId}=${String(value)}`);
        return {
          ok: true,
          value: {
            configOptions: [
              {
                configId: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: configId === "model" ? String(value) : "gpt-5.4",
                options: [
                  { value: "gpt-5.4", name: "GPT-5.4" },
                  { value: "gpt-5.3-codex", name: "GPT-5.3 Codex" },
                ],
              },
              {
                configId: "fast",
                name: "Fast",
                type: "boolean",
                currentValue: configId === "fast" ? Boolean(value) : false,
              },
              {
                configId: "collaboration_mode",
                name: "Collaboration Mode",
                type: "select",
                currentValue: configId === "collaboration_mode" ? String(value) : "default",
                options: [
                  { value: "default", name: "Code" },
                  { value: "plan", name: "Plan" },
                ],
              },
            ],
          },
        };
      },
    } as unknown as AcpSessionHandle;

    const { repo } = createSqliteRepository(":memory:");
    let capturedCallbacks: AcpClientOptions["callbacks"] | undefined;
    let metaChangedCount = 0;

    const manager = new SessionManager(
      makeBaseConfig(),
      repo,
      {
        onConfigOrMetaChanged: () => {
          metaChangedCount += 1;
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
            value: {
              status: "connected",
              init: { protocolVersion: 1, agentCapabilities: {} } as any,
            },
          }),
          createSession: async () => ({ ok: true, value: fakeHandle }),
          getQuota: async () => null,
          getAvailableCommands: () => [],
          disconnect: async () => undefined,
        };
      },
    );

    const session = repo.createSessionRecord({
      chatId: 1,
      ownerUserId: 1,
      threadId: 101,
      runtimeId: "codex-native",
      workspaceRoot: process.cwd(),
      title: "codex-native-modes",
    });

    const openRes = await manager.openOrRestoreSession(session.id);
    expect(openRes.ok).toBe(true);
    expect(openRes.ok && openRes.value.meta.modeLabel).toBe("Auto");

    const initialMeta = extractSessionMeta(openRes.ok ? openRes.value.configOptions : []);
    expect(initialMeta.otherOptions.map((o) => o.configId)).toEqual(["fast", "collaboration_mode"]);

    // Switching mode must invoke setMode directly, NOT setConfigOption("mode", ...)
    const modeRes = await manager.setConfigOption(session.id, "mode", "full-access");
    expect(modeRes.ok).toBe(true);
    expect(calls).toEqual(["setMode:full-access"]);
    expect(modeRes.ok && modeRes.value.meta.modeLabel).toBe("Full Access");

    // Switching model / fast / collaboration_mode returns server configOptions without `mode`,
    // yet synthesized `mode` must remain preserved at "Full Access"
    const modelRes = await manager.setConfigOption(session.id, "model", "gpt-5.3-codex");
    expect(modelRes.ok).toBe(true);
    expect(modelRes.ok && modelRes.value.meta.modelLabel).toBe("GPT-5.3 Codex");
    expect(modelRes.ok && modelRes.value.meta.modeLabel).toBe("Full Access");

    const fastRes = await manager.setConfigOption(session.id, "fast", true);
    expect(fastRes.ok).toBe(true);
    expect(
      fastRes.ok && fastRes.value.meta.otherOptions.find((o) => o.configId === "fast")?.currentValue,
    ).toBe(true);
    expect(fastRes.ok && fastRes.value.meta.modeLabel).toBe("Full Access");

    const collabRes = await manager.setConfigOption(session.id, "collaboration_mode", "plan");
    expect(collabRes.ok).toBe(true);
    expect(
      collabRes.ok &&
        collabRes.value.meta.otherOptions.find((o) => o.configId === "collaboration_mode")
          ?.currentValue,
    ).toBe("plan");

    // current_mode_update event keeps mode synchronized
    capturedCallbacks?.onSessionUpdate?.({
      sessionId: "codex-thread-1",
      update: { sessionUpdate: "current_mode_update", currentModeId: "read-only" },
    });
    expect(manager.getRuntimeView(session.id)?.meta.modeLabel).toBe("Read Only");
    expect(metaChangedCount).toBeGreaterThan(0);

    // Direct setConfigOptionCompat guard check
    const directModeRes = await setConfigOptionCompat(fakeHandle, [], "mode", "auto", {
      sessionModes,
      preferSetModeForModeOption: true,
    });
    expect(directModeRes.ok).toBe(true);
    expect(calls[calls.length - 1]).toBe("setMode:auto");

    await manager.disposeAll();
  });

  test("0.4.3 zero-spawn runtime discovery surfaces availability & launchKind and respects override.command", () => {
    const config = makeBaseConfig();
    const codexAvail = checkRuntimeAvailability("codex-native", config);
    expect(codexAvail).not.toBeNull();
    expect(codexAvail?.launchKind).toBe("native-cli");
    expect(codexAvail?.availability).toBeDefined();

    const missingConfig = AppConfigSchema.parse({
      telegram: { botToken: "test-token", allowedUserIds: [1] },
      workspaces: { defaultWorkspace: process.cwd() },
      runtimes: {
        defaultRuntime: "codex-native",
        enabled: ["codex-native"],
        overrides: {
          "codex-native": {
            command: "/definitely/missing/binary/codex-nonexistent",
          },
        },
      },
    });
    const missingAvail = checkRuntimeAvailability("codex-native", missingConfig);
    expect(missingAvail?.commandFound).toBe(false);
    expect(missingAvail?.availability).toBe("not_installed");

    const { repo } = createSqliteRepository(":memory:");
    const manager = new SessionManager(config, repo);
    const adapter = new AcpRuntimeAdapter(config, manager);
    const catalog = adapter.listRuntimeCatalog();
    const codexItem = catalog.find((r) => r.id === "codex-native");
    expect(codexItem?.launchKind).toBe("native-cli");
    expect(codexItem?.availability).toBeDefined();
  });

  test("0.4.4 probeQuotaCompat & SessionManager: non-blocking open, idle refresh, dedup, and unavailable suppression", async () => {
    const receivedQuotaOpts: unknown[] = [];
    const mockClientNull = {
      getQuota: async (arg: unknown) => {
        receivedQuotaOpts.push(arg);
        return null;
      },
    };

    // Mock returning null must NOT fall back to real local CLI probing
    const nullResult = await probeQuotaCompat(mockClientNull, "codex-native", "s-1", {
      force: true,
      env: { CUSTOM_ENV: "1" },
    });
    expect(nullResult).toBeNull();
    expect(receivedQuotaOpts).toEqual([
      { sessionId: "s-1", force: true, env: { CUSTOM_ENV: "1" } },
    ]);

    // Disconnected fallback on unknown runtime returns null safely without error
    expect(await probeQuotaCompat(null, "unknown-nonexistent-runtime")).toBeNull();

    // Non-blocking initial quota probe + late update + refresh dedup + unavailable suppression
    const { repo } = createSqliteRepository(":memory:");
    const alerts: Array<{ sessionId: string; kind: string; message: string }> = [];
    let metaUpdates = 0;
    let getQuotaCalls = 0;
    let quotaMode: "slow_ok" | "unavailable" = "slow_ok";

    const manager = new SessionManager(
      makeBaseConfig(),
      repo,
      {
        onAsyncAlert: (a) => {
          alerts.push({ sessionId: a.sessionId, kind: a.kind, message: a.message });
        },
        onConfigOrMetaChanged: () => {
          metaUpdates += 1;
        },
      },
      (): AcpClientLike => ({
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
            sessionId: "acp-quota-1",
            restoreMethod: "new",
            configOptions: [],
            availableCommands: [],
            prompt: async () => ({ ok: true, value: {} }),
            cancel: async () => ({ ok: true, value: undefined }),
            setConfigOption: async () => ({ ok: true, value: {} }),
          } as unknown as AcpSessionHandle,
        }),
        getQuota: async (): Promise<AcpAgentQuota | null> => {
          getQuotaCalls += 1;
          if (quotaMode === "slow_ok") {
            await new Promise((r) => setTimeout(r, 600));
            return {
              runtimeId: "codex-native",
              provider: "OpenAI",
              status: "ok",
              primaryWindow: {
                label: "5h limit",
                percentLeft: 82,
                resetsAt: "2026-12-04T12:00:00.000Z",
              },
              updatedAt: Date.now(),
            };
          }
          await new Promise((r) => setTimeout(r, 40));
          return {
            runtimeId: "codex-native",
            provider: "Anthropic / Claude Code",
            status: "unavailable",
            message: "当前使用自定义 ANTHROPIC_BASE_URL，不查询官方订阅额度",
            updatedAt: Date.now(),
          };
        },
        getAvailableCommands: () => [],
        disconnect: async () => undefined,
      }),
    );

    const s1 = repo.createSessionRecord({
      chatId: 1,
      ownerUserId: 1,
      threadId: 201,
      runtimeId: "codex-native",
      workspaceRoot: process.cwd(),
      title: "quota-nonblocking",
    });

    const t0 = Date.now();
    const openRes = await manager.openOrRestoreSession(s1.id);
    const elapsedMs = Date.now() - t0;
    expect(openRes.ok).toBe(true);
    expect(elapsedMs).toBeLessThan(550);
    // Initial quota was slower than 350ms, so it returns quickly first then populates asynchronously
    expect(manager.getRuntimeView(s1.id)?.quota).toBeNull();

    await new Promise((r) => setTimeout(r, 350));
    expect(manager.getRuntimeView(s1.id)?.quota?.primaryWindow?.percentLeft).toBe(82);
    expect(metaUpdates).toBeGreaterThan(0);

    // Concurrent refreshQuota calls coalesce into a single getQuota call
    quotaMode = "unavailable";
    const beforeCalls = getQuotaCalls;
    const [qA, qB] = await Promise.all([
      manager.refreshQuota(s1.id),
      manager.refreshQuota(s1.id),
    ]);
    expect(getQuotaCalls - beforeCalls).toBe(1);
    expect(qA?.status).toBe("unavailable");
    expect(qB?.status).toBe("unavailable");
    // `unavailable` must NOT trigger quota_warning alerts
    expect(alerts.filter((a) => a.kind === "quota_warning")).toHaveLength(0);

    // SessionService.refreshQuota on an idle session does not cold-start ACP client
    const idleSession = repo.createSessionRecord({
      chatId: 1,
      ownerUserId: 1,
      threadId: 202,
      runtimeId: "unknown-idle-runtime",
      workspaceRoot: process.cwd(),
      title: "idle-quota",
    });
    let openCalls = 0;
    const service = new SessionService({
      config: makeBaseConfig(),
      repo,
      workspace: new LocalWorkspaceFsAdapter(makeBaseConfig()),
      runtime: {
        ...new AcpRuntimeAdapter(makeBaseConfig(), manager),
        openOrRestoreSession: async () => {
          openCalls += 1;
          return { ok: false, error: { code: "ACP_UNSUPPORTED", message: "should not open" } };
        },
        refreshQuota: (id: string) => manager.refreshQuota(id),
        getRuntimeView: (id: string) => manager.getRuntimeView(id),
      } as any,
      eventBus: new AppEventBus(),
    });
    await service.refreshQuota(idleSession.id);
    expect(openCalls).toBe(0);

    await manager.disposeAll();
  });

  test("Telegram cards & Widget format ISO resetsAt, multi-pool extraWindows, and unavailable status", () => {
    const future5h = new Date(Date.now() + 2 * 3_600_000 + 15 * 60_000).toISOString();
    const future7d = new Date(Date.now() + 4 * 86_400_000).toISOString();

    const agyQuota: AcpAgentQuota = {
      runtimeId: "antigravity-cli",
      provider: "Antigravity",
      status: "ok",
      primaryWindow: {
        group: "Gemini Models",
        label: "5h limit",
        percentLeft: 91,
        resetsAt: future5h,
      },
      secondaryWindow: {
        group: "Gemini Models",
        label: "Weekly limit",
        percentLeft: 76,
        resetsAt: future7d,
      },
      extraWindows: [
        {
          group: "Claude and GPT models",
          label: "5h limit",
          percentLeft: 64,
          resetsAt: future5h,
        },
      ],
      updatedAt: Date.now(),
    };

    const quotaCard = buildQuotaRichMessage("Antigravity", agyQuota, true);
    expect(quotaCard.fallbackPlain).toContain("Gemini Models · 5h limit");
    expect(quotaCard.fallbackPlain).toContain("Claude and GPT models · 5h limit");
    expect(quotaCard.fallbackPlain).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(JSON.stringify(quotaCard.richMessage.blocks)).toContain("正常");

    const unavailableQuota: AcpAgentQuota = {
      runtimeId: "claude-native",
      provider: "Anthropic / Claude Code",
      status: "unavailable",
      message: "当前使用自定义 ANTHROPIC_BASE_URL，不查询官方订阅额度",
      updatedAt: Date.now(),
    };

    const statusView: any = {
      record: {
        id: "s-status-1",
        channel: "telegram",
        externalChatId: "1",
        externalThreadId: "2",
        ownerPrincipalId: "telegram:1",
        channelMetaJson: null,
        chatId: 1,
        ownerUserId: 1,
        threadId: 2,
        runtimeId: "antigravity-cli",
        workspaceRoot: "/tmp/ws",
        acpSessionId: "acp-1",
        title: "Demo",
        approvalMode: "auto_all",
        codeMode: "off",
        showThinking: true,
        showTools: true,
        configSnapshotJson: null,
        capabilitiesJson: null,
        statusMessageId: null,
        widgetMessageId: null,
        archived: false,
        customTitle: null,
        agentTitle: null,
        titleLocked: false,
        createdAt: 0,
        updatedAt: 0,
      },
      runtimeName: "Antigravity",
      connectionStatus: "connected",
      isTurnRunning: false,
      capabilities: {
        runtimeId: "antigravity-cli",
        protocolVersion: 1,
        supportsResume: true,
        supportsLoad: true,
        supportsImages: true,
        supportsAudio: false,
        supportsEmbeddedContext: false,
        supportsCodeMode: false,
        supportsConfigOptions: true,
        supportsModelSwitch: true,
        supportsThinkingSwitch: true,
        supportsModeSwitch: true,
        supportsSlashCommands: true,
        supportsQuota: true,
        authMethods: [],
      },
      configOptions: [],
      meta: {
        otherOptions: [],
        modelLabel: "Gemini 4 Neon",
        thinkingLabel: "High",
        modeLabel: "Auto",
      },
      availableCommands: [],
      quota: agyQuota,
      contextUsage: null,
      resourceReport: null,
      lastActivityAt: Date.now(),
    };

    const widgetJson = encodeWidgetState(statusView);
    const widgetParsed = JSON.parse(widgetJson) as Record<string, unknown>;
    expect(typeof widgetParsed.q5r).toBe("string");
    expect(String(widgetParsed.q5r)).not.toContain("2026-");

    const statusCard = buildStatusRichMessage(statusView);
    expect(statusCard.fallbackPlain).toContain("Gemini Models · 5h limit: 91% 剩余");
    expect(statusCard.fallbackPlain).not.toContain("2026-");

    const unavailStatusCard = buildStatusRichMessage({ ...statusView, quota: unavailableQuota });
    expect(unavailStatusCard.fallbackPlain).toContain("自定义 ANTHROPIC_BASE_URL");

    const metrics = measureControlPanelWidget();
    expect(metrics.withinHardLimit).toBe(true);
    expect(metrics.withinSafeTarget).toBe(true);
  });
});
