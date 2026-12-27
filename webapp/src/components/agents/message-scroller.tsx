"use client";
// beui.dev/components/agents/message-scroller

import { ArrowDown } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import {
  type ComponentPropsWithRef,
  type Ref,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  PreviewRail,
  type PreviewRailItem,
} from "@/components/motion/preview-rail";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/motion/tooltip";
import { EASE_OUT } from "@/lib/ease";
import { useMessages } from "@/lib/i18n";
import { saveAnchor } from "@/lib/workbench-resume";
import { clearReaderPosition, readerPosition, rememberReaderPosition } from "@/lib/session-lru";
import {
  computeAnchorScrollDelta,
  firstPositionAfter,
  stepFollowSpring,
  pairMessageReplies,
} from "@/lib/scroll-follow";
import { nestedScrollTarget, useTranscriptReducedMotion, useTranscriptTouch } from "@/hooks/use-transcript-touch";
import { cn } from "@/lib/utils";

// The jump button rises in from the bottom edge and drops back out, faster.
const JUMP_IN = { duration: 0.2, ease: EASE_OUT } as const;
const JUMP_OUT = { duration: 0.14, ease: EASE_OUT } as const;

export const messageScrollerMessages = {
  label: "Conversation",
  jumpToLatest: "Jump to latest",
  navigationLabel: "Message navigation",
  preview: "Message",
  goToUser: "Go to user message {index} of {total}",
  goToAssistant: "Go to assistant message {index} of {total}",
  goToMessage: "Go to conversation message {index} of {total}",
};

export type MessageScrollerMessages = typeof messageScrollerMessages;

const PREVIEW_TITLE_LENGTH = 56;
const PREVIEW_DESCRIPTION_LENGTH = 88;
// Include one space and the character needed to decide whether to append an ellipsis.
const PREVIEW_TEXT_LIMIT = PREVIEW_TITLE_LENGTH + PREVIEW_DESCRIPTION_LENGTH + 2;

function truncateMessageText(text: string, limit: number) {
  if (text.length <= limit) return text;
  const excerpt = text.slice(0, limit);
  const boundary = excerpt.lastIndexOf(" ");
  return `${excerpt.slice(0, boundary > limit * 0.65 ? boundary : limit).trim()}…`;
}

function getMessageText(message: HTMLElement, cache: WeakMap<HTMLElement, string>) {
  const cached = cache.get(message);
  if (cached !== undefined) return cached;
  const surface =
    message.querySelector<HTMLElement>('[data-slot="message-bubble-content"]') ??
    message.querySelector<HTMLElement>('[data-slot="message-content"]') ??
    message;
  const text = (surface.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, PREVIEW_TEXT_LIMIT);
  cache.set(message, text);
  return text;
}

function getMessagePreview(
  message: HTMLElement,
  emptyLabel: string,
  cache: WeakMap<HTMLElement, string>,
  assistantResponse?: HTMLElement,
) {
  const text = getMessageText(message, cache);
  if (!text) {
    return { label: emptyLabel, description: undefined };
  }

  if (text.length <= PREVIEW_TITLE_LENGTH) {
    const responseText = assistantResponse
      ? getMessageText(assistantResponse, cache)
      : "";
    return {
      label: text,
      description: responseText
        ? truncateMessageText(responseText, PREVIEW_DESCRIPTION_LENGTH)
        : undefined,
    };
  }

  const titleExcerpt = text.slice(0, PREVIEW_TITLE_LENGTH);
  const titleBoundary = titleExcerpt.lastIndexOf(" ");
  const titleEnd =
    titleBoundary > PREVIEW_TITLE_LENGTH * 0.65
      ? titleBoundary
      : PREVIEW_TITLE_LENGTH;
  const label = `${text.slice(0, titleEnd).trim()}…`;
  const responseText = assistantResponse
    ? getMessageText(assistantResponse, cache)
    : text.slice(titleEnd).trim();
  return {
    label,
    description: responseText
      ? truncateMessageText(responseText, PREVIEW_DESCRIPTION_LENGTH)
      : undefined,
  };
}

