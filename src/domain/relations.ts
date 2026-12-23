import type {
  ConversationId,
  EventId,
  MessageDeliveryState,
  TimelineMessage,
  TransactionId,
  UserId,
} from "./models";

const MATRIX_FORMATTED_REPLY_FALLBACK =
  /^\s*<mx-reply\s*>[\s\S]*?<\/mx-reply\s*>/i;

/**
 * Remove Matrix's rich-reply compatibility quote while preserving the
 * sender-authored formatted body. An absent or incomplete wrapper is left
 * intact so malformed input cannot make us discard the actual message.
 */
export function stripMatrixFormattedReplyFallback(
  value: string | undefined,
): string | undefined {
  if (value === undefined) return undefined;
  const fallback = value.match(MATRIX_FORMATTED_REPLY_FALLBACK);
  if (!fallback) return value;
  return value.slice(fallback[0].length).replace(/^(?:\r?\n)+/, "");
}

/**
 * Delima-owned relation records. Matrix event/content parsing stays in the
 * adapter; application, storage, and UI code consume this serializable shape.
 */
interface MessageRelationBase {
  /** Stable application identity, retained across local/server reconciliation. */
  readonly id: string;
  readonly eventId?: EventId;
  readonly transactionId?: TransactionId;
  readonly roomId: ConversationId;
  readonly targetEventId: EventId;
  readonly senderId: UserId;
  readonly timestamp: number;
  readonly deliveryState: MessageDeliveryState;
  readonly sendAttempt: number;
}

/** Metadata carried by a visible message that replies to another event. */
export interface ReplyRelation extends MessageRelationBase {
  readonly kind: "reply";
}

/** A replacement event. The adapter must provide its m.new_content values. */
export interface EditRelation extends MessageRelationBase {
  readonly kind: "edit";
  readonly body: string;
  /** Sanitized only when authored locally; incoming values remain untrusted. */
  readonly formattedBody?: string;
}

/** A redaction can target either a visible message or another relation event. */
export interface RedactionRelation extends MessageRelationBase {
  readonly kind: "redaction";
  readonly reason?: string;
}

/** An annotation event, normally an emoji reaction. */
export interface ReactionRelation extends MessageRelationBase {
  readonly kind: "reaction";
  readonly key: string;
}

export type MessageRelation =
  | ReplyRelation
  | EditRelation
  | RedactionRelation
  | ReactionRelation;

type OptimisticFields = {
  readonly eventId?: never;
  readonly transactionId: TransactionId;
  readonly deliveryState: "sending" | "failed";
};

export type OptimisticReplyRelation = ReplyRelation & OptimisticFields;
export type OptimisticEditRelation = EditRelation & OptimisticFields;
export type OptimisticRedactionRelation = RedactionRelation & OptimisticFields;
export type OptimisticReactionRelation = ReactionRelation & OptimisticFields;

export type OptimisticMessageRelation =
  | OptimisticReplyRelation
  | OptimisticEditRelation
  | OptimisticRedactionRelation
  | OptimisticReactionRelation;

interface CreateOptimisticRelationBase {
  readonly roomId: ConversationId;
  readonly targetEventId: EventId;
  readonly senderId: UserId;
  readonly transactionId: TransactionId;
  readonly timestamp: number;
}

export interface CreateOptimisticReplyInput
  extends CreateOptimisticRelationBase {
  readonly kind: "reply";
}

export interface CreateOptimisticEditInput extends CreateOptimisticRelationBase {
  readonly kind: "edit";
  readonly body: string;
  readonly formattedBody?: string;
}

export interface CreateOptimisticRedactionInput
  extends CreateOptimisticRelationBase {
  readonly kind: "redaction";
  readonly reason?: string;
}

export interface CreateOptimisticReactionInput
  extends CreateOptimisticRelationBase {
  readonly kind: "reaction";
  readonly key: string;
}

export type CreateOptimisticRelationInput =
  | CreateOptimisticReplyInput
  | CreateOptimisticEditInput
  | CreateOptimisticRedactionInput
  | CreateOptimisticReactionInput;

