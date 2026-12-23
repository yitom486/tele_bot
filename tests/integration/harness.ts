import { createHmac } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcpAgentQuota, AcpClientOptions, AcpConfigOption, AcpSessionHandle, AcpPromptContentBlock } from "@yitom/acp-client";
import { Bot } from "grammy";
import type { Update } from "@grammyjs/types";
import type { AcpClientLike, QuotaProbe } from "../../src/acp/session-manager";
import { createAppContainer, type AppContainer } from "../../src/bootstrap/container";
import type { z } from "zod";
import { AppConfigSchema, type AppConfig, type OperationsSchema } from "../../src/config/schema";
import type { WebRtcRelayPort } from "../../src/ports/outbound";
import type { WebAppRealtimeEvent } from "../../src/shared/contracts";

// The injected client owns the fixture account. Never probe the host when disconnected.
export const fixtureQuota: QuotaProbe = async (client, _runtimeId, sessionId, options) =>
  client ? client.getQuota({ sessionId, ...options }) : null;

export interface RecordedBotApiCall {
  method: string;
  payload: Record<string, unknown>;
}

export interface FakeAcpPromptScript {
  thoughtText?: string;
  toolCall?: {
    id: string;
    title: string;
    kind: "read" | "execute";
    detail?: string;
    requirePermission?: boolean;
  };
  answerChunks?: string[];
  outputImage?: { mimeType: string; data: string };
  usage?: { used: number; size: number; turnSpend?: import("../../src/shared/contracts").TurnSpendDto };
  sessionTitle?: string;
  waitForGate?: boolean;
}

export interface SpawnedFakeClientRecord {
  id: string;
  runtimeId: string;
  cwd: string;
  acpSessionId: string;
  prompts: string[];
  promptBlocks: AcpPromptContentBlock[][];
  promptImages: Array<Array<{ mimeType: string; data: string }>>;
  configUpdates: Array<{ configId: string; value: string | boolean }>;
  cancelledCount: number;
  quotaCalls: number;
  disconnectedReasons: string[];
  mcpServers?: unknown[];
}

export class FakeAcpController {
  readonly spawned: SpawnedFakeClientRecord[] = [];
  rejectMcp = false;
  onSteer?: (text: string, blocks?: AcpPromptContentBlock[]) => void;
  supportsImages = true;
  failNextConnect: string | null = null;
  nextScript: FakeAcpPromptScript = { answerChunks: ["Default mock answer."] };
  quotaValue: AcpAgentQuota = {
    runtimeId: "antigravity-cli",
    status: "ok",
    updatedAt: Date.now(),
    account: { plan: "Pro", email: "test@example.com" },
    primaryWindow: { label: "5-Hour Limit", percentLeft: 88, resetsAt: "in 3h" },
  };
  private pendingGateResolve: (() => void) | null = null;
  private gateEnteredResolve: (() => void) | null = null;
  private gateEnteredPromise: Promise<void> | null = null;

  resetGate(): void {
    this.pendingGateResolve = null;
    this.gateEnteredPromise = new Promise<void>((resolve) => {
      this.gateEnteredResolve = resolve;
    });
  }

  async waitUntilGateEntered(): Promise<void> {
    if (this.gateEnteredPromise) {
      await this.gateEnteredPromise;
    }
  }

  releaseGate(): void {
    this.pendingGateResolve?.();
    this.pendingGateResolve = null;
  }

