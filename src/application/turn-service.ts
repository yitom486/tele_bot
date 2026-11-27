import type { SessionRuntimeSnapshot, TurnRecord } from "../domain/models";
import { clampTurnPagination } from "../domain/rules";
import type { ExecuteTurnParams, TurnUseCases } from "../ports/inbound";
import type {
  AgentRuntimePort,
  ChannelPresenterPort,
  EventBusPort,
  SessionRepositoryPort,
} from "../ports/outbound";

export type { ExecuteTurnParams };

export interface TurnServiceDeps {
  repo: SessionRepositoryPort;
  runtime: AgentRuntimePort;
  channel: ChannelPresenterPort;
  eventBus: EventBusPort;
}

/**
 * Channel-agnostic turn execution, streaming coordination, cancellation, and persisted turn queries.
 */
export class TurnService implements TurnUseCases {
  constructor(private readonly deps: TurnServiceDeps) {}

  async executeTurn(params: ExecuteTurnParams): Promise<void> {
    const { runtime, channel, eventBus } = this.deps;

    const openRes = await runtime.openOrRestoreSession(params.sessionId);
    if (!openRes.ok) {
      await channel.sendNotice({
        chatId: params.chatId,
        threadId: params.inboundThreadId,
        markdown: `❌ **无法连接会话**：\`${openRes.error.code}\` ${openRes.error.message}`,
        fallbackPlain: `❌ 无法连接会话 (${openRes.error.code}): ${openRes.error.message}`,
      });
      return;
    }

    runtime.ensureInitialAutoTitle(params.sessionId, params.promptText);
    const view = runtime.getRuntimeView(params.sessionId) ?? openRes.value;
    const deliveryThreadId = view.record.threadId;

    await channel.refreshControlPanel(params.sessionId).catch(() => undefined);

    let emittedFinished = false;
    const streamer = channel.createTurnStream({
      view,
      chatId: params.chatId,
      threadId: deliveryThreadId,
      replyToMessageId:
        params.inboundThreadId === deliveryThreadId ? params.replyToMessageId : undefined,
      userPrompt: params.promptText,
      onCancelRequested: async () => {
        await runtime.cancelTurn(params.sessionId);
      },
      onLiveDelta: (payload) => eventBus.emit({ type: "turn.delta", payload }),
      onTurnFinished: (turn) => {
        emittedFinished = true;
        eventBus.emit({
          type: "turn.finished",
          turnId: turn?.id ?? "",
          sessionId: params.sessionId,
        });
      },
    });

    streamer.start();
    void channel.refreshControlPanel(params.sessionId).catch(() => undefined);
    eventBus.emit({ type: "session.updated", sessionId: params.sessionId });

    try {
      const promptRes = await runtime.sendPrompt(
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
      await channel.refreshControlPanel(params.sessionId).catch(() => undefined);
      eventBus.emit({ type: "session.updated", sessionId: params.sessionId });
    }
  }

  async cancelTurn(sessionId: string): Promise<void> {
    const cancelledActive = await this.deps.channel.cancelActiveTurn(sessionId);
    if (!cancelledActive) {
      await this.deps.runtime.cancelTurn(sessionId);
    }
  }

  listTurns(sessionId: string, limit = 30, offset = 0): TurnRecord[] {
    const { limit: safeLimit, offset: safeOffset } = clampTurnPagination(limit, offset);
    return this.deps.repo.listTurnsBySession(sessionId, safeLimit, safeOffset);
  }

  getTurnDetail(turnId: string): {
    turn: TurnRecord;
    session: SessionRuntimeSnapshot | null;
  } | null {
    const turn = this.deps.repo.getTurnById(turnId);
    if (!turn) return null;
    const session = this.deps.runtime.getRuntimeView(turn.sessionId);
    return { turn, session };
  }
}
