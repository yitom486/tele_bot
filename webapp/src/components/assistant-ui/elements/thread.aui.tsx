"use client";

import { isRunningTool, isToolExecution } from "@shared/tool-activity";
import { MessageScroller } from "@/components/agents/message-scroller";
import {
  ComposerAddAttachment,
  ComposerAttachments,
  UserMessageAttachments,
} from "@/components/assistant-ui/elements/attachment.aui";
import {
  CollapsibleContent,
  CollapsibleRoot,
  CollapsibleTrigger,
} from "@/components/assistant-ui/elements/collapsible-root";
import { File, getFileHref } from "@/components/assistant-ui/elements/file";
import { ThreadFollowupSuggestions } from "@/components/assistant-ui/elements/follow-up-suggestions.aui";
import { Image as MessageImage } from "@/components/assistant-ui/elements/image";
import { MarkdownText } from "@/components/assistant-ui/elements/markdown-text";
import {
  Reasoning,
  ReasoningContent,
  ReasoningRoot,
  ReasoningText,
  ReasoningTrigger,
} from "@/components/assistant-ui/elements/reasoning.aui";
import { ToolFallback } from "@/components/assistant-ui/elements/tool-fallback.aui";
import {
  ToolGroupContent,
  ToolGroupRoot,
  ToolGroupTrigger,
} from "@/components/assistant-ui/elements/tool-group.aui";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  classifyInterimNarrationIndices,
  formatChainOfThoughtSummary,
  summarizeChainOfThoughtGroup,
} from "@/lib/assistant-parts";
import { formatFileCitations } from "@shared/file-citations";
import { normalizeStreamdownMarkdown } from "@/lib/markdown-preprocess";
import { copyTextToClipboard, markdownToPlainText } from "@/lib/markdown-to-plain";
import { haptic } from "@/lib/platform";
import { cn } from "@/lib/utils";
import {
  ActionBarMorePrimitive,
  ActionBarPrimitive,
  AuiIf,
  type AssistantState,
  BranchPickerPrimitive,
  ComposerPrimitive,
  ErrorPrimitive,
  groupPartByType,
  MessagePrimitive,
  SuggestionPrimitive,
  ThreadPrimitive,
  type FileMessagePartComponent,
  type ImageMessagePartComponent,
  type TextMessagePartComponent,
  type ToolCallMessagePartComponent,
  useAuiState,
} from "@assistant-ui/react";
import {
  ArrowUpIcon,
  AudioLinesIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  FileCode2Icon,
  MicIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PhoneIcon,
  RefreshCwIcon,
  SparklesIcon,
  TriangleAlertIcon,
  Loader2Icon,
  SquareIcon,
  PlayIcon,
  ThumbsDownIcon,
  ThumbsUpIcon,
} from "lucide-react";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type FC,
  type KeyboardEvent,
  type PropsWithChildren,
} from "react";

export type ThreadGroupPart = MessagePrimitive.GroupedParts.GroupPart;

const DefaultToolGroup: FC<PropsWithChildren<{ group: ThreadGroupPart }>> = ({
  group,
  children,
}) => {
  const [open, setOpen] = useState(false);
  const parts = useAuiState((s) => s.message.parts);
  const isLive = useAuiState((s) => s.message.status?.type === "running");
  let count = 0;
  let active = 0;
  let peak = 0;
  for (const index of group.indices) {
    const part = parts[index];
    if (part?.type !== "tool-call" || !isToolExecution(part.args ?? {})) continue;
    count++;
    if (isLive && isRunningTool(part.args?.status)) active++;
    if (typeof part.args?.concurrencyAtStart === "number") peak = Math.max(peak, part.args.concurrencyAtStart);
  }
  const label = [
    count ? `已调用 ${count} 项工具` : "活动记录",
    active && `${active} 项执行中`,
    peak > 1 && `峰值 ${peak}`,
  ].filter(Boolean).join(" · ");

  return (
    <ToolGroupRoot
      variant="ghost"
      open={open || group.counts.requiresAction > 0}
      onOpenChange={setOpen}
    >
      <ToolGroupTrigger
        count={count}
        active={active > 0}
        label={label}
      />
      <ToolGroupContent>{children}</ToolGroupContent>
    </ToolGroupRoot>
  );
};

const ChainOfThoughtGroup: FC<PropsWithChildren<{ group: ThreadGroupPart }>> = ({
  group,
  children,
}) => {
  const parts = useAuiState((s) => s.message.parts);
  const isMessageRunning = useAuiState((s) => s.message.status?.type === "running");
  const [userOpen, setUserOpen] = useState<boolean | null>(null);

  const stats = useMemo(
    () => summarizeChainOfThoughtGroup(parts, group.indices, { isMessageRunning }),
    [parts, group.indices, isMessageRunning],
  );

  // Single-block chains (e.g. only 1 reasoning block OR only 1 tool group) already manage
  // their own collapsible disclosure, so avoid redundant double-nested wrappers.
  if (stats.distinctSubBlocks <= 1) {
    return <div data-slot="aui_chain-of-thought">{children}</div>;
  }

  const isFrontierLive =
    isMessageRunning && (group.status.type === "running" || !stats.hasSubstantiveAfter);
  const isOpen =
    group.counts.requiresAction > 0
      ? true
      : userOpen !== null
        ? userOpen
        : isFrontierLive;

  const summaryLabel = formatChainOfThoughtSummary(stats, isFrontierLive, isMessageRunning);

  return (
    <CollapsibleRoot
      data-slot="aui_chain-of-thought"
      open={isOpen}
      onOpenChange={setUserOpen}
      className={cn(
        "group/cot my-2 rounded-xl border transition-colors",
        isFrontierLive
          ? "border-primary/25 bg-primary/[0.025]"
          : "border-border/70 bg-muted/25",
      )}
    >
      <CollapsibleTrigger
        data-slot="cot-trigger"
        className="group/trigger flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-muted-foreground transition-colors hover:text-foreground outline-none select-none"
      >
        {isFrontierLive || isMessageRunning ? (
          <Loader2Icon className="size-3.5 shrink-0 animate-spin text-primary motion-reduce:animate-none" />
        ) : (
          <SparklesIcon className="size-3.5 shrink-0 text-muted-foreground/80" />
        )}
        <span
          className={cn(
            "min-w-0 flex-1 truncate font-medium",
            isFrontierLive &&
              "shimmer shimmer-speed-140 text-foreground/80 motion-reduce:animate-none",
          )}
        >
          {summaryLabel}
        </span>
        <ChevronDownIcon
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none",
            "-rotate-90 group-data-open/trigger:rotate-0 group-data-panel-open/trigger:rotate-0",
          )}
        />
      </CollapsibleTrigger>
      <CollapsibleContent
        className={cn(
          "overflow-hidden outline-none ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:animate-none",
          "data-closed:animate-collapsible-up data-open:animate-collapsible-down",
          "data-closed:fill-mode-forwards data-closed:pointer-events-none",
          "[--tw-duration:200ms]",
        )}
      >
        <div className="space-y-1.5 border-t border-border/50 px-3 py-2">{children}</div>
      </CollapsibleContent>
    </CollapsibleRoot>
  );
};