  createFactory() {
    const controller = this;
    return (opts: AcpClientOptions): AcpClientLike => {
      const idx = controller.spawned.length + 1;
      let acpSessionId = `acp-sess-${idx}`;
      const runtimeId =
        typeof opts.runtime === "string" ? opts.runtime : opts.runtime?.id ?? "unknown";
      const cwd = opts.workspaceRoot ?? "";
      const record: SpawnedFakeClientRecord = {
        id: `fake-client-${idx}`,
        runtimeId,
        cwd,
        acpSessionId,
        prompts: [],
        promptBlocks: [],
        promptImages: [],
        configUpdates: [],
        cancelledCount: 0,
        quotaCalls: 0,
        disconnectedReasons: [],
      };
      controller.spawned.push(record);

      let connected = false;
      let abortedByCancel = false;
      const configOptions: AcpConfigOption[] = [
        {
          configId: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "gemini-4-neon",
          options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "claude-opus-5.5", name: "Claude Opus 5.5" },
          ],
        },
        {
          configId: "thinking_level",
          name: "Thinking",
          category: "thought_level",
          type: "select",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
      ];

      const emitUpdate = (update: Record<string, unknown>) => {
        opts.callbacks?.onSessionUpdate?.({ sessionId: acpSessionId, update });
      };

      const handle = {
        sessionId: acpSessionId,
        restoreMethod: "new",
        ...(controller.rejectMcp && { openReport: {
          sessionId: acpSessionId, requestedSessionId: null, restoreMethod: "new",
          sessionRestored: false, restoreAttempts: [], mcpStatus: "not_accepted",
        } }),
        ...(controller.onSteer && {
          controls: { steering: "inject" },
          async steer(text: string, options?: { blocks?: AcpPromptContentBlock[] }) {
            controller.onSteer?.(text, options?.blocks);
            return { ok: true, value: {} };
          },
        }),
        get configOptions() {
          return configOptions.map((o) => ({ ...o }));
        },
        availableCommands: [{ name: "summarize", description: "Summarize repo" }],
        async prompt(text: string, promptOpts?: { images?: Array<{ mimeType: string; data: string }>; blocks?: AcpPromptContentBlock[] }) {
          record.prompts.push(text);
          record.promptBlocks.push(promptOpts?.blocks ?? []);
          record.promptImages.push(promptOpts?.images ?? []);
          abortedByCancel = false;
          const script = { ...controller.nextScript };

          if (script.sessionTitle) {
            emitUpdate({ sessionUpdate: "session_info_update", title: script.sessionTitle });
          }

          if (script.thoughtText) {
            emitUpdate({
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: script.thoughtText },
            });
          }

          if (script.toolCall) {
            emitUpdate({
              sessionUpdate: "tool_call",
              toolCallId: script.toolCall.id,
              title: script.toolCall.title,
              kind: script.toolCall.kind,
              status: "in_progress",
            });

            if (script.toolCall.requirePermission) {
              const permOutcome = await opts.callbacks?.onPermissionRequest?.({
                sessionId: acpSessionId,
                toolCall: {
                  id: script.toolCall.id,
                  title: script.toolCall.title,
                  kind: script.toolCall.kind,
                },
                params: {
                  toolCall: { rawInput: { command: "rm -rf /tmp/demo" } },
                  options: [
                    { optionId: "allow_once", kind: "allow_once", name: "允许本次" },
                    { optionId: "reject_once", kind: "reject_once", name: "拒绝" },
                  ],
                },
                signal: new AbortController().signal,
              });
              if (permOutcome?.outcome !== "selected") {
                return { ok: false, error: { code: "CANCELLED", message: "Permission denied" } };
              }
            }

            emitUpdate({
              sessionUpdate: "tool_call_update",
              toolCallId: script.toolCall.id,
              status: "completed",
              content: script.toolCall.detail
                ? [{ type: "text", text: script.toolCall.detail }]
                : undefined,
            });
          }

          if (script.waitForGate) {
            await new Promise<void>((resolve) => {
              controller.pendingGateResolve = resolve;
              controller.gateEnteredResolve?.();
            });
          }

          if (abortedByCancel) {
            return { ok: false, error: { code: "CANCELLED", message: "Cancelled" } };
          }

          for (const chunk of script.answerChunks ?? ["Mock response."]) {
            emitUpdate({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: chunk },
            });
          }

          if (script.outputImage) {
            emitUpdate({
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "image",
                mimeType: script.outputImage.mimeType,
                data: script.outputImage.data,
              },
            });
          }

          if (script.usage) {
            emitUpdate({
              sessionUpdate: "usage_update",
              ...script.usage,
            });
          }

