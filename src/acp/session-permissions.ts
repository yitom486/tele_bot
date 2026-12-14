import type { AcpClientOptions } from "@yitom/acp-client";
import type { PermissionDecisionOutcome, SessionRecord } from "../domain/models";
import type { SessionRepositoryPort } from "../ports/outbound";
import { isReadOnlyToolCall, pickAutoApproveOptionId } from "./compatibility";

type Callbacks = NonNullable<AcpClientOptions["callbacks"]>;
type PermissionRequest = Parameters<NonNullable<Callbacks["onPermissionRequest"]>>[0];

export type PermissionPromptRequest = Omit<PermissionRequest, "kind" | "sessionId"> & {
  sessionId: string;
  requestKind?: PermissionRequest["kind"];
};

export type PermissionPromptHandler = (req: PermissionPromptRequest) => Promise<PermissionDecisionOutcome>;

export interface ApprovalEventSink {
  onAutoApproved?: (tool: NonNullable<PermissionRequest["toolCall"]> & { optionId: string }) => void;
}

export interface SessionPermissionState {
  record: Pick<SessionRecord, "id" | "approvalMode">;
  activeTurnSink: ApprovalEventSink | null;
  pendingPermissions: Map<AbortController, (outcome: PermissionDecisionOutcome) => void>;
  pendingElicitations: Map<string, { complete: () => void }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasQuestions(params: PermissionRequest["params"]): boolean {
  const tool = isRecord(params.toolCall) ? params.toolCall : undefined;
  const input = isRecord(tool?.rawInput) ? tool.rawInput : undefined;
  return (
    (Array.isArray(params.questions) && params.questions.length > 0) ||
    (Array.isArray(input?.questions) && input.questions.length > 0) ||
    tool?.name === "AskUserQuestion"
  );
}

// Read the live session record on every request. Approval mode can change mid-turn.
export function createSessionPermissionCallbacks({
  entry,
  resources,
  repo,
  prompt,
  enableElicitation,
}: {
  entry: SessionPermissionState;
  resources: { readonly closed: boolean };
  repo: Pick<SessionRepositoryPort, "appendEventLog">;
  prompt?: PermissionPromptHandler;
  enableElicitation: boolean;
}) {
  function requestInteractivePermission(
    req: Omit<PermissionPromptRequest, "sessionId" | "signal"> & { signal?: AbortSignal },
  ): Promise<PermissionDecisionOutcome> {
    if (!prompt || req.signal?.aborted) return Promise.resolve({ outcome: "cancelled" });

    const controller = new AbortController();
    // Session cancellation must also work for clients that omit a request signal.
    const signal = req.signal
      ? AbortSignal.any([req.signal, controller.signal])
      : controller.signal;
    return new Promise<PermissionDecisionOutcome>((resolve) => {
      const cancel = () => finish({ outcome: "cancelled" });
      const finish = (outcome: PermissionDecisionOutcome) => {
        if (!entry.pendingPermissions.delete(controller)) return;
        signal.removeEventListener("abort", cancel);
        resolve(outcome);
      };

      entry.pendingPermissions.set(controller, finish);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        void prompt({ ...req, sessionId: entry.record.id, signal }).then(finish, cancel);
      } catch {
        cancel();
      }
    });
  }

  const onPermissionRequest: Callbacks["onPermissionRequest"] = async (payload) => {
    if (resources.closed || payload.signal?.aborted) return { outcome: "cancelled" };
    const mode = entry.record.approvalMode;
    const requestKind = hasQuestions(payload.params) ? "question" : payload.kind;
    const nonAutoApprovable =
      payload.nonAutoApprovable === true ||
      Boolean(payload.securityWarning) ||
      requestKind === "question" ||
      requestKind === "elicitation";

    const canAutoApprove =
      mode === "auto_all" || (mode === "auto_readonly" && isReadOnlyToolCall(payload.toolCall));
    if (!nonAutoApprovable && canAutoApprove) {
      const optionId = pickAutoApproveOptionId(payload.params);
      if (optionId) {
        entry.activeTurnSink?.onAutoApproved?.({ ...payload.toolCall, optionId });
        return { outcome: "selected", optionId };
      }
    }

    const decision = await requestInteractivePermission({
      toolCall: payload.toolCall,
      params: payload.params,
      signal: payload.signal,
      ...(requestKind ? { requestKind } : {}),
      ...(nonAutoApprovable ? { nonAutoApprovable: true } : {}),
      ...(payload.securityWarning ? { securityWarning: payload.securityWarning } : {}),
    });
    if (decision.outcome === "selected") {
      return {
        outcome: "selected",
        optionId: decision.optionId,
        ...(decision.answers && Object.keys(decision.answers).length > 0
          ? { answers: decision.answers }
          : {}),
      };
    }
    return { outcome: "cancelled" };
  };