function requireIdentifier(value: string, label: string): void {
  if (!value || value.trim() !== value) {
    throw new Error(`${label} is required and cannot contain outer whitespace.`);
  }
}

function requireMessageBody(body: string): void {
  if (!body.trim()) throw new Error("An edited message cannot be empty.");
}

function requireReactionKey(key: string): void {
  if (!key.trim()) throw new Error("A reaction key cannot be empty.");
}

export function createOptimisticRelation(
  input: CreateOptimisticReplyInput,
): OptimisticReplyRelation;
export function createOptimisticRelation(
  input: CreateOptimisticEditInput,
): OptimisticEditRelation;
export function createOptimisticRelation(
  input: CreateOptimisticRedactionInput,
): OptimisticRedactionRelation;
export function createOptimisticRelation(
  input: CreateOptimisticReactionInput,
): OptimisticReactionRelation;
export function createOptimisticRelation(
  input: CreateOptimisticRelationInput,
): OptimisticMessageRelation;
export function createOptimisticRelation(
  input: CreateOptimisticRelationInput,
): OptimisticMessageRelation {
  requireIdentifier(input.roomId, "A room identifier");
  requireIdentifier(input.targetEventId, "A target event identifier");
  requireIdentifier(input.senderId, "A sender identifier");
  requireIdentifier(input.transactionId, "A transaction identifier");
  if (!Number.isFinite(input.timestamp)) {
    throw new Error("A finite relation timestamp is required.");
  }

  const base = {
    id: `local:${input.transactionId}`,
    transactionId: input.transactionId,
    roomId: input.roomId,
    targetEventId: input.targetEventId,
    senderId: input.senderId,
    timestamp: input.timestamp,
    deliveryState: "sending" as const,
    sendAttempt: 1,
  };

  switch (input.kind) {
    case "reply":
      return { ...base, kind: "reply" };
    case "edit":
      requireMessageBody(input.body);
      return {
        ...base,
        kind: "edit",
        body: input.body,
        ...(input.formattedBody === undefined
          ? {}
          : { formattedBody: input.formattedBody }),
      };
    case "redaction": {
      const reason = input.reason?.trim();
      return {
        ...base,
        kind: "redaction",
        ...(reason ? { reason } : {}),
      };
    }
    case "reaction":
      requireReactionKey(input.key);
      return { ...base, kind: "reaction", key: input.key };
  }
}

function copyRelationWithIdentity(
  relation: MessageRelation,
  identity: {
    readonly id: string;
    readonly eventId?: EventId;
    readonly transactionId?: TransactionId;
    readonly deliveryState: MessageDeliveryState;
    readonly sendAttempt: number;
  },
): MessageRelation {
  const base = {
    id: identity.id,
    ...(identity.eventId ? { eventId: identity.eventId } : {}),
    ...(identity.transactionId
      ? { transactionId: identity.transactionId }
      : {}),
    roomId: relation.roomId,
    targetEventId: relation.targetEventId,
    senderId: relation.senderId,
    timestamp: relation.timestamp,
    deliveryState: identity.deliveryState,
    sendAttempt: identity.sendAttempt,
  };

  switch (relation.kind) {
    case "reply":
      return { ...base, kind: "reply" };
    case "edit":
      return {
        ...base,
        kind: "edit",
        body: relation.body,
        ...(relation.formattedBody === undefined
          ? {}
          : { formattedBody: relation.formattedBody }),
      };
    case "redaction":
      return {
        ...base,
        kind: "redaction",
        ...(relation.reason ? { reason: relation.reason } : {}),
      };
    case "reaction":
      return { ...base, kind: "reaction", key: relation.key };
  }
}

export function markRelationFailed(
  relation: OptimisticMessageRelation,
): OptimisticMessageRelation {
  return { ...relation, deliveryState: "failed" };
}

/**
 * Retrying retains the Matrix transaction ID by default. A replacement ID is
 * accepted only for adapters that know the original transaction is unusable.
 */