          return { ok: true, value: { stopReason: "end_turn" } };
        },
        async cancel() {
          record.cancelledCount += 1;
          abortedByCancel = true;
          controller.releaseGate();
          return { ok: true, value: undefined };
        },
        async setConfigOption(configId: string, value: string | boolean) {
          record.configUpdates.push({ configId, value });
          const opt = configOptions.find((o) => o.configId === configId);
          if (opt) opt.currentValue = value;
          return { ok: true, value: { configOptions: configOptions.map((o) => ({ ...o })) } };
        },
        async getQuota() {
          record.quotaCalls += 1;
          return controller.quotaValue;
        },
      } as unknown as AcpSessionHandle;

      return {
        get isConnected() {
          return connected;
        },
        get currentStatus() {
          return connected ? "connected" : "disconnected";
        },
        initializeResponse: {
          protocolVersion: 1,
          agentInfo: { name: `MockAgent(${runtimeId})`, version: "1.0.0" },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: controller.supportsImages },
          },
        } as any,
        resourceReport: null,
        async connect() {
          if (controller.failNextConnect) {
            const msg = controller.failNextConnect;
            controller.failNextConnect = null;
            return {
              ok: false,
              error: { code: "ACP_NOT_CONNECTED", message: msg },
            };
          }
          connected = true;
          return {
            ok: true,
            value: {
              status: "connected",
              init: this.initializeResponse!,
            },
          };
        },
        async createSession(options) {
          record.mcpServers = options?.mcpServers;
          if (options?.restorePolicy === "restore-only" && options.resumeSessionId) {
            acpSessionId = options.resumeSessionId;
            record.acpSessionId = acpSessionId;
            Object.assign(handle, { sessionId: acpSessionId, restoreMethod: "resume" });
          }
          return { ok: true, value: handle };
        },
        async getQuota() {
          record.quotaCalls += 1;
          return controller.quotaValue;
        },
        getAvailableCommands() {
          return handle.availableCommands;
        },
        async disconnect(reason) {
          connected = false;
          record.disconnectedReasons.push(reason ?? "closed");
        },
      };
    };
  }
}

export interface WsProbe {
  events: WebAppRealtimeEvent[];
  waitForEvent: (
    predicate: (ev: WebAppRealtimeEvent) => boolean,
    timeoutMs?: number,
  ) => Promise<WebAppRealtimeEvent>;
  close: () => void;
}

export interface IntegrationHarness {
  rootDir: string;
  wsA: string;
  wsB: string;
  botToken: string;
  ownerId: number;
  container: AppContainer;
  acp: FakeAcpController;
  apiCalls: RecordedBotApiCall[];
  baseUrl: string;
  wsUrlBase: string;
  failWidget: boolean;
  failDrafts: boolean;
  signInitData: (userId?: number) => string;
  apiFetch: (path: string, init?: RequestInit, userId?: number) => Promise<Response>;
  connectWs: (userId?: number) => Promise<WsProbe>;
  sendTelegramMessage: (userId: number, text: string, threadId?: number) => Promise<void>;
  clickTelegramCallback: (
    userId: number,
    data: string,
    messageId?: number,
    threadId?: number,
  ) => Promise<void>;
  sendStoppedGeneration: (chatId: number, draftId: number) => Promise<void>;
  waitForSessionIdle: (sessionId: string, timeoutMs?: number) => Promise<void>;
  runSequentialUpdates: (updates: Array<() => Promise<void>>) => Promise<void>;
  dispose: () => Promise<void>;
}

