import { lazy, memo, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  useScrollLock,
  type ToolCallMessagePartComponent,
} from "@assistant-ui/react";
import {
  ActivityIcon,
  AlertCircleIcon,
  BotIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  FileDiffIcon,
  FileTextIcon,
  GlobeIcon,
  Loader2Icon,
  SearchIcon,
  TerminalIcon,
  WrenchIcon,
  XCircleIcon,
} from "lucide-react";

const LazyOpsCardRenderer = lazy(() => import("@/components/turn-reader/OpsCardRenderer"));
import {
  CollapsibleContent,
  CollapsibleRoot,
  CollapsibleTrigger,
} from "@/components/assistant-ui/elements/collapsible-root";
import { QuickComposerContext } from "@/components/turn-reader/QuickComposerContext";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/platform";
import { setPreviewReturnFocus } from "@/lib/workspace-preview";
import {
  getDisplayBasename,
  resolveToolUiMeta,
  toWorkspaceRelPath,
  type SemanticToolCategory,
} from "@/lib/tool-ui-meta";
import { cn } from "@/lib/utils";
import { useWorkbenchStore } from "@/stores/workbench-store";

const ANIMATION_DURATION = 180;

const CATEGORY_ICON: Record<SemanticToolCategory, React.ElementType> = {
  execute: TerminalIcon,
  edit: FileDiffIcon,
  read: FileTextIcon,
  search: SearchIcon,
  fetch: GlobeIcon,
  subagent: BotIcon,
  other: WrenchIcon,
};

const CATEGORY_LABEL: Record<SemanticToolCategory, string> = {
  execute: "终端",
  edit: "改动",
  read: "读取",
  search: "检索",
  fetch: "请求",
  subagent: "子代理",
  other: "工具",
};

function formatToolDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const seconds = ms / 1000;
  if (seconds < 10) return `${(Math.floor(seconds * 10) / 10).toFixed(1)}s`;
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  return `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
}

function CompactDiffBlock({ diff }: { diff: string }) {
  const lines = useMemo(() => diff.split("\n"), [diff]);
  return (
    <div
      data-slot="tele-tool-diff"
      className="max-h-56 overflow-auto rounded-md border border-border/70 bg-background/80 font-mono text-[11px] leading-relaxed"
    >
      <div className="min-w-fit py-1">
        {lines.map((line, i) => {
          const isHunk = line.startsWith("@@");
          const isAdd = !line.startsWith("+++") && line.startsWith("+");
          const isDel = !line.startsWith("---") && line.startsWith("-");
          return (
            <div
              key={i}
              className={cn(
                "px-2.5 whitespace-pre",
                isHunk && "bg-primary/10 text-primary/85 font-medium py-0.5",
                isAdd && "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
                isDel && "bg-rose-500/12 text-rose-700 dark:text-rose-300",
                !isHunk && !isAdd && !isDel && "text-muted-foreground",
              )}
            >
              {line || " "}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function CompactTerminalBlock({
  command,
  output,
  isError,
}: {
  command?: string;
  output?: string;
  isError?: boolean;
}) {
  const trimmedOutput = useMemo(() => {
    if (!output) return "";
    // Avoid repeating the command line if outputText starts with the exact `$ command`
    if (command && output.startsWith(`$ ${command}`)) {
      return output.slice(command.length + 2).trim();
    }
    return output;
  }, [command, output]);

  return (
    <div
      data-slot="tele-tool-terminal"
      className={cn(
        "overflow-hidden rounded-md border bg-muted/40 font-mono text-[11px]",
        isError ? "border-destructive/40" : "border-border/70",
      )}
    >
      {command && (
        <div className="border-b border-border/60 bg-background/70 px-2.5 py-1.5 text-foreground/90 overflow-x-auto whitespace-pre">
          <span className="select-none text-muted-foreground">$ </span>
          {command}
        </div>
      )}
      {trimmedOutput && (
        <pre
          className={cn(
            "max-h-52 overflow-auto px-2.5 py-2 leading-relaxed whitespace-pre-wrap break-words",
            isError ? "text-destructive/90" : "text-muted-foreground",
          )}
        >
          {trimmedOutput}
        </pre>
      )}
    </div>
  );
}

const TeleBotToolCardImpl: ToolCallMessagePartComponent = ({
  toolName,
  args,
  argsText,
  result,
  status,
  isError,
}) => {
  const { view } = useContext(QuickComposerContext);
  const setCurrentDir = useWorkbenchStore((s) => s.setCurrentDir);
  const setOpenFilePath = useWorkbenchStore((s) => s.setOpenFilePath);

  const collapsibleRef = useRef<HTMLDivElement>(null);
  const lockScroll = useScrollLock(collapsibleRef, ANIMATION_DURATION);
  const startedAt = typeof args?.startedAt === "number" ? args.startedAt : undefined;
  const durationMs = typeof args?.durationMs === "number" ? args.durationMs : undefined;
  const ticking = status?.type === "running" && startedAt !== undefined && durationMs === undefined;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking, startedAt]);
  const elapsedMs = durationMs ?? (ticking ? Math.max(0, now - startedAt) : undefined);

  const meta = useMemo(
    () =>
      resolveToolUiMeta({
        toolName,
        args: (args ?? undefined) as Record<string, unknown> | undefined,
        argsText,
        result,
      }),
    [toolName, args, argsText, result],
  );

  // Auto-open rich Ops cards so metrics/health/trace/logs are immediately readable; keep regular tools compact
  const [open, setOpen] = useState(() => Boolean(meta.opsCard));
  const autoOpenedOpsRef = useRef(Boolean(meta.opsCard));
  useEffect(() => {
    if (meta.opsCard && !autoOpenedOpsRef.current) {
      autoOpenedOpsRef.current = true;
      setOpen(true);
    }
  }, [meta.opsCard]);

  const workspaceRelPath = useMemo(
    () => toWorkspaceRelPath(meta.filePath, view?.record.workspaceRoot),
    [meta.filePath, view?.record.workspaceRoot],
  );

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      lockScroll();
      setOpen(nextOpen);
    },
    [lockScroll],
  );

  const handleOpenInWorkspace = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      if (!workspaceRelPath) return;
      haptic("light");
      const lastSlash = workspaceRelPath.lastIndexOf("/");
      setCurrentDir(lastSlash > 0 ? workspaceRelPath.slice(0, lastSlash) : "");
      setPreviewReturnFocus(event.currentTarget);
      setOpenFilePath(workspaceRelPath);
    },
    [workspaceRelPath, setCurrentDir, setOpenFilePath],
  );

  const reportedType = status?.type ?? "complete";
  const statusType =
    reportedType === "complete" && isError ? "incomplete" : reportedType;
  const pending = args?.status === "pending";
  const isRunning = statusType === "running" && !pending;
  const isFailed =
    statusType === "incomplete" ||
    Boolean(isError) ||
    (meta.exitCode !== undefined && meta.exitCode !== 0);
  const isCancelled =
    args?.status === "cancelled" || args?.status === "canceled" || args?.status === "interrupted" ||
    (status?.type === "incomplete" && status.reason === "cancelled");

  const CategoryIcon = CATEGORY_ICON[meta.category];
  const Icon = isRunning
    ? Loader2Icon
    : statusType === "requires-action"
      ? AlertCircleIcon
      : isFailed && !isCancelled
        ? XCircleIcon
        : CategoryIcon;

  const hasErrorText =
    status?.type === "incomplete" && status.reason === "error" && status.error !== undefined;
  const hasBody = Boolean(
    hasErrorText ||
      meta.opsCard ||
      meta.diffPreview ||
      meta.command ||
      meta.outputText ||
      meta.approvalNote ||
      workspaceRelPath,
  );

  const headerInner = (
    <>
      <Icon
        className={cn(
          "size-3.5 shrink-0",
          isRunning && "animate-spin text-primary motion-reduce:animate-none",
          !isRunning && isFailed && !isCancelled && "text-destructive",
          !isRunning && !isFailed && "text-muted-foreground",
        )}
      />
      <span className="shrink-0 text-[11px] font-medium text-muted-foreground/80">
        {CATEGORY_LABEL[meta.category]}
      </span>
      <span
        className={cn(
          "min-w-0 truncate text-start text-xs text-foreground/85",
          isCancelled && "line-through text-muted-foreground",
          isRunning && "shimmer motion-reduce:animate-none",
        )}
      >
        {toolName}
      </span>

      {/* Compact high-signal badges */}
      {meta.category === "execute" && meta.exitCode !== undefined && (
        <Badge
          variant="outline"
          className={cn(
            "h-4 shrink-0 px-1.5 font-mono text-[10px] leading-none",
            meta.exitCode === 0
              ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
              : "border-destructive/40 bg-destructive/10 text-destructive",
          )}
        >
          exit {meta.exitCode}
        </Badge>
      )}

      {meta.diffStats && (
        <span className="inline-flex shrink-0 items-center gap-1 rounded border border-border/60 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] leading-none">
          {meta.diffStats.additions > 0 && (
            <span className="text-emerald-600 dark:text-emerald-400">
              +{meta.diffStats.additions}
            </span>
          )}
          {meta.diffStats.deletions > 0 && (
            <span className="text-rose-600 dark:text-rose-400">
              -{meta.diffStats.deletions}
            </span>
          )}
        </span>
      )}

      {meta.filePath && !meta.diffStats && (
        <span className="hidden sm:inline-block max-w-36 truncate rounded bg-muted/50 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
          {getDisplayBasename(meta.filePath)}
        </span>
      )}

      {meta.opsCard && (
        <Badge
          variant="outline"
          className="h-4 shrink-0 gap-1 border-primary/35 bg-primary/10 px-1.5 text-[10px] leading-none text-primary"
        >
          <ActivityIcon className="size-2.5" />
          运维视图
        </Badge>
      )}

      {meta.category === "subagent" && meta.subagentMeta?.childActivity && (
        <span className="hidden sm:inline-block max-w-44 truncate rounded bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary">
          {meta.subagentMeta.childActivity}
        </span>
      )}

      {meta.category === "subagent" && typeof meta.subagentMeta?.tokens === "number" && (
        <Badge
          variant="outline"
          className="h-4 shrink-0 px-1.5 font-mono text-[10px] leading-none text-muted-foreground"
        >
          {meta.subagentMeta.tokens >= 1000
            ? `${(meta.subagentMeta.tokens / 1000).toFixed(1)}k tok`
            : `${meta.subagentMeta.tokens} tok`}
        </Badge>
      )}

      {pending && statusType === "running" && <span className="shrink-0 text-[11px] text-muted-foreground">{args?.approvalOnly ? "已放行" : "等待中"}</span>}
      {elapsedMs !== undefined && (
        <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
          {formatToolDuration(elapsedMs)}
        </span>
      )}
    </>
  );

  if (!hasBody) {
    return (
      <div
        data-slot="tele-tool-card"
        className="flex w-full max-w-full items-center gap-1.5 py-1 text-muted-foreground"
      >
        {headerInner}
      </div>
    );
  }

  return (
    <CollapsibleRoot
      ref={collapsibleRef}
      data-slot="tele-tool-card"
      open={open}
      onOpenChange={handleOpenChange}
      className="group/tele-tool-card w-full max-w-full"
      style={{ "--animation-duration": `${ANIMATION_DURATION}ms` } as React.CSSProperties}
    >
      <CollapsibleTrigger className="group/trigger flex w-fit max-w-full items-center gap-1.5 rounded-md py-1 pr-1 text-muted-foreground transition-colors hover:text-foreground active:scale-[0.99] touch-manipulation">
        {headerInner}
        <ChevronDownIcon className="size-3.5 shrink-0 -rotate-90 transition-transform duration-(--animation-duration) group-data-open/trigger:rotate-0 group-data-panel-open/trigger:rotate-0 motion-reduce:transition-none" />
      </CollapsibleTrigger>

      <CollapsibleContent className="relative overflow-hidden text-xs outline-none data-closed:animate-collapsible-up data-open:animate-collapsible-down motion-reduce:animate-none">
        <div className="flex flex-col gap-1.5 ps-5 pt-1 pb-2">
          {hasErrorText && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
              {typeof status.error === "string" ? status.error : JSON.stringify(status.error)}
            </div>
          )}

          {(meta.filePath || workspaceRelPath) && (
            <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-md border border-border/60 bg-muted/30 px-2 py-1">
              <span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground">
                {workspaceRelPath ?? meta.filePath}
              </span>
              {workspaceRelPath && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-6 shrink-0 gap-1 px-2 text-[11px] text-primary"
                  onClick={handleOpenInWorkspace}
                >
                  <ExternalLinkIcon className="size-3" />
                  在工作区打开
                </Button>
              )}
            </div>
          )}

          {meta.opsCard ? (
            <Suspense
              fallback={
                <div className="rounded-md border border-border/60 bg-muted/30 px-2.5 py-2 text-[11px] text-muted-foreground">
                  正在加载运维视图…
                </div>
              }
            >
              <LazyOpsCardRenderer card={meta.opsCard} />
            </Suspense>
          ) : meta.diffPreview ? (
            <CompactDiffBlock diff={meta.diffPreview} />
          ) : meta.category === "execute" ? (
            <CompactTerminalBlock
              command={meta.command}
              output={meta.outputText}
              isError={isFailed && !isCancelled}
            />
          ) : meta.outputText ? (
            <pre className="max-h-52 overflow-auto rounded-md border border-border/60 bg-muted/30 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-muted-foreground whitespace-pre-wrap break-words">
              {meta.outputText}
            </pre>
          ) : null}

          {meta.approvalNote && (
            <p className="text-[11px] text-muted-foreground">审批记录：{meta.approvalNote}</p>
          )}
        </div>
      </CollapsibleContent>
    </CollapsibleRoot>
  );
};

export const TeleBotToolCard = memo(TeleBotToolCardImpl);
TeleBotToolCard.displayName = "TeleBotToolCard";