export function prepareRelationRetry(
  relation: OptimisticMessageRelation,
  transactionId: TransactionId = relation.transactionId,
): OptimisticMessageRelation {
  if (relation.deliveryState !== "failed") return relation;
  requireIdentifier(transactionId, "A transaction identifier");

  return {
    ...relation,
    id:
      transactionId === relation.transactionId
        ? relation.id
        : `local:${transactionId}`,
    transactionId,
    deliveryState: "sending",
    sendAttempt: relation.sendAttempt + 1,
  };
}

function relationIdentity(relation: MessageRelation): string {
  return relation.eventId ?? relation.transactionId ?? relation.id;
}

function compareRelations(
  left: MessageRelation,
  right: MessageRelation,
): number {
  if (left.timestamp !== right.timestamp) return left.timestamp - right.timestamp;
  return relationIdentity(left).localeCompare(relationIdentity(right));
}

function mergeMatchingRelations(
  current: MessageRelation,
  incoming: MessageRelation,
): MessageRelation {
  // The newest canonical copy wins. A stale optimistic failure must never
  // overrule a server echo that already has an event ID.
  const authoritative = incoming.eventId
    ? incoming
    : current.eventId
      ? current
      : incoming;
  const eventId = authoritative.eventId;
  return copyRelationWithIdentity(authoritative, {
    id: current.id,
    ...(eventId ? { eventId } : {}),
    ...(authoritative.transactionId ??
    current.transactionId ??
    incoming.transactionId
      ? {
          transactionId:
            authoritative.transactionId ??
            current.transactionId ??
            incoming.transactionId,
        }
      : {}),
    deliveryState: eventId ? "sent" : authoritative.deliveryState,
    sendAttempt: Math.max(current.sendAttempt, incoming.sendAttempt),
  });
}

/**
 * Deduplicates canonical relation events and adopts a server echo with the same
 * transaction ID while preserving the first rendered application identity.
 */
export function reconcileRelations(
  existing: readonly MessageRelation[],
  incoming: readonly MessageRelation[],
): MessageRelation[] {
  const result: MessageRelation[] = [];
  const byEventId = new Map<EventId, number>();
  const byTransactionId = new Map<TransactionId, number>();
  const byFallbackId = new Map<string, number>();

  const add = (relation: MessageRelation): void => {
    const matchIndex =
      (relation.eventId ? byEventId.get(relation.eventId) : undefined) ??
      (relation.transactionId
        ? byTransactionId.get(relation.transactionId)
        : undefined) ??
      byFallbackId.get(relation.id);

    if (matchIndex !== undefined) {
      const previous = result[matchIndex];
      if (!previous) return;
      const merged = mergeMatchingRelations(previous, relation);
      result[matchIndex] = merged;
      if (merged.eventId) byEventId.set(merged.eventId, matchIndex);
      if (merged.transactionId) {
        byTransactionId.set(merged.transactionId, matchIndex);
      }
      byFallbackId.set(merged.id, matchIndex);
      return;
    }

    const index = result.length;
    result.push(relation);
    if (relation.eventId) byEventId.set(relation.eventId, index);
    if (relation.transactionId) {
      byTransactionId.set(relation.transactionId, index);
    }
    byFallbackId.set(relation.id, index);
  };

  existing.forEach(add);
  incoming.forEach(add);
  return result.sort(compareRelations);
}

export function deduplicateRelations(
  relations: readonly MessageRelation[],
): MessageRelation[] {
  return reconcileRelations([], relations);
}

/** Removes a not-yet-canonical optimistic action, such as untoggling a send. */
export function cancelLocalRelation(
  relations: readonly MessageRelation[],
  relationId: string,
): MessageRelation[] {
  return relations.filter(
    (relation) => relation.id !== relationId || relation.eventId !== undefined,
  );
}

export type QuotedContextState = "available" | "removed" | "unavailable";

export interface QuotedContextView {
  readonly targetEventId: EventId;
  readonly state: QuotedContextState;
  readonly senderName?: string;
  readonly senderId?: UserId;
  readonly preview: string;
  /** Plain text suitable for an aria-label on the quote/jump control. */
  readonly accessibleLabel: string;
  readonly canJumpToEvent: boolean;
}