export interface MessageScrollerProps extends ComponentPropsWithRef<"div"> {
  /** Hidden keep-alive readers resume before their first visible paint. */
  active?: boolean;
  /** Stable session ID, also used as the React key for this scroller. */
  positionKey?: string | null;
  /** Keep streamed output pinned while the reader remains near the end. */
  followOutput?: boolean;
  /** Distance from the end that still counts as following the output. */
  followThreshold?: number;
  /** Use smooth scrolling for explicit navigation. */
  smooth?: boolean;
  /** Ease toward the live edge as streamed content grows. Defaults to smooth. */
  smoothFollow?: boolean;
  /** Reports when the reader leaves or returns to the live edge. */
  onFollowChange?: (following: boolean) => void;
  /** Accessible label for the scrollable transcript. */
  label?: string;
  /** Marks the transcript as waiting for more streamed content. */
  busy?: boolean;
  /** Incrementing signal that re-engages live bottom following (e.g. when the user sends a prompt). */
  followSignal?: number;
  /** Adds a compact rail for navigating between rendered Message rows. */
  navigation?: "rail";
  /** Which messages appear as ticks on the navigation rail. Default "all". */
  railFilter?: "all" | "user";
  /** Maximum number of ticks visible in the rail at once (sliding window). */
  maxRailItems?: number;
  /** Vertical pitch (px) per rail tick. Default 14. */
  railItemSize?: number;
  /** Shows a button back to the latest message once the reader scrolls up. Default true. */
  jumpButton?: boolean;
  /** Accessible label for the optional message navigation rail. */
  navigationLabel?: string;
  /** Classes merged onto the scrolling viewport. */
  viewportClassName?: string;
  /** Classes merged onto the log element that wraps the messages. */
  contentClassName?: string;
  /** Classes merged onto the navigation rail, used with `navigation="rail"`. */
  railClassName?: string;
  /** Ref to the scrolling viewport element. */
  viewportRef?: Ref<HTMLElement>;
  /** Extra props for the scrolling viewport. Its event handlers still run. */
  viewportProps?: Omit<
    ComponentPropsWithRef<"section">,
    "children" | "className" | "ref"
  >;
  /** Extra props for the log element that wraps the messages. */
  contentProps?: Omit<
    ComponentPropsWithRef<"div">,
    "children" | "className" | "ref"
  >;
  /** Override any built-in string. */
  labels?: Partial<MessageScrollerMessages>;
}

