import { useEffect, useState, type FC } from "react";
import {
  AlertTriangle,
  CheckIcon,
  ExternalLink,
  FileSpreadsheet,
  HelpCircle,
  Link2,
  PenLine,
  RotateCcw,
  Send,
  Server,
  ShieldAlert,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { haptic, openExternalUrl } from "@/lib/platform";
import { cn } from "@/lib/utils";
import type {
  ElicitationFieldValueDto,
  PendingPermissionDto,
  PermissionElicitationDto,
  PermissionQuestionItemDto,
  PermissionResponsePayloadDto,
} from "@shared/contracts";

export interface PermissionApprovalBannerProps {
  items: PendingPermissionDto[];
  isSubmitting: boolean;
  onRespond: (token: string, choice: PermissionResponsePayloadDto) => void;
}

/**
 * Interactive native ACP multi-question card (Claude AskUserQuestion / Codex requestUserInput).
 */
const NativeQuestionsCard: FC<{
  perm: PendingPermissionDto;
  questions: PermissionQuestionItemDto[];
  isSubmitting: boolean;
  onRespond: (token: string, choice: PermissionResponsePayloadDto) => void;
}> = ({ perm, questions, isSubmitting, onRespond }) => {
  const [selectedByQ, setSelectedByQ] = useState<Record<string, string[]>>({});
  const [customOpenByQ, setCustomOpenByQ] = useState<Record<string, boolean>>({});
  const [customTextByQ, setCustomTextByQ] = useState<Record<string, string>>({});

  const isMultiQuestion = questions.length > 1;
  const firstQ = questions[0];

  const resolveAnswersMap = (): Record<string, string[]> => {
    const out: Record<string, string[]> = {};
    for (const q of questions) {
      const picks = [...(selectedByQ[q.id] ?? [])];
      const custom = (customTextByQ[q.id] ?? "").trim();
      if (custom) picks.push(custom);
      if (picks.length > 0) {
        out[q.id] = picks;
      }
    }
    return out;
  };

  const answeredCount = Object.keys(resolveAnswersMap()).length;
  const showSubmitBar =
    isMultiQuestion ||
    Boolean(firstQ.multiSelect) ||
    Boolean(customOpenByQ[firstQ.id]) ||
    firstQ.options.length === 0;

  const handleOptionTap = (q: PermissionQuestionItemDto, label: string) => {
    if (isSubmitting) return;
    if (!isMultiQuestion && !q.multiSelect && !customOpenByQ[q.id]) {
      haptic("medium");
      onRespond(perm.token, {
        optionId: label,
        answers: { [q.id]: [label] },
      });
      return;
    }
    haptic("light");
    setSelectedByQ((prev) => {
      const current = prev[q.id] ?? [];
      if (!q.multiSelect) {
        return { ...prev, [q.id]: [label] };
      }
      const next = current.includes(label)
        ? current.filter((item) => item !== label)
        : [...current, label];
      return { ...prev, [q.id]: next };
    });
  };

  const handleSubmit = () => {
    const answers = resolveAnswersMap();
    const firstVal = Object.values(answers)[0]?.[0];
    if (!firstVal) return;
    haptic("medium");
    onRespond(perm.token, { optionId: firstVal, answers });
  };

  return (
    <div
      data-slot="permission-question-card"
      className="animate-in fade-in-0 slide-in-from-top-2 duration-200 motion-reduce:animate-none rounded-lg border border-primary/40 bg-primary/[0.08] p-2.5 text-xs space-y-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          <HelpCircle className="size-4 shrink-0 text-primary" />
          <span className="truncate">
            {isMultiQuestion ? `Agent 提问（共 ${questions.length} 题）` : "Agent 交互提问"}
          </span>
          <Badge
            variant="outline"
            className="h-4 shrink-0 border-primary/40 px-1.5 text-[10px] text-primary"
          >
            {isMultiQuestion
              ? `已答 ${answeredCount}/${questions.length}`
              : firstQ.multiSelect
                ? "可多选"
                : "需人工选择"}
          </Badge>
        </div>
        <span className="text-[10px] text-muted-foreground">ACP 原生交互</span>
      </div>

      <div className="max-h-64 space-y-2.5 overflow-y-auto overscroll-contain pr-0.5">
        {questions.map((q, qIdx) => {
          const picks = selectedByQ[q.id] ?? [];
          const customOpen = Boolean(customOpenByQ[q.id]) || q.options.length === 0;
          const customText = customTextByQ[q.id] ?? "";
          return (
            <div
              key={q.id}
              className={cn("space-y-1.5", qIdx > 0 && "border-t border-border/50 pt-2")}
            >
              <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-foreground">
                {q.header && (
                  <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                    {q.header}
                  </Badge>
                )}
                <span className="min-w-0 flex-1 break-words leading-snug">
                  {isMultiQuestion && (
                    <span className="me-1 text-primary tabular-nums">{qIdx + 1}.</span>
                  )}
                  {q.question}
                </span>
                {q.multiSelect && (
                  <Badge variant="outline" className="h-4 px-1 text-[10px]">
                    多选
                  </Badge>
                )}
              </div>

              <div className="space-y-1">
                {q.options.map((opt) => {
                  const checked = picks.includes(opt.label);
                  return (
                    <button
                      key={`${q.id}:${opt.label}`}
                      type="button"
                      disabled={isSubmitting}
                      onClick={() => handleOptionTap(q, opt.label)}
                      className={cn(
                        "flex w-full items-start gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors active:scale-[0.99] touch-manipulation",
                        checked
                          ? "border-primary bg-primary/15 text-foreground"
                          : "border-border/80 bg-background/85 text-foreground/90 hover:border-primary/45 hover:bg-background",
                        isSubmitting && "opacity-60",
                      )}
                    >
                      <span
                        className={cn(
                          "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border text-[10px]",
                          checked
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border bg-muted/60 text-muted-foreground",
                        )}
                      >
                        {checked && <CheckIcon className="size-3" />}
                      </span>
                      <span className="min-w-0 flex-1 space-y-0.5">
                        <span className="block font-medium leading-snug break-words">
                          {opt.label}
                        </span>
                        {opt.description && (
                          <span className="block text-[11px] leading-snug text-muted-foreground break-words">
                            {opt.description}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })}

                {!customOpen ? (
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => {
                      haptic("light");
                      setCustomOpenByQ((prev) => ({ ...prev, [q.id]: true }));
                    }}
                    className="flex w-full items-center gap-1.5 rounded-lg border border-dashed border-border/80 bg-background/50 px-2.5 py-1.5 text-[11px] text-muted-foreground hover:border-primary/45 hover:text-foreground touch-manipulation"
                  >
                    <PenLine className="size-3 shrink-0" />
                    <span>其他 / 自定义输入…</span>
                  </button>
                ) : (
                  <Input
                    value={customText}
                    onChange={(e) =>
                      setCustomTextByQ((prev) => ({ ...prev, [q.id]: e.target.value }))
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey && !isMultiQuestion) {
                        e.preventDefault();
                        handleSubmit();
                      }
                    }}
                    placeholder="输入自定义回答…"
                    className="h-7 bg-background text-xs"
                    disabled={isSubmitting}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2">
        <Button
          size="sm"
          variant="outline"
          className="h-7 px-2.5 text-xs border-destructive/40 text-destructive hover:bg-destructive/10 touch-manipulation"
          disabled={isSubmitting}
          onClick={() => {
            haptic("medium");
            onRespond(perm.token, { cancel: true });
          }}
        >
          跳过 / 取消
        </Button>

        {showSubmitBar && (
          <Button
            size="sm"
            className="h-7 gap-1 px-3 text-xs touch-manipulation"
            disabled={isSubmitting || answeredCount === 0}
            onClick={handleSubmit}
          >
            <Send className="size-3" />
            {isMultiQuestion ? `提交回答 (${answeredCount}/${questions.length})` : "提交回答"}
          </Button>
        )}
      </div>
    </div>
  );
};

/**
 * Interactive ACP Elicitation card supporting both `mode: "url"` (clickable link + confirm)
 * and `mode: "form"` (dynamic JSON Schema fields with validation).
 */
const ElicitationCard: FC<{
  perm: PendingPermissionDto;
  elicitation: PermissionElicitationDto;
  isSubmitting: boolean;
  onRespond: (token: string, choice: PermissionResponsePayloadDto) => void;
}> = ({ perm, elicitation, isSubmitting, onRespond }) => {
  const fields = elicitation.fields ?? [];
  const [formValues, setFormValues] = useState<Record<string, string | boolean>>(() => {
    const init: Record<string, string | boolean> = {};
    for (const f of fields) {
      if (f.type === "boolean") {
        init[f.name] = typeof f.defaultValue === "boolean" ? f.defaultValue : false;
      } else if (f.defaultValue !== undefined) {
        init[f.name] = String(f.defaultValue);
      } else if (f.enumValues && f.enumValues.length > 0) {
        init[f.name] = f.enumValues[0];
      } else {
        init[f.name] = "";
      }
    }
    return init;
  });
  const [validationError, setValidationError] = useState<string | null>(null);

  const isUrlMode = elicitation.mode === "url";
  const safeUrl =
    isUrlMode && elicitation.url && /^https?:\/\//i.test(elicitation.url)
      ? elicitation.url
      : undefined;

  const handleSubmitForm = () => {
    setValidationError(null);
    const content: Record<string, ElicitationFieldValueDto> = {};
    for (const f of fields) {
      const raw = formValues[f.name];
      if (f.type === "boolean") {
        content[f.name] = Boolean(raw);
        continue;
      }
      const str = typeof raw === "string" ? raw.trim() : "";
      if (!str) {
        if (f.required) {
          setValidationError(`请填写必填项：${f.title || f.name}`);
          haptic("error");
          return;
        }
        continue;
      }
      if (f.type === "number") {
        const num = Number(str);
        if (!Number.isFinite(num)) {
          setValidationError(`「${f.title || f.name}」必须为有效数字`);
          haptic("error");
          return;
        }
        content[f.name] = num;
      } else {
        content[f.name] = str;
      }
    }
    haptic("medium");
    onRespond(perm.token, { optionId: "accept", formContent: content });
  };

  return (
    <div
      data-slot="permission-elicitation-card"
      className="animate-in fade-in-0 slide-in-from-top-2 duration-200 motion-reduce:animate-none rounded-lg border border-sky-500/40 bg-sky-500/[0.08] p-2.5 text-xs space-y-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-sky-700 dark:text-sky-200">
          {isUrlMode ? (
            <Link2 className="size-4 shrink-0 text-sky-500" />
          ) : (
            <FileSpreadsheet className="size-4 shrink-0 text-sky-500" />
          )}
          <span className="truncate">{perm.title}</span>
          <Badge
            variant="outline"
            className="h-4 shrink-0 border-sky-500/40 px-1.5 text-[10px] text-sky-700 dark:text-sky-300"
          >
            {isUrlMode ? "外部链接" : "表单填写"}
          </Badge>
        </div>
      </div>

      {elicitation.message && (
        <p className="leading-relaxed text-foreground/90 whitespace-pre-wrap break-words">
          {elicitation.message}
        </p>
      )}

      {safeUrl && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-sky-500/30 bg-background/80 px-2.5 py-2">
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
            {safeUrl}
          </span>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-7 shrink-0 gap-1 px-2.5 text-xs touch-manipulation"
            onClick={() => {
              haptic("light");
              openExternalUrl(safeUrl);
            }}
          >
            <ExternalLink className="size-3.5" />
            打开链接
          </Button>
        </div>
      )}

      {!isUrlMode && fields.length > 0 && (
        <div className="max-h-60 space-y-2 overflow-y-auto overscroll-contain rounded-md border border-border/70 bg-background/80 p-2.5">
          {fields.map((f) => {
            const val = formValues[f.name];
            return (
              <div key={f.name} className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-[11px] font-medium text-foreground">
                    {f.title || f.name}
                    {f.required && <span className="ms-0.5 text-destructive">*</span>}
                  </label>
                  {f.type === "boolean" && (
                    <Switch
                      checked={Boolean(val)}
                      disabled={isSubmitting}
                      onCheckedChange={(checked) =>
                        setFormValues((prev) => ({ ...prev, [f.name]: checked }))
                      }
                    />
                  )}
                </div>
                {f.description && (
                  <p className="text-[10px] text-muted-foreground leading-snug">{f.description}</p>
                )}
                {f.type !== "boolean" && f.enumValues && f.enumValues.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {f.enumValues.map((opt) => {
                      const active = val === opt;
                      return (
                        <button
                          key={opt}
                          type="button"
                          disabled={isSubmitting}
                          onClick={() => {
                            haptic("light");
                            setFormValues((prev) => ({ ...prev, [f.name]: opt }));
                          }}
                          className={cn(
                            "rounded-md border px-2 py-1 text-[11px] transition-colors touch-manipulation",
                            active
                              ? "border-primary bg-primary/15 font-medium text-foreground"
                              : "border-border bg-background text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {opt}
                        </button>
                      );
                    })}
                  </div>
                ) : f.type !== "boolean" ? (
                  <Input
                    type={f.type === "number" ? "number" : "text"}
                    value={typeof val === "string" ? val : ""}
                    onChange={(e) =>
                      setFormValues((prev) => ({ ...prev, [f.name]: e.target.value }))
                    }
                    placeholder={f.description || `请输入 ${f.title || f.name}`}
                    className="h-7 bg-background text-xs"
                    disabled={isSubmitting}
                  />
                ) : null}
              </div>
            );
          })}
        </div>
      )}

      {validationError && (
        <div className="rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-[11px] text-destructive">
          {validationError}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          className="h-7 gap-1 px-2.5 text-xs touch-manipulation"
          disabled={isSubmitting}
          onClick={() => {
            if (!isUrlMode) {
              handleSubmitForm();
              return;
            }
            haptic("medium");
            onRespond(perm.token, { optionId: "accept" });
          }}
        >
          <Send className="size-3" />
          {isUrlMode ? "已完成 / 确认" : "提交表单"}
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="h-7 px-2.5 text-xs border-destructive/40 text-destructive hover:bg-destructive/10 touch-manipulation"
          disabled={isSubmitting}
          onClick={() => {
            haptic("medium");
            onRespond(perm.token, { optionId: "decline" });
          }}
        >
          拒绝
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 px-2 text-xs text-muted-foreground touch-manipulation"
          disabled={isSubmitting}
          onClick={() => {
            haptic("light");
            onRespond(perm.token, { cancel: true });
          }}
        >
          取消
        </Button>
      </div>
    </div>
  );
};

export const PermissionApprovalBanner: FC<PermissionApprovalBannerProps> = ({
  items,
  isSubmitting,
  onRespond,
}) => {
  // Two-step confirmation guard (`token:optionId`) for high-risk ops mutations on mobile
  const [armedKey, setArmedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!armedKey) return;
    const timer = window.setTimeout(() => setArmedKey(null), 5000);
    return () => window.clearTimeout(timer);
  }, [armedKey]);

  if (items.length === 0) return null;

  return (
    <div className="shrink-0 space-y-2">
      {items.map((perm) => {
        if (perm.questions && perm.questions.length > 0) {
          return (
            <NativeQuestionsCard
              key={perm.token}
              perm={perm}
              questions={perm.questions}
              isSubmitting={isSubmitting}
              onRespond={onRespond}
            />
          );
        }

        if (perm.elicitation) {
          return (
            <ElicitationCard
              key={perm.token}
              perm={perm}
              elicitation={perm.elicitation}
              isSubmitting={isSubmitting}
              onRespond={onRespond}
            />
          );
        }

        const isQuestion = perm.requestKind === "question";
        const risk = perm.opsRisk;
        const isHighRisk = risk?.level === "high";
        const requiresDoubleTap = Boolean(risk?.requiresConfirmTap && !isQuestion);
        const warningText = perm.securityWarning
          ? [perm.securityWarning.title, perm.securityWarning.message].filter(Boolean).join("：")
          : "";

        return (
          <div
            key={perm.token}
            data-slot="permission-approval-card"
            className={cn(
              "animate-in fade-in-0 slide-in-from-top-2 duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:animate-none rounded-lg border p-2.5 text-xs space-y-2",
              isHighRisk
                ? "border-destructive/50 bg-destructive/10"
                : "border-amber-500/40 bg-amber-500/10",
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div
                className={cn(
                  "flex min-w-0 items-center gap-1.5 font-medium",
                  isHighRisk
                    ? "text-destructive"
                    : "text-amber-700 dark:text-amber-200",
                )}
              >
                {isHighRisk ? (
                  <AlertTriangle className="size-4 shrink-0 text-destructive" />
                ) : (
                  <ShieldAlert className="size-4 shrink-0 text-amber-500 dark:text-amber-400" />
                )}
                <span className="truncate">
                  {isQuestion
                    ? "Agent 交互确认："
                    : isHighRisk
                      ? "高危运维审批："
                      : "工具权限审批："}
                  {perm.title}
                </span>
                <Badge
                  variant="outline"
                  className={cn(
                    "shrink-0 text-[10px]",
                    isHighRisk
                      ? "border-destructive/50 bg-destructive/15 text-destructive"
                      : "border-amber-500/40 text-amber-700 dark:text-amber-300",
                  )}
                >
                  {isQuestion ? "需人工选择" : isHighRisk ? "高危 · 需二次确认" : perm.kind}
                </Badge>
              </div>
              <span className="text-[10px] text-muted-foreground">
                也可在对应聊天通道内直接操作
              </span>
            </div>

            {risk && (
              <div
                data-slot="permission-ops-risk"
                className="grid gap-1.5 rounded-md border border-border/70 bg-background/75 p-2 text-[11px]"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge
                    variant={isHighRisk ? "destructive" : "secondary"}
                    className="h-5 px-1.5 text-[10px]"
                  >
                    {risk.actionLabel}
                  </Badge>
                  {risk.targetHost && (
                    <span className="inline-flex items-center gap-1 rounded border border-border/70 bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                      <Server className="size-3 shrink-0 text-primary" />
                      {risk.targetHost}
                    </span>
                  )}
                </div>
                {risk.impactScope && (
                  <div className="text-foreground/85">
                    <span className="font-medium text-muted-foreground">影响范围：</span>
                    {risk.impactScope}
                  </div>
                )}
                {risk.rollbackHint && (
                  <div className="flex items-start gap-1 text-muted-foreground">
                    <RotateCcw className="mt-0.5 size-3 shrink-0" />
                    <span>
                      <span className="font-medium text-foreground/80">回滚参考：</span>
                      {risk.rollbackHint}
                    </span>
                  </div>
                )}
              </div>
            )}

            {warningText && (
              <div className="rounded border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-[11px] text-destructive">
                ⚠️ {warningText}
              </div>
            )}

            {perm.preview && (
              <pre className="max-h-24 overflow-auto rounded bg-background/70 p-2 font-mono text-[11px] text-muted-foreground">
                {perm.preview}
              </pre>
            )}

            {perm.options.some((o) => Boolean(o.description)) && (
              <div className="space-y-1 rounded bg-background/60 p-2 text-[11px] text-muted-foreground">
                {perm.options
                  .filter((o) => Boolean(o.description))
                  .map((o) => (
                    <div key={o.optionId}>
                      <span className="font-medium text-foreground">{o.name}</span>：{o.description}
                    </div>
                  ))}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-1.5">
              {perm.options.map((opt) => {
                const key = `${perm.token}:${opt.optionId}`;
                const isArmed = requiresDoubleTap && armedKey === key;
                return (
                  <Button
                    key={opt.optionId}
                    size="sm"
                    variant={isArmed ? "destructive" : "default"}
                    className="h-7 px-2.5 text-xs touch-manipulation"
                    disabled={isSubmitting}
                    onClick={() => {
                      if (requiresDoubleTap && !isArmed) {
                        haptic("light");
                        setArmedKey(key);
                        return;
                      }
                      setArmedKey(null);
                      haptic("medium");
                      onRespond(perm.token, { optionId: opt.optionId });
                    }}
                  >
                    {isArmed ? `再次点击确认：${opt.name}` : opt.name}
                  </Button>
                );
              })}
              <Button
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs border-destructive/40 text-destructive hover:bg-destructive/10 touch-manipulation"
                disabled={isSubmitting}
                onClick={() => {
                  setArmedKey(null);
                  haptic("medium");
                  onRespond(perm.token, { cancel: true });
                }}
              >
                拒绝 / 取消
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
};