export interface QuotedContextOptions {
  readonly maxPreviewLength?: number;
}

function plainTextPreview(value: string, maxLength: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  const points = Array.from(normalized);
  if (points.length <= maxLength) return normalized;
  if (maxLength <= 1) return "…";
  return `${points.slice(0, maxLength - 1).join("")}…`;
}

/**
 * Produces inert text for a visible reply quote. Cross-room or mismatched
 * targets deliberately reveal no sender/content details.
 */
export function createQuotedContextView(
  reference: Pick<ReplyRelation, "roomId" | "targetEventId">,
  target: TimelineMessage | undefined,
  options: QuotedContextOptions = {},
): QuotedContextView {
  const requestedLength = options.maxPreviewLength ?? 160;
  const maxPreviewLength = Number.isFinite(requestedLength)
    ? Math.max(1, Math.floor(requestedLength))
    : 160;
  const targetMatches =
    target?.eventId === reference.targetEventId &&
    target.roomId === reference.roomId;

  if (!targetMatches || !target) {
    return {
      targetEventId: reference.targetEventId,
      state: "unavailable",
      preview: "Original message unavailable",
      accessibleLabel: "Reply to an unavailable message.",
      canJumpToEvent: false,
    };
  }

  const senderName = target.senderName || target.senderId;
  if (target.kind === "redacted") {
    return {
      targetEventId: reference.targetEventId,
      state: "removed",
      senderName,
      senderId: target.senderId,
      preview: "Message removed",
      accessibleLabel: `Reply to a removed message from ${senderName}.`,
      canJumpToEvent: true,
    };
  }

  const preview = target.body
    ? plainTextPreview(target.body, maxPreviewLength)
    : "Message preview unavailable";
  if (!target.body?.trim()) {
    return {
      targetEventId: reference.targetEventId,
      state: "unavailable",
      senderName,
      senderId: target.senderId,
      preview,
      accessibleLabel: `Reply to ${senderName}; message preview unavailable.`,
      canJumpToEvent: true,
    };
  }

  return {
    targetEventId: reference.targetEventId,
    state: "available",
    senderName,
    senderId: target.senderId,
    preview,
    accessibleLabel: `Reply to ${senderName}: ${preview}`,
    canJumpToEvent: true,
  };
}

export interface AppliedRelation {
  readonly relationId: string;
  readonly eventId?: EventId;
  readonly transactionId?: TransactionId;
  readonly senderId: UserId;
  readonly timestamp: number;
  readonly deliveryState: MessageDeliveryState;
}

export type ReactionContributor = AppliedRelation;

export interface ReactionGroup {
  readonly key: string;
  readonly count: number;
  readonly contributors: readonly ReactionContributor[];
  readonly senderIds: readonly UserId[];
  readonly hasCurrentUser: boolean;
  readonly isPending: boolean;
}

export interface RelatedMessageView {
  /** Effective display model after a valid edit or redaction is applied. */
  readonly message: TimelineMessage;
  readonly reply?: QuotedContextView;
  readonly reactions: readonly ReactionGroup[];
  readonly appliedEdit?: AppliedRelation;
  readonly appliedRedaction?: AppliedRelation;
  /** Failed actions associated with this row; their optimistic effects are off. */
  readonly failedRelations: readonly MessageRelation[];
}

export interface ProjectRelationsOptions extends QuotedContextOptions {
  readonly currentUserId?: UserId;
}

function relationReference(relation: MessageRelation): AppliedRelation {
  return {
    relationId: relation.id,
    ...(relation.eventId ? { eventId: relation.eventId } : {}),
    ...(relation.transactionId
      ? { transactionId: relation.transactionId }
      : {}),
    senderId: relation.senderId,
    timestamp: relation.timestamp,
    deliveryState: relation.deliveryState,
  };
}

function compareFreshness(
  left: MessageRelation,
  right: MessageRelation,
): number {
  return compareRelations(left, right);
}