export function MessageScroller({
  active = true,
  positionKey,
  followOutput = true,
  followThreshold = 56,
  smooth = true,
  smoothFollow = smooth,
  onFollowChange,
  label,
  busy,
  followSignal,
  navigation,
  railFilter = "all",
  maxRailItems,
  railItemSize = 14,
  jumpButton = true,
  navigationLabel,
  viewportClassName,
  contentClassName,
  railClassName,
  viewportRef: externalViewportRef,
  viewportProps,
  contentProps,
  className,
  children,
  labels,
  ...props
}: MessageScrollerProps) {
  const reduce = useTranscriptReducedMotion();
  const t = useMessages("messageScroller", messageScrollerMessages, labels);
  // Read by the stable rail sync so inline `labels` don't rebuild it each render.
  const tRef = useRef(t);
  const viewportRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const followingRef = useRef(followOutput);
  const prevBusyRef = useRef(busy);
  const programmaticScrollRef = useRef(false);
  const touchActiveRef = useRef(false);
  const userGestureUntilRef = useRef(0);
  const selectingRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  const lastScrollHeightRef = useRef(0);
  const anchorRef = useRef<{ el: HTMLElement; offsetTop: number; scrollTop: number } | null>(null);
  const firstMessageElRef = useRef<HTMLElement | null>(null);
  const firstMessageOffsetTopRef = useRef(0);
  const scrollTimerRef = useRef<number | undefined>(undefined);
  const releaseRaf1Ref = useRef<number | undefined>(undefined);
  const releaseRaf2Ref = useRef<number | undefined>(undefined);
  const followRafRef = useRef<number | undefined>(undefined);
  const followScrollTopRef = useRef<number | undefined>(undefined);
  const railFrameRef = useRef<number | undefined>(undefined);
  const railIdRef = useRef(new WeakMap<HTMLElement, string>());
  const railIdCounterRef = useRef(0);
  const railTargetsRef = useRef<Array<[string, HTMLElement]>>([]);
  const previewTextRef = useRef(new WeakMap<HTMLElement, string>());
  const [railItems, setRailItems] = useState<PreviewRailItem[]>([]);
  const [activeRailId, setActiveRailId] = useState("");
  const [railOverflowing, setRailOverflowing] = useState(false);
  // Mirrors followingRef for rendering: the jump button shows while false.
  const [atLiveEdge, setAtLiveEdge] = useState(true);
  const {
    onScroll: onViewportScroll,
    onWheel: onViewportWheel,
    onTouchStart: onViewportTouchStart,
    onTouchMove: onViewportTouchMove,
    onTouchEnd: onViewportTouchEnd,
    onTouchCancel: onViewportTouchCancel,
    onKeyDown: onViewportKeyDown,
    ...restViewportProps
  } = viewportProps ?? {};

  const captureScrollAnchor = useCallback(() => {
    const content = contentRef.current;
    const viewport = viewportRef.current;
    if (!content || !viewport || viewport.clientHeight <= 0 || viewport.clientWidth <= 0) return;

    const messages = content.querySelectorAll<HTMLElement>('[data-slot="message"]');
    if (messages.length === 0) {
      anchorRef.current = null;
      firstMessageElRef.current = null;
      return;
    }

    const viewportRect = viewport.getBoundingClientRect();
    const first = messages[0]!;
    firstMessageElRef.current = first;
    firstMessageOffsetTopRef.current = first.getBoundingClientRect().top - viewportRect.top;

    const anchorIndex = firstPositionAfter(
      messages.length,
      viewportRect.top + 8,
      (index) => messages[index].getBoundingClientRect().bottom,
    );
    let anchorEl = messages[Math.min(anchorIndex, messages.length - 1)];
    let offsetTop = anchorEl.getBoundingClientRect().top - viewportRect.top;
    // Prefer the next row over the tail of a long Markdown block, but never
    // skip a short question whose start is closer to the viewport edge.
    const next = messages[anchorIndex + 1];
    if (offsetTop < 0 && next) {
      const nextTop = next.getBoundingClientRect().top - viewportRect.top;
      if (nextTop <= Math.min(64, viewport.clientHeight * 0.2) && Math.abs(nextTop) < -offsetTop) {
        anchorEl = next;
        offsetTop = nextTop;
      }
    }
    anchorRef.current = {
      el: anchorEl,
      offsetTop,
      scrollTop: viewport.scrollTop,
    };
  }, []);

  const setViewportRef = useCallback(
    (node: HTMLElement | null) => {
      viewportRef.current = node;
      if (typeof externalViewportRef === "function") {
        externalViewportRef(node);
      } else if (externalViewportRef) {
        externalViewportRef.current = node;
      }
    },
    [externalViewportRef],
  );

  const setFollowing = useCallback(
    (next: boolean) => {
      if (followingRef.current === next) return;
      followingRef.current = next;
      if (next && positionKey) saveAnchor(positionKey);
      setAtLiveEdge(next);
      onFollowChange?.(next);
    },
    [onFollowChange, positionKey],
  );

  const updateActiveRailItem = useCallback(() => {
    if (navigation !== "rail") return;
    const viewport = viewportRef.current;
    const targets = railTargetsRef.current;
    if (!viewport || targets.length === 0) return;

    const viewportRect = viewport.getBoundingClientRect();
    if (viewport.scrollTop <= followThreshold) {
      const firstId = targets[0]?.[0] ?? "";
      setActiveRailId((current) => (current === firstId ? current : firstId));
      return;
    }

    const distanceFromEnd =
      viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
    if (distanceFromEnd <= followThreshold) {
      const lastId = targets.at(-1)?.[0] ?? "";
      setActiveRailId((current) => (current === lastId ? current : lastId));
      return;
    }

    if (railFilter === "user") {
      // In turn-outline mode, keep active on the latest user question whose
      // top has crossed the upper 40% of the viewport so reading a long
      // assistant reply stays anchored to the question that triggered it.
      const thresholdY = viewportRect.top + viewportRect.height * 0.4;
      const after = firstPositionAfter(
        targets.length,
        thresholdY,
        (index) => targets[index][1].getBoundingClientRect().top,
      );
      const activeId = targets[Math.max(0, after - 1)][0];
      setActiveRailId((current) => (current === activeId ? current : activeId));
      return;
    }

    const viewportCenter = viewportRect.top + viewportRect.height / 2;
    let nearestId = targets[0]?.[0] ?? "";
    let nearestDistance = Number.POSITIVE_INFINITY;

    for (const [id, element] of targets) {
      const rect = element.getBoundingClientRect();
      const messageCenter = rect.top + rect.height / 2;
      const distance = Math.abs(messageCenter - viewportCenter);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearestId = id;
      }
    }

    setActiveRailId((current) =>
      current === nearestId ? current : nearestId,
    );
  }, [followThreshold, navigation, railFilter]);

  const syncRailItems = useCallback(() => {
    if (navigation !== "rail") return;
    const content = contentRef.current;
    const viewport = viewportRef.current;
    if (!content || !viewport || viewport.clientHeight <= 0 || viewport.clientWidth <= 0) return;

    const allMessages = Array.from(
      content.querySelectorAll<HTMLElement>('[data-slot="message"]'),
    );
    const filteredMessages =
      railFilter === "user"
        ? allMessages.filter((m) => m.dataset.from === "user")
        : allMessages;
    const displayMessages =
      filteredMessages.length > 0 ? filteredMessages : allMessages;
    const replies = pairMessageReplies(allMessages);
    const targets: Array<[string, HTMLElement]> = [];
    const nextItems = displayMessages.map((message, index) => {
      let id = railIdRef.current.get(message);
      if (!id) {
        railIdCounterRef.current += 1;
        id = `message-rail-${railIdCounterRef.current}`;
        railIdRef.current.set(message, id);
      }
      targets.push([id, message]);
      const sender = message.dataset.from ?? "conversation";
      const preview = getMessagePreview(
        message,
        tRef.current("preview"),
        previewTextRef.current,
        replies.get(message),
      );
      const labelWithIndex =
        railFilter === "user" && displayMessages.length > 1
          ? `#${index + 1} · ${preview.label}`
          : preview.label;

      return {
        id,
        label: labelWithIndex,
        description: preview.description,
        ariaLabel: tRef.current(
          sender === "user"
            ? "goToUser"
            : sender === "assistant"
              ? "goToAssistant"
              : "goToMessage",
          { index: index + 1, total: displayMessages.length },
        ),
      };
    });

    railTargetsRef.current = targets;
    setRailItems((current) => {
      const unchanged =
        current.length === nextItems.length &&
        current.every(
          (item, index) =>
            item.id === nextItems[index]?.id &&
            item.label === nextItems[index]?.label &&
            item.description === nextItems[index]?.description &&
            item.ariaLabel === nextItems[index]?.ariaLabel,
        );
      return unchanged ? current : nextItems;
    });
    setRailOverflowing(
      viewport.scrollHeight > viewport.clientHeight + 1 &&
        displayMessages.length > 1,
    );
    if (!firstMessageElRef.current || !firstMessageElRef.current.isConnected) {
      captureScrollAnchor();
    }
  }, [captureScrollAnchor, navigation, railFilter]);

  const scheduleRailSync = useCallback(() => {
    if (navigation !== "rail") return;
    if (railFrameRef.current !== undefined) return;
    railFrameRef.current = requestAnimationFrame(() => {
      railFrameRef.current = undefined;
      syncRailItems();
      updateActiveRailItem();
    });
  }, [navigation, syncRailItems, updateActiveRailItem]);

  useLayoutEffect(() => {
    tRef.current = t;
    scheduleRailSync();
  }, [t, scheduleRailSync]);

  // A scroll this component started must not read as the reader scrolling
  // away. A smooth scroll can outlast any fixed guess, so the flag clears on
  // `scrollend`; the timer is the fallback where that event doesn't exist.
  const releaseAfterScroll = useCallback(
    (viewport: HTMLElement, behavior: ScrollBehavior, onSettled?: () => void) => {
      if (scrollTimerRef.current) window.clearTimeout(scrollTimerRef.current);
      if (releaseRaf1Ref.current) cancelAnimationFrame(releaseRaf1Ref.current);
      if (releaseRaf2Ref.current) cancelAnimationFrame(releaseRaf2Ref.current);
      const release = () => {
        if (programmaticScrollRef.current && !touchActiveRef.current) onSettled?.();
        programmaticScrollRef.current = false;
        viewport.removeEventListener("scrollend", release);
        if (scrollTimerRef.current) window.clearTimeout(scrollTimerRef.current);
        captureScrollAnchor();
      };
      if (behavior !== "smooth") {
        // Hold the programmatic scroll guard across two animation frames so
        // delayed mobile WebView scroll events are never misread as user scrolling.
        releaseRaf1Ref.current = requestAnimationFrame(() => {
          releaseRaf1Ref.current = undefined;
          releaseRaf2Ref.current = requestAnimationFrame(() => {
            releaseRaf2Ref.current = undefined;
            release();
          });
        });
        return;
      }
      const hasScrollEnd = "onscrollend" in window;
      if (hasScrollEnd) viewport.addEventListener("scrollend", release);
      scrollTimerRef.current = window.setTimeout(release, hasScrollEnd ? 1200 : 320);
    },
    [captureScrollAnchor],
  );

  const cancelFollowAnimation = useCallback(() => {
    if (followRafRef.current !== undefined) {
      cancelAnimationFrame(followRafRef.current);
      followRafRef.current = undefined;
    }
    followScrollTopRef.current = undefined;
  }, []);

  useLayoutEffect(() => {
    if (!positionKey || !active) return;
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;
    let timer: number | undefined;
    const save = () => {
      window.clearTimeout(timer);
      // An outstanding restore can still be waiting for a previous page.
      if (readerPosition(positionKey)) return;
      if (followingRef.current) return saveAnchor(positionKey);
      if (viewport.clientHeight > 0) captureScrollAnchor();
      const anchor = anchorRef.current;
      const messageId = anchor?.el.dataset.messageId;
      if (!anchor || !messageId) return;
      saveAnchor(positionKey, {
        messageId, offsetTop: anchor.offsetTop,
        loadedTurns: content.querySelectorAll('[data-slot="message"][data-from="assistant"]').length,
      });
    };
    const onScroll = () => {
      if (followingRef.current || programmaticScrollRef.current) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(save, 220);
    };
    const onVisibility = () => { if (document.hidden) save(); };
    viewport.addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", save);
    window.addEventListener("tele-bot:deactivated", save);
    return () => {
      viewport.removeEventListener("scroll", onScroll);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", save);
      window.removeEventListener("tele-bot:deactivated", save);
      save();
    };
  }, [positionKey, active, captureScrollAnchor]);

  useLayoutEffect(() => {
    if (!positionKey) return;
    const content = contentRef.current;
    return () => {
      // Eviction happens while display:none. Only the last visible measurement is meaningful.
      const anchor = anchorRef.current;
      const messageId = anchor?.el.dataset.messageId;
      if (followingRef.current || !anchor || !messageId || !content) return;
      rememberReaderPosition(positionKey, {
        messageId,
        offsetTop: anchor.offsetTop,
        loadedTurns: content.querySelectorAll('[data-slot="message"][data-from="assistant"]').length,
      });
    };
  }, [positionKey]);

  const restorePosition = useCallback(() => {
    const saved = readerPosition(positionKey);
    const viewport = viewportRef.current;
    if (!saved || !viewport?.clientHeight || touchActiveRef.current) return false;
    const target = contentRef.current?.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(saved.messageId)}"]`,
    );
    if (!target) return false;
    clearReaderPosition(positionKey);
    cancelFollowAnimation();
    setFollowing(false);
    // A remounted bookmark is already visible history. Measure its final
    // position so the entrance translation cannot accumulate on each return.
    for (const animation of target.getAnimations?.() ?? []) {
      if ("animationName" in animation && animation.animationName === "enter") animation.finish();
    }
    programmaticScrollRef.current = true;
    const align = () => {
      if (!viewport.clientHeight || !target.isConnected) return;
      viewport.scrollTop += target.getBoundingClientRect().top - viewport.getBoundingClientRect().top - saved.offsetTop;
      lastScrollTopRef.current = viewport.scrollTop;
      lastScrollHeightRef.current = viewport.scrollHeight;
    };
    align();
    captureScrollAnchor();
    // The first jump reveals virtualized Markdown. Recheck its measured height
    // before releasing the existing two-frame programmatic scroll guard.
    releaseAfterScroll(viewport, "auto", align);
    return true;
  }, [positionKey, cancelFollowAnimation, setFollowing, captureScrollAnchor, releaseAfterScroll]);

  const scrollToEnd = useCallback(
    (behavior: ScrollBehavior) => {
      const viewport = viewportRef.current;
      if (!viewport) return;

      cancelFollowAnimation();
      programmaticScrollRef.current = true;
      if (typeof viewport.scrollTo === "function") {
        viewport.scrollTo({ top: viewport.scrollHeight, behavior });
      } else {
        viewport.scrollTop = viewport.scrollHeight;
      }
      lastScrollTopRef.current = viewport.scrollTop;
      lastScrollHeightRef.current = viewport.scrollHeight;
      captureScrollAnchor();
      releaseAfterScroll(viewport, behavior);
    },
    [cancelFollowAnimation, captureScrollAnchor, releaseAfterScroll],
  );

  const scheduleFollowBottom = useCallback(() => {
    if (!followOutput || followRafRef.current !== undefined) return;
    let previousFrameTime = performance.now();
    let spring: { top: number; velocity: number } | undefined;

    const followFrame = (now: number) => {
      followRafRef.current = undefined;
      const viewport = viewportRef.current;
      if (!viewport || !viewport.isConnected || !viewport.clientHeight || touchActiveRef.current) return;
      if (!followingRef.current || selectingRef.current) return;

      const top = viewport.scrollTop;
      const bottom = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
      if (bottom - top <= 0.5) return;

      // The browser may round scrollTop. Integrate from the fractional position
      // unless the actual viewport moved independently of our last write.
      if (!spring || Math.abs(top - spring.top) > 1) spring = { top, velocity: 0 };
      spring = reduce || !smoothFollow
        ? { top: bottom, velocity: 0 }
        : stepFollowSpring(spring.top, spring.velocity, bottom, now - previousFrameTime,
            prevBusyRef.current ? viewport.clientHeight : undefined);
      previousFrameTime = now;
      viewport.scrollTop = spring.top;
      const written = viewport.scrollTop;
      if (written !== top) followScrollTopRef.current = written;

      if (spring.top < bottom && bottom - written > 0.5) {
        followRafRef.current = requestAnimationFrame(followFrame);
      } else {
        captureScrollAnchor();
        updateActiveRailItem();
      }
    };

    followRafRef.current = requestAnimationFrame(followFrame);
  }, [captureScrollAnchor, followOutput, reduce, smoothFollow, updateActiveRailItem]);

  const handleScroll = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport || viewport.clientHeight <= 0 || viewport.clientWidth <= 0) return;

    const { scrollTop, scrollHeight, clientHeight } = viewport;
    const prevTop = lastScrollTopRef.current;
    const prevHeight = lastScrollHeightRef.current;
    lastScrollTopRef.current = scrollTop;
    lastScrollHeightRef.current = scrollHeight;

    const written = followScrollTopRef.current;
    followScrollTopRef.current = undefined;
    if (programmaticScrollRef.current || scrollTop === written) return;

    const distance = scrollHeight - scrollTop - clientHeight;
    // A taller viewport (e.g. keyboard dismissed) can clamp scrollTop at the bottom.
    const movingUp = distance > 0.5 && scrollTop < prevTop - 0.5 && scrollHeight >= prevHeight - 1;
    const returning = scrollTop > prevTop && distance <= followThreshold;
    if (movingUp || selectingRef.current) {
      cancelFollowAnimation();
      setFollowing(false);
    } else if (returning || (distance <= 1 && performance.now() > userGestureUntilRef.current)) {
      setFollowing(true);
      scheduleFollowBottom();
    } else if (followingRef.current) {
      scheduleFollowBottom();
    }
    updateActiveRailItem();
    captureScrollAnchor();
  }, [cancelFollowAnimation, captureScrollAnchor, followThreshold, scheduleFollowBottom, setFollowing, updateActiveRailItem]);

  const compensatePrependOrShift = useCallback((): boolean => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (
      !viewport ||
      !content ||
      viewport.clientHeight <= 0 ||
      viewport.clientWidth <= 0 ||
      programmaticScrollRef.current ||
      touchActiveRef.current
    ) {
      return false;
    }

    const currentFirst = content.querySelector<HTMLElement>('[data-slot="message"]');
    const prevFirst = firstMessageElRef.current;

    if (!prevFirst && currentFirst && followingRef.current) {
      scrollToEnd("auto");
      captureScrollAnchor();
      return true;
    }

    if (prevFirst && currentFirst && prevFirst !== currentFirst && prevFirst.isConnected) {
      if (followingRef.current) {
        scrollToEnd("auto");
        captureScrollAnchor();
        return true;
      }

      const viewportRect = viewport.getBoundingClientRect();
      const anchor = anchorRef.current?.el.isConnected
        ? anchorRef.current
        : {
            el: prevFirst,
            offsetTop: firstMessageOffsetTopRef.current,
            scrollTop: viewport.scrollTop,
          };
      const delta = computeAnchorScrollDelta(
        anchor.el.getBoundingClientRect().top - viewportRect.top,
        anchor.offsetTop,
        1,
      );
      if (delta !== 0) {
        programmaticScrollRef.current = true;
        viewport.scrollTop = Math.max(0, viewport.scrollTop + delta);
        lastScrollTopRef.current = viewport.scrollTop;
        lastScrollHeightRef.current = viewport.scrollHeight;
        releaseAfterScroll(viewport, "auto");
      }
      captureScrollAnchor();
      return true;
    }

    if (
      !followingRef.current &&
      anchorRef.current &&
      anchorRef.current.el.isConnected &&
      Math.abs(viewport.scrollTop - anchorRef.current.scrollTop) <= 1
    ) {
      const viewportRect = viewport.getBoundingClientRect();
      const delta = computeAnchorScrollDelta(
        anchorRef.current.el.getBoundingClientRect().top - viewportRect.top,
        anchorRef.current.offsetTop,
        2,
      );
      if (delta !== 0) {
        programmaticScrollRef.current = true;
        viewport.scrollTop = Math.max(0, viewport.scrollTop + delta);
        lastScrollTopRef.current = viewport.scrollTop;
        lastScrollHeightRef.current = viewport.scrollHeight;
        releaseAfterScroll(viewport, "auto");
        captureScrollAnchor();
        return true;
      }
    }

    if (!prevFirst || !prevFirst.isConnected || !anchorRef.current?.el.isConnected) {
      captureScrollAnchor();
    }
    return false;
  }, [captureScrollAnchor, releaseAfterScroll, scrollToEnd]);

  const handleContentLayoutChange = useCallback(() => {
    if (touchActiveRef.current || restorePosition() || compensatePrependOrShift()) return;
    if (followingRef.current) scheduleFollowBottom();
  }, [restorePosition, compensatePrependOrShift, scheduleFollowBottom]);

  const markUserScrollAway = useCallback((windowMs = 800) => {
    clearReaderPosition(positionKey);
    const viewport = viewportRef.current;
    if (!viewport || viewport.scrollHeight <= viewport.clientHeight + 1) return;
    cancelFollowAnimation();
    programmaticScrollRef.current = false;
    userGestureUntilRef.current = performance.now() + windowMs;
    setFollowing(false);
  }, [cancelFollowAnimation, positionKey, setFollowing]);

  const touch = useTranscriptTouch(contentRef, reduce, markUserScrollAway);
  const endTouch = () => {
    touchActiveRef.current = false;
    touch.end();
    if (followingRef.current) scheduleFollowBottom();
    else captureScrollAnchor();
  };

  useEffect(() => {
    const onSelection = () => {
      const selection = window.getSelection();
      const viewport = viewportRef.current;
      selectingRef.current = Boolean(viewport && selection && !selection.isCollapsed &&
        (viewport.contains(selection.anchorNode) || viewport.contains(selection.focusNode)));
      if (selectingRef.current) markUserScrollAway();
    };
    document.addEventListener("selectionchange", onSelection);
    return () => document.removeEventListener("selectionchange", onSelection);
  }, [markUserScrollAway]);

  useLayoutEffect(() => {
    followingRef.current = followOutput;
  }, [followOutput]);

  useLayoutEffect(() => {
    if (!active) {
      cancelFollowAnimation();
      touchActiveRef.current = false;
      return;
    }
    // A hidden transcript can grow by many screens. Don't animate through
    // the backlog or let a delayed scroll event cancel follow on re-entry.
    if (restorePosition()) return;
    if (followingRef.current && contentRef.current?.querySelector('[data-slot="message"]')) {
      scrollToEnd("auto");
    } else {
      compensatePrependOrShift();
    }
  }, [active, followOutput, cancelFollowAnimation, restorePosition, scrollToEnd, compensatePrependOrShift]);

  useEffect(() => {
    if (!followSignal || !followOutput) return;
    clearReaderPosition(positionKey);
    userGestureUntilRef.current = 0;
    setFollowing(true);
    let raf2: number | undefined;
    const raf1 = requestAnimationFrame(() => {
      if (!followingRef.current) return;
      scrollToEnd("auto");
      raf2 = requestAnimationFrame(() => {
        if (followingRef.current) scrollToEnd("auto");
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2 !== undefined) cancelAnimationFrame(raf2);
    };
  }, [followSignal, followOutput, positionKey, scrollToEnd, setFollowing]);

  useEffect(() => {
    const wasBusy = prevBusyRef.current;
    prevBusyRef.current = busy;
    if (wasBusy && !busy && followingRef.current) scheduleFollowBottom();
  }, [busy, scheduleFollowBottom]);

  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;

    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(handleContentLayoutChange);
    resizeObserver?.observe(content);
    if (viewportRef.current) resizeObserver?.observe(viewportRef.current);

    const mutationObserver =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(handleContentLayoutChange);
    mutationObserver?.observe(content, {
      childList: true,
      characterData: !resizeObserver,
      subtree: true,
    });

    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      cancelFollowAnimation();
    };
  }, [cancelFollowAnimation, handleContentLayoutChange]);

  useEffect(() => {
    if (navigation !== "rail") {
      railTargetsRef.current = [];
      setRailItems([]);
      setRailOverflowing(false);
      return;
    }

    const content = contentRef.current;
    const viewport = viewportRef.current;
    if (!content || !viewport) return;

    previewTextRef.current = new WeakMap();
    scheduleRailSync();
    let previewTimer: number | undefined;
    const schedulePreview = () => {
      if (!busy) {
        scheduleRailSync();
      } else if (previewTimer === undefined) {
        // Rail previews read all message nodes. The live edge follows on its own frame.
        previewTimer = window.setTimeout(() => {
          previewTimer = undefined;
          scheduleRailSync();
        }, 100);
      }
    };
    const mutationObserver =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver((changes) => {
            for (const change of changes) {
              const node = change.target;
              const element = node instanceof Element ? node : node.parentElement;
              const message = element?.closest<HTMLElement>('[data-slot="message"]');
              if (message) previewTextRef.current.delete(message);
            }
            schedulePreview();
          });
    mutationObserver?.observe(content, {
      childList: true,
      characterData: true,
      subtree: true,
    });

    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(schedulePreview);
    resizeObserver?.observe(content);
    resizeObserver?.observe(viewport);

    return () => {
      mutationObserver?.disconnect();
      resizeObserver?.disconnect();
      if (previewTimer !== undefined) window.clearTimeout(previewTimer);
    };
  }, [busy, navigation, scheduleRailSync]);

  useEffect(
    () => () => {
      if (scrollTimerRef.current) window.clearTimeout(scrollTimerRef.current);
      if (releaseRaf1Ref.current) cancelAnimationFrame(releaseRaf1Ref.current);
      if (releaseRaf2Ref.current) cancelAnimationFrame(releaseRaf2Ref.current);
      if (railFrameRef.current !== undefined) {
        cancelAnimationFrame(railFrameRef.current);
        railFrameRef.current = undefined;
      }
    },
    [],
  );

  const scrollToRailItem = useCallback(
    (item: PreviewRailItem) => {
      const viewport = viewportRef.current;
      const target = railTargetsRef.current.find(([id]) => id === item.id)?.[1];
      if (!viewport || !target) return;

      clearReaderPosition(positionKey);
      const lastItem = railItems.at(-1)?.id === item.id;
      setActiveRailId(item.id);
      if (lastItem && railFilter !== "user") {
        setFollowing(true);
        scrollToEnd(reduce || !smooth ? "auto" : "smooth");
        return;
      }

      cancelFollowAnimation();
      setFollowing(false);
      programmaticScrollRef.current = true;
      const viewportRect = viewport.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const top =
        railFilter === "user"
          ? Math.max(0, viewport.scrollTop + targetRect.top - viewportRect.top - 16)
          : viewport.scrollTop +
            targetRect.top -
            viewportRect.top -
            (viewport.clientHeight - targetRect.height) / 2;
      const behavior = reduce || !smooth ? "auto" : "smooth";

      if (typeof viewport.scrollTo === "function") {
        viewport.scrollTo({ top, behavior });
      } else {
        viewport.scrollTop = top;
      }
      lastScrollTopRef.current = viewport.scrollTop;
      lastScrollHeightRef.current = viewport.scrollHeight;
      captureScrollAnchor();
      releaseAfterScroll(viewport, behavior);
    },
    [cancelFollowAnimation, captureScrollAnchor, positionKey, railFilter, railItems, reduce, releaseAfterScroll, scrollToEnd, setFollowing, smooth],
  );

  const visibleRailItems = (() => {
    if (!railOverflowing) return [];
    if (!maxRailItems || railItems.length <= maxRailItems) return railItems;
    const rawIdx = railItems.findIndex((item) => item.id === activeRailId);
    const activeIdx = rawIdx >= 0 ? rawIdx : railItems.length - 1;
    const half = Math.floor(maxRailItems / 2);
    let start = Math.max(0, activeIdx - half);
    let end = start + maxRailItems;
    if (end > railItems.length) {
      end = railItems.length;
      start = Math.max(0, end - maxRailItems);
    }
    return railItems.slice(start, end);
  })();

  const viewport = (
    <section
      ref={setViewportRef}
      aria-label={label ?? t("label")}
      {...restViewportProps}
      onScroll={(event) => {
        handleScroll();
        onViewportScroll?.(event);
      }}
      onWheel={(event) => {
        if (event.deltaY < 0 && !nestedScrollTarget(event.target, event.currentTarget)) {
          markUserScrollAway(600);
        }
        onViewportWheel?.(event);
      }}
      onTouchStart={(event) => {
        touchActiveRef.current = true;
        cancelFollowAnimation();
        touch.start(event);
        onViewportTouchStart?.(event);
      }}
      onTouchMove={(event) => {
        touch.move(event);
        onViewportTouchMove?.(event);
      }}
      onTouchEnd={(event) => {
        if (!event.touches.length) endTouch();
        onViewportTouchEnd?.(event);
      }}
      onTouchCancel={(event) => {
        endTouch();
        onViewportTouchCancel?.(event);
      }}
      onKeyDown={(event) => {
        if (["ArrowUp", "PageUp", "Home"].includes(event.key) && !nestedScrollTarget(event.target, event.currentTarget)) {
          markUserScrollAway(600);
        }
        onViewportKeyDown?.(event);
      }}
      className={cn(
        "h-full overflow-x-hidden overflow-y-auto overscroll-contain outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        // Chrome can anchor to the growing tail even while a selection has paused follow.
        busy || atLiveEdge ? "[overflow-anchor:none]" : "[overflow-anchor:auto]",
        navigation === "rail"
          ? "[-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          : "[scrollbar-gutter:stable]",
        viewportClassName,
        navigation === "rail" && railOverflowing && "pl-6 sm:pl-7",
      )}
    >
      <div
        ref={contentRef}
        role="log"
        aria-live="polite"
        aria-relevant="additions text"
        aria-busy={busy}
        className={contentClassName}
        {...contentProps}
      >
        {children}
      </div>
    </section>
  );

  const jumpToLatest = () => {
    clearReaderPosition(positionKey);
    if (selectingRef.current) window.getSelection()?.removeAllRanges();
    selectingRef.current = false;
    userGestureUntilRef.current = 0;
    setFollowing(true);
    if (smoothFollow && !reduce) scheduleFollowBottom();
    else scrollToEnd("auto");
  };
  const showJump = jumpButton && followOutput && !atLiveEdge;

  return (
    <div
      data-slot="message-scroller"
      className={cn("relative min-h-0", className)}
      {...props}
    >
      {navigation === "rail" ? (
        <PreviewRail
          items={visibleRailItems}
          label={navigationLabel ?? t("navigationLabel")}
          activeId={activeRailId}
          onItemSelect={scrollToRailItem}
          previewSide="after"
          highlightActive
          touchScrub
          itemSize={railItemSize}
          className="h-full min-h-0 overflow-hidden"
          previewContainerClassName="top-10 bottom-auto right-3 left-6 content-start py-1"
          previewClassName="ml-1 w-64 max-w-full [&_[data-slot=preview-rail-card]]:h-20 [&_[data-slot=preview-rail-card]]:overflow-hidden [&_[data-slot=preview-rail-card]]:p-3 [&_[data-slot=preview-rail-title]]:line-clamp-1 [&_[data-slot=preview-rail-title]]:text-xs [&_[data-slot=preview-rail-title]]:leading-4 [&_[data-slot=preview-rail-description]]:line-clamp-2 [&_[data-slot=preview-rail-description]]:text-xs [&_[data-slot=preview-rail-description]]:leading-4"
          railClassName={cn(
            "absolute top-10 left-1 h-fit w-5 content-start py-1 [&_[data-slot=preview-rail-item]]:h-auto [&_[data-slot=preview-rail-item]]:w-full [&_[data-slot=preview-rail-item]]:justify-start [&_[data-slot=preview-rail-tick]]:h-px [&_[data-slot=preview-rail-tick]]:w-3 [&_[data-slot=preview-rail-tick]]:origin-left",
            railOverflowing
              ? "pointer-events-auto opacity-100"
              : "pointer-events-none opacity-0",
            railClassName,
          )}
        >
          {viewport}
        </PreviewRail>
      ) : (
        viewport
      )}
      {/* Back to the live edge, once the reader has scrolled away from it. */}
      <AnimatePresence>
        {showJump ? (
          <motion.div
            key="jump"
            initial={reduce ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1, transition: JUMP_IN }}
            exit={reduce ? { opacity: 0, transition: JUMP_OUT } : { opacity: 0, y: 8, scale: 0.95, transition: JUMP_OUT }}
            className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center"
          >
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={jumpToLatest}
                  aria-label={t("jumpToLatest")}
                  // Card fill and the strong border: it floats over messages
                  // that share the background, and must read as a control.
                  className="pointer-events-auto inline-flex size-8 items-center justify-center rounded-full border border-(--color-border-strong) bg-card text-muted-foreground shadow-[0_8px_24px_-8px_rgb(0_0_0/0.16)] outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.97]"
                >
                  <ArrowDown aria-hidden="true" className="size-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">{t("jumpToLatest")}</TooltipContent>
            </Tooltip>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
