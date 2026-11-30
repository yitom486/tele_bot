import { describe, expect, test } from "bun:test";
import {
  TELEGRAM_WIDGET_MAX_COMPRESSED,
  TELEGRAM_WIDGET_MAX_DATA_BYTES,
  TELEGRAM_WIDGET_MAX_REQUEST_BYTES,
  TELEGRAM_WIDGET_MAX_UNCOMPRESSED,
  TELEGRAM_WIDGET_SAFE_COMPRESSED_TARGET,
} from "../src/telegram/bot-api-10";
import {
  encodeWidgetState,
  isValidWidgetAction,
  measureControlPanelWidget,
  nextApprovalMode,
} from "../src/telegram/widget-panel";
import type { SessionRuntimeView } from "../src/acp/session-manager";

describe("Bot API 10.4 Interactive Control Panel Widget", () => {
  test("HTML payload fits strictly inside Telegram Widget zlib-9 and uncompressed limits", () => {
    const metrics = measureControlPanelWidget();
    expect(metrics.uncompressedBytes).toBeLessThanOrEqual(TELEGRAM_WIDGET_MAX_UNCOMPRESSED);
    expect(metrics.compressedBytes).toBeLessThanOrEqual(TELEGRAM_WIDGET_MAX_COMPRESSED);
    expect(metrics.compressedBytes).toBeLessThanOrEqual(TELEGRAM_WIDGET_SAFE_COMPRESSED_TARGET);
    expect(metrics.withinHardLimit).toBe(true);
    expect(metrics.withinSafeTarget).toBe(true);
  });

  test("encodeWidgetState stays under 1024 bytes even with long names", () => {
    const mockView: SessionRuntimeView = {
      record: {
        id: "12345678-1234-1234-1234-123456789012",
        channel: "telegram",
        externalChatId: "1",
        externalThreadId: "2",
        ownerPrincipalId: "telegram:1",
        channelMetaJson: null,
        chatId: 1,
        ownerUserId: 1,
        threadId: 2,
        runtimeId: "antigravity-cli",
        workspaceRoot: "/home/user/projects/very-long-workspace-folder-name-that-might-overflow",
        acpSessionId: "acp-1",
        title: "Title",
        approvalMode: "auto_all",
        codeMode: "off",
        showThinking: true,
        showTools: true,
        configSnapshotJson: null,
        capabilitiesJson: null,
        statusMessageId: null,
        widgetMessageId: 10,
        archived: false,
        customTitle: null,
        agentTitle: null,
        titleLocked: false,
        createdAt: 0,
        updatedAt: 0,
      },
      runtimeName: "Antigravity Long Runtime Name",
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
        modelLabel: "gemini-3.5-pro-experimental-very-long-model-identifier-001",
        thinkingLabel: "xhigh",
        modeLabel: "autonomous",
      },
      availableCommands: [],
      quota: {
        runtimeId: "antigravity-cli",
        primaryWindow: { label: "5h", percentLeft: 88, resetsAt: "Resets in 2h 15m" },
        secondaryWindow: { label: "weekly", percentLeft: 92 },
        updatedAt: Date.now(),
      },
      contextUsage: null,
      resourceReport: null,
      lastActivityAt: Date.now(),
    };

    const encoded = encodeWidgetState(mockView);
    expect(Buffer.byteLength(encoded, "utf8")).toBeLessThanOrEqual(TELEGRAM_WIDGET_MAX_DATA_BYTES);
    const parsed = JSON.parse(encoded) as Record<string, unknown>;
    expect(parsed.ap).toBe("auto_all");
    expect(parsed.q5).toBe(88);
    expect(parsed.qw).toBe(92);
  });

  test("widget actions stay under 64 bytes and approval cycling works", () => {
    const actions = ["ap:next", "q:ref", "m:open", "c:open", "t:stop", "s:reconn"];
    for (const a of actions) {
      expect(isValidWidgetAction(a)).toBe(true);
      expect(Buffer.byteLength(a, "utf8")).toBeLessThanOrEqual(TELEGRAM_WIDGET_MAX_REQUEST_BYTES);
    }
    expect(nextApprovalMode("auto_all")).toBe("auto_readonly");
    expect(nextApprovalMode("auto_readonly")).toBe("ask");
    expect(nextApprovalMode("ask")).toBe("auto_all");
  });
});