function reactionGroups(
  directReactions: readonly ReactionRelation[],
  currentUserId: UserId | undefined,
): ReactionGroup[] {
  const latestByKeyAndSender = new Map<string, ReactionRelation>();
  for (const reaction of directReactions) {
    const identity = JSON.stringify([reaction.key, reaction.senderId]);
    const previous = latestByKeyAndSender.get(identity);
    if (!previous || compareFreshness(previous, reaction) < 0) {
      latestByKeyAndSender.set(identity, reaction);
    }
  }

  const byKey = new Map<string, ReactionRelation[]>();
  for (const reaction of latestByKeyAndSender.values()) {
    const group = byKey.get(reaction.key) ?? [];
    group.push(reaction);
    byKey.set(reaction.key, group);
  }

  return Array.from(byKey, ([key, reactions]) => {
    const sorted = [...reactions].sort((left, right) =>
      left.senderId.localeCompare(right.senderId),
    );
    return {
      key,
      count: sorted.length,
      contributors: sorted.map(relationReference),
      senderIds: sorted.map(({ senderId }) => senderId),
      hasCurrentUser: Boolean(
        currentUserId &&
          sorted.some(({ senderId }) => senderId === currentUserId),
      ),
      isPending: sorted.some(
        ({ deliveryState }) => deliveryState === "sending",
      ),
    };
  }).sort((left, right) => left.key.localeCompare(right.key));
}

/**
 * Applies relation semantics without mutating messages or relation records.
 * Failed optimistic actions are retained for recovery but never affect display.
 */