export async function createIntegrationHarness(opts?: {
  operations?: z.input<typeof OperationsSchema>;
  distDir?: string;
  directOrigins?: AppConfig["webapp"]["directOrigins"];
  webrtc?: boolean;
  turn?: AppConfig["webapp"]["webrtc"]["turn"];
  webrtcRelay?: WebRtcRelayPort;
  ownerId?: number;
  extraAllowedUserIds?: number[];
  approvalMode?: "auto_all" | "auto_readonly" | "ask";
  webhookSecret?: string;
}): Promise<IntegrationHarness> {
  const ownerId = opts?.ownerId ?? 123456789;
  const botToken = "888888:AAFakeTelegramBotTokenForBlackBoxTests";
  const rootDir = mkdtempSync(join(tmpdir(), "tele-bot-hex-e2e-"));
  const wsA = join(rootDir, "ws-alpha");
  const wsB = join(rootDir, "ws-beta");
  const distDir = join(rootDir, "dist");
  mkdirSync(wsA);
  mkdirSync(wsB);
  mkdirSync(distDir);
  writeFileSync(join(wsA, "README.md"), "# Workspace Alpha\n\nHexagonal E2E.\n");
  writeFileSync(join(wsB, "README.md"), "# Workspace Beta\n");
  writeFileSync(join(distDir, "index.html"), "<!doctype html><html><body>MiniApp</body></html>");

  const config: AppConfig = AppConfigSchema.parse({
    operations: opts?.operations,
    // The fake ACP controller owns quota data. Keep usage probes off the host account.
    runtimes: {
      overrides: { "antigravity-cli": { command: join(rootDir, "no-host-agy") } },
    },
    telegram: {
      botToken,
      allowedUserIds: [ownerId, ...(opts?.extraAllowedUserIds ?? [])],
      streamThrottleMs: 150,
      draftHeartbeatMs: 3000,
      preferRichMessages: true,
      preferWidgetPanel: true,
      renderMermaidDiagrams: false,
    },
    workspaces: {
      defaultWorkspace: wsA,
      presets: { alpha: wsA, beta: wsB },
      allowedRoots: [rootDir],
    },
    session: {
      defaultApprovalMode: opts?.approvalMode ?? "auto_all",
      showThinkingDefault: false,
      showToolsDefault: false,
    },
    notifications: {
      webhook: {
        enabled: false,
        secret: opts?.webhookSecret ?? "hex-secret",
      },
    },
    webapp: {
      enabled: true,
      host: "127.0.0.1",
      port: 8788,
      publicUrl: "https://agent.example.com",
      ...(opts?.webrtc ? { webrtc: { enabled: true, autoStart: false, turn: opts.turn } } : {}),
      ...(opts?.directOrigins ? { directOrigins: opts.directOrigins } : { devBypassUserId: ownerId }),
    },
  });
  config.telegram.streamThrottleMs = 15;
  config.telegram.draftHeartbeatMs = 100;
  config.webapp.port = 0;

  const apiCalls: RecordedBotApiCall[] = [];
  let nextMsgId = 100;
  let nextThreadId = 5000;
  let updateCounter = 1;

  const harnessState = {
    failWidget: false,
    failDrafts: false,
  };

  const bot = new Bot(botToken, {
    botInfo: {
      id: 888888,
      is_bot: true,
      first_name: "WorkAgentTest",
      username: "work_agent_test_bot",
      can_join_groups: true,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
      has_topics_enabled: true,
      allows_users_to_create_topics: false,
    } as any,
  });

  bot.api.config.use(async (_prev, method, payload) => {
    const cleanPayload = (payload ?? {}) as Record<string, unknown>;
    apiCalls.push({ method, payload: cleanPayload });

    if (method === "sendWidget" && harnessState.failWidget) {
      return {
        ok: false,
        error_code: 400,
        description: "Bad Request: INPUT_MEDIA_WIDGET_NOT_ALLOWED",
      } as any;
    }

    if (method === "sendRichMessageDraft" && harnessState.failDrafts) {
      return {
        ok: false,
        error_code: 400,
        description: "Bad Request: method not found",
      } as any;
    }

    if (method === "createForumTopic") {
      nextThreadId += 1;
      return {
        ok: true,
        result: {
          message_thread_id: nextThreadId,
          name: String(cleanPayload.name ?? "Topic"),
          icon_color: 0x6fb9f0,
        },
      } as any;
    }

    if (
      method === "sendRichMessage" ||
      method === "sendMessage" ||
      method === "sendWidget" ||
      method === "sendPhoto" ||
      method === "sendDocument"
    ) {
      nextMsgId += 1;
      return {
        ok: true,
        result: {
          message_id: nextMsgId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: cleanPayload.chat_id ?? ownerId, type: "private" },
        },
      } as any;
    }

    if (method === "getChat") {
      return { ok: true, result: { id: cleanPayload.chat_id ?? ownerId, type: "private" } } as any;
    }

    return { ok: true, result: true } as any;
  });

  const acp = new FakeAcpController();
  const container = createAppContainer({
    config,
    dbPath: ":memory:",
    bot,
    acpClientFactory: acp.createFactory(),
    quotaProbe: fixtureQuota,
    mermaidRenderer: null,
    webrtcRelay: opts?.webrtcRelay,
    distDir: opts?.distDir ?? distDir,
  });

  const port = container.startHttpOnly();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrlBase = `ws://127.0.0.1:${port}`;

  const signInitData = (userId = ownerId): string => {
    const params = new URLSearchParams();
    params.set("auth_date", String(Math.floor(Date.now() / 1000)));
    params.set("user", JSON.stringify({ id: userId, first_name: "Owner", username: "owner" }));
    const pairs = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort();
    const key = createHmac("sha256", "WebAppData").update(botToken).digest();
    const hash = createHmac("sha256", key).update(pairs.join("\n")).digest("hex");
    params.set("hash", hash);
    return params.toString();
  };

  const apiFetch = (path: string, init?: RequestInit, userId = ownerId) => {
    const headers = new Headers(init?.headers);
    if (!headers.has("x-telegram-init-data")) {
      headers.set("x-telegram-init-data", signInitData(userId));
    }
    if (init?.body && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    return fetch(`${baseUrl}${path}`, { ...init, headers });
  };

  const connectWs = async (userId = ownerId): Promise<WsProbe> => {
    const events: WebAppRealtimeEvent[] = [];
    const waiters: Array<{
      predicate: (ev: WebAppRealtimeEvent) => boolean;
      resolve: (ev: WebAppRealtimeEvent) => void;
    }> = [];

    const ws = new WebSocket(
      `${wsUrlBase}/ws?initData=${encodeURIComponent(signInitData(userId))}`,
    );

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WS connect timeout")), 3000);
      ws.onmessage = (msg) => {
        const parsed = JSON.parse(String(msg.data)) as WebAppRealtimeEvent;
        events.push(parsed);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].predicate(parsed)) {
            const w = waiters[i];
            waiters.splice(i, 1);
            w.resolve(parsed);
          }
        }
        if (parsed.type === "hello") {
          clearTimeout(timer);
          resolve();
        }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error("WS connection error"));
      };
    });

    return {
      events,
      waitForEvent: (predicate, timeoutMs = 4000) => {
        const existing = events.find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise<WebAppRealtimeEvent>((resolve, reject) => {
          const entry = { predicate, resolve };
          waiters.push(entry);
          setTimeout(() => {
            const idx = waiters.indexOf(entry);
            if (idx >= 0) waiters.splice(idx, 1);
            reject(new Error("Timed out waiting for WS event"));
          }, timeoutMs);
        });
      },
      close: () => ws.close(),
    };
  };

  const dispatchTelegramUpdate = async (partial: Record<string, unknown>) => {
    updateCounter += 1;
    await bot.handleUpdate({ update_id: updateCounter, ...partial } as unknown as Update);
  };

  const sendTelegramMessage = async (userId: number, text: string, threadId?: number) => {
    const entities = text.startsWith("/")
      ? [{ type: "bot_command", offset: 0, length: text.split(/\s+/)[0].length }]
      : undefined;
    nextMsgId += 1;
    await dispatchTelegramUpdate({
      message: {
        message_id: nextMsgId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: ownerId, type: "private" },
        from: { id: userId, is_bot: false, first_name: "User" },
        text,
        ...(entities ? { entities } : {}),
        ...(threadId && threadId > 0 ? { message_thread_id: threadId } : {}),
      },
    });
  };

  const clickTelegramCallback = async (
    userId: number,
    data: string,
    messageId = 200,
    threadId?: number,
  ) => {
    await dispatchTelegramUpdate({
      callback_query: {
        id: `cbq-${updateCounter + 1}`,
        from: { id: userId, is_bot: false, first_name: "User" },
        chat_instance: "test-chat",
        data,
        message: {
          message_id: messageId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: ownerId, type: "private" },
          ...(threadId && threadId > 0 ? { message_thread_id: threadId } : {}),
        },
      },
    });
  };

  const sendStoppedGeneration = async (chatId: number, draftId: number) => {
    await dispatchTelegramUpdate({
      stopped_message_generation: {
        chat: { id: chatId, type: "private" },
        draft_id: draftId,
      },
    });
  };

  const waitForSessionIdle = async (sessionId: string, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!container.turnService.isSessionTurnRunning(sessionId)) {
        return;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for session ${sessionId} turn to finish`);
  };

  /** Simulate grammY bot.start() strictly sequential update polling queue. */
  const runSequentialUpdates = async (updates: Array<() => Promise<void>>) => {
    for (const fn of updates) {
      await fn();
    }
  };

  return {
    rootDir,
    wsA,
    wsB,
    botToken,
    ownerId,
    container,
    acp,
    apiCalls,
    baseUrl,
    wsUrlBase,
    get failWidget() {
      return harnessState.failWidget;
    },
    set failWidget(v: boolean) {
      harnessState.failWidget = v;
    },
    get failDrafts() {
      return harnessState.failDrafts;
    },
    set failDrafts(v: boolean) {
      harnessState.failDrafts = v;
    },
    signInitData,
    apiFetch,
    connectWs,
    sendTelegramMessage,
    clickTelegramCallback,
    sendStoppedGeneration,
    waitForSessionIdle,
    runSequentialUpdates,
    dispose: async () => {
      await container.dispose();
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}