const shouldShowComposerResume = (s: AssistantState) =>
  !!s.thread.canResume && s.composer.type === "thread" && s.composer.isEmpty;

const reasoningDuration = (timing: ThreadGroupPart["timing"]) =>
  timing?.completedAt === undefined
    ? undefined
    : Math.round((timing.completedAt - timing.startedAt) / 1000);

/**
 * Optional component overrides for the thread. `AssistantMessage` and
 * `Welcome` replace whole sections; the message slots override tool calls,
 * part groups, and the pending indicator. Tool UIs registered
 * by name (toolkit `render`, `useAssistantDataUI`) take precedence over
 * `ToolFallback`. When `TaskGroup` is set, tool calls that carry a nested
 * conversation and have no registered UI render through it instead of the
 * tool group; without it they render like any other tool call.
 * `ComposerExtra` renders in the composer's action row beside the attach
 * button.
 */
export type ThreadComponents = {
  AssistantMessage?: ComponentType | undefined;
  Welcome?: ComponentType | undefined;
  Indicator?: ComponentType | undefined;
  ToolFallback?: ToolCallMessagePartComponent | undefined;
  ToolGroup?:
    | ComponentType<PropsWithChildren<{ group: ThreadGroupPart }>>
    | undefined;
  ReasoningGroup?:
    | ComponentType<PropsWithChildren<{ group: ThreadGroupPart }>>
    | undefined;
  TaskGroup?: ComponentType<{ group: ThreadGroupPart }> | undefined;
  ComposerExtra?: ComponentType | undefined;
  ComposerTop?: ComponentType | undefined;
  ComposerBusyActions?: ComponentType | undefined;
  ComposerVoiceAction?: ComponentType | undefined;
};

const messageGroupBy = groupPartByType({
  reasoning: ["group-chainOfThought", "group-reasoning"],
  "tool-call": ["group-chainOfThought", "group-tool"],
  "standalone-tool-call": [],
});

type ThreadGroupKey =
  | "group-chainOfThought"
  | "group-reasoning"
  | "group-tool"
  | "group-task";

const TASK_GROUP_PATH: readonly ThreadGroupKey[] = [
  "group-chainOfThought",
  "group-task",
];

const taskAwareGroupBy = (
  part: Parameters<typeof messageGroupBy>[0],
  context?: Parameters<typeof messageGroupBy>[1],
): readonly ThreadGroupKey[] => {
  const path = messageGroupBy(part, context);
  return part.type === "tool-call" &&
    part.messages !== undefined &&
    path.length > 0 &&
    !context?.toolUIs?.[part.toolName]?.length
    ? TASK_GROUP_PATH
    : path;
};

export type ThreadProps = {
  components?: ThreadComponents | undefined;
  autoFocus?: boolean | undefined;
  isActive?: boolean;
  scrollerKey?: string | null | undefined;
  scrollToBottomSignal?: number | undefined;
  onComposerTextChange?: ((text: string) => void) | undefined;
  onBusyEnter?: ((mode: "follow_up" | "steer") => void) | undefined;
  onComposerKeyDown?: ((e: KeyboardEvent<HTMLTextAreaElement>) => boolean) | undefined;
};

const EMPTY_COMPONENTS: ThreadComponents = {};

const ThreadComponentsContext =
  createContext<ThreadComponents>(EMPTY_COMPONENTS);

const ComposerHooksContext = createContext<{
  onComposerTextChange?: ((text: string) => void) | undefined;
  onBusyEnter?: ((mode: "follow_up" | "steer") => void) | undefined;
  onComposerKeyDown?: ((e: KeyboardEvent<HTMLTextAreaElement>) => boolean) | undefined;
}>({});

// Startup exposes a loading placeholder thread; treat it as a new chat so
// the composer mounts centered. Loads after startup keep the docked layout.
const isNewChatView = (s: AssistantState) =>
  s.thread.messages.length === 0 &&
  (!s.thread.isLoading || s.threads.isLoading);

// A switched thread that is still fetching its history: skeleton, not welcome.
const isHistoryLoadingView = (s: AssistantState) =>
  s.thread.messages.length === 0 &&
  s.thread.isLoading &&
  !s.thread.isDisabled &&
  !s.threads.isLoading;

const ThreadHistorySkeleton: FC = () => (
  <div
    data-slot="aui_thread-history-skeleton"
    role="status"
    className="animate-in fade-in fill-mode-both flex flex-col gap-y-6 [animation-delay:150ms] [animation-duration:200ms]"
  >
    <span className="sr-only">Loading conversation</span>
    <Skeleton className="ml-auto h-9 w-2/5 rounded-xl motion-reduce:animate-none" />
    <div className="flex flex-col gap-y-2">
      <Skeleton className="h-4 w-11/12 motion-reduce:animate-none" />
      <Skeleton className="h-4 w-4/5 motion-reduce:animate-none" />
      <Skeleton className="h-4 w-3/5 motion-reduce:animate-none" />
    </div>
    <Skeleton className="ml-auto h-9 w-1/3 rounded-xl motion-reduce:animate-none" />
    <div className="flex flex-col gap-y-2">
      <Skeleton className="h-4 w-10/12 motion-reduce:animate-none" />
      <Skeleton className="h-4 w-2/3 motion-reduce:animate-none" />
    </div>
  </div>
);