  const onBeforeTerminalCreate: Callbacks["onBeforeTerminalCreate"] = async (payload) => {
    if (resources.closed || payload.signal?.aborted) return { allowed: false, reason: "终端请求已取消" };
    if (entry.record.approvalMode === "auto_all") {
      return { allowed: true };
    }
    if (!prompt) {
      return {
        allowed: false,
        reason: "当前审批模式需要人工确认终端命令，但未启用交互审批",
      };
    }

    const cmdDisplay = [payload.command, ...(payload.args ?? [])].join(" ").trim();
    const shortCmd = cmdDisplay.length > 80 ? `${cmdDisplay.slice(0, 77)}...` : cmdDisplay;
    const rawInput = {
      command: payload.command,
      ...(payload.args?.length ? { args: payload.args } : {}),
      ...(payload.cwd ? { cwd: payload.cwd } : {}),
      workspaceRoot: payload.workspaceRoot,
    };

    const outcome = await requestInteractivePermission({
      toolCall: {
        id: `term:${Date.now()}`,
        title: `终端执行: ${shortCmd}`,
        kind: "execute",
      },
      params: {
        options: [{ optionId: "allow_once", kind: "allow_once", name: "✅ 允许执行" }],
        toolCall: { rawInput },
      },
      signal: payload.signal,
    });

    return outcome.outcome === "selected" && outcome.optionId === "allow_once"
      ? { allowed: true }
      : { allowed: false, reason: "用户拒绝执行终端命令" };
  };

  const onElicitationRequest: Callbacks["onElicitationRequest"] = async (payload) => {
    if (resources.closed) return { action: "cancel" };
    repo.appendEventLog({
      sessionId: entry.record.id,
      kind: "elicitation_request",
      summary: `${payload.mode || "unknown"}: ${payload.message}`.slice(0, 400),
      payload: payload.params,
    });

    if (payload.signal.aborted) {
      return { action: "cancel" };
    }
    if (!prompt) {
      return { action: "decline" };
    }

    const mode: "url" | "form" = payload.mode === "url" ? "url" : "form";
    const url = typeof payload.params.url === "string" ? payload.params.url : undefined;
    const elicitationId =
      typeof payload.params.elicitationId === "string" ? payload.params.elicitationId : undefined;
    const requestedSchema = isRecord(payload.params.requestedSchema)
      ? payload.params.requestedSchema
      : undefined;
    const completeController = new AbortController();
    let completedExternally = false;

    if (elicitationId) {
      entry.pendingElicitations.set(elicitationId, {
        complete: () => {
          completedExternally = true;
          completeController.abort("elicitation_complete");
        },
      });
    }

    const combinedSignal = AbortSignal.any([payload.signal, completeController.signal]);
    try {
      const outcome = await requestInteractivePermission({
        toolCall: {
          id: elicitationId ? `elicit:${elicitationId}` : `elicit:${Date.now()}`,
          title: mode === "url" ? "外部链接确认" : "表单信息确认",
          kind: mode === "url" ? "elicitation_url" : "elicitation_form",
        },
        requestKind: "elicitation",
        nonAutoApprovable: true,
        params: {
          options: [
            { optionId: "accept", name: mode === "form" ? "✅ 提交表单" : "✅ 已完成 / 确认" },
            { optionId: "decline", name: "🚫 拒绝" },
          ],
          elicitation: {
            mode,
            message: payload.message,
            ...(url ? { url } : {}),
            ...(elicitationId ? { elicitationId } : {}),
            ...(requestedSchema ? { requestedSchema } : {}),
          },
          toolCall: {
            rawInput: {
              message: payload.message,
              ...(url ? { url } : {}),
              ...(elicitationId ? { elicitationId } : {}),
            },
          },
        },
        signal: combinedSignal,
      });

      if (completedExternally) return { action: "accept" };
      if (outcome.outcome === "selected" && outcome.optionId === "accept") {
        if (mode === "form" && outcome.formContent && Object.keys(outcome.formContent).length > 0) {
          return { action: "accept", content: outcome.formContent };
        }
        return { action: "accept" };
      }
      if (outcome.outcome === "selected" && outcome.optionId === "decline") {
        return { action: "decline" };
      }
      return { action: "cancel" };
    } finally {
      if (elicitationId && !resources.closed) {
        entry.pendingElicitations.delete(elicitationId);
      }
    }
  };

  const onElicitationComplete: Callbacks["onElicitationComplete"] = (params) => {
    if (resources.closed) return;
    repo.appendEventLog({
      sessionId: entry.record.id,
      kind: "elicitation_complete",
      summary: params.elicitationId,
      payload: params,
    });
    const waiter = entry.pendingElicitations.get(params.elicitationId);
    if (waiter) {
      entry.pendingElicitations.delete(params.elicitationId);
      waiter.complete();
    }
  };

  return {
    onPermissionRequest,
    onBeforeTerminalCreate,
    ...(enableElicitation ? { onElicitationRequest, onElicitationComplete } : {}),
  };
}