export function projectMessageRelations(
  messages: readonly TimelineMessage[],
  relations: readonly MessageRelation[],
  options: ProjectRelationsOptions = {},
): RelatedMessageView[] {
  const reconciled = deduplicateRelations(relations);
  const reconciledByEventId = new Map<EventId, MessageRelation>();
  for (const relation of reconciled) {
    if (relation.eventId && !reconciledByEventId.has(relation.eventId)) {
      reconciledByEventId.set(relation.eventId, relation);
    }
  }
  const eligible = reconciled.filter(
    ({ deliveryState }) => deliveryState !== "failed",
  );
  const relationByEventId = new Map<EventId, MessageRelation>();
  for (const relation of eligible) {
    if (relation.eventId) relationByEventId.set(relation.eventId, relation);
  }

  // Redacting an edit/reaction/reply disables that relation. A redaction event
  // remains effective even if another event attempts to redact the redaction.
  const redactedRelationEventIds = new Set<EventId>();
  for (const relation of eligible) {
    if (relation.kind !== "redaction") continue;
    const target = relationByEventId.get(relation.targetEventId);
    if (
      target &&
      target.roomId === relation.roomId &&
      target.kind !== "redaction"
    ) {
      redactedRelationEventIds.add(relation.targetEventId);
    }
  }
  const active = eligible.filter(
    (relation) =>
      relation.kind === "redaction" ||
      !relation.eventId ||
      !redactedRelationEventIds.has(relation.eventId),
  );

  /*
   * Build the relation lookup once. The previous implementation filtered the
   * complete relation collection for every message (and then did it again for
   * replies, reactions, and failures). That made each historical refresh
   * O(messages x relations). These indexes keep the projection proportional to
   * the loaded messages and relations, aside from the intentional small sorts
   * used to make reaction groups deterministic.
   */
  const messageMetadata = messages.map((message) => ({
    roomId: message.roomId,
    eventId: message.eventId,
    transactionId: message.transactionId,
    id: message.id,
    senderId: message.senderId,
  }));
  const indexesByEventId = new Map<EventId, number[]>();
  const indexesByTransactionId = new Map<TransactionId, number[]>();
  const indexesById = new Map<string, number[]>();
  const appendIndex = <Key>(
    index: Map<Key, number[]>,
    key: Key | undefined,
    messageIndex: number,
  ): void => {
    if (key === undefined) return;
    const matches = index.get(key) ?? [];
    matches.push(messageIndex);
    index.set(key, matches);
  };
  messageMetadata.forEach((message, messageIndex) => {
    appendIndex(indexesByEventId, message.eventId, messageIndex);
    appendIndex(
      indexesByTransactionId,
      message.transactionId,
      messageIndex,
    );
    appendIndex(indexesById, message.id, messageIndex);
  });

  const directMessageIndexes = (relation: MessageRelation): readonly number[] =>
    (indexesByEventId.get(relation.targetEventId) ?? []).filter(
      (messageIndex) =>
        messageMetadata[messageIndex]?.roomId === relation.roomId,
    );
  const replyMessageIndexes = (relation: ReplyRelation): readonly number[] => {
    const matches = new Set<number>();
    if (relation.eventId) {
      indexesByEventId.get(relation.eventId)?.forEach((index) =>
        matches.add(index),
      );
    }
    if (relation.transactionId) {
      indexesByTransactionId.get(relation.transactionId)?.forEach((index) =>
        matches.add(index),
      );
    }
    indexesById.get(relation.id)?.forEach((index) => matches.add(index));
    return Array.from(matches).filter(
      (messageIndex) =>
        messageMetadata[messageIndex]?.roomId === relation.roomId,
    );
  };
  const replaceIfNewer = <Relation extends MessageRelation>(
    index: Map<number, Relation>,
    messageIndex: number,
    relation: Relation,
  ): void => {
    const previous = index.get(messageIndex);
    if (!previous || compareFreshness(previous, relation) < 0) {
      index.set(messageIndex, relation);
    }
  };

  const redactionByMessage = new Map<number, RedactionRelation>();
  const editByMessage = new Map<number, EditRelation>();
  const replyByMessage = new Map<number, ReplyRelation>();
  const reactionsByMessage = new Map<number, ReactionRelation[]>();
  for (const relation of active) {
    if (relation.kind === "reply") {
      for (const messageIndex of replyMessageIndexes(relation)) {
        replaceIfNewer(replyByMessage, messageIndex, relation);
      }
      continue;
    }
    for (const messageIndex of directMessageIndexes(relation)) {
      if (relation.kind === "redaction") {
        replaceIfNewer(redactionByMessage, messageIndex, relation);
      } else if (
        relation.kind === "edit" &&
        relation.senderId === messageMetadata[messageIndex]?.senderId &&
        Boolean(relation.body.trim())
      ) {
        replaceIfNewer(editByMessage, messageIndex, relation);
      } else if (relation.kind === "reaction" && relation.key.trim()) {
        const messageReactions = reactionsByMessage.get(messageIndex) ?? [];
        messageReactions.push(relation);
        reactionsByMessage.set(messageIndex, messageReactions);
      }
    }
  }

  const failedByMessage = new Map<number, MessageRelation[]>();
  const appendFailed = (
    messageIndex: number,
    relation: MessageRelation,
  ): void => {
    const failed = failedByMessage.get(messageIndex) ?? [];
    failed.push(relation);
    failedByMessage.set(messageIndex, failed);
  };
  for (const relation of reconciled) {
    if (relation.deliveryState !== "failed") continue;
    const matches = new Set<number>();
    if (relation.kind === "reply") {
      replyMessageIndexes(relation).forEach((index) => matches.add(index));
    }
    directMessageIndexes(relation).forEach((index) => matches.add(index));
    if (relation.kind === "redaction") {
      const failedTarget = reconciledByEventId.get(relation.targetEventId);
      if (failedTarget) {
        directMessageIndexes(failedTarget).forEach((index) =>
          matches.add(index),
        );
      }
    }
    matches.forEach((messageIndex) => appendFailed(messageIndex, relation));
  }

  const provisional = messages.map((original, messageIndex) => {
    const redaction = redactionByMessage.get(messageIndex);
    const edit =
      redaction || original.kind === "redacted"
        ? undefined
        : editByMessage.get(messageIndex);

    let message = original;
    if (redaction || original.kind === "redacted") {
      message = {
        ...original,
        kind: "redacted",
        body: undefined,
        formattedBody: undefined,
        isEdited: false,
      };
    } else if (edit) {
      message = {
        ...original,
        body: edit.body,
        formattedBody: edit.formattedBody,
        isEdited: true,
      };
    }

    return { message, edit, redaction };
  });

  const effectiveByEventId = new Map<EventId, TimelineMessage>();
  for (const item of provisional) {
    if (item.message.eventId) {
      effectiveByEventId.set(item.message.eventId, item.message);
    }
  }

  return provisional.map(({ message, edit, redaction }, messageIndex) => {
    const reply = replyByMessage.get(messageIndex);
    const failedRelations = failedByMessage.get(messageIndex) ?? [];

    return {
      message,
      ...(reply && message.kind !== "redacted"
        ? {
            reply: createQuotedContextView(
              reply,
              effectiveByEventId.get(reply.targetEventId),
              options,
            ),
          }
        : {}),
      reactions:
        message.kind === "redacted"
          ? []
          : reactionGroups(
              reactionsByMessage.get(messageIndex) ?? [],
              options.currentUserId,
            ),
      ...(edit ? { appliedEdit: relationReference(edit) } : {}),
      ...(redaction
        ? { appliedRedaction: relationReference(redaction) }
        : {}),
      failedRelations,
    };
  });
}