export const Thread: FC<ThreadProps> = ({
  components = EMPTY_COMPONENTS,
  autoFocus = true,
  isActive = true,
  scrollerKey,
  scrollToBottomSignal,
  onComposerTextChange,
  onBusyEnter,
  onComposerKeyDown,
}) => {
  const isEmpty = useAuiState(isNewChatView);

  return (
    <ThreadComponentsContext.Provider value={components}>
      <ComposerHooksContext.Provider
        value={{ onComposerTextChange, onBusyEnter, onComposerKeyDown }}
      >
        <ThreadRoot
          isEmpty={isEmpty}
          isActive={isActive}
          autoFocus={autoFocus}
          scrollerKey={scrollerKey}
          scrollToBottomSignal={scrollToBottomSignal}
        />
      </ComposerHooksContext.Provider>
    </ThreadComponentsContext.Provider>
  );
};

const SCROLLER_LABELS = {
  label: "对话消息",
  jumpToLatest: "回到底部",
  navigationLabel: "对话目录",
  preview: "消息",
  goToUser: "跳转到第 {index} 条提问（共 {total} 条）",
  goToAssistant: "跳转到第 {index} 条回复（共 {total} 条）",
  goToMessage: "跳转到第 {index} 条消息（共 {total} 条）",
} as const;

const ThreadRoot: FC<{
  isEmpty: boolean;
  isActive: boolean;
  autoFocus: boolean;
  scrollerKey?: string | null | undefined;
  scrollToBottomSignal?: number | undefined;
}> = ({ isEmpty, isActive, autoFocus, scrollerKey, scrollToBottomSignal }) => {
  const { Welcome = ThreadWelcome, ComposerTop } = useContext(ThreadComponentsContext);
  const isRunning = useAuiState((s) => s.thread.isRunning);

  return (
    <ThreadPrimitive.Root
      className="aui-root aui-thread-root bg-background @container flex h-full min-h-0 flex-col"
      style={{
        ["--thread-max-width" as string]: "44rem",
        ["--composer-bg" as string]:
          "color-mix(in oklab, var(--color-muted) 30%, transparent)",
        ["--composer-radius" as string]: "1rem",
        ["--composer-padding" as string]: "8px",
      }}
    >
      <MessageScroller
        key={scrollerKey ?? "default"}
        positionKey={scrollerKey}
        active={isActive}
        navigation="rail"
        railFilter="user"
        maxRailItems={14}
        railItemSize={7}
        followOutput
        followThreshold={10}
        followSignal={scrollToBottomSignal}
        smooth={false}
        smoothFollow
        busy={isRunning}
        jumpButton
        labels={SCROLLER_LABELS}
        className="flex-1 min-h-0"
        viewportClassName="px-3 sm:px-4 pt-4 pb-6"
        contentClassName={cn(
          "mx-auto flex w-full min-w-0 max-w-(--thread-max-width) min-h-full flex-col",
          isEmpty && "justify-center",
        )}
      >
        <AuiIf condition={isNewChatView}>
          <Welcome />
        </AuiIf>
        <AuiIf condition={isHistoryLoadingView}>
          <ThreadHistorySkeleton />
        </AuiIf>

        <ThreadLoadEarlier />

        <div
          data-slot="aui_message-group"
          className="flex min-w-0 w-full flex-col gap-y-6 empty:hidden"
        >
          <ThreadPrimitive.Messages>
            {() => <ThreadMessage />}
          </ThreadPrimitive.Messages>
        </div>
      </MessageScroller>

      <div
        data-slot="aui_thread-footer"
        className="aui-thread-viewport-footer bg-background shrink-0 px-3 sm:px-4 pt-2 pb-3 md:pb-4"
      >
        <div className="mx-auto flex w-full max-w-(--thread-max-width) flex-col gap-2">
          <ThreadFollowupSuggestions />
          {ComposerTop ? <ComposerTop /> : null}
          <Composer autoFocus={autoFocus} />
          <AuiIf condition={(s) => isNewChatView(s) && s.composer.isEmpty}>
            <ThreadSuggestions />
          </AuiIf>
        </div>
      </div>
    </ThreadPrimitive.Root>
  );
};

const ThreadMessage: FC = () => {
  const { AssistantMessage: AssistantMessageComponent = AssistantMessage } =
    useContext(ThreadComponentsContext);
  const role = useAuiState((s) => s.message.role);
  const isEditing = useAuiState((s) => s.message.composer.isEditing);
  const isSpoken = useAuiState((s) => s.message.metadata.modality === "voice");

  if (isEditing) return <EditComposer />;
  if (isSpoken) return <SpokenMessage />;
  if (role === "user") return <UserMessage />;
  return <AssistantMessageComponent />;
};

type VoiceRunPosition = "single" | "start" | "middle" | "end";

const useVoiceRunPosition = (): VoiceRunPosition =>
  useAuiState((s) => {
    const before =
      s.thread.messages[s.message.index - 1]?.metadata.modality === "voice";
    const after =
      s.thread.messages[s.message.index + 1]?.metadata.modality === "voice";
    if (before) return after ? "middle" : "end";
    return after ? "start" : "single";
  });

const SpokenText: TextMessagePartComponent = ({ text }) => (
  <p className="aui-spoken-message-text m-0">{text}</p>
);

