import type { TimelineMessage } from "./models";

export type NotificationPermissionState =
  | "unsupported"
  | "default"
  | "denied"
  | "granted";

export type NotificationSuppressionReason =
  | "permission-unavailable"
  | "permission-not-granted"
  | "missing-event-id"
  | "duplicate"
  | "own-message"
  | "muted-conversation"
  | "conversation-visible"
  | "not-notifiable"
  | "invisible-event";

export type NotificationDecision =
  | { readonly notify: true; readonly dedupeKey: string }
  | { readonly notify: false; readonly reason: NotificationSuppressionReason };

export interface DecideNotificationInput {
  readonly message: TimelineMessage;
  readonly currentUserId: string;
  readonly permission: NotificationPermissionState;
  readonly isMuted: boolean;
  readonly isConversationActive: boolean;
  readonly isDocumentVisible: boolean;
  readonly isWindowFocused: boolean;
  /** Result of the Matrix push-rule evaluation. */
  readonly isNotifiable: boolean;
  readonly alreadyNotified: ReadonlySet<string>;
}

export function notificationDedupeKey(
  roomId: string,
  eventId: string,
): string {
  return `${roomId}\u0000${eventId}`;
}

export function decideNotification(
  input: DecideNotificationInput,
): NotificationDecision {
  const { message } = input;
  if (input.permission === "unsupported") {
    return { notify: false, reason: "permission-unavailable" };
  }
  if (input.permission !== "granted") {
    return { notify: false, reason: "permission-not-granted" };
  }
  if (!message.eventId) {
    return { notify: false, reason: "missing-event-id" };
  }

  const key = notificationDedupeKey(message.roomId, message.eventId);
  if (input.alreadyNotified.has(key)) {
    return { notify: false, reason: "duplicate" };
  }
  if (message.senderId === input.currentUserId) {
    return { notify: false, reason: "own-message" };
  }
  if (input.isMuted) {
    return { notify: false, reason: "muted-conversation" };
  }
  if (
    input.isConversationActive &&
    input.isDocumentVisible &&
    input.isWindowFocused
  ) {
    return { notify: false, reason: "conversation-visible" };
  }
  if (!input.isNotifiable) {
    return { notify: false, reason: "not-notifiable" };
  }
  if (
    message.deliveryState !== "sent" ||
    message.kind === "redacted" ||
    message.kind === "membership" ||
    message.kind === "unsupported"
  ) {
    return { notify: false, reason: "invisible-event" };
  }
  return { notify: true, dedupeKey: key };
}

/**
 * A bounded in-memory dedupe ledger. It has no timer and only retains event
 * identifiers, never notification text or message bodies.
 */
export class NotificationLedger {
  readonly #keys = new Set<string>();
  readonly #capacity: number;

  constructor(capacity = 1_000) {
    this.#capacity = Math.max(1, Math.floor(capacity));
  }

  get keys(): ReadonlySet<string> {
    return this.#keys;
  }

  has(roomId: string, eventId: string): boolean {
    return this.#keys.has(notificationDedupeKey(roomId, eventId));
  }

  remember(roomId: string, eventId: string): void {
    const key = notificationDedupeKey(roomId, eventId);
    // Refreshing insertion order keeps recently observed events longest.
    this.#keys.delete(key);
    this.#keys.add(key);
    while (this.#keys.size > this.#capacity) {
      const oldest = this.#keys.values().next().value as string | undefined;
      if (oldest === undefined) break;
      this.#keys.delete(oldest);
    }
  }

  clear(): void {
    this.#keys.clear();
  }
}

export interface NotificationDecisionDiagnostic {
  readonly eventId?: string;
  readonly roomId: string;
  readonly outcome: "notify" | "suppress";
  readonly reason: "eligible" | NotificationSuppressionReason;
}

/** Safe to log in development: it intentionally excludes sender and content. */
export function toNotificationDiagnostic(
  input: DecideNotificationInput,
  decision: NotificationDecision,
): NotificationDecisionDiagnostic {
  return {
    eventId: input.message.eventId,
    roomId: input.message.roomId,
    outcome: decision.notify ? "notify" : "suppress",
    reason: decision.notify ? "eligible" : decision.reason,
  };
}