export type ReactionToggleDecision =
  | {
      readonly action: "add";
      readonly targetEventId: EventId;
      readonly key: string;
    }
  | {
      readonly action: "remove";
      readonly reactionEventId: EventId;
    }
  | {
      readonly action: "cancel-local";
      readonly relationId: string;
    }
  | {
      readonly action: "unavailable";
      readonly reason: "message-not-sent" | "message-removed";
    };

/** Maps a reaction-chip toggle to a send, canonical redaction, or local cancel. */
export function decideReactionToggle(
  view: RelatedMessageView,
  key: string,
  currentUserId: UserId,
): ReactionToggleDecision {
  requireReactionKey(key);
  if (!view.message.eventId || view.message.deliveryState !== "sent") {
    return { action: "unavailable", reason: "message-not-sent" };
  }
  if (view.message.kind === "redacted") {
    return { action: "unavailable", reason: "message-removed" };
  }

  const group = view.reactions.find((candidate) => candidate.key === key);
  const own = group?.contributors.find(
    ({ senderId }) => senderId === currentUserId,
  );
  if (!own) {
    return { action: "add", targetEventId: view.message.eventId, key };
  }
  if (own.eventId) return { action: "remove", reactionEventId: own.eventId };
  return { action: "cancel-local", relationId: own.relationId };
}

export function createReactionAccessibleLabel(
  group: ReactionGroup,
  resolveName: (senderId: UserId) => string = (senderId) => senderId,
): string {
  const names = group.senderIds.map(resolveName);
  const people =
    names.length <= 2
      ? names.join(" and ")
      : `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
  const countLabel = `${group.count} ${
    group.count === 1 ? "reaction" : "reactions"
  }`;
  return people
    ? `${group.key}, ${countLabel} from ${people}.`
    : `${group.key}, ${countLabel}.`;
}

export function canReplyToMessage(message: TimelineMessage): boolean {
  return Boolean(
    message.eventId &&
      message.deliveryState === "sent" &&
      message.kind !== "redacted" && message.kind !== "membership",
  );
}

export function canEditMessage(
  message: TimelineMessage,
  currentUserId: UserId,
): boolean {
  return Boolean(
    canReplyToMessage(message) &&
      message.senderId === currentUserId &&
      (message.kind === "text" || message.kind === "notice") &&
      message.body?.trim(),
  );
}

export function canRedactMessage(
  message: TimelineMessage,
  currentUserId: UserId,
  canModerate = false,
): boolean {
  return Boolean(
    message.eventId &&
      message.deliveryState === "sent" &&
      message.kind !== "redacted" && message.kind !== "membership" &&
      (message.senderId === currentUserId || canModerate),
  );
}

export function canReactToMessage(message: TimelineMessage): boolean {
  return canReplyToMessage(message);
}