const SpokenMessage: FC = () => {
  const role = useAuiState((s) => s.message.role);
  const position = useVoiceRunPosition();
  const isSpeaking = useAuiState(
    (s) =>
      s.message.role === "assistant" && s.message.status?.type === "running",
  );
  const opensExchange = position === "start" || position === "single";

  return (
    <MessagePrimitive.Root
      data-slot="aui_spoken-message-root"
      data-role={role}
      data-voice-run={position}
      className={cn(
        "aui-spoken-message bg-muted/40 mx-2 px-3 py-1.5 [contain-intrinsic-size:auto_48px] [content-visibility:auto]",
        position === "single" && "rounded-xl py-2",
        position === "start" && "rounded-t-xl pt-2",
        position === "middle" && "-mt-6",
        position === "end" && "-mt-6 rounded-b-xl pb-2",
      )}
    >
      {opensExchange && (
        <div
          data-slot="aui_spoken-exchange-header"
          className="text-muted-foreground mb-1.5 flex items-center gap-1.5 text-xs"
        >
          <PhoneIcon className="size-3" aria-hidden />
          <span>Voice conversation</span>
        </div>
      )}
      <div
        data-slot="aui_spoken-message-content"
        className="text-foreground flex items-start gap-2 text-sm leading-relaxed"
      >
        <span className="text-muted-foreground mt-1 shrink-0" aria-hidden>
          {role === "user" ? (
            <MicIcon className="size-3.5" />
          ) : (
            <AudioLinesIcon className="size-3.5" />
          )}
        </span>
        <span className="sr-only">
          {role === "user" ? "You said" : "Assistant said"}
        </span>
        <div className="min-w-0 flex-1 wrap-break-word">
          <MessagePrimitive.Parts components={{ Text: SpokenText }} />
          {isSpeaking && (
            <span
              data-slot="aui_spoken-message-indicator"
              role="status"
              className="text-muted-foreground ms-1 animate-pulse font-sans"
              aria-label="Assistant is speaking"
            >
              ●
            </span>
          )}
        </div>
        <SpokenActionBar />
      </div>
    </MessagePrimitive.Root>
  );
};

const SpokenActionBar: FC = () => {
  return (
    <ActionBarPrimitive.Root
      hideWhenRunning
      autohide="always"
      className="aui-spoken-action-bar text-muted-foreground flex shrink-0 gap-1"
    >
      <ActionBarPrimitive.Copy render={<TooltipIconButton tooltip="Copy" className="size-6" />}><AuiIf condition={(s) => s.message.isCopied}>
                      <CheckIcon className="animate-in zoom-in-50 fade-in duration-200 ease-out" />
                    </AuiIf><AuiIf condition={(s) => !s.message.isCopied}>
                      <CopyIcon className="animate-in zoom-in-75 fade-in duration-150" />
                    </AuiIf></ActionBarPrimitive.Copy>
    </ActionBarPrimitive.Root>
  );
};

const FOCUSABLE_SELECTOR =
  "a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1']):not([disabled])";

const nextFocusable = (start: Element) => {
  for (
    let element = start.nextElementSibling;
    element;
    element = element.nextElementSibling
  ) {
    const target = element.matches(FOCUSABLE_SELECTOR)
      ? element
      : element.querySelector(FOCUSABLE_SELECTOR);
    if (target instanceof HTMLElement) return target;
  }
  return null;
};

const ThreadLoadEarlier: FC = () => {
  const visible = useAuiState(
    (s) => s.thread.hasEarlier || s.thread.isLoadingEarlier,
  );
  const loading = useAuiState((s) => s.thread.isLoadingEarlier);
  const slotRef = useRef<HTMLDivElement>(null);
  const focusedRef = useRef<Element | null>(null);

  // The last page removes the button; a keyboard user on it continues from the
  // next control in tab order rather than from the document body.
  useLayoutEffect(() => {
    const focused = focusedRef.current;
    const slot = slotRef.current;
    if (visible || !focused || focused.isConnected || !slot) return;
    focusedRef.current = null;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    nextFocusable(slot)?.focus();
  }, [visible]);

  return (
    <div
      ref={slotRef}
      className="contents"
      onFocus={(event) => {
        focusedRef.current = event.target;
      }}
    >
      <span role="status" className="sr-only">
        {loading ? "Loading earlier messages" : ""}
      </span>
      {visible && (
        <ThreadPrimitive.LoadEarlier render={<Button variant="ghost" size="sm" data-slot="aui_thread-load-earlier" className="aui-thread-load-earlier text-muted-foreground mb-6 self-center rounded-full" />}><span
                            className={cn(loading && "shimmer motion-reduce:animate-none")}
                          >
                            {loading ? "Loading earlier messages" : "Load earlier messages"}
                          </span></ThreadPrimitive.LoadEarlier>
      )}
    </div>
  );
};

const ThreadWelcome: FC = () => {
  return (
    <div className="aui-thread-welcome-root mb-6 flex flex-col px-2">
      <p className="aui-thread-welcome-message-inner fade-in slide-in-from-bottom-1 animate-in fill-mode-both text-2xl font-medium tracking-tight duration-200">
        How can I help you today?
      </p>
    </div>
  );
};

const ThreadSuggestions: FC = () => {
  return (
    <div className="aui-thread-welcome-suggestions flex w-full flex-col">
      <ThreadPrimitive.Suggestions>
        {() => <ThreadSuggestionItem />}
      </ThreadPrimitive.Suggestions>
    </div>
  );
};

const ThreadSuggestionItem: FC = () => {
  return (
    <div className="aui-thread-welcome-suggestion-display fade-in slide-in-from-bottom-2 animate-in fill-mode-both duration-200">
      <SuggestionPrimitive.Trigger send render={<button type="button" className="aui-thread-welcome-suggestion group hover:bg-foreground/[0.03] focus-visible:ring-ring/50 flex w-full items-baseline gap-2.5 rounded-md px-2 py-2 text-start text-sm transition-colors outline-none focus-visible:ring-1 motion-reduce:transition-none" />}><span
                      aria-hidden
                      className="text-muted-foreground/60 group-hover:text-foreground font-mono text-xs transition-colors motion-reduce:transition-none"
                    >
                      {">"}
                    </span><span className="min-w-0 flex-1 truncate">
                      <SuggestionPrimitive.Title className="aui-thread-welcome-suggestion-text-1 text-foreground" />{" "}
                      <SuggestionPrimitive.Description className="aui-thread-welcome-suggestion-text-2 text-muted-foreground empty:hidden" />
                    </span></SuggestionPrimitive.Trigger>
    </div>
  );
};

