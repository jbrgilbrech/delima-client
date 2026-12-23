import type { TimelineMessage } from "../domain/models";
import {
  projectMessageRelations,
  stripMatrixFormattedReplyFallback,
  type MessageRelation,
} from "../domain/relations";
import type { MatrixSdkEvent } from "./sdk-types";

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function deliveryState(
  status: string | null | undefined,
): TimelineMessage["deliveryState"] {
  if (status === "not_sent" || status === "cancelled") return "failed";
  if (status === "sending" || status === "encrypting" || status === "queued") {
    return "sending";
  }
  return "sent";
}

function relationBase(event: MatrixSdkEvent, roomId: string, targetEventId: string) {
  const eventId = event.getId();
  const transactionId =
    event.getTxnId?.() ?? stringValue(event.getUnsigned?.().transaction_id);
  const timestamp = Number.isFinite(event.getTs()) ? event.getTs() : Date.now();
  return {
    id:
      eventId ??
      (transactionId
        ? `local:${transactionId}`
        : `relation:${roomId}:${event.getSender() ?? "unknown"}:${timestamp}`),
    ...(eventId ? { eventId } : {}),
    ...(transactionId ? { transactionId } : {}),
    roomId,
    targetEventId,
    senderId: event.getSender() ?? "unknown",
    timestamp,
    deliveryState: deliveryState(event.status),
    sendAttempt: 1,
  } as const;
}

export function normalizeMatrixRelation(
  event: MatrixSdkEvent,
  roomId: string,
): MessageRelation | null {
  const content = event.getOriginalContent?.() ?? event.getContent();
  const relatesTo = objectValue(content["m.relates_to"]);
  const eventType = event.getType();

  if (eventType === "m.room.redaction") {
    const targetEventId =
      event.getAssociatedId?.() ?? stringValue(content.redacts);
    if (!targetEventId) return null;
    const reason = stringValue(content.reason)?.trim();
    return {
      ...relationBase(event, roomId, targetEventId),
      kind: "redaction",
      ...(reason ? { reason } : {}),
    };
  }

  if (eventType === "m.reaction") {
    const targetEventId = stringValue(relatesTo?.event_id);
    const key = stringValue(relatesTo?.key)?.trim();
    if (!targetEventId || !key || relatesTo?.rel_type !== "m.annotation") {
      return null;
    }
    return {
      ...relationBase(event, roomId, targetEventId),
      kind: "reaction",
      key,
    };
  }

  if (eventType !== "m.room.message") return null;
  if (relatesTo?.rel_type === "m.replace") {
    const targetEventId = stringValue(relatesTo.event_id);
    const replacement = objectValue(content["m.new_content"]);
    const body = stringValue(replacement?.body);
    if (!targetEventId || body === undefined || !body.trim()) return null;
    const formattedBody = stripMatrixFormattedReplyFallback(
      stringValue(replacement?.formatted_body),
    );
    return {
      ...relationBase(event, roomId, targetEventId),
      kind: "edit",
      body,
      ...(formattedBody ? { formattedBody } : {}),
    };
  }

  const inReplyTo = objectValue(relatesTo?.["m.in_reply_to"]);
  const targetEventId = stringValue(inReplyTo?.event_id);
  if (!targetEventId) return null;
  return {
    ...relationBase(event, roomId, targetEventId),
    kind: "reply",
  };
}

export function isInvisibleRelationEvent(event: MatrixSdkEvent): boolean {
  if (event.getType() === "m.reaction" || event.getType() === "m.room.redaction") {
    return true;
  }
  if (event.getType() !== "m.room.message") return false;
  const content = event.getOriginalContent?.() ?? event.getContent();
  const relatesTo = objectValue(content["m.relates_to"]);
  return relatesTo?.rel_type === "m.replace";
}

export function projectMatrixRelations(
  messages: readonly TimelineMessage[],
  events: readonly MatrixSdkEvent[],
  roomId: string,
  currentUserId: string,
): TimelineMessage[] {
  const relations = events
    .map((event) => normalizeMatrixRelation(event, roomId))
    .filter((relation): relation is MessageRelation => relation !== null);
  return projectNormalizedMatrixRelations(messages, relations, currentUserId);
}

/** Projects already-normalized relations, allowing timeline refreshes to reuse
 * immutable Matrix event work across history pages and bridge callbacks. */
export function projectNormalizedMatrixRelations(
  messages: readonly TimelineMessage[],
  relations: readonly MessageRelation[],
  currentUserId: string,
): TimelineMessage[] {
  const membershipEvents = new Map(messages.filter((message) => message.kind === "membership").map((message) => [message.id, message]));
  return projectMessageRelations(messages, relations, { currentUserId }).filter(
    (view) => !(membershipEvents.has(view.message.id) && view.message.kind === "redacted"),
  ).map(
    (view) => membershipEvents.get(view.message.id) ?? ({
      ...view.message,
      ...(view.reply
        ? {
            reply: {
              targetEventId: view.reply.targetEventId,
              state: view.reply.state,
              ...(view.reply.senderName
                ? { senderName: view.reply.senderName }
                : {}),
              ...(view.reply.senderId
                ? { senderId: view.reply.senderId }
                : {}),
              preview: view.reply.preview,
              canJumpToEvent: view.reply.canJumpToEvent,
            },
          }
        : { reply: undefined }),
      reactions: view.reactions.map((reaction) => {
        const own = reaction.contributors.find(
          ({ senderId }) => senderId === currentUserId,
        );
        return {
          key: reaction.key,
          count: reaction.count,
          senderIds: reaction.senderIds,
          hasCurrentUser: reaction.hasCurrentUser,
          isPending: reaction.isPending,
          ...(own?.eventId ? { currentUserEventId: own.eventId } : {}),
        };
      }),
    }),
  );
}
