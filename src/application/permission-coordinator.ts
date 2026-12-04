import { randomBytes } from "node:crypto";
import type {
  PermissionDecisionOutcome,
  PermissionPromptPayload,
  PermissionRequestInput,
} from "../domain/models";
import type {
  ChannelRegistryPort,
  EventBusPort,
  PermissionBridgePort,
  PermissionPromptPresenterHandle,
  SessionRepositoryPort,
} from "../ports/outbound";
import type {
  PendingPermissionDto,
  PermissionOpsRiskDto,
  PermissionRequestKindDto,
  PermissionSecurityWarningDto,
} from "../shared/contracts";
import { analyzePermissionOpsRisk } from "../shared/ops-risk";

interface PendingPermissionEntry {
  token: string;
  sessionId: string;
  options: Array<{ optionId: string; name: string; description?: string }>;
  resolve: (outcome: PermissionDecisionOutcome) => void;
  title: string;
  kind: string;
  requestKind?: PermissionRequestKindDto;
  nonAutoApprovable?: boolean;
  securityWarning?: PermissionSecurityWarningDto;
  opsRisk?: PermissionOpsRiskDto;
  preview?: string;
  createdAt: number;
}

export interface PermissionCoordinatorDeps {
  repo: SessionRepositoryPort;
  channels?: ChannelRegistryPort;
  eventBus?: EventBusPort;
}

/**
 * Channel-agnostic tool permission state machine.
 * Tracks pending approval prompts, broadcasts realtime WebSocket events,
 * delegates chat card rendering to the session's ChannelPresenterPort,
 * and allows resolution from any interface (WebApp, Telegram, WeCom, etc.).
 */
export class PermissionCoordinator implements PermissionBridgePort {
  private readonly pending = new Map<string, PendingPermissionEntry>();

  constructor(private readonly deps: PermissionCoordinatorDeps) {}

  private toDto(entry: PendingPermissionEntry): PendingPermissionDto {
    return {
      token: entry.token,
      sessionId: entry.sessionId,
      title: entry.title,
      kind: entry.kind,
      ...(entry.requestKind ? { requestKind: entry.requestKind } : {}),
      ...(entry.nonAutoApprovable ? { nonAutoApprovable: true } : {}),
      ...(entry.securityWarning ? { securityWarning: entry.securityWarning } : {}),
      ...(entry.opsRisk ? { opsRisk: entry.opsRisk } : {}),
      ...(entry.preview ? { preview: entry.preview } : {}),
      options: entry.options.map((o) => ({ ...o })),
      createdAt: entry.createdAt,
    };
  }

  listPendingForSession(sessionId: string): PendingPermissionDto[] {
    const out: PendingPermissionDto[] = [];
    for (const entry of this.pending.values()) {
      if (entry.sessionId === sessionId) {
        out.push(this.toDto(entry));
      }
    }
    return out;
  }

  listAllPending(): PendingPermissionDto[] {
    return [...this.pending.values()].map((e) => this.toDto(e));
  }

  resolvePermission(
    token: string,
    choice: { optionId?: string; cancel?: boolean },
  ): { ok: true; statusText: string } | { ok: false; error: string } {
    const entry = this.pending.get(token);
    if (!entry) {
      return { ok: false, error: "该审批请求已失效或已处理" };
    }
    if (choice.cancel) {
      entry.resolve({ outcome: "cancelled" });
      return { ok: true, statusText: "已拒绝本次调用" };
    }
    const selected = entry.options.find((o) => o.optionId === choice.optionId);
    if (!selected) {
      return { ok: false, error: "无效的审批选项" };
    }
    entry.resolve({ outcome: "selected", optionId: selected.optionId });
    return { ok: true, statusText: `已选择：${selected.name}` };
  }

  resolvePermissionByIndex(
    token: string,
    indexOrCancel: number | "cancel",
  ): { ok: true; statusText: string } | { ok: false; error: string } {
    const entry = this.pending.get(token);
    if (!entry) {
      return { ok: false, error: "该审批请求已失效或已处理" };
    }
    if (indexOrCancel === "cancel") {
      entry.resolve({ outcome: "cancelled" });
      return { ok: true, statusText: "已拒绝本次调用" };
    }
    const selected = Number.isInteger(indexOrCancel) ? entry.options[indexOrCancel] : undefined;
    if (!selected) {
      return { ok: false, error: "无效的审批选项" };
    }
    entry.resolve({ outcome: "selected", optionId: selected.optionId });
    return { ok: true, statusText: `已选择：${selected.name}` };
  }