const Composer: FC<{ autoFocus: boolean }> = ({ autoFocus }) => {
  const isRunning = useAuiState((s) => s.thread.isRunning);
  const { onComposerTextChange, onBusyEnter, onComposerKeyDown } =
    useContext(ComposerHooksContext);

  return (
    <ComposerPrimitive.Root className="aui-composer-root relative flex w-full flex-col">
      <ComposerPrimitive.AttachmentDropzone render={<div data-slot="aui_composer-shell" className="border-foreground/10 focus-within:border-foreground/25 data-[dragging=true]:border-ring flex w-full cursor-text flex-col gap-2 rounded-(--composer-radius) border bg-(--composer-bg) p-(--composer-padding) transition-[border-color] data-[dragging=true]:border-dashed data-[dragging=true]:bg-[color-mix(in_oklab,var(--color-accent)_50%,var(--color-background))]" />}><ComposerAttachments /><ComposerPrimitive.Input
                      placeholder={
                        isRunning
                          ? "生成中可继续输入，按回车排队或点「⚡插队」..."
                          : "输入指令、/ 命令、粘贴截图或语音输入..."
                      }
                      className="aui-composer-input caret-primary placeholder:text-muted-foreground/60 max-h-48 min-h-10 w-full resize-none bg-transparent px-2.5 py-1 text-base leading-6 outline-none"
                      rows={1}
                      autoFocus={autoFocus}
                      enterKeyHint="send"
                      aria-label="Message input"
                      onChange={(e) => {
                        onComposerTextChange?.(e.target.value);
                      }}
                      onCompositionEnd={(e) => {
                        onComposerTextChange?.(e.currentTarget.value);
                      }}
                      onKeyDown={(e) => {
                        if (onComposerKeyDown?.(e)) return;
                        if (!isRunning || !onBusyEnter) return;
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          onBusyEnter(e.ctrlKey || e.metaKey ? "steer" : "follow_up");
                        }
                      }}
                    /><ComposerAction /></ComposerPrimitive.AttachmentDropzone>
    </ComposerPrimitive.Root>
  );
};

const ComposerAction: FC = () => {
  const { ComposerExtra, ComposerBusyActions, ComposerVoiceAction } =
    useContext(ThreadComponentsContext);
  const isRunning = useAuiState((s) => s.thread.isRunning);
  // The stop control only cancels the send while no run it could stop is going.
  const isSending = useAuiState(
    (s) =>
      s.composer.submission !== undefined &&
      !(s.thread.isRunning && s.thread.capabilities.cancel),
  );

  return (
    <div className="aui-composer-action-wrapper relative flex items-center justify-between gap-1.5">
      {ComposerExtra ? (
        <div className="aui-composer-action-start flex min-w-0 flex-1 items-center gap-1">
          <ComposerAddAttachment />
          <ComposerExtra />
        </div>
      ) : (
        <ComposerAddAttachment />
      )}
      <div className="flex shrink-0 items-center gap-1.5">
        {isRunning && ComposerBusyActions ? <ComposerBusyActions /> : null}
        {ComposerVoiceAction ? <ComposerVoiceAction /> : null}
        <AuiIf condition={(s) => s.thread.capabilities.dictation}>
          <AuiIf condition={(s) => s.composer.dictation == null}>
            <ComposerPrimitive.Dictate render={<TooltipIconButton tooltip="Voice input" side="bottom" type="button" variant="ghost" size="icon" className="aui-composer-dictate text-muted-foreground hover:text-foreground size-7 rounded-full" aria-label="Start voice input" />}><MicIcon className="aui-composer-dictate-icon size-4" /></ComposerPrimitive.Dictate>
          </AuiIf>
          <AuiIf condition={(s) => s.composer.dictation != null}>
            <ComposerPrimitive.StopDictation render={<TooltipIconButton tooltip="Stop dictation" side="bottom" type="button" variant="ghost" size="icon" className="aui-composer-stop-dictation text-destructive size-7 rounded-full" aria-label="Stop voice input" />}><SquareIcon className="aui-composer-stop-dictation-icon size-3.5 animate-pulse fill-current" /></ComposerPrimitive.StopDictation>
          </AuiIf>
        </AuiIf>
        <AuiIf
          condition={(s) =>
            (!s.composer.canCancel ||
              (s.thread.voice !== undefined &&
                s.composer.submission === undefined)) &&
            !shouldShowComposerResume(s)
          }
        >
          <ComposerPrimitive.Send render={<TooltipIconButton tooltip="Send message" side="bottom" type="button" variant="default" size="icon" className="aui-composer-send size-7 rounded-full" aria-label="Send message" />}><ArrowUpIcon className="aui-composer-send-icon size-4" /></ComposerPrimitive.Send>
        </AuiIf>
        <AuiIf condition={shouldShowComposerResume}>
          <ComposerPrimitive.Resume render={<TooltipIconButton tooltip="Resume generating" side="bottom" type="button" variant="default" size="icon" className="aui-composer-resume size-7 rounded-full" aria-label="Resume generating" />}><PlayIcon className="aui-composer-resume-icon size-4" /></ComposerPrimitive.Resume>
        </AuiIf>
        <AuiIf
          condition={(s) =>
            s.composer.canCancel &&
            (s.thread.voice === undefined ||
              s.composer.submission !== undefined)
          }
        >
          <ComposerPrimitive.Cancel render={<Button type="button" variant="default" size="icon" className="aui-composer-cancel size-7 rounded-full" aria-label={isSending ? "Cancel sending" : "Stop generating"} />}><SquareIcon className="aui-composer-cancel-icon size-3.5 fill-current" /></ComposerPrimitive.Cancel>
        </AuiIf>
      </div>
    </div>
  );
};

const MessageError: FC = () => {
  return (
    <MessagePrimitive.Error>
      <ErrorPrimitive.Root className="aui-message-error-root group/error border-destructive bg-destructive/10 text-destructive dark:bg-destructive/5 data-[run-state=in-progress]:border-border data-[run-state=in-progress]:bg-muted/40 data-[run-state=in-progress]:text-muted-foreground mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border p-3 text-sm data-[run-state=stale]:border-amber-500/40 data-[run-state=stale]:bg-amber-500/10 data-[run-state=stale]:text-amber-800 dark:text-red-200 dark:data-[run-state=stale]:bg-amber-500/5 dark:data-[run-state=stale]:text-amber-200">
        <TriangleAlertIcon className="hidden size-4 shrink-0 group-data-[run-state=stale]/error:block" />
        <Loader2Icon className="hidden size-4 shrink-0 animate-spin group-data-[run-state=in-progress]/error:block motion-reduce:animate-none" />
        <ErrorPrimitive.Message className="aui-message-error-message line-clamp-2 min-w-0 flex-1" />
        <ActionBarPrimitive.Resume render={<Button variant="outline" size="sm" className="h-7 gap-1.5 border-amber-500/40 bg-transparent hover:bg-amber-500/15 disabled:hidden dark:border-amber-400/30" />}><PlayIcon className="size-3.5" />Resume
                        </ActionBarPrimitive.Resume>
        <ActionBarPrimitive.RefreshRun render={<Button variant="ghost" size="sm" className="h-7 gap-1.5 disabled:hidden" />}><RefreshCwIcon className="size-3.5" />Refresh
                        </ActionBarPrimitive.RefreshRun>
      </ErrorPrimitive.Root>
    </MessagePrimitive.Error>
  );
};

