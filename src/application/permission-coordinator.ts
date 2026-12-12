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
  ElicitationFieldValueDto,
  PendingPermissionDto,
  PermissionElicitationDto,
  PermissionElicitationFieldDto,
  PermissionOpsRiskDto,
  PermissionQuestionItemDto,
  PermissionQuestionOptionDto,
  PermissionRequestKindDto,
  PermissionResponsePayloadDto,
  PermissionSecurityWarningDto,
} from "../shared/contracts";
import { analyzePermissionOpsRisk } from "../shared/ops-risk";

function parseStructuredQuestions(
  params: Record<string, unknown>,
  toolCallObj?: Record<string, unknown>,
): PermissionQuestionItemDto[] | undefined {
  const rawInput =
    toolCallObj?.rawInput && typeof toolCallObj.rawInput === "object"
      ? (toolCallObj.rawInput as Record<string, unknown>)
      : undefined;
  const rawList = Array.isArray(params.questions)
    ? params.questions
    : Array.isArray(rawInput?.questions)
      ? rawInput.questions
      : null;
  if (!rawList || rawList.length === 0) return undefined;

  const parsed: PermissionQuestionItemDto[] = [];
  for (let idx = 0; idx < rawList.length; idx += 1) {
    const item = rawList[idx];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const question =
      typeof rec.question === "string" && rec.question.trim()
        ? rec.question.trim()
        : typeof rec.header === "string" && rec.header.trim()
          ? rec.header.trim()
          : "";
    if (!question) continue;
    const explicitId = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : "";
    const id = explicitId || question;
    const header =
      typeof rec.header === "string" && rec.header.trim() ? rec.header.trim() : undefined;
    const multiSelect = rec.multiSelect === true || rec.isMultiSelect === true;
    const rawOpts = Array.isArray(rec.options) ? rec.options : [];
    const options: PermissionQuestionOptionDto[] = [];
    for (const opt of rawOpts) {
      if (!opt || typeof opt !== "object") continue;
      const o = opt as Record<string, unknown>;
      const label =
        typeof o.label === "string" && o.label.trim()
          ? o.label.trim()
          : typeof o.value === "string" && o.value.trim()
            ? o.value.trim()
            : typeof o.name === "string" && o.name.trim()
              ? o.name.trim()
              : "";
      if (!label) continue;
      const description =
        typeof o.description === "string" && o.description.trim()
          ? o.description.trim().slice(0, 240)
          : undefined;
      options.push({ label, ...(description ? { description } : {}) });
    }
    parsed.push({
      id,
      question,
      ...(header ? { header } : {}),
      ...(multiSelect ? { multiSelect: true } : {}),
      options,
    });
  }
  return parsed.length > 0 ? parsed : undefined;
}

