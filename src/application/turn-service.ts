import type { Api, RawApi } from "grammy";
import type { SessionManager } from "../acp/session-manager";
import type { AppConfig } from "../config/schema";
import type { BotRepository, TurnRecord } from "../storage/repository";
import { sendRichMessageSafe } from "../telegram/bot-api-10";
import type { MermaidRenderer } from "../telegram/mermaid-renderer";
import { escapeBasicHtml } from "../telegram/rich-renderer";
import type { PanelManager } from "../telegram/status-card";
import { ActiveTurnRegistry, TelegramStreamTurn } from "../telegram/stream-session";
import type { AppEventBus } from "./event-bus";

export interface TurnServiceDeps {
  botApi: Api<RawApi>;
  config: AppConfig;
  repo: BotRepository;
  sessionManager: SessionManager;
  panelManager: PanelManager;
  turnRegistry: ActiveTurnRegistry;
  mermaidRenderer?: MermaidRenderer | null;
  eventBus: AppEventBus;
}

export interface ExecuteTurnParams {
  chatId: number;
  inboundThreadId: number;
  sessionId: string;
  promptText: string;
  images?: Array<{ mimeType: string; data: string }>;
  replyToMessageId?: number;
}

/**
 * Channel-agnostic turn execution, streaming coordination, cancellation, and persisted turn queries.
 */
export class TurnService {
  constructor(private readonly deps: TurnServiceDeps) {}

  async executeTurn(params: ExecuteTurnParams): Promise<void> {
    const {
      botApi,
      config,
      repo,
      sessionManager,
      panelManager,
      turnRegistry,
      mermaidRenderer,
      eventBus,
    } = this.deps;

    const openRes = await sessionManager.openOrRestoreSession(params.sessionId);
    if (!openRes.ok) {
      await sendRichMessageSafe(botApi, {
        chatId: params.chatId,
        threadId: params.inboundThreadId,
        richMessage: {
          markdown: `❌ **无法连接会话**：\`${openRes.error.code}\` ${escapeBasicHtml(openRes.error.message)}`,
        },
        fallbackPlain: `❌ 无法连接会话 (${openRes.error.code}): ${openRes.error.message}`,
        preferRich: config.telegram.preferRichMessages,
      });
      return;
    }

    sessionManager.ensureInitialAutoTitle(params.sessionId, params.promptText);
    const view = sessionManager.getRuntimeView(params.sessionId) ?? openRes.value;
    const deliveryThreadId = view.record.threadId;

    await panelManager.refreshControlPanel(params.sessionId).catch(() => undefined);

    let emittedFinished = false;
    const streamer = new TelegramStreamTurn({
      api: botApi,
      config,
      view,
      chatId: params.chatId,
      threadId: deliveryThreadId,
      replyToMessageId: params.inboundThreadId === deliveryThreadId ? params.replyToMessageId : undefined,
      registry: turnRegistry,
      onCancelRequested: async () => {
        await sessionManager.cancelTurn(params.sessionId);
      },
      repo,
      userPrompt: params.promptText,
      mermaidRenderer,
      onLiveDelta: (payload) => eventBus.emit({ type: "turn.delta", payload }),
      onTurnFinished: (turn) => {
        emittedFinished = true;
        eventBus.emit({ type: "turn.finished", turnId: turn?.id ?? "", sessionId: params.sessionId });
      },
    });

    streamer.start();
    void panelManager.refreshControlPanel(params.sessionId).catch(() => undefined);
    eventBus.emit({ type: "session.updated", sessionId: params.sessionId });

    try {
      const promptRes = await sessionManager.sendPrompt(
        params.sessionId,
        params.promptText,
        params.images?.length ? { images: params.images } : undefined,
        {
          onEvent: (ev) => streamer.onEvent(ev),
          onAutoApproved: (info) => streamer.onAutoApproved(info),
        },
      );

      if (promptRes.ok) {
        await streamer.finish({ ok: true });
      } else {
        await streamer.finish({
          ok: false,
          error: promptRes.error.message,
          isCancelled: promptRes.error.code === "CANCELLED",
        });
      }
    } finally {
      if (!emittedFinished) {
        eventBus.emit({ type: "turn.finished", turnId: "", sessionId: params.sessionId });
      }
      await panelManager.refreshControlPanel(params.sessionId).catch(() => undefined);
      eventBus.emit({ type: "session.updated", sessionId: params.sessionId });
    }
  }

  async cancelTurn(sessionId: string): Promise<void> {
    const active = this.deps.turnRegistry.findBySession(sessionId);
    if (active) {
      await active.cancel();
    } else {
      await this.deps.sessionManager.cancelTurn(sessionId);
    }
  }

  listTurns(sessionId: string, limit = 30, offset = 0): TurnRecord[] {
    const safeLimit = Math.min(100, Math.max(1, Number.isFinite(limit) ? limit : 30));
    const safeOffset = Math.max(0, Number.isFinite(offset) ? offset : 0);
    return this.deps.repo.listTurnsBySession(sessionId, safeLimit, safeOffset);
  }

  getTurnDetail(turnId: string) {
    const turn = this.deps.repo.getTurnById(turnId);
    if (!turn) return null;
    const session = this.deps.sessionManager.getRuntimeView(turn.sessionId);
    return { turn, session };
  }
}