const COT_NARRATION_PATH: readonly ThreadGroupKey[] = ["group-chainOfThought"];

// Let the browser preserve measured heights and find-in-page while older replies are offscreen.
// WebViews without the visibility event keep rendering the complete thread.
function useHistoricalReplyVisibility(running: boolean) {
  const historical = useAuiState((s) => s.thread.messages.length - s.message.index > 16);
  const enabled = historical && !running && typeof ContentVisibilityAutoStateChangeEvent !== "undefined";
  const contentRef = useRef<HTMLDivElement>(null);
  const [skipped, setSkipped] = useState(false);

  useLayoutEffect(() => {
    const node = contentRef.current;
    if (!enabled || !node) return;
    const onChange = (event: Event) => {
      if (event.target !== node) return;
      const hidden = (event as ContentVisibilityAutoStateChangeEvent).skipped;
      // Keep diagram controls and in-progress file exports alive across scrolling.
      if (hidden && node.querySelector('[data-streamdown="mermaid-block"], [data-slot="tele-referenced-files"], [data-slot="tele-file-citation"][aria-busy="true"]')) {
        return;
      }
      setSkipped(hidden);
    };
    node.addEventListener("contentvisibilityautostatechange", onChange);
    return () => node.removeEventListener("contentvisibilityautostatechange", onChange);
  }, [enabled]);

  return { contentRef, enabled, skipped: enabled && skipped };
}

const AssistantMessage: FC = () => {
  const {
    Indicator,
    ToolFallback: ToolFallbackComponent = ToolFallback,
    ToolGroup,
    ReasoningGroup,
    TaskGroup: TaskGroupComponent,
  } = useContext(ThreadComponentsContext);
  const messageParts = useAuiState((s) => s.message.parts);
  const isMessageRunning = useAuiState((s) => s.message.status?.type === "running");
  const visibility = useHistoricalReplyVisibility(isMessageRunning);
  const interimTextParts = useMemo(() => {
    const indices = classifyInterimNarrationIndices(messageParts, { isMessageRunning });
    const set = new Set<unknown>();
    for (const idx of indices) {
      if (messageParts[idx]) set.add(messageParts[idx]);
    }
    return set;
  }, [messageParts, isMessageRunning]);

  const baseGroupBy = TaskGroupComponent ? taskAwareGroupBy : messageGroupBy;
  const groupBy = useMemo(
    () => (
      part: Parameters<typeof messageGroupBy>[0],
      context?: Parameters<typeof messageGroupBy>[1],
    ): readonly ThreadGroupKey[] => {
      if (part.type === "text" && interimTextParts.has(part)) {
        return COT_NARRATION_PATH;
      }
      return baseGroupBy(part, context);
    },
    [baseGroupBy, interimTextParts],
  );

  const ACTION_BAR_PT = "pt-1.5";
  // Keep the action bar inside the contained root's paint box, then cancel its reserved space in flow.
  const ACTION_BAR_HEIGHT = `min-h-7.5 ${ACTION_BAR_PT}`;

  return (
    <MessagePrimitive.Root
      data-slot="message"
      data-from="assistant"
      data-role="assistant"
      className="fade-in slide-in-from-bottom-1 animate-in relative min-w-0 max-w-full -mb-7.5 pb-7.5 duration-150"
    >
      <div
        ref={visibility.contentRef}
        data-slot="message-content"
        className={cn(
          "text-foreground min-w-0 max-w-full px-2 leading-relaxed wrap-break-word",
          visibility.enabled && "[content-visibility:auto] [contain-intrinsic-block-size:auto_180px]",
        )}
      >
        <MessagePrimitive.GroupedParts groupBy={groupBy}>
          {({ part, children }) => {
            switch (part.type) {
              case "group-chainOfThought":
                return <ChainOfThoughtGroup group={part}>{children}</ChainOfThoughtGroup>;
              case "group-task":
                return TaskGroupComponent ? (
                  <TaskGroupComponent group={part} />
                ) : null;
              case "group-tool":
                if (ToolGroup) {
                  return <ToolGroup group={part}>{children}</ToolGroup>;
                }
                return (
                  <DefaultToolGroup group={part}>{children}</DefaultToolGroup>
                );
              case "group-reasoning": {
                if (ReasoningGroup) {
                  return (
                    <ReasoningGroup group={part}>{children}</ReasoningGroup>
                  );
                }
                const running = part.status.type === "running";
                return (
                  <ReasoningRoot streaming={running}>
                    <ReasoningTrigger
                      active={running}
                      duration={reasoningDuration(part.timing)}
                      label={running ? "正在思考…" : "思考过程"}
                    />
                    <ReasoningContent aria-busy={running}>
                      <ReasoningText>{children}</ReasoningText>
                    </ReasoningContent>
                  </ReasoningRoot>
                );
              }
              case "text":
                return visibility.skipped ? formatFileCitations(part.text) : <MarkdownText />;
              case "reasoning":
                return <Reasoning {...part} />;
              case "tool-call":
                return part.toolUI ?? <ToolFallbackComponent {...part} />;
              case "data":
                return part.dataRendererUI;
              case "file":
                return (
                  <div data-slot="aui_assistant-message-file" className="py-1">
                    <MessageFile {...part} />
                  </div>
                );
              case "image":
                return (
                  <div data-slot="aui_assistant-message-image" className="py-1">
                    <MessageImage {...part} />
                  </div>
                );
              case "indicator":
                return Indicator ? (
                  <Indicator />
                ) : (
                  <span
                    data-slot="aui_assistant-message-indicator"
                    className="animate-pulse font-sans"
                    aria-label="Assistant is working"
                  >
                    {"●"}
                  </span>
                );
              default:
                return null;
            }
          }}
        </MessagePrimitive.GroupedParts>
        <MessageError />
      </div>

      <div
        data-slot="aui_assistant-message-footer"
        className={cn("ms-2 flex items-center", ACTION_BAR_HEIGHT)}
      >
        <BranchPicker />
        <AssistantActionBar />
      </div>
    </MessagePrimitive.Root>
  );
};