function parseElicitationPayload(
  params: Record<string, unknown>,
): PermissionElicitationDto | undefined {
  const raw = params.elicitation;
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  const mode: "url" | "form" = rec.mode === "url" ? "url" : "form";
  const message = typeof rec.message === "string" ? rec.message.trim() : "";
  const url = typeof rec.url === "string" && rec.url.trim() ? rec.url.trim() : undefined;
  const elicitationId =
    typeof rec.elicitationId === "string" && rec.elicitationId.trim()
      ? rec.elicitationId.trim()
      : undefined;

  let fields: PermissionElicitationFieldDto[] | undefined;
  if (mode === "form" && rec.requestedSchema && typeof rec.requestedSchema === "object") {
    const schema = rec.requestedSchema as Record<string, unknown>;
    const requiredSet = new Set(
      Array.isArray(schema.required)
        ? schema.required.filter((r): r is string => typeof r === "string")
        : [],
    );
    const props =
      schema.properties && typeof schema.properties === "object"
        ? (schema.properties as Record<string, unknown>)
        : {};
    const parsedFields: PermissionElicitationFieldDto[] = [];
    for (const [name, propRaw] of Object.entries(props)) {
      if (!name || !propRaw || typeof propRaw !== "object") continue;
      const prop = propRaw as Record<string, unknown>;
      const rawType = typeof prop.type === "string" ? prop.type.toLowerCase() : "string";
      const type: "string" | "number" | "boolean" =
        rawType === "boolean"
          ? "boolean"
          : rawType === "number" || rawType === "integer"
            ? "number"
            : "string";
      const enumValues = Array.isArray(prop.enum)
        ? prop.enum.filter((v): v is string => typeof v === "string" && v.length > 0)
        : undefined;
      const defaultValue =
        typeof prop.default === "string" ||
        (typeof prop.default === "number" && Number.isFinite(prop.default)) ||
        typeof prop.default === "boolean"
          ? prop.default
          : undefined;
      parsedFields.push({
        name,
        ...(typeof prop.title === "string" && prop.title.trim() ? { title: prop.title.trim() } : {}),
        ...(typeof prop.description === "string" && prop.description.trim()
          ? { description: prop.description.trim().slice(0, 240) }
          : {}),
        type,
        ...(requiredSet.has(name) ? { required: true } : {}),
        ...(enumValues && enumValues.length > 0 ? { enumValues } : {}),
        ...(defaultValue !== undefined ? { defaultValue } : {}),
      });
    }
    if (parsedFields.length > 0) {
      fields = parsedFields;
    }
  }

  return {
    mode,
    message,
    ...(url ? { url } : {}),
    ...(elicitationId ? { elicitationId } : {}),
    ...(fields ? { fields } : {}),
  };
}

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
  questions?: PermissionQuestionItemDto[];
  elicitation?: PermissionElicitationDto;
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
      ...(entry.questions?.length ? { questions: entry.questions.map((q) => ({ ...q, options: q.options.map((o) => ({ ...o })) })) } : {}),
      ...(entry.elicitation ? { elicitation: { ...entry.elicitation, ...(entry.elicitation.fields ? { fields: entry.elicitation.fields.map((f) => ({ ...f })) } : {}) } } : {}),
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
    choice: PermissionResponsePayloadDto,
  ): { ok: true; statusText: string } | { ok: false; error: string } {
    const entry = this.pending.get(token);
    if (!entry) {
      return { ok: false, error: "该审批请求已失效或已处理" };
    }
    if (choice.cancel) {
      entry.resolve({ outcome: "cancelled" });
      return { ok: true, statusText: "已拒绝本次调用" };
    }

    // Structured multi-question answers (Claude AskUserQuestion / Codex requestUserInput)
    if (choice.answers && Object.keys(choice.answers).length > 0) {
      const normalizedAnswers: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(choice.answers)) {
        const key = k.trim();
        if (!key || !Array.isArray(v)) continue;
        const cleaned = v.map((item) => String(item).trim()).filter(Boolean);
        if (cleaned.length > 0) {
          normalizedAnswers[key] = cleaned;
        }
      }
      const answerValues = Object.values(normalizedAnswers);
      if (answerValues.length === 0) {
        return { ok: false, error: "请至少完成一项选择或输入回答" };
      }
      const fallbackOptionId =
        choice.optionId?.trim() ||
        answerValues[0]?.[0] ||
        entry.options[0]?.optionId ||
        "answered";
      const summary =
        answerValues.length === 1
          ? `已回答：${answerValues[0].join(", ").slice(0, 60)}`
          : `已提交 ${answerValues.length} 题回答`;
      entry.resolve({
        outcome: "selected",
        optionId: fallbackOptionId,
        answers: normalizedAnswers,
      });
      return { ok: true, statusText: summary };
    }

    // Structured elicitation form submission
    if (entry.elicitation?.mode === "form" && choice.optionId === "accept") {
      const rawContent = choice.formContent ?? {};
      const sanitizedContent: Record<string, ElicitationFieldValueDto> = {};
      const fields = entry.elicitation.fields ?? [];
      for (const field of fields) {
        const val = rawContent[field.name];
        const isMissing =
          val === undefined ||
          val === null ||
          (typeof val === "string" && val.trim().length === 0);
        if (isMissing) {
          if (field.required) {
            return {
              ok: false,
              error: `请填写必填项：${field.title || field.name}`,
            };
          }
          continue;
        }
        if (field.type === "boolean") {
          sanitizedContent[field.name] = Boolean(val);
        } else if (field.type === "number") {
          const num = typeof val === "number" ? val : Number(val);
          if (!Number.isFinite(num)) {
            return {
              ok: false,
              error: `字段「${field.title || field.name}」必须为有效数字`,
            };
          }
          sanitizedContent[field.name] = num;
        } else if (Array.isArray(val)) {
          sanitizedContent[field.name] = val.map((item) => String(item));
        } else {
          sanitizedContent[field.name] = String(val);
        }
      }
      // Preserve any extra keys when schema had no declared properties
      if (fields.length === 0) {
        for (const [k, v] of Object.entries(rawContent)) {
          if (v !== undefined && v !== null) {
            sanitizedContent[k] = v;
          }
        }
      }
      entry.resolve({
        outcome: "selected",
        optionId: "accept",
        formContent: sanitizedContent,
      });
      return { ok: true, statusText: "已提交表单" };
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

    const questions = parseStructuredQuestions(req.params, toolCallObj);
    const elicitation = parseElicitationPayload(req.params);
    const effectiveRequestKind: PermissionRequestKindDto | undefined =
      req.requestKind ??
      (elicitation ? "elicitation" : questions ? "question" : undefined);

    const opsRisk = analyzePermissionOpsRisk({
      title,
      kind,
      requestKind: effectiveRequestKind,
      rawInput: toolCallObj?.rawInput,
      securityWarning: req.securityWarning,
    });

    const promptPayload: PermissionPromptPayload = {
      token,
      sessionId: req.sessionId,
      title,
      kind,
      ...(effectiveRequestKind ? { requestKind: effectiveRequestKind } : {}),
      ...(req.nonAutoApprovable || questions || elicitation ? { nonAutoApprovable: true } : {}),
      ...(req.securityWarning ? { securityWarning: req.securityWarning } : {}),
      ...(opsRisk ? { opsRisk } : {}),
      ...(preview && !elicitation && !questions ? { preview } : {}),
      options: parsedOptions,
      ...(questions ? { questions } : {}),
      ...(elicitation ? { elicitation } : {}),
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
              ? outcome.answers && Object.keys(outcome.answers).length > 0
                ? Object.keys(outcome.answers).length === 1
                  ? Object.values(outcome.answers)[0]?.join(", ").slice(0, 60) || "已回答"
                  : `已提交 ${Object.keys(outcome.answers).length} 题回答`
                : outcome.formContent
                  ? "已提交表单"
                  : parsedOptions.find((o) => o.optionId === outcome.optionId)?.name ??
                    outcome.optionId
              : "已取消";
          finish(outcome, label);
        },
        title,
        kind,
        ...(effectiveRequestKind ? { requestKind: effectiveRequestKind } : {}),
        ...(req.nonAutoApprovable || questions || elicitation ? { nonAutoApprovable: true } : {}),
        ...(req.securityWarning ? { securityWarning: req.securityWarning } : {}),
        ...(opsRisk ? { opsRisk } : {}),
        preview: !elicitation && !questions && preview ? preview : undefined,
        ...(questions ? { questions } : {}),
        ...(elicitation ? { elicitation } : {}),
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
