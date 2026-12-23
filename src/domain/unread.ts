import type { TimelineMessage, UnreadState } from "./models";

export interface CalculateUnreadInput {
  readonly messages: readonly TimelineMessage[];
  readonly currentUserId: string;
  readonly serverUnreadCount?: number;
  readonly serverMentionCount?: number;
  readonly serverReceiptEventId?: string;
  readonly optimisticReceiptEventId?: string;
  /** True only when every event after the server receipt is loaded. */
  readonly timelineCompleteSinceReceipt?: boolean;
}

function safeCount(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

export function isUnreadEligibleMessage(
  message: TimelineMessage,
  currentUserId: string,
): boolean {
  return (
    message.senderId !== currentUserId &&
    message.deliveryState === "sent" &&
    message.eventId !== undefined &&
    message.kind !== "redacted" &&
    message.kind !== "membership" &&
    message.kind !== "unsupported"
  );
}

function findEventIndex(
  messages: readonly TimelineMessage[],
  eventId: string | undefined,
): number {
  if (!eventId) return -1;
  return messages.findIndex((message) => message.eventId === eventId);
}

function calculateFromLoadedTimeline(
  input: CalculateUnreadInput,
  receiptEventId: string | undefined,
): Pick<UnreadState, "unreadCount" | "mentionCount"> {
  const receiptIndex = findEventIndex(input.messages, receiptEventId);
  const unread = input.messages
    .slice(receiptIndex + 1)
    .filter((message) => isUnreadEligibleMessage(message, input.currentUserId));
  return {
    unreadCount: unread.length,
    mentionCount: unread.filter((message) => message.isHighlight).length,
  };
}

/**
 * Uses loaded events only when their range is known to be complete. Otherwise
 * Matrix's server counts remain authoritative so partial timelines cannot invent
 * unread messages.
 */
export function calculateUnreadState(input: CalculateUnreadInput): UnreadState {
  const reasons: string[] = [];
  const serverReceiptIndex = findEventIndex(
    input.messages,
    input.serverReceiptEventId,
  );
  const optimisticReceiptIndex = findEventIndex(
    input.messages,
    input.optimisticReceiptEventId,
  );

  let receiptEventId = input.serverReceiptEventId;
  let source: UnreadState["source"] = "none";
  let counts = { unreadCount: 0, mentionCount: 0 };

  if (
    input.optimisticReceiptEventId &&
    optimisticReceiptIndex >= 0 &&
    (serverReceiptIndex < 0 || optimisticReceiptIndex >= serverReceiptIndex)
  ) {
    receiptEventId = input.optimisticReceiptEventId;
    counts = calculateFromLoadedTimeline(input, receiptEventId);
    source = "optimistic-receipt";
    reasons.push("local receipt covers visible content");
  } else if (
    input.timelineCompleteSinceReceipt &&
    (!input.serverReceiptEventId || serverReceiptIndex >= 0)
  ) {
    counts = calculateFromLoadedTimeline(input, receiptEventId);
    source = "loaded-timeline";
    reasons.push("loaded timeline is complete after receipt");
  } else if (
    input.serverUnreadCount !== undefined ||
    input.serverMentionCount !== undefined
  ) {
    counts = {
      unreadCount: safeCount(input.serverUnreadCount),
      mentionCount: safeCount(input.serverMentionCount),
    };
    source = "server";
    reasons.push("using authoritative server counters");
    if (input.serverReceiptEventId && serverReceiptIndex < 0) {
      reasons.push("receipt event is outside the loaded timeline");
    }
  } else {
    reasons.push("no complete local range or server counters");
  }

  // A highlight is also an unread notification even if a homeserver provided
  // temporarily inconsistent counters.
  const mentionCount = counts.mentionCount;
  const unreadCount = Math.max(counts.unreadCount, mentionCount);
  return {
    unreadCount,
    mentionCount,
    isUnread: unreadCount > 0,
    source,
    receiptEventId,
    diagnosticReasons: reasons,
  };
}

export interface ReceiptCandidateVisibility {
  readonly eventId: string;
  readonly visibleRatio: number;
  readonly visibleForMs: number;
}

export interface SelectReceiptCandidateInput {
  readonly messages: readonly TimelineMessage[];
  readonly visibility: readonly ReceiptCandidateVisibility[];
  readonly minimumVisibleRatio?: number;
  readonly minimumVisibleMs?: number;
}

export function selectLatestReceiptCandidate(
  input: SelectReceiptCandidateInput,
): string | undefined {
  const minimumRatio = input.minimumVisibleRatio ?? 0.5;
  const minimumMs = input.minimumVisibleMs ?? 400;
  const qualifying = new Set(
    input.visibility
      .filter(
        ({ visibleRatio, visibleForMs }) =>
          visibleRatio >= minimumRatio && visibleForMs >= minimumMs,
      )
      .map(({ eventId }) => eventId),
  );

  for (let index = input.messages.length - 1; index >= 0; index -= 1) {
    const message = input.messages[index];
    if (
      message?.eventId &&
      message.deliveryState === "sent" &&
      message.kind !== "redacted" &&
      message.kind !== "unsupported" &&
      qualifying.has(message.eventId)
    ) {
      return message.eventId;
    }
  }
  return undefined;
}

export type ReceiptDecision =
  | { readonly action: "send"; readonly eventId: string }
  | { readonly action: "defer"; readonly eventId: string; readonly retryAt: number }
  | {
      readonly action: "ignore";
      readonly reason:
        | "conversation-inactive"
        | "document-hidden"
        | "window-unfocused"
        | "no-visible-event"
        | "already-read"
        | "would-regress"
        | "unknown-order";
    };

export interface DecideReceiptInput {
  readonly messages: readonly TimelineMessage[];
  readonly candidateEventId?: string;
  readonly lastReceiptEventId?: string;
  readonly isConversationActive: boolean;
  readonly isDocumentVisible: boolean;
  readonly isWindowFocused: boolean;
  readonly now: number;
  readonly lastSentAt?: number;
  readonly debounceMs?: number;
}

export function decideReadReceipt(input: DecideReceiptInput): ReceiptDecision {
  if (!input.isConversationActive) {
    return { action: "ignore", reason: "conversation-inactive" };
  }
  if (!input.isDocumentVisible) {
    return { action: "ignore", reason: "document-hidden" };
  }
  if (!input.isWindowFocused) {
    return { action: "ignore", reason: "window-unfocused" };
  }
  if (!input.candidateEventId) {
    return { action: "ignore", reason: "no-visible-event" };
  }
  if (input.candidateEventId === input.lastReceiptEventId) {
    return { action: "ignore", reason: "already-read" };
  }

  const candidateIndex = findEventIndex(input.messages, input.candidateEventId);
  if (candidateIndex < 0) {
    return { action: "ignore", reason: "unknown-order" };
  }
  if (input.lastReceiptEventId) {
    const previousIndex = findEventIndex(input.messages, input.lastReceiptEventId);
    if (previousIndex < 0) {
      return { action: "ignore", reason: "unknown-order" };
    }
    if (candidateIndex < previousIndex) {
      return { action: "ignore", reason: "would-regress" };
    }
  }

  const debounceMs = Math.max(0, input.debounceMs ?? 750);
  if (
    input.lastSentAt !== undefined &&
    input.now - input.lastSentAt < debounceMs
  ) {
    return {
      action: "defer",
      eventId: input.candidateEventId,
      retryAt: input.lastSentAt + debounceMs,
    };
  }
  return { action: "send", eventId: input.candidateEventId };
}