const AssistantActionBar: FC = () => {
  const [copiedMode, setCopiedMode] = useState<"text" | "md" | null>(null);
  const resetTimerRef = useRef<number | null>(null);

  const rawMarkdown = useAuiState((s) => {
    const parts = s.message.parts;
    const texts: string[] = [];
    for (const part of parts) {
      if (part.type === "text" && part.text.trim()) {
        texts.push(part.text);
      }
    }
    return texts.join("\n\n");
  });

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  const handleCopy = (mode: "text" | "md") => {
    if (!rawMarkdown) return;
    const content =
      mode === "text"
        ? markdownToPlainText(rawMarkdown)
        : normalizeStreamdownMarkdown(rawMarkdown);
    void copyTextToClipboard(content).then((ok) => {
      if (!ok) return;
      haptic("success");
      setCopiedMode(mode);
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
      }
      resetTimerRef.current = window.setTimeout(() => {
        resetTimerRef.current = null;
        setCopiedMode(null);
      }, 1500);
    });
  };

  return (
    // hideWhenRunning is thread-wide. Keep each reply's text available during later turns.
    <ActionBarPrimitive.Root
      className="aui-assistant-action-bar-root text-muted-foreground animate-in fade-in col-start-3 row-start-2 -ms-1 flex flex-wrap items-center gap-1 duration-200"
    >
      {rawMarkdown ? (
        <>
          <button
            type="button"
            title="复制为纯文本（去除 Markdown 语法）"
            onClick={() => handleCopy("text")}
            className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted-foreground transition-[color,background-color,transform] duration-150 ease-out active:scale-95 hover:bg-muted hover:text-foreground motion-reduce:transition-none"
          >
            {copiedMode === "text" ? (
              <CheckIcon className="size-3 text-emerald-500 animate-in zoom-in-50 fade-in duration-150" />
            ) : (
              <CopyIcon className="size-3" />
            )}
            <span>{copiedMode === "text" ? "已复制文字" : "复制文字"}</span>
          </button>
          <button
            type="button"
            title="复制为 Markdown 源码"
            onClick={() => handleCopy("md")}
            className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted-foreground transition-[color,background-color,transform] duration-150 ease-out active:scale-95 hover:bg-muted hover:text-foreground motion-reduce:transition-none"
          >
            {copiedMode === "md" ? (
              <CheckIcon className="size-3 text-emerald-500 animate-in zoom-in-50 fade-in duration-150" />
            ) : (
              <FileCode2Icon className="size-3" />
            )}
            <span>{copiedMode === "md" ? "已复制 MD" : "复制 MD"}</span>
          </button>
        </>
      ) : null}
      <AuiIf condition={(s) => s.message.status?.type !== "running"}>
        <AuiIf condition={(s) => s.thread.capabilities.feedback}>
          <ActionBarPrimitive.FeedbackPositive render={<TooltipIconButton tooltip="Helpful" className="data-[submitted=true]:bg-accent data-[submitted=true]:text-accent-foreground" />}><ThumbsUpIcon /></ActionBarPrimitive.FeedbackPositive>
          <ActionBarPrimitive.FeedbackNegative render={<TooltipIconButton tooltip="Not helpful" className="data-[submitted=true]:bg-accent data-[submitted=true]:text-accent-foreground" />}><ThumbsDownIcon /></ActionBarPrimitive.FeedbackNegative>
        </AuiIf>
        <ActionBarMorePrimitive.Root>
          <ActionBarMorePrimitive.Trigger render={<TooltipIconButton tooltip="更多" className="size-6 data-[state=open]:bg-accent" />}><MoreHorizontalIcon className="size-3.5" /></ActionBarMorePrimitive.Trigger>
          <ActionBarMorePrimitive.Content
            side="bottom"
            align="start"
            sideOffset={6}
            className="aui-action-bar-more-content bg-popover text-popover-foreground data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=open]:animate-in data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=closed]:animate-out data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 min-w-[8rem] overflow-hidden rounded-xl border p-1.5"
          >
            <ActionBarPrimitive.ExportMarkdown render={<ActionBarMorePrimitive.Item className="aui-action-bar-more-item hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm outline-none select-none" />}><DownloadIcon className="size-4" />导出 Markdown
                                </ActionBarPrimitive.ExportMarkdown>
          </ActionBarMorePrimitive.Content>
        </ActionBarMorePrimitive.Root>
      </AuiIf>
    </ActionBarPrimitive.Root>
  );
};

const MessageFile: FileMessagePartComponent = (part) => {
  const image =
    typeof part.mimeType === "string" &&
    typeof part.data === "string" &&
    part.mimeType.toLowerCase().startsWith("image/")
      ? getFileHref(part.data, part.mimeType, part.sourceType)
      : null;
  if (!image) return <File {...part} />;
  return (
    <MessageImage
      type="image"
      image={image}
      status={part.status}
      {...(typeof part.filename === "string" && { filename: part.filename })}
    />
  );
};

const USER_TEXT_COLLAPSE_LINES = 10;

