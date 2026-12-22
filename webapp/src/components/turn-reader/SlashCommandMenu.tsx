import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FC,
  type KeyboardEvent,
} from "react";
import { useAui, useAuiState } from "@assistant-ui/react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Loader2, Terminal } from "lucide-react";
import { QuickComposerContext } from "@/components/turn-reader/QuickComposerContext";
import { haptic } from "@/lib/platform";
import {
  filterSlashCommands,
  formatSelectedSlashCommand,
  parseSlashQuery,
} from "@/lib/slash-commands";
import { useWorkbenchStore } from "@/stores/workbench-store";
import type { AvailableCommandDto } from "@shared/contracts";

export const SlashCommandMenu: FC = () => {
  const aui = useAui();
  const {
    sessionId,
    view,
    isConnectingCommands,
    onRequestConnectCommands,
    slashKeyHandlerRef,
  } = useContext(QuickComposerContext);
  const composerText = useAuiState((s) => s.composer.text);
  const setComposerDraft = useWorkbenchStore((s) => s.setComposerDraft);
  const setRuntimeCommandsCache = useWorkbenchStore((s) => s.setRuntimeCommandsCache);
  const runtimeId = view?.record.runtimeId ?? "";
  const cachedRuntimeCommands = useWorkbenchStore((s) =>
    runtimeId ? s.cachedCommandsByRuntime[runtimeId] : undefined,
  );

  const [activeIndex, setActiveIndex] = useState(0);
  const [userNavigated, setUserNavigated] = useState(false);
  const [dismissedToken, setDismissedToken] = useState<string | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const requestedConnectSessionRef = useRef<string | null>(null);
  const auiRef = useRef(aui);
  auiRef.current = aui;

  const parsed = useMemo(() => parseSlashQuery(composerText), [composerText]);
  const serverCommands = view?.availableCommands ?? [];
  const project = useQuery({
    queryKey: ["project-config", sessionId],
    queryFn: () => api.projectConfig(sessionId!),
    enabled: !!sessionId && !!parsed,
    retry: false, gcTime: 0, refetchOnWindowFocus: false,
  });
  // Project commands are authorized per session and must never enter the runtime cache.
  const commands = useMemo(() => {
    const runtime = serverCommands.length > 0 ? serverCommands : (cachedRuntimeCommands ?? []);
    const local: AvailableCommandDto[] = [];
    if (parsed && !project.isError) {
      for (const row of project.data?.resources ?? []) {
        if (!row.command || !["approved", "ready", "sent", "requested"].includes(row.status)) continue;
        const name = row.command.slice(1);
        if (runtime.some(c => c.name.replace(/^\/+/, "").toLowerCase() === name)) continue;
        local.push({
          name,
          description: row.kind === "agent" ? "请求委派子智能体" : "执行项目工作流",
          input: { hint: row.kind === "agent" ? "任务（必填）" : "补充说明（可选）" },
        });
      }
    }
    return [...runtime, ...local];
  }, [serverCommands, cachedRuntimeCommands, parsed, project.data, project.isError]);

  // Persist freshly fetched runtime commands into Zustand localStorage cache for 0ms opens
  useEffect(() => {
    if (runtimeId && serverCommands.length > 0) {
      setRuntimeCommandsCache(runtimeId, serverCommands);
    }
  }, [runtimeId, serverCommands, setRuntimeCommandsCache]);

  const matches = useMemo(
    () => (parsed ? filterSlashCommands(commands, parsed.query) : []),
    [commands, parsed],
  );

  // Reset dismissal & highlight when query changes or session switches
  useEffect(() => {
    setActiveIndex(0);
    setUserNavigated(false);
    if (!parsed || parsed.rawToken !== dismissedToken) {
      setDismissedToken(null);
    }
  }, [parsed?.rawToken, sessionId]);

  // If user types "/" on an idle session that hasn't connected yet, lazily connect once to fetch ACP commands
  useEffect(() => {
    if (!parsed || !sessionId || !view) return;
    if (commands.length > 0 || isConnectingCommands || project.isFetching || parsed.query.toLowerCase().startsWith("p-")) return;
    if (view.connectionStatus !== "idle") return;
    if (requestedConnectSessionRef.current === sessionId) return;
    requestedConnectSessionRef.current = sessionId;
    onRequestConnectCommands();
  }, [
    parsed,
    sessionId,
    view,
    commands.length,
    project.isFetching,
    isConnectingCommands,
    onRequestConnectCommands,
  ]);

  const isDismissed = Boolean(parsed && dismissedToken === parsed.rawToken);
  const showConnecting = Boolean(parsed && !isDismissed && commands.length === 0 && isConnectingCommands);
  const isOpen = Boolean(parsed && !isDismissed && matches.length > 0);
  const clampedIndex = matches.length > 0 ? Math.min(activeIndex, matches.length - 1) : 0;

  useEffect(() => {
    if (!isOpen) return;
    itemRefs.current[clampedIndex]?.scrollIntoView({ block: "nearest" });
  }, [clampedIndex, isOpen]);

  const applyCommand = useCallback(
    (cmd: AvailableCommandDto) => {
      const nextText = formatSelectedSlashCommand(cmd);
      haptic("light");
      auiRef.current.composer().setText(nextText);
      if (sessionId) {
        setComposerDraft(sessionId, nextText);
      }
      setDismissedToken(null);
      setUserNavigated(false);
      // Keep focus in the composer input after tapping a command
      requestAnimationFrame(() => {
        const input = document.querySelector<HTMLTextAreaElement>(".aui-composer-input");
        if (input) {
          input.focus();
          const len = input.value.length;
          input.setSelectionRange(len, len);
        }
      });
    },
    [sessionId, setComposerDraft],
  );

  useEffect(() => {
    if (!slashKeyHandlerRef) return;
    slashKeyHandlerRef.current = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (!isOpen || matches.length === 0) return false;
      if (e.nativeEvent.isComposing || e.keyCode === 229) return false;

      if (e.key === "ArrowDown") {
        e.preventDefault();
        setUserNavigated(true);
        setActiveIndex((prev) => (prev + 1) % matches.length);
        return true;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setUserNavigated(true);
        setActiveIndex((prev) => (prev - 1 + matches.length) % matches.length);
        return true;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissedToken(parsed?.rawToken ?? null);
        return true;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        applyCommand(matches[clampedIndex]);
        return true;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        const chosen = matches[clampedIndex];
        const cleanName = chosen.name.replace(/^\/+/, "").toLowerCase();
        const typedQuery = (parsed?.query ?? "").toLowerCase();
        // If user already typed an exact command without arrow navigation, let Enter submit directly
        if (!userNavigated && typedQuery === cleanName) {
          return false;
        }
        e.preventDefault();
        applyCommand(chosen);
        return true;
      }
      return false;
    };
    return () => {
      slashKeyHandlerRef.current = null;
    };
  }, [slashKeyHandlerRef, isOpen, matches, clampedIndex, parsed?.query, parsed?.rawToken, userNavigated, applyCommand]);

  if (!isOpen && !showConnecting) return null;

  return (
    <div
      role="listbox"
      aria-label="斜杠命令列表"
      className="animate-in fade-in-0 slide-in-from-bottom-2 zoom-in-[0.98] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:animate-none rounded-xl border border-border/80 bg-popover/95 px-2 py-1.5 text-xs shadow-sm backdrop-blur-xs space-y-1"
    >
      <div className="flex items-center justify-between gap-2 px-1 text-[11px] text-muted-foreground">
        <span className="flex items-center gap-1.5 font-medium text-foreground/90">
          {showConnecting ? (
            <Loader2 className="size-3.5 animate-spin text-primary" />
          ) : (
            <Terminal className="size-3.5 text-primary" />
          )}
          <span>
            {showConnecting
              ? `正在连接 ${view?.runtimeName ?? "Agent"} 获取可用命令…`
              : `${view?.runtimeName ?? "Agent"} 斜杠命令（${matches.length}）`}
          </span>
        </span>
        {!showConnecting && (
          <span className="hidden sm:inline text-[10px]">点击或按 Tab / Enter 补全</span>
        )}
      </div>

      {!showConnecting && (
        <div className="max-h-48 overflow-y-auto space-y-0.5">
          {matches.map((cmd, idx) => {
            const selected = idx === clampedIndex;
            const cleanName = cmd.name.replace(/^\/+/, "");
            return (
              <button
                key={`${cleanName}-${idx}`}
                ref={(el) => {
                  itemRefs.current[idx] = el;
                }}
                type="button"
                role="option"
                aria-selected={selected}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => applyCommand(cmd)}
                className={
                  selected
                    ? "flex w-full items-start gap-2 rounded-lg bg-accent px-2 py-1.5 text-left text-accent-foreground transition-colors"
                    : "flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left text-foreground/90 transition-colors hover:bg-accent/60"
                }
              >
                <span className="max-w-[60%] shrink-0 break-all font-mono text-[12px] font-semibold text-primary">
                  /{cleanName}
                </span>
                <span className="min-w-0 flex-1 space-y-0.5">
                  {cmd.description ? (
                    <span className="block truncate text-[11px] text-muted-foreground">
                      {cmd.description}
                    </span>
                  ) : null}
                  {cmd.input?.hint ? (
                    <span className="block truncate font-mono text-[10px] text-muted-foreground/80">
                      参数：{cmd.input.hint}
                    </span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
