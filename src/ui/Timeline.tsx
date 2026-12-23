"use client";

import {
  Fragment,
  type KeyboardEvent,
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import Image from "next/image";
import {
  AlertCircle,
  ArrowDown,
  CalendarDays,
  Check,
  ChevronDown,
  ChevronUp,
  Download,
  File,
  Image as ImageIcon,
  LoaderCircle,
  LockKeyhole,
  Ellipsis,
  Pencil,
  Reply,
  RefreshCw,
  RotateCcw,
  SmilePlus,
  Trash2,
  X,
} from "lucide-react";
import { isNearTimelineBottom } from "@/src/domain/timeline";
import { formatFileSize, inlineAttachmentKind } from "@/src/domain/media";
import { EmojiPicker } from "./EmojiPicker";
import { Avatar } from "./Avatar";
import type { OpenMemberModeration } from "./MemberModerationMenu";
import { formatDateSeparator, formatTime, isSameCalendarDay } from "./format";
import { GiphyMessage } from "./GifPicker";
import { giphyId } from "@/src/services/giphy";
import { ChatLink, ChatText } from "./ChatText";
import type { ConversationViewModel, MessageSegment, MessageViewModel } from "./types";
import { useModalFocus } from "./useModalFocus";
import { queueImagePreview, whenImageVisible } from "./image-preview-loading";
import styles from "./DelimaApp.module.css";

interface TimelineProps {
  conversation: ConversationViewModel;
  onLoadOlder?(): void | Promise<void>;
  onRetryTimeline?(): void | Promise<void>;
  onRetryMessage?(messageId: string): void | Promise<void>;
  onRetryDecryption?(messageId: string): void | Promise<void>;
  onReply?(message: MessageViewModel): void;
  onEditMessage?(messageId: string, body: string): Promise<void>;
  onDeleteMessage?(messageId: string): Promise<void>;
  onToggleReaction?(messageId: string, key: string): Promise<void>;
  onLoadAttachment?(messageId: string, signal?: AbortSignal): Promise<Blob>;
  onMessagesVisible?(messageIds: readonly string[]): void;
  onOpenMemberModeration?: OpenMemberModeration;
  onMessageTools?(message: MessageViewModel & { eventId: string }): void;
  positionStore?: Map<string, TimelineScrollSnapshot>;
}

export interface TimelineScrollSnapshot {
  conversationId: string;
  firstId?: string;
  lastId?: string;
  renderedFirstId?: string;
  renderedLastId?: string;
  /** Undefined means the live window that follows the latest message. */
  windowStartId?: string;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  readingAnchor?: { messageId: string; offsetTop: number };
  nearLatest: boolean;
}

const LATEST_THRESHOLD = 88;
// Allow rounding at fractional zoom without snapping a reader who scrolled up.
const BOTTOM_TOLERANCE = 2;
const AUTO_LOAD_THRESHOLD = 96;
const GROUP_WINDOW = 5 * 60 * 1000;
const MESSAGE_WINDOW_SIZE = 320;
const MESSAGE_WINDOW_STEP = 160;

interface WindowSelection {
  conversationId: string;
  /** Undefined means the window follows the latest message. */
  startId?: string;
}

interface PendingScrollAnchor {
  conversationId: string;
  messageId?: string;
  offsetTop: number;
  loadedFirstId?: string;
  waitForPrepend: boolean;
}

interface HistorySeek {
  id: number;
  conversationId: string;
  mode: "date" | "beginning";
  label: string;
  targetStart?: number;
  targetEnd?: number;
  status: "loading" | "error" | "cancelled";
  pagesLoaded: number;
  requestPending: boolean;
  error?: string;
}

interface SeekPageRequest {
  seekId: number;
  firstId?: string;
  resolved: boolean;
  counted: boolean;
  sawLoading: boolean;
}

export const Timeline = memo(function Timeline(props: TimelineProps) {
  return <TimelineConversation key={props.conversation.id} {...props} />;
});

function TimelineConversation({
  conversation,
  onLoadOlder,
  onRetryTimeline,
  onRetryMessage,
  onRetryDecryption,
  onReply,
  onEditMessage,
  onDeleteMessage,
  onToggleReaction,
  onLoadAttachment,
  onMessagesVisible,
  onOpenMemberModeration,
  onMessageTools,
  positionStore,
}: TimelineProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const goToDateButtonRef = useRef<HTMLButtonElement>(null);
  const pendingAnchorRef = useRef<PendingScrollAnchor | undefined>(undefined);
  const loadingOlderRef = useRef(false);
  const nearTopActionRef = useRef<string | undefined>(undefined);
  const seekRequestRef = useRef<SeekPageRequest | undefined>(undefined);
  const nextSeekIdRef = useRef(0);
  const focusedActivityTargetRef = useRef<string | undefined>(undefined);
  const [latestAnchor, setLatestAnchor] = useState<{
    conversationId: string;
    messageId?: string;
  }>(() => ({ conversationId: conversation.id }));
  const [fallbackPositionStore] = useState(() => new Map<string, TimelineScrollSnapshot>());
  const snapshots = positionStore ?? fallbackPositionStore;
  const renderedConversationRef = useRef<string | undefined>(undefined);
  const [nearLatest, setNearLatest] = useState(true);
  const [loadingOlderLocally, setLoadingOlderLocally] = useState(false);
  const [goToDateOpen, setGoToDateOpen] = useState(false);
  const [seek, setSeek] = useState<HistorySeek>();
  const [seekPulse, setSeekPulse] = useState(0);
  const [pendingJumpId, setPendingJumpId] = useState<string>();
  const [prependRevealFromId, setPrependRevealFromId] = useState<{
    conversationId: string;
    firstId?: string;
  }>();
  const [windowSelection, setWindowSelection] = useState<WindowSelection>(() => ({
    conversationId: conversation.id,
    startId: snapshots.get(conversation.id)?.windowStartId,
  }));
  const messages = conversation.messages;
  const firstId = messages[0]?.id;
  const lastId = messages[messages.length - 1]?.id;
  const selectedStartId = windowSelection.conversationId === conversation.id
    ? windowSelection.startId
    : snapshots.get(conversation.id)?.windowStartId;
  const previousSnapshot = snapshots.get(conversation.id);
  const isRevealingPrepend = Boolean(
    prependRevealFromId?.conversationId === conversation.id &&
    prependRevealFromId.firstId !== firstId,
  );
  const shouldFreezeForAppend = Boolean(
    selectedStartId === undefined &&
    previousSnapshot &&
    !previousSnapshot.nearLatest &&
    previousSnapshot.lastId !== lastId &&
    previousSnapshot.renderedFirstId &&
    messages.some((message) => message.id === previousSnapshot.renderedFirstId),
  );
  const selectedStartIndex = selectedStartId
    ? messages.findIndex((message) => message.id === selectedStartId)
    : -1;
  const frozenStartIndex = shouldFreezeForAppend && previousSnapshot?.renderedFirstId
    ? messages.findIndex((message) => message.id === previousSnapshot.renderedFirstId)
    : -1;
  const renderStart = isRevealingPrepend
    ? 0
    : frozenStartIndex >= 0
      ? frozenStartIndex
      : selectedStartIndex >= 0
        ? selectedStartIndex
        : Math.max(0, messages.length - MESSAGE_WINDOW_SIZE);
  const renderEnd = Math.min(messages.length, renderStart + MESSAGE_WINDOW_SIZE);
  const renderedMessages = useMemo(
    () => messages.slice(renderStart, renderEnd),
    [messages, renderEnd, renderStart],
  );
  const renderedFirstId = renderedMessages[0]?.id;
  const renderedLastId = renderedMessages[renderedMessages.length - 1]?.id;
  const hiddenEarlierCount = renderStart;
  const hiddenNewerCount = messages.length - renderEnd;
  const newerMessageCount = useMemo(() => {
    if (nearLatest || latestAnchor.conversationId !== conversation.id) {
      return 0;
    }
    const anchorId = latestAnchor.messageId;
    if (!anchorId) return 0;
    const anchorIndex = messages.findIndex((message) => message.id === anchorId);
    return anchorIndex < 0 ? 0 : Math.max(0, messages.length - anchorIndex - 1);
  }, [conversation.id, latestAnchor, messages, nearLatest]);

  const captureScrollAnchor = useCallback((waitForPrepend: boolean) => {
    const viewport = scrollRef.current;
    if (!viewport) return;
    const anchor = firstVisibleMessage(viewport);
    pendingAnchorRef.current = {
      conversationId: conversation.id,
      messageId: anchor?.messageId,
      offsetTop: anchor?.offsetTop ?? 0,
      loadedFirstId: firstId,
      waitForPrepend,
    };
  }, [conversation.id, firstId]);

  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport) return;
    const previous = snapshots.get(conversation.id);
    const changedConversation = renderedConversationRef.current !== conversation.id;
    const pending = pendingAnchorRef.current;
    const pendingReady = Boolean(
      pending?.conversationId === conversation.id &&
      (!pending.waitForPrepend || pending.loadedFirstId !== firstId),
    );
    let restoredPendingAnchor = false;

    if (pendingReady && pending) {
      const anchor = pending.messageId
        ? viewport.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(pending.messageId)}"]`)
        : undefined;
      if (anchor) {
        const nextOffset = anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
        viewport.scrollTop += nextOffset - pending.offsetTop;
      } else if (previous) {
        viewport.scrollTop += viewport.scrollHeight - previous.scrollHeight;
      }
      restoredPendingAnchor = true;
      pendingAnchorRef.current = undefined;
    }

    if (!previous && !restoredPendingAnchor) {
      viewport.scrollTop = viewport.scrollHeight;
    } else if (previous && changedConversation && !restoredPendingAnchor) {
      const receivedOlderWhileAway =
        previous.renderedFirstId !== renderedFirstId &&
        previous.renderedFirstId !== undefined &&
        renderedMessages.some((message) => message.id === previous.renderedFirstId);
      if (previous.nearLatest) {
        viewport.scrollTop = viewport.scrollHeight;
      } else {
        viewport.scrollTop = previous.scrollTop + (receivedOlderWhileAway ? viewport.scrollHeight - previous.scrollHeight : 0);
      }
    } else if (previous && !restoredPendingAnchor) {
      const wasPrepended =
        previous.renderedFirstId !== renderedFirstId &&
        previous.renderedFirstId !== undefined &&
        renderedMessages.some((message) => message.id === previous.renderedFirstId);
      const wasAppended = previous.renderedLastId !== renderedLastId;

      if (wasPrepended) {
        viewport.scrollTop += viewport.scrollHeight - previous.scrollHeight;
      } else if (wasAppended && previous.nearLatest) {
        viewport.scrollTop = viewport.scrollHeight;
      } else if (!pending && !pendingJumpId) {
        restoreAfterResize(viewport, previous);
      }
    }

    const position = readPosition(viewport, hiddenNewerCount);
    const nextNearLatest = position.nearLatest;
    if (nextNearLatest) {
      setLatestAnchor((current) =>
        current.conversationId === conversation.id && current.messageId === lastId
          ? current
          : { conversationId: conversation.id, messageId: lastId },
      );
    }
    snapshots.set(conversation.id, {
      conversationId: conversation.id,
      firstId,
      lastId,
      renderedFirstId,
      renderedLastId,
      windowStartId: selectedStartId,
      ...position,
    });
    renderedConversationRef.current = conversation.id;
    if (pendingReady && pending?.waitForPrepend && firstId) {
      queueMicrotask(() => {
        setPrependRevealFromId(undefined);
        setWindowSelection({ conversationId: conversation.id, startId: firstId });
      });
    }
    if (shouldFreezeForAppend && previous?.renderedFirstId) {
      queueMicrotask(() => {
        setWindowSelection({ conversationId: conversation.id, startId: previous.renderedFirstId });
      });
    }
    const frame = requestAnimationFrame(() => {
      setNearLatest(snapshots.get(conversation.id)?.nearLatest ?? nextNearLatest);
    });
    return () => cancelAnimationFrame(frame);
  }, [
    conversation.id,
    firstId,
    hiddenNewerCount,
    lastId,
    pendingJumpId,
    renderedFirstId,
    renderedLastId,
    renderedMessages,
    selectedStartId,
    shouldFreezeForAppend,
    snapshots,
  ]);

  // Images, inline editors and the composer can resize without a new message
  // array. Observe the two boxes once, and correct scroll before the next paint.
  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    const content = contentRef.current;
    if (!viewport || !content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const previous = snapshots.get(conversation.id);
      if (!previous || !viewport.clientHeight || pendingAnchorRef.current || pendingJumpId) return;
      if (!restoreAfterResize(viewport, previous)) return;
      const position = readPosition(viewport, hiddenNewerCount);
      Object.assign(previous, position);
      setNearLatest(position.nearLatest);
    });
    observer.observe(content);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [conversation.id, hiddenNewerCount, pendingJumpId, snapshots]);

  useLayoutEffect(() => {
    if (!pendingJumpId) return;
    const message = scrollRef.current?.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(pendingJumpId)}"]`,
    );
    if (!message) return;
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    message.scrollIntoView({ block: "center", behavior: reduceMotion ? "auto" : "smooth" });
    const timer = window.setTimeout(() => {
      message.focus({ preventScroll: true });
      setPendingJumpId((current) => current === pendingJumpId ? undefined : current);
    }, reduceMotion ? 0 : 220);
    return () => window.clearTimeout(timer);
  }, [pendingJumpId, renderedFirstId, renderedLastId]);

  useEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport || !onMessagesVisible || typeof IntersectionObserver === "undefined") return;

    const visible = new Set<string>();
    let frame = 0;
    const flush = () => {
      frame = 0;
      onMessagesVisible(Array.from(visible));
    };
    const scheduleFlush = () => {
      if (!frame) frame = requestAnimationFrame(flush);
    };
    const reportCurrentViewport = () => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      const viewportRect = viewport.getBoundingClientRect();
      visible.clear();
      viewport.querySelectorAll<HTMLElement>("[data-message-id]").forEach((node) => {
        const rect = node.getBoundingClientRect();
        const intersectionHeight = Math.max(
          0,
          Math.min(rect.bottom, viewportRect.bottom) - Math.max(rect.top, viewportRect.top),
        );
        const ratio = rect.height > 0 ? intersectionHeight / rect.height : 0;
        if (ratio >= 0.6 || intersectionHeight >= Math.min(120, rect.height)) {
          const id = node.dataset.messageId;
          if (id) visible.add(id);
        }
      });
      scheduleFlush();
    };
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          const id = (entry.target as HTMLElement).dataset.messageId;
          if (!id) return;
          const meaningfullyVisible =
            entry.intersectionRatio >= 0.6 ||
            entry.intersectionRect.height >= Math.min(120, entry.boundingClientRect.height);
          if (entry.isIntersecting && meaningfullyVisible) {
            visible.add(id);
          } else {
            visible.delete(id);
          }
        });
        scheduleFlush();
      },
      { root: viewport, threshold: [0, 0.25, 0.6] },
    );

    viewport.querySelectorAll<HTMLElement>("[data-message-id]").forEach((node) => observer.observe(node));
    window.addEventListener("focus", reportCurrentViewport);
    document.addEventListener("visibilitychange", reportCurrentViewport);
    return () => {
      observer.disconnect();
      window.removeEventListener("focus", reportCurrentViewport);
      document.removeEventListener("visibilitychange", reportCurrentViewport);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [conversation.id, onMessagesVisible, renderedMessages]);

  const revealMessageAtIndex = useCallback((messageIndex: number) => {
    const message = messages[messageIndex];
    if (!message) return;
    const maximumStart = Math.max(0, messages.length - MESSAGE_WINDOW_SIZE);
    const start = Math.min(Math.max(0, messageIndex - 40), maximumStart);
    setLatestAnchor({
      conversationId: conversation.id,
      messageId: lastId,
    });
    setWindowSelection({ conversationId: conversation.id, startId: messages[start]?.id });
    setPendingJumpId(message.id);
    setNearLatest(messageIndex === messages.length - 1);
  }, [conversation.id, lastId, messages]);

  const handleLoadOlder = useCallback(async () => {
    if (
      !onLoadOlder ||
      loadingOlderRef.current ||
      Boolean(seekRequestRef.current && !seekRequestRef.current.resolved) ||
      conversation.historyState === "loading" ||
      seek?.status === "loading" ||
      seek?.requestPending
    ) return;
    loadingOlderRef.current = true;
    setLoadingOlderLocally(true);
    captureScrollAnchor(true);
    setPrependRevealFromId({ conversationId: conversation.id, firstId });
    if (renderStart === 0 && firstId) {
      setWindowSelection({ conversationId: conversation.id, startId: firstId });
    }
    try {
      await onLoadOlder();
    } catch {
      // The view model normally carries the durable error and retry state.
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlderLocally(false);
    }
  }, [captureScrollAnchor, conversation.historyState, conversation.id, firstId, onLoadOlder, renderStart, seek?.requestPending, seek?.status]);

  const revealEarlierLoaded = useCallback(() => {
    if (renderStart <= 0) return;
    captureScrollAnchor(false);
    const nextStart = Math.max(0, renderStart - MESSAGE_WINDOW_STEP);
    setWindowSelection({ conversationId: conversation.id, startId: messages[nextStart]?.id });
  }, [captureScrollAnchor, conversation.id, messages, renderStart]);

  const revealNewerLoaded = useCallback(() => {
    if (hiddenNewerCount <= 0) return;
    captureScrollAnchor(false);
    const maximumStart = Math.max(0, messages.length - MESSAGE_WINDOW_SIZE);
    const nextStart = Math.min(maximumStart, renderStart + MESSAGE_WINDOW_STEP);
    setWindowSelection({
      conversationId: conversation.id,
      startId: nextStart === maximumStart ? undefined : messages[nextStart]?.id,
    });
  }, [captureScrollAnchor, conversation.id, hiddenNewerCount, messages, renderStart]);

  const handleScroll = useCallback(() => {
    const viewport = scrollRef.current;
    if (!viewport) return;
    // A queued scroll can arrive between two layout changes, before the
    // resize observer runs. Reconcile sizes before replacing the snapshot.
    const snapshot = snapshots.get(conversation.id);
    if (snapshot?.clientHeight && !pendingAnchorRef.current && !pendingJumpId) {
      restoreAfterResize(viewport, snapshot);
    }
    const position = readPosition(viewport, hiddenNewerCount);
    const nextNearLatest = position.nearLatest;
    if (nextNearLatest) {
      setLatestAnchor((current) =>
        current.conversationId === conversation.id && current.messageId === lastId
          ? current
          : { conversationId: conversation.id, messageId: lastId },
      );
    }
    setNearLatest((current) => (current === nextNearLatest ? current : nextNearLatest));
    if (snapshot) Object.assign(snapshot, position);

    // A short chat can be within both thresholds. Following the bottom must
    // not start a prepend that later restores an obsolete reading position.
    const atScrollableEnd = nextNearLatest && position.scrollHeight > position.clientHeight &&
      isNearTimelineBottom(position, BOTTOM_TOLERANCE);
    if (viewport.scrollTop <= AUTO_LOAD_THRESHOLD && !atScrollableEnd) {
      const actionKey = `${renderedFirstId ?? "empty"}:${firstId ?? "empty"}:${conversation.historyState ?? "idle"}`;
      if (nearTopActionRef.current !== actionKey) {
        nearTopActionRef.current = actionKey;
        if (hiddenEarlierCount > 0) {
          revealEarlierLoaded();
        } else if (conversation.historyState !== "complete") {
          void handleLoadOlder();
        }
      }
    } else {
      nearTopActionRef.current = undefined;
    }
  }, [
    conversation.historyState,
    conversation.id,
    firstId,
    handleLoadOlder,
    hiddenEarlierCount,
    hiddenNewerCount,
    lastId,
    pendingJumpId,
    renderedFirstId,
    revealEarlierLoaded,
    snapshots,
  ]);

  function jumpToLatest() {
    if (hiddenNewerCount > 0 || selectedStartId !== undefined) {
      setWindowSelection({ conversationId: conversation.id, startId: undefined });
      if (lastId) setPendingJumpId(lastId);
      return;
    }
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: reduceMotion ? "auto" : "smooth" });
  }

  const jumpToMessage = useCallback((messageId: string) => {
    const message = scrollRef.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`);
    if (!message) {
      const messageIndex = messages.findIndex((candidate) => candidate.id === messageId);
      if (messageIndex >= 0) revealMessageAtIndex(messageIndex);
      return;
    }
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    message.scrollIntoView({ block: "center", behavior: reduceMotion ? "auto" : "smooth" });
    window.setTimeout(() => message.focus({ preventScroll: true }), reduceMotion ? 0 : 220);
  }, [messages, revealMessageAtIndex]);

  useEffect(() => {
    const messageId = conversation.focusMessageId;
    if (!messageId) return;
    const targetKey = `${conversation.id}:${messageId}`;
    if (focusedActivityTargetRef.current === targetKey) return;
    // The target can arrive after its Activity item. Retain it and retry once
    // the timeline has it rather than jumping to a nearby message.
    if (!messages.some((message) => message.id === messageId)) return;
    focusedActivityTargetRef.current = targetKey;
    const frame = requestAnimationFrame(() => jumpToMessage(messageId));
    return () => cancelAnimationFrame(frame);
  }, [conversation.focusMessageId, conversation.id, jumpToMessage, messages]);

  const beginSeek = useCallback((request: {
    mode: "date" | "beginning";
    label: string;
    targetStart?: number;
    targetEnd?: number;
  }) => {
    const nextSeek: HistorySeek = {
      ...request,
      id: ++nextSeekIdRef.current,
      conversationId: conversation.id,
      status: "loading",
      pagesLoaded: 0,
      requestPending: false,
    };
    seekRequestRef.current = undefined;
    setSeek(nextSeek);
    setGoToDateOpen(false);
  }, [conversation.id]);

  const retrySeek = useCallback(() => {
    setSeek((current) => current && !current.requestPending ? {
      ...current,
      id: ++nextSeekIdRef.current,
      status: "loading",
      error: undefined,
    } : current);
    seekRequestRef.current = undefined;
  }, []);

  useEffect(() => {
    if (!seek || seek.status !== "loading" || seek.conversationId !== conversation.id) return;

    const destination = findSeekDestination(messages, seek, conversation.historyState === "complete");
    if (destination !== undefined) {
      seekRequestRef.current = undefined;
      queueMicrotask(() => {
        revealMessageAtIndex(destination);
        setSeek((current) => current?.id === seek.id ? undefined : current);
      });
      return;
    }

    if (conversation.historyState === "complete") {
      queueMicrotask(() => setSeek((current) => current?.id === seek.id ? {
        ...current,
          status: "error",
          requestPending: false,
          error: "This conversation doesn’t have any messages to jump to.",
      } : current));
      return;
    }

    if (!onLoadOlder) {
      queueMicrotask(() => setSeek((current) => current?.id === seek.id ? {
        ...current,
        status: "error",
        requestPending: false,
        error: "Earlier history isn’t available for this conversation.",
      } : current));
      return;
    }

    const activeRequest = seekRequestRef.current;
    if (activeRequest?.seekId === seek.id) {
      if (conversation.historyState === "loading") activeRequest.sawLoading = true;
      if (activeRequest.firstId !== firstId && !activeRequest.counted) {
        activeRequest.counted = true;
        queueMicrotask(() => setSeek((current) => current?.id === seek.id ? {
          ...current,
          pagesLoaded: current.pagesLoaded + 1,
        } : current));
        return;
      }
      if (conversation.historyState === "error" && (activeRequest.sawLoading || activeRequest.resolved)) {
        seekRequestRef.current = undefined;
        queueMicrotask(() => setSeek((current) => current?.id === seek.id ? {
          ...current,
          status: "error",
          requestPending: false,
          error: conversation.historyError ?? "Older messages couldn’t be loaded.",
        } : current));
        return;
      }
      if (activeRequest.resolved && activeRequest.counted) {
        seekRequestRef.current = undefined;
        queueMicrotask(() => setSeekPulse((current) => current + 1));
        return;
      }
      if (
        activeRequest.resolved &&
        !activeRequest.counted &&
        conversation.historyState !== "loading"
      ) {
        seekRequestRef.current = undefined;
        queueMicrotask(() => setSeek((current) => current?.id === seek.id ? {
          ...current,
          status: "error",
          requestPending: false,
          error: "No additional messages were returned. Try again to continue.",
        } : current));
      }
      return;
    }

    if (conversation.historyState === "loading") return;
    const request: SeekPageRequest = {
      seekId: seek.id,
      firstId,
      resolved: false,
      counted: false,
      sawLoading: false,
    };
    seekRequestRef.current = request;
    queueMicrotask(() => setSeek((current) => current?.id === seek.id ? {
      ...current,
      requestPending: true,
    } : current));
    void Promise.resolve().then(() => onLoadOlder()).then(() => {
      if (seekRequestRef.current !== request) return;
      request.resolved = true;
      setSeek((current) => current?.id === seek.id ? {
        ...current,
        requestPending: false,
      } : current);
      setSeekPulse((current) => current + 1);
    }).catch(() => {
      if (seekRequestRef.current !== request) return;
      seekRequestRef.current = undefined;
      setSeek((current) => current?.id === seek.id ? {
        ...current,
        status: "error",
        requestPending: false,
        error: "Older messages couldn’t be loaded. Check your connection and try again.",
      } : current);
    });
  }, [
    conversation.historyError,
    conversation.historyState,
    conversation.id,
    firstId,
    messages,
    onLoadOlder,
    revealMessageAtIndex,
    seek,
    seekPulse,
  ]);

  useEffect(() => {
    const pending = pendingAnchorRef.current;
    if (
      pending?.waitForPrepend &&
      pending.loadedFirstId === firstId &&
      (conversation.historyState === "error" || conversation.historyState === "complete")
    ) {
      pendingAnchorRef.current = undefined;
      queueMicrotask(() => setPrependRevealFromId(undefined));
    }
  }, [conversation.historyState, firstId]);

  function handleTimelineKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const viewport = event.currentTarget;
    const messagesInView = Array.from(viewport.querySelectorAll<HTMLElement>("[data-message-id]"));
    if (!messagesInView.length) return;
    const focusedMessage = (event.target as HTMLElement).closest<HTMLElement>("[data-message-id]");
    const currentIndex = focusedMessage ? messagesInView.indexOf(focusedMessage) : -1;
    const nextIndex = event.key === "ArrowDown"
      ? Math.min(currentIndex + 1, messagesInView.length - 1)
      : currentIndex < 0
        ? messagesInView.length - 1
        : Math.max(currentIndex - 1, 0);
    event.preventDefault();
    messagesInView[nextIndex]?.focus();
  }

  const groupedMessages = useMemo(() => {
    return renderedMessages.map((message, index) => {
      const previous = renderedMessages[index - 1];
      const showDate = !previous || !isSameCalendarDay(new Date(previous.timestamp), new Date(message.timestamp));
      const grouped = Boolean(
        previous &&
        !previous.isMembershipActivity && !message.isMembershipActivity &&
        !showDate &&
        previous.senderId === message.senderId &&
        message.timestamp - previous.timestamp <= GROUP_WINDOW,
      );
      return { message, showDate, grouped };
    });
  }, [renderedMessages]);

  const historyBusy = loadingOlderLocally ||
    conversation.historyState === "loading" ||
    seek?.status === "loading" ||
    seek?.requestPending;
  const jumpLatestLabel = newerMessageCount > 0
    ? `${newerMessageCount} new message${newerMessageCount === 1 ? "" : "s"}`
    : "Jump to latest";

  return (
    <div className={styles.timelineWrap}>
      <div className={styles.timelineToolbar}>
        {seek ? (
          <div
            className={`${styles.historySeekStatus} ${seek.status === "error" ? styles.historySeekError : ""}`}
            role={seek.status === "error" ? "alert" : "status"}
            aria-live="polite"
          >
            {seek.status === "loading" || seek.requestPending ? <LoaderCircle className={styles.spin} aria-hidden="true" /> : <AlertCircle aria-hidden="true" />}
            <span>
              {seek.status === "loading"
                ? `Finding ${seek.label}${seek.pagesLoaded ? ` · ${seek.pagesLoaded} page${seek.pagesLoaded === 1 ? "" : "s"} loaded` : ""}`
                : seek.status === "cancelled"
                  ? seek.requestPending
                    ? `Stopping after the current page · ${seek.label}`
                    : `Search paused · ${seek.label}`
                  : seek.error ?? `Couldn’t find ${seek.label}.`}
            </span>
            {seek.status === "loading" ? (
              <button type="button" onClick={() => setSeek((current) => current ? { ...current, status: "cancelled" } : current)}>Cancel</button>
            ) : (
              <>
                <button type="button" onClick={retrySeek} disabled={seek.requestPending}>Retry</button>
                <button type="button" aria-label="Dismiss history search" onClick={() => setSeek(undefined)}><X aria-hidden="true" /></button>
              </>
            )}
          </div>
        ) : <span />}
        <button
          ref={goToDateButtonRef}
          type="button"
          className={styles.goToDateButton}
          onClick={() => setGoToDateOpen(true)}
          disabled={!messages.length && conversation.historyState === "complete"}
        >
          <CalendarDays aria-hidden="true" />
          Go to date
        </button>
      </div>
      <div
        ref={scrollRef}
        className={styles.timelineScroll}
        role="log"
        aria-label={`Messages in ${conversation.name}`}
        aria-live="polite"
        aria-relevant="additions"
        aria-busy={conversation.timelineState === "loading" || conversation.historyState === "loading"}
        tabIndex={0}
        onScroll={handleScroll}
        onKeyDown={handleTimelineKeyDown}
      >
        <div ref={contentRef} className={styles.timelineContent}>
          {hiddenEarlierCount > 0 || conversation.historyState !== "complete" ? (
            <div className={styles.historyControl}>
              {hiddenEarlierCount > 0 ? (
                <button type="button" onClick={revealEarlierLoaded}>
                  <ChevronUp aria-hidden="true" />
                  Show {Math.min(MESSAGE_WINDOW_STEP, hiddenEarlierCount)} earlier loaded messages
                </button>
              ) : conversation.historyState === "error" ? (
                <div role="alert">
                  <span>{conversation.historyError ?? "Older messages couldn’t be loaded."}</span>
                  {onLoadOlder ? <button type="button" onClick={() => void handleLoadOlder()}><RotateCcw aria-hidden="true" />Try again</button> : null}
                </div>
              ) : onLoadOlder ? (
                <button type="button" onClick={() => void handleLoadOlder()} disabled={historyBusy}>
                  {historyBusy ? <LoaderCircle className={styles.spin} aria-hidden="true" /> : null}
                  {historyBusy ? "Loading earlier messages…" : "Load earlier messages"}
                </button>
              ) : null}
            </div>
          ) : null}

          {conversation.timelineState === "loading" && messages.length === 0 ? <TimelineSkeleton /> : null}

          {conversation.historyState === "loading" && conversation.timelineState !== "loading" && messages.length === 0 ? <TimelineSkeleton /> : null}

          {conversation.timelineState === "error" && messages.length > 0 ? (
            <div className={styles.timelineWarning} role="alert">
              <AlertCircle aria-hidden="true" />
              <span>{conversation.timelineError ?? "Newer messages may be missing."}</span>
              {onRetryTimeline ? <button type="button" onClick={() => settle(onRetryTimeline)} >Try again</button> : null}
            </div>
          ) : null}

          {conversation.timelineState === "error" && messages.length === 0 ? (
            <div className={styles.timelineState} role="alert">
              <AlertCircle aria-hidden="true" />
              <h2>Messages aren’t available</h2>
              <p>{conversation.timelineError ?? "We couldn’t load this conversation’s history."}</p>
              {onRetryTimeline ? <button type="button" onClick={() => settle(onRetryTimeline)}><RefreshCw aria-hidden="true" />Try again</button> : null}
            </div>
          ) : null}

          {conversation.timelineState !== "loading" && conversation.timelineState !== "error" && conversation.historyState === "complete" && messages.length === 0 ? (
            <div className={styles.timelineState}>
              <Image className={styles.emptyGlyph} src="/delima-orb-256.png" alt="" width={48} height={48} aria-hidden="true" unoptimized />
              <h2>{conversation.isBlockedDirect ? "Messages from this person are hidden" : conversation.isReadOnly ? "No retained messages" : "Start the conversation"}</h2>
              <p>
                {conversation.isBlockedDirect
                  ? "Unblock this account in Settings if you want to use this conversation again."
                  : conversation.isReadOnly
                  ? "No messages are available in this archived conversation."
                  : "Messages you send will appear here for everyone in this conversation."}
              </p>
            </div>
          ) : null}

          {conversation.timelineState === "ready" && conversation.historyState === "idle" && messages.length === 0 ? (
            <div className={styles.timelineState} role="status">
              <Image className={styles.emptyGlyph} src="/delima-orb-256.png" alt="" width={48} height={48} aria-hidden="true" unoptimized />
              <h2>{conversation.isBlockedDirect ? "Messages from this person are hidden" : "No recent messages loaded"}</h2>
              <p>{conversation.isBlockedDirect ? "Unblock this account in Settings if you want to use this conversation again." : "Load earlier messages to continue through this conversation’s retained history."}</p>
            </div>
          ) : null}

          {groupedMessages.map(({ message, showDate, grouped }) => (
            <Fragment key={message.id}>
              {showDate ? (
                <div className={styles.dateSeparator} role="separator" aria-label={formatDateSeparator(message.timestamp)} suppressHydrationWarning>
                  <span>{formatDateSeparator(message.timestamp)}</span>
                </div>
              ) : null}
              {conversation.firstUnreadMessageId === message.id ? (
                <div className={styles.newDivider} role="separator" aria-label="New messages">
                  <span>New messages</span>
                </div>
              ) : null}
              {message.isMembershipActivity ? <div className={styles.membershipActivity} data-message-id={message.id} tabIndex={-1}>
                <span>{message.body}</span><time dateTime={new Date(message.timestamp).toISOString()} suppressHydrationWarning>{formatTime(message.timestamp)}</time>
              </div> : <MessageRow
                message={message}
                grouped={grouped}
                onRetry={onRetryMessage ? () => onRetryMessage(message.id) : undefined}
                onRetryDecryption={onRetryDecryption ? () => onRetryDecryption(message.id) : undefined}
                onReply={onReply ? () => onReply(message) : undefined}
                onEdit={onEditMessage ? (body) => onEditMessage(message.id, body) : undefined}
                onDelete={onDeleteMessage ? () => onDeleteMessage(message.id) : undefined}
                onToggleReaction={onToggleReaction ? (key) => onToggleReaction(message.id, key) : undefined}
                onLoadAttachment={onLoadAttachment ? (signal) => onLoadAttachment(message.id, signal) : undefined}
                onJumpToMessage={jumpToMessage}
                onOpenMemberModeration={!message.isOwn && message.senderId.startsWith("@") ? onOpenMemberModeration : undefined}
                onOpenTools={onMessageTools && message.eventId ? () => onMessageTools({ ...message, eventId: message.eventId! }) : undefined}
              />}
            </Fragment>
          ))}

          {hiddenNewerCount > 0 ? (
            <div className={styles.historyControl}>
              <button type="button" onClick={revealNewerLoaded}>
                <ChevronDown aria-hidden="true" />
                Show {Math.min(MESSAGE_WINDOW_STEP, hiddenNewerCount)} newer loaded messages
              </button>
            </div>
          ) : null}
        </div>
      </div>

      {(!nearLatest || hiddenNewerCount > 0) && messages.length > 0 ? (
        <button
          type="button"
          className={styles.jumpLatest}
          onClick={jumpToLatest}
          aria-label={newerMessageCount > 0 ? `Jump to latest · ${jumpLatestLabel}` : jumpLatestLabel}
        >
          <ArrowDown aria-hidden="true" />
          {jumpLatestLabel}
        </button>
      ) : null}

      {goToDateOpen ? (
        <GoToDateDialog
          restoreFocusRef={goToDateButtonRef}
          onClose={() => setGoToDateOpen(false)}
          onGoToDate={(targetStart, targetEnd, label) => beginSeek({
            mode: "date",
            label,
            targetStart,
            targetEnd,
          })}
          onGoToBeginning={() => beginSeek({ mode: "beginning", label: "the beginning" })}
        />
      ) : null}
    </div>
  );
}

function GoToDateDialog({
  restoreFocusRef,
  onClose,
  onGoToDate,
  onGoToBeginning,
}: {
  restoreFocusRef: React.RefObject<HTMLButtonElement | null>;
  onClose(): void;
  onGoToDate(targetStart: number, targetEnd: number, label: string): void;
  onGoToBeginning(): void;
}) {
  const dialogRef = useRef<HTMLElement>(null);
  const inputId = useId();
  const [dateValue, setDateValue] = useState(() => toDateInputValue(new Date()));
  const [error, setError] = useState<string>();
  useModalFocus(dialogRef, onClose, restoreFocusRef);

  function chooseYearsAgo(years: number) {
    const date = new Date();
    date.setFullYear(date.getFullYear() - years);
    setDateValue(toDateInputValue(date));
    setError(undefined);
  }

  function submitDate() {
    const range = parseLocalDateRange(dateValue);
    if (!range) {
      setError("Choose a valid date.");
      return;
    }
    const today = parseLocalDateRange(toDateInputValue(new Date()));
    if (today && range.start > today.start) {
      setError("Choose today or an earlier date.");
      return;
    }
    onGoToDate(range.start, range.end, formatDateSeparator(range.start));
  }

  return (
    <div className={styles.modalBackdrop} onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section
        ref={dialogRef}
        className={`${styles.dialog} ${styles.historyDialog}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${inputId}-title`}
        tabIndex={-1}
      >
        <header className={styles.dialogHeader}>
          <span className={styles.dialogIcon}><CalendarDays aria-hidden="true" /></span>
          <div>
            <h2 id={`${inputId}-title`}>Go to date</h2>
            <p>Jump through this conversation’s available history.</p>
          </div>
          <button type="button" aria-label="Close" onClick={onClose}><X aria-hidden="true" /></button>
        </header>
        <div className={styles.dialogBody}>
          <div className={styles.historyDateField}>
            <label htmlFor={inputId}>Date</label>
            <input
              id={inputId}
              data-modal-initial-focus
              type="date"
              max={toDateInputValue(new Date())}
              value={dateValue}
              onChange={(event) => {
                setDateValue(event.currentTarget.value);
                setError(undefined);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  submitDate();
                }
              }}
            />
          </div>
          <div className={styles.historyQuickChoices} role="group" aria-label="Quick choices">
            <button type="button" onClick={() => chooseYearsAgo(1)}>1 year ago</button>
            <button type="button" onClick={() => chooseYearsAgo(3)}>3 years ago</button>
            <button type="button" onClick={onGoToBeginning}>Beginning</button>
          </div>
          <p className={styles.historyDateHelp}>Delima loads older pages only as needed. You can cancel while it searches.</p>
          {error ? <p className={styles.dialogError} role="alert"><AlertCircle aria-hidden="true" />{error}</p> : null}
        </div>
        <footer className={styles.dialogFooter}>
          <button type="button" className={styles.secondaryButton} onClick={onClose}>Cancel</button>
          <button type="button" className={styles.primaryButton} onClick={submitDate} disabled={!dateValue}>Go</button>
        </footer>
      </section>
    </div>
  );
}

function findSeekDestination(
  messages: readonly MessageViewModel[],
  seek: HistorySeek,
  historyComplete: boolean,
): number | undefined {
  if (!messages.length) return undefined;
  if (seek.mode === "beginning") return historyComplete ? 0 : undefined;
  if (seek.targetStart === undefined || seek.targetEnd === undefined) return undefined;

  const earliest = messages[0].timestamp;
  const latest = messages[messages.length - 1].timestamp;
  if (latest < seek.targetStart) return messages.length - 1;
  if (earliest > seek.targetEnd) return historyComplete ? 0 : undefined;
  const firstOnOrAfterDate = messages.findIndex((message) => message.timestamp >= seek.targetStart!);
  return firstOnOrAfterDate >= 0 ? firstOnOrAfterDate : messages.length - 1;
}

function toDateInputValue(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function parseLocalDateRange(value: string): { start: number; end: number } | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const start = new Date(year, month, day);
  if (start.getFullYear() !== year || start.getMonth() !== month || start.getDate() !== day) return undefined;
  const end = new Date(year, month, day, 23, 59, 59, 999);
  return { start: start.getTime(), end: end.getTime() };
}

function MessageRow({
  message,
  grouped,
  onRetry,
  onRetryDecryption,
  onReply,
  onEdit,
  onDelete,
  onToggleReaction,
  onLoadAttachment,
  onJumpToMessage,
  onOpenMemberModeration,
  onOpenTools,
}: {
  message: MessageViewModel;
  grouped: boolean;
  onRetry?(): void | Promise<void>;
  onRetryDecryption?(): void | Promise<void>;
  onReply?(): void;
  onEdit?(body: string): Promise<void>;
  onDelete?(): Promise<void>;
  onToggleReaction?(key: string): Promise<void>;
  onLoadAttachment?(signal?: AbortSignal): Promise<Blob>;
  onJumpToMessage(messageId: string): void;
  onOpenMemberModeration?: OpenMemberModeration;
  onOpenTools?(): void;
}) {
  const status = message.status ?? "sent";
  const statusLabel = status === "sending" ? "Sending" : status === "failed" ? "Failed to send" : "Sent";
  const [editing, setEditing] = useState(false);
  const [editValue, setEditValue] = useState(message.body);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [reactionPickerOpen, setReactionPickerOpen] = useState(false);
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string>();

  async function saveEdit() {
    const body = editValue.trim();
    if (!onEdit || !body || actionBusy) return;
    setActionBusy(true);
    setActionError(undefined);
    try {
      await onEdit(body);
      setEditing(false);
    } catch {
      setActionError("The edit couldn’t be saved. Try again.");
    } finally {
      setActionBusy(false);
    }
  }

  async function deleteMessage() {
    if (!onDelete || actionBusy) return;
    setActionBusy(true);
    setActionError(undefined);
    try {
      await onDelete();
      setConfirmingDelete(false);
    } catch {
      setActionError("The message couldn’t be removed. Try again.");
    } finally {
      setActionBusy(false);
    }
  }

  async function toggleReaction(key: string) {
    if (!onToggleReaction || actionBusy) return;
    setActionBusy(true);
    setActionError(undefined);
    setReactionPickerOpen(false);
    try {
      await onToggleReaction(key);
    } catch {
      setActionError("The reaction couldn’t be updated.");
    } finally {
      setActionBusy(false);
    }
  }

  return (
    <article
      className={`${styles.message} ${message.isOwn ? styles.messageOwn : ""} ${grouped ? styles.messageGrouped : ""} ${message.isHighlight && !message.isOwn && !message.isRedacted ? styles.messageHighlight : ""}`}
      data-message-id={message.id}
      aria-label={`${message.senderName}, ${formatTime(message.timestamp)}: ${accessibleMessageText(message)}`}
      aria-keyshortcuts={onOpenMemberModeration ? "F10 Shift+F10" : "F10"}
      tabIndex={-1}
      onContextMenu={onOpenMemberModeration ? (event) => {
        if (event.target instanceof HTMLElement && event.target.closest("a, button, input, textarea, [contenteditable='true']")) return;
        onOpenMemberModeration(event, message.senderId, message.senderName);
      } : undefined}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (onOpenMemberModeration && (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))) {
          onOpenMemberModeration(event, message.senderId, message.senderName);
          return;
        }
        if (event.key === "Tab" && !event.shiftKey) {
          const composer = event.currentTarget
            .closest("main")
            ?.querySelector<HTMLTextAreaElement>("[data-delima-composer]");
          if (composer) {
            event.preventDefault();
            composer.focus();
          }
        }
        if (event.key === "F10") {
          const firstAction = event.currentTarget.querySelector<HTMLButtonElement>(
            `.${styles.messageActions} button:not(:disabled)`,
          );
          if (firstAction) {
            event.preventDefault();
            firstAction.focus();
          }
        }
      }}
    >
      {!message.isOwn ? (
        <div className={styles.messageAvatar}>
          {!grouped ? <Avatar name={message.senderName} src={message.senderAvatarUrl} /> : null}
        </div>
      ) : null}
      <div className={styles.messageMain}>
        {!grouped ? (
          <div className={styles.messageMeta}>
            {!message.isOwn ? <strong>{message.senderName}</strong> : null}
            <time dateTime={new Date(message.timestamp).toISOString()} suppressHydrationWarning>{formatTime(message.timestamp)}</time>
          </div>
        ) : null}
        {message.reply ? (
          <button
            type="button"
            className={styles.replyQuote}
            disabled={!message.reply.canJumpToEvent}
            onClick={() => onJumpToMessage(message.reply!.targetEventId)}
          >
            <Reply aria-hidden="true" />
            <span>{message.reply.senderName ? <strong>{message.reply.senderName}</strong> : null}<small>{message.reply.preview}</small></span>
          </button>
        ) : null}
        <div className={styles.messageBody}>
          {message.isRedacted ? (
            <span className={styles.redacted}>This message was removed.</span>
          ) : message.decryptionState === "loading" ? (
            <span className={styles.securePlaceholder}><LoaderCircle className={styles.spin} aria-hidden="true" />Loading secure message…</span>
          ) : message.decryptionState === "unavailable" ? (
            <span className={styles.secureError}>
              <AlertCircle aria-hidden="true" />
              <span>{message.decryptionExplanation ?? "Could not load this message securely."}</span>
              {onRetryDecryption ? <button type="button" onClick={() => settle(onRetryDecryption)}>Try again</button> : null}
            </span>
          ) : editing ? (
            <div className={styles.inlineEditor}>
              <label className={styles.srOnly} htmlFor={`edit-${message.id}`}>Edit message</label>
              <textarea id={`edit-${message.id}`} value={editValue} rows={2} autoFocus onChange={(event) => setEditValue(event.currentTarget.value)} onKeyDown={(event) => {
                if (event.key === "Escape") { event.preventDefault(); setEditing(false); }
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void saveEdit(); }
              }} />
              <span><button type="button" onClick={() => setEditing(false)} disabled={actionBusy}><X aria-hidden="true" />Cancel</button><button type="button" onClick={() => void saveEdit()} disabled={actionBusy || !editValue.trim()}><Check aria-hidden="true" />Save</button></span>
            </div>
          ) : (
            <>
              {message.body && message.body !== message.attachment?.name ? <MessageContent message={message} /> : null}
              {message.attachment && onLoadAttachment ? (
                <AttachmentView
                  key={message.attachment.encryptedFile?.url ?? message.attachment.mxcUrl ?? message.id}
                  attachment={message.attachment}
                  onLoad={onLoadAttachment}
                />
              ) : null}
            </>
          )}
          {message.isEdited && !message.isRedacted ? <span className={styles.edited}>(edited)</span> : null}
        </div>
        {!message.isRedacted && message.decryptionState !== "unavailable" && !editing ? (
          <div className={styles.messageActions} aria-label={`Actions for message from ${message.senderName}`}>
            {message.canReply && onReply ? <button type="button" onClick={onReply} title="Reply" aria-label="Reply"><Reply aria-hidden="true" /></button> : null}
            {message.canReact && onToggleReaction ? <button type="button" aria-expanded={reactionPickerOpen} onClick={() => setReactionPickerOpen((open) => !open)} title="Add reaction" aria-label="Add reaction"><SmilePlus aria-hidden="true" /></button> : null}
            {message.canEdit && onEdit ? <button type="button" onClick={() => { setEditValue(message.body); setEditing(true); setConfirmingDelete(false); }} title="Edit" aria-label="Edit message"><Pencil aria-hidden="true" /></button> : null}
            {message.canDelete && onDelete ? <button type="button" onClick={() => { setConfirmingDelete(true); setReactionPickerOpen(false); }} title="Delete" aria-label="Delete message"><Trash2 aria-hidden="true" /></button> : null}
            {onOpenTools ? <button type="button" onClick={onOpenTools} title="Message tools" aria-label="Message tools"><Ellipsis aria-hidden="true" /></button> : null}
            {reactionPickerOpen ? (
              <div className={styles.reactionPicker} role="menu" aria-label="Choose a reaction">
                {["👍", "❤️", "😂", "🎉", "👀"].map((emoji) => <button type="button" role="menuitem" key={emoji} onClick={() => void toggleReaction(emoji)} aria-label={`React with ${emoji}`}>{emoji}</button>)}
                <button type="button" role="menuitem" aria-label="More reactions" onClick={() => setEmojiPickerOpen(true)}>…</button>
              </div>
            ) : null}
          </div>
        ) : null}
        {emojiPickerOpen && message.canReact ? <EmojiPicker title="React with emoji"
          onClose={() => setEmojiPickerOpen(false)}
          onSelect={(emoji) => { setEmojiPickerOpen(false); void toggleReaction(emoji); }} /> : null}
        {message.reactions?.length ? (
          <div className={styles.reactionList} aria-label="Reactions">
            {message.reactions.map((reaction) => (
              <button
                type="button"
                key={reaction.key}
                className={reaction.hasCurrentUser ? styles.reactionOwn : ""}
                disabled={!message.canReact || !onToggleReaction || reaction.isPending}
                aria-pressed={reaction.hasCurrentUser}
                aria-label={`${reaction.key}, ${reaction.count} reaction${reaction.count === 1 ? "" : "s"}${reaction.hasCurrentUser ? ", reacted by you" : ""}`}
                onClick={() => void toggleReaction(reaction.key)}
              >
                <span>{reaction.key}</span><strong>{reaction.count}</strong>{reaction.isPending ? <LoaderCircle className={styles.spin} aria-hidden="true" /> : null}
              </button>
            ))}
          </div>
        ) : null}
        {message.isOwn && message.readBy?.length ? (
          <ReadReceipt readBy={message.readBy} />
        ) : null}
        {confirmingDelete ? (
          <div className={styles.deleteConfirm} role="alertdialog" aria-label="Remove this message?">
            <span>Remove this message for everyone?</span>
            <button type="button" onClick={() => setConfirmingDelete(false)} disabled={actionBusy}>Cancel</button>
            <button type="button" className={styles.dangerButton} onClick={() => void deleteMessage()} disabled={actionBusy}>{actionBusy ? "Removing…" : "Remove"}</button>
          </div>
        ) : null}
        {actionError ? <p className={styles.messageActionError} role="alert"><AlertCircle aria-hidden="true" />{actionError}</p> : null}
        {status !== "sent" ? (
          <div className={`${styles.messageStatus} ${status === "failed" ? styles.messageFailed : ""}`} role={status === "failed" ? "alert" : "status"}>
            {status === "sending" ? <LoaderCircle className={styles.spin} aria-hidden="true" /> : <AlertCircle aria-hidden="true" />}
            <span>{statusLabel}</span>
            {status === "failed" && onRetry ? <button type="button" onClick={() => settle(onRetry)}>Retry</button> : null}
          </div>
        ) : null}
      </div>
    </article>
  );
}

function ReadReceipt({
  readBy,
}: {
  readBy: NonNullable<MessageViewModel["readBy"]>;
}) {
  const visible = readBy.slice(0, 3);
  const remaining = readBy.length - visible.length;
  const details = readBy.map((recipient) => (
    recipient.readAt === undefined
      ? recipient.name
      : `${recipient.name} · ${formatTime(recipient.readAt)}`
  ));
  const receiptLabel = `Seen by ${details.join(", ")}`;
  return (
    <div className={styles.readReceipt} title={receiptLabel} aria-label={receiptLabel}>
      <span className={styles.readReceiptAvatars} aria-hidden="true">
        {visible.map((recipient) => (
          <Avatar
            key={recipient.userId}
            name={recipient.name}
            src={recipient.avatarUrl}
            size="small"
          />
        ))}
        {remaining > 0 ? <span className={styles.readReceiptMore}>+{remaining}</span> : null}
      </span>
      <span>Seen{readBy.length > 1 ? ` by ${readBy.length}` : ""}</span>
    </div>
  );
}

function AttachmentView({
  attachment,
  onLoad,
}: {
  attachment: NonNullable<MessageViewModel["attachment"]>;
  onLoad(signal?: AbortSignal): Promise<Blob>;
}) {
  const [objectUrl, setObjectUrl] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [copyStatus, setCopyStatus] = useState<string>();
  const [expanded, setExpanded] = useState(false);
  const previewRef = useRef<HTMLDivElement>(null);
  const onLoadRef = useRef(onLoad);
  const loadedImage = useRef<Blob | undefined>(undefined);
  const urlRef = useRef<string | undefined>(undefined);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const inline = attachment.kind === inlineAttachmentKind(attachment.mimeType) ? attachment.kind : "file";
  const canPreview = inline !== "file";
  // Audio and video are downloaded in full before playback, including encrypted media.
  const autoPreview = inline === "image" || (inline === "audio" && (attachment.size === undefined || attachment.size <= 10 * 1024 * 1024)) ||
    (inline === "video" && attachment.size !== undefined && attachment.size <= 10 * 1024 * 1024);

  useLayoutEffect(() => { onLoadRef.current = onLoad; }, [onLoad]);

  const load = useCallback(async () => {
    if (urlRef.current || abortRef.current) return urlRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(undefined);
    try {
      const blob = await onLoadRef.current(controller.signal);
      if (controller.signal.aborted) return undefined;
      const url = URL.createObjectURL(blob);
      urlRef.current = url;
      loadedImage.current = blob;
      setObjectUrl(url);
      return url;
    } catch {
      if (!controller.signal.aborted) setError("This attachment couldn’t be loaded securely.");
      return undefined;
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = undefined;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => () => {
    abortRef.current?.abort();
    abortRef.current = undefined;
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    urlRef.current = undefined;
    loadedImage.current = undefined;
  }, []);

  useEffect(() => {
    const preview = previewRef.current;
    if (!autoPreview || !preview) return;
    let cancelQueued: (() => void) | undefined;
    let observing = true;
    const stop = whenImageVisible(preview, () => {
      cancelQueued = queueImagePreview(async () => {
        if (observing) await load();
      });
    });
    return () => {
      observing = false;
      stop();
      cancelQueued?.();
    };
  }, [autoPreview, load]);

  function imageFailed() {
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    urlRef.current = undefined;
    loadedImage.current = undefined;
    setObjectUrl(undefined);
    setExpanded(false);
    setError("This image couldn’t be displayed.");
  }

  async function download() {
    const url = objectUrl ?? await load();
    if (!url) return;
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = attachment.name;
    anchor.rel = "noopener";
    anchor.click();
  }

  async function copyImage() {
    const original = loadedImage.current;
    if (!original) return;
    setCopyStatus(undefined);
    try {
      const png = (async () => {
        if (original.type === "image/png") return original;
        const bitmap = await createImageBitmap(original);
        try {
          if (bitmap.width * bitmap.height > 40_000_000) throw new Error("Image is too large to copy.");
          const canvas = document.createElement("canvas");
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          const context = canvas.getContext("2d");
          if (!context) throw new Error("Canvas is unavailable.");
          context.drawImage(bitmap, 0, 0);
          return await new Promise<Blob>((resolve, reject) =>
            canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("Could not encode image.")), "image/png"),
          );
        } finally {
          bitmap.close();
        }
      })();
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      setCopyStatus("Image copied.");
    } catch {
      setCopyStatus("The browser couldn’t copy this image.");
    }
  }

  return (
    <div ref={previewRef} className={`${styles.attachmentCard} ${inline === "image" ? styles.imageAttachment : ""}`}>
      {inline === "image" ? (
        <div className={styles.imageSlot} style={{
          aspectRatio: attachment.width && attachment.height
            ? Math.min(4, Math.max(0.5, attachment.width / attachment.height))
            : 2.5,
        }}>
          {objectUrl ? (
            <button type="button" className={styles.enlargeImage} aria-label={`Enlarge ${attachment.name}`} onClick={() => setExpanded(true)}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={objectUrl} alt={attachment.name} decoding="async" onError={imageFailed} draggable={false} />
            </button>
          ) : loading ? (
            <span className={styles.imageLoading} role="status"><LoaderCircle className={styles.spin} aria-hidden="true" />Loading image…</span>
          ) : <ImageIcon aria-hidden="true" />}
        </div>
      ) : inline === "audio" && objectUrl ? (
        <audio controls preload="metadata" src={objectUrl} aria-label={attachment.name} />
      ) : inline === "video" && objectUrl ? (
        <video controls playsInline preload="metadata" src={objectUrl} aria-label={attachment.name} />
      ) : canPreview && loading ? (
        <div className={styles.attachmentLoading}><LoaderCircle className={styles.spin} aria-hidden="true" /><span>Loading secure {inline}…</span></div>
      ) : canPreview ? (
        <div className={styles.attachmentPreviewPrompt}>
          <ImageIcon aria-hidden="true" />
          <span>{inline === "audio" ? "Audio" : "Video"} preview is available on request.</span>
          <button type="button" onClick={() => void load()}>Load preview</button>
        </div>
      ) : null}
      <div className={styles.attachmentMeta}>
        <span className={styles.attachmentIcon}>{inline === "image" ? <ImageIcon aria-hidden="true" /> : <File aria-hidden="true" />}</span>
        <span><strong>{attachment.name}</strong><small>{attachment.size ? formatFileSize(attachment.size) : "Attachment"} · {attachment.mimeType}{attachment.encryptedFile ? " · Encrypted" : ""}</small></span>
        {attachment.encryptedFile ? <LockKeyhole aria-label="Encrypted attachment" /> : null}
        <button type="button" onClick={() => void download()} disabled={loading} aria-label={`Download ${attachment.name}`} title="Download">
          {loading && !canPreview ? <LoaderCircle className={styles.spin} aria-hidden="true" /> : <Download aria-hidden="true" />}
        </button>
      </div>
      {error ? <p role="alert"><AlertCircle aria-hidden="true" />{error}<button type="button" onClick={() => void load()}>Try again</button></p> : null}
      {inline === "image" && objectUrl && typeof ClipboardItem !== "undefined" && navigator.clipboard ? (
        <button type="button" className={styles.secondaryButton} onClick={() => void copyImage()}>Copy image</button>
      ) : null}
      {copyStatus ? <small role="status">{copyStatus}</small> : null}
      {expanded && objectUrl ? <ExpandedImage name={attachment.name} url={objectUrl} close={() => setExpanded(false)} /> : null}
    </div>
  );
}

function ExpandedImage({ name, url, close }: { name: string; url: string; close(): void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef, close);
  return createPortal(
    <div className={`${styles.modalBackdrop} ${styles.imageBackdrop}`} onMouseDown={(event) => {
      if (event.target === event.currentTarget) close();
    }}>
      <div ref={dialogRef} className={styles.imageViewer} role="dialog" aria-modal="true" aria-label={name}>
        <div className={styles.imageViewerHeader}>
          <strong>{name}</strong>
          <a href={url} download={name} className={styles.secondaryButton}>Download</a>
          <button type="button" className={styles.secondaryButton} data-modal-initial-focus onClick={close}>Close</button>
        </div>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={url} alt={name} draggable={false} />
      </div>
    </div>,
    document.querySelector(`.${styles.delimaRoot}`) ?? document.body,
  );
}

function accessibleMessageText(message: MessageViewModel): string {
  if (message.isRedacted) return "This message was removed.";
  if (message.decryptionState === "loading") return "Loading secure message.";
  if (message.decryptionState === "unavailable") {
    return message.decryptionExplanation ?? "Could not load this message securely.";
  }
  const editStatus = message.isEdited ? ", edited" : "";
  const deliveryStatus = message.status === "failed" ? ", failed to send" : message.status === "sending" ? ", sending" : "";
  return `${message.body}${editStatus}${deliveryStatus}`;
}

function MessageContent({ message }: { message: MessageViewModel }) {
  const lines = message.body.trimEnd().split("\n");
  const link = lines.at(-1)?.trim();
  const gif = link && giphyId(link);
  if (gif && link) return <>
    {lines.length > 1 ? <ChatText value={lines.slice(0, -1).join("\n")} /> : null}
    <GiphyMessage key={gif} id={gif} link={link} />
  </>;
  if (!message.segments?.length) return <ChatText value={message.body} />;
  return (
    <>
      {message.segments.map((segment, index) => (
        <MessageSegmentView segment={segment} key={`${index}-${segment.text.slice(0, 12)}`} />
      ))}
    </>
  );
}

function MessageSegmentView({ segment }: { segment: MessageSegment }) {
  switch (segment.type) {
    case "strong":
      return <strong><ChatText value={segment.text} /></strong>;
    case "emphasis":
      return <em><ChatText value={segment.text} /></em>;
    case "code":
      return <code>{segment.text}</code>;
    case "strike":
      return <s><ChatText value={segment.text} /></s>;
    case "quote":
      return <span className={styles.messageQuote}><ChatText value={segment.text} /></span>;
    case "link":
      return <ChatLink href={segment.href}>{segment.text}</ChatLink>;
    default:
      return <ChatText value={segment.text} />;
  }
}

function TimelineSkeleton() {
  return (
    <div className={styles.timelineSkeleton} aria-label="Loading messages">
      {[0, 1, 2, 3].map((row) => (
        <div key={row} aria-hidden="true">
          <span />
          <p><span /><span /></p>
        </div>
      ))}
    </div>
  );
}

function firstVisibleMessage(viewport: HTMLElement) {
  const rows = viewport.getElementsByTagName("article");
  const top = viewport.getBoundingClientRect().top;
  // The rendered window is ordered. Avoid measuring every row on each scroll.
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (rows[mid].getBoundingClientRect().bottom <= top) low = mid + 1;
    else high = mid;
  }
  const row = rows[low] ?? rows[0];
  const messageId = row?.dataset.messageId;
  return messageId ? { messageId, offsetTop: row.getBoundingClientRect().top - top } : undefined;
}

function readPosition(viewport: HTMLElement, hiddenNewerCount: number) {
  const { scrollTop, scrollHeight, clientHeight } = viewport;
  const metrics = { scrollTop, scrollHeight, clientHeight };
  const nearLatest = hiddenNewerCount === 0 && isNearTimelineBottom(metrics, LATEST_THRESHOLD);
  const pinned = nearLatest && isNearTimelineBottom(metrics, BOTTOM_TOLERANCE);
  return { ...metrics, nearLatest, readingAnchor: pinned ? undefined : firstVisibleMessage(viewport) };
}

function restoreAfterResize(viewport: HTMLElement, previous: TimelineScrollSnapshot) {
  if (viewport.scrollHeight === previous.scrollHeight && viewport.clientHeight === previous.clientHeight) return false;
  // A scroll event can be queued behind a layout change. Respect any movement
  // the user has already made, even if the saved snapshot hasn't caught up.
  if (Math.abs(viewport.scrollTop - previous.scrollTop) > BOTTOM_TOLERANCE) return true;
  if (previous.nearLatest && isNearTimelineBottom(previous, BOTTOM_TOLERANCE)) {
    viewport.scrollTop = viewport.scrollHeight;
  } else if (previous.readingAnchor) {
    const { messageId, offsetTop } = previous.readingAnchor;
    const row = viewport.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`);
    if (row) {
      const delta = row.getBoundingClientRect().top - viewport.getBoundingClientRect().top - offsetTop;
      if (Math.abs(delta) >= 0.5) viewport.scrollTop += delta;
    }
  }
  return true;
}

function settle(action: () => void | Promise<void>) {
  void Promise.resolve(action()).catch(() => {
    // The authoritative view model keeps the failed state visible for retry.
  });
}