const UserTextPart: TextMessagePartComponent = ({ text }) => {
  const [expanded, setExpanded] = useState(false);
  const [isCollapsible, setIsCollapsible] = useState(false);
  const textRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el) return;

    const measure = () => {
      if (!expanded) {
        setIsCollapsible(el.scrollHeight > el.clientHeight + 2);
      } else {
        const computedLineHeight = parseFloat(getComputedStyle(el).lineHeight) || 24;
        setIsCollapsible(el.scrollHeight > computedLineHeight * USER_TEXT_COLLAPSE_LINES + 4);
      }
    };

    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, expanded]);

  if (!text) return null;

  const canClickToExpand = isCollapsible && !expanded;

  return (
    <div data-slot="aui_user-message-text" className="min-w-0">
      <div
        className={cn("relative", canClickToExpand && "cursor-pointer")}
        onClick={
          canClickToExpand
            ? () => {
                if (window.getSelection()?.toString()) return;
                setExpanded(true);
              }
            : undefined
        }
      >
        <div
          ref={textRef}
          className={cn(
            "whitespace-pre-wrap wrap-break-word leading-[1.5]",
            !expanded && "max-h-[15em] overflow-hidden line-clamp-[10]",
          )}
        >
          {text}
        </div>
        {canClickToExpand && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-muted via-muted/75 to-transparent"
          />
        )}
      </div>

      {isCollapsible && (
        <div className="mt-1.5 flex justify-end border-t border-foreground/10 pt-1">
          <button
            type="button"
            aria-expanded={expanded}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-muted-foreground transition-[color,background-color,transform] duration-150 ease-out active:scale-95 hover:bg-foreground/5 hover:text-foreground motion-reduce:transition-none"
            onClick={() => setExpanded((v) => !v)}
          >
            <span>{expanded ? "收起" : "展开全文"}</span>
            <ChevronDownIcon
              className={cn(
                "size-3.5 transition-transform duration-200 ease-out motion-reduce:transition-none",
                expanded && "rotate-180",
              )}
            />
          </button>
        </div>
      )}
    </div>
  );
};

const UserFilePart: FileMessagePartComponent = (part) => (
  <div data-slot="aui_user-message-file" className="py-1">
    <MessageFile {...part} />
  </div>
);

const UserImagePart: ImageMessagePartComponent = (part) => (
  <div data-slot="aui_user-message-image" className="py-1">
    <MessageImage {...part} />
  </div>
);

const USER_MESSAGE_PARTS_COMPONENTS = {
  Text: UserTextPart,
  File: UserFilePart,
  Image: UserImagePart,
};

const UserMessage: FC = () => {
  return (
    <MessagePrimitive.Root
      data-slot="message"
      data-from="user"
      className="fade-in slide-in-from-bottom-1 animate-in grid min-w-0 max-w-full auto-rows-auto grid-cols-[minmax(48px,1fr)_minmax(0,auto)] content-start gap-y-2 px-2 duration-150 [&:where(>*)]:col-start-2"
      data-role="user"
    >
      <UserMessageAttachments />

      <div className="aui-user-message-content-wrapper relative col-start-2 min-w-0">
        <div
          data-slot="message-bubble-content"
          className="aui-user-message-content peer bg-muted text-foreground min-w-0 max-w-full rounded-(--composer-radius) px-4 py-2 wrap-break-word [overflow-wrap:anywhere] empty:hidden"
        >
          <MessagePrimitive.Parts components={USER_MESSAGE_PARTS_COMPONENTS} />
        </div>
        <div className="aui-user-action-bar-wrapper absolute start-0 top-1/2 -translate-x-full -translate-y-1/2 pe-2 peer-empty:hidden rtl:translate-x-full">
          <UserActionBar />
        </div>
      </div>

      <BranchPicker
        data-slot="aui_user-branch-picker"
        className="col-span-full col-start-1 -me-1 justify-end"
      />
    </MessagePrimitive.Root>
  );
};

const UserActionBar: FC = () => {
  return (
    <ActionBarPrimitive.Root
      hideWhenRunning
      autohide="not-last"
      className="aui-user-action-bar-root flex flex-col items-end"
    >
      <ActionBarPrimitive.Edit render={<TooltipIconButton tooltip="Edit" className="aui-user-action-edit" />}><PencilIcon /></ActionBarPrimitive.Edit>
    </ActionBarPrimitive.Root>
  );
};

const EditComposer: FC = () => {
  return (
    <MessagePrimitive.Root
      data-slot="aui_edit-composer-wrapper"
      className="flex flex-col px-2 [contain-intrinsic-size:auto_200px] [content-visibility:auto]"
    >
      <ComposerPrimitive.Root className="aui-edit-composer-root border-foreground/10 focus-within:border-foreground/25 ms-auto flex w-full max-w-[85%] cursor-text flex-col rounded-(--composer-radius) border bg-(--composer-bg) transition-[border-color]">
        <ComposerPrimitive.Input
          className="aui-edit-composer-input text-foreground min-h-14 w-full resize-none bg-transparent px-4 pt-3 pb-1 text-base outline-none"
          autoFocus
        />
        <div className="aui-edit-composer-footer mx-2.5 mb-2.5 flex items-center gap-1.5 self-end">
          <ComposerPrimitive.Cancel render={<Button variant="ghost" size="sm" className="h-8 px-3" />}>Cancel
                              </ComposerPrimitive.Cancel>
          <ComposerPrimitive.Send render={<Button size="sm" className="h-8 px-3" />}>Update
                              </ComposerPrimitive.Send>
        </div>
      </ComposerPrimitive.Root>
    </MessagePrimitive.Root>
  );
};

const BranchPicker: FC<BranchPickerPrimitive.Root.Props> = ({
  className,
  ...rest
}) => {
  const canSwitchBranch = useAuiState((s) => s.thread.capabilities.switchToBranch);
  if (!canSwitchBranch) return null;

  return (
    <BranchPickerPrimitive.Root
      hideWhenSingleBranch
      className={cn(
        "aui-branch-picker-root text-muted-foreground -ms-2 me-2 inline-flex items-center text-xs",
        className,
      )}
      {...rest}
    >
      <BranchPickerPrimitive.Previous render={<TooltipIconButton tooltip="Previous" />}><ChevronLeftIcon /></BranchPickerPrimitive.Previous>
      <span className="aui-branch-picker-state font-medium">
        <BranchPickerPrimitive.Number /> / <BranchPickerPrimitive.Count />
      </span>
      <BranchPickerPrimitive.Next render={<TooltipIconButton tooltip="Next" />}><ChevronRightIcon /></BranchPickerPrimitive.Next>
    </BranchPickerPrimitive.Root>
  );
};