  async promptUser(req: PermissionRequestInput): Promise<PermissionDecisionOutcome> {
    const session = this.deps.repo.getSessionById(req.sessionId);
    if (!session) return { outcome: "cancelled" };

    const rawOptions = Array.isArray(req.params.options) ? req.params.options : [];
    const parsedOptions: Array<{ optionId: string; name: string; description?: string }> = [];
    for (const item of rawOptions) {
      if (!item || typeof item !== "object") continue;
      const o = item as Record<string, unknown>;
      const optionId =
        typeof o.optionId === "string"
          ? o.optionId
          : typeof o.id === "string"
            ? o.id
            : null;
      if (!optionId) continue;
      const name = typeof o.name === "string" && o.name.trim() ? o.name.trim() : optionId;
      const description =
        typeof o.description === "string" && o.description.trim()
          ? o.description.trim().slice(0, 200)
          : undefined;
      parsedOptions.push({ optionId, name, ...(description ? { description } : {}) });
    }

    if (parsedOptions.length === 0) {
      return { outcome: "cancelled" };
    }

    const token = randomBytes(6).toString("hex");
    const title = req.toolCall?.title ?? "工具调用";
    const kind = req.toolCall?.kind ?? "other";
    let preview = "";
    const toolCallObj = req.params.toolCall as Record<string, unknown> | undefined;
    if (toolCallObj?.rawInput !== undefined) {
      try {
        preview = JSON.stringify(toolCallObj.rawInput, null, 2).slice(0, 600);
      } catch {
        preview = String(toolCallObj.rawInput).slice(0, 600);
      }
    }

    const opsRisk = analyzePermissionOpsRisk({
      title,
      kind,
      requestKind: req.requestKind,
      rawInput: toolCallObj?.rawInput,
      securityWarning: req.securityWarning,
    });

    const promptPayload: PermissionPromptPayload = {
      token,
      sessionId: req.sessionId,
      title,
      kind,
      ...(req.requestKind ? { requestKind: req.requestKind } : {}),
      ...(req.nonAutoApprovable ? { nonAutoApprovable: true } : {}),
      ...(req.securityWarning ? { securityWarning: req.securityWarning } : {}),
      ...(opsRisk ? { opsRisk } : {}),
      ...(preview ? { preview } : {}),
      options: parsedOptions,
    };

    let presenterHandle: PermissionPromptPresenterHandle | undefined;
    let resolvedStatusText: string | null = null;
    const channelPresenter = this.deps.channels?.get(session.channel);

    return new Promise<PermissionDecisionOutcome>((resolve) => {
      let settled = false;
      const finish = (outcome: PermissionDecisionOutcome, statusText: string) => {
        if (settled) return;
        settled = true;
        resolvedStatusText = statusText;
        this.pending.delete(token);
        this.deps.eventBus?.emit({
          type: "permission.resolved",
          token,
          sessionId: req.sessionId,
          statusText,
        });
        void Promise.resolve(presenterHandle?.onResolved?.(statusText)).catch(() => undefined);
        resolve(outcome);
      };

      const entry: PendingPermissionEntry = {
        token,
        sessionId: req.sessionId,
        options: parsedOptions,
        resolve: (outcome) => {
          const label =
            outcome.outcome === "selected"
              ? parsedOptions.find((o) => o.optionId === outcome.optionId)?.name ?? outcome.optionId
              : "已取消";
          finish(outcome, label);
        },
        title,
        kind,
        ...(req.requestKind ? { requestKind: req.requestKind } : {}),
        ...(req.nonAutoApprovable ? { nonAutoApprovable: true } : {}),
        ...(req.securityWarning ? { securityWarning: req.securityWarning } : {}),
        ...(opsRisk ? { opsRisk } : {}),
        preview: preview || undefined,
        createdAt: Date.now(),
      };
      this.pending.set(token, entry);
      this.deps.eventBus?.emit({
        type: "permission.requested",
        payload: this.toDto(entry),
      });

      if (channelPresenter?.presentPermissionPrompt) {
        void channelPresenter
          .presentPermissionPrompt(session, promptPayload)
          .then((handle) => {
            if (handle) {
              presenterHandle = handle;
              if (resolvedStatusText !== null) {
                void Promise.resolve(handle.onResolved?.(resolvedStatusText)).catch(() => undefined);
              }
            }
          })
          .catch((err) => {
            console.warn("[tele_bot] Channel permission prompt presentation warning:", err);
          });
      }

      req.signal.addEventListener(
        "abort",
        () => finish({ outcome: "cancelled" }, "已中断/超时"),
        { once: true },
      );
    });
  }
}
