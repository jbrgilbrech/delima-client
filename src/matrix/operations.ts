import { deduplicateTimeline } from "../domain/messages";
import {
  isMatrixContentUri,
  isUsableEncryptedFile,
  sanitizeAttachmentName,
  validateAttachment,
} from "../domain/media";
import type {
  Conversation,
  MessageReadReceipt,
  TimelineMessage,
} from "../domain/models";
import {
  decryptAttachmentPayload,
  encryptAttachmentPayload,
} from "../services/attachment-crypto";
import { MatrixEventDeduplicator } from "./deduplicator";
import { isMatrixChat, isNonChatRoomType } from "./chat-rooms";
import {
  MatrixGatewayError,
  MatrixSendError,
  mapOperationError,
} from "./errors";
import {
  normalizeMatrixEvent,
  normalizeMatrixRoom,
  resolvedMatrixRoomMemberAvatar,
} from "./normalize";
import { ignoredUserIdsForClient } from "./ignored-users";
import {
  normalizeMatrixRelation,
  projectNormalizedMatrixRelations,
} from "./relations";
import type {
  MatrixSdkClient,
  MatrixSdkEvent,
  MatrixSdkMember,
  MatrixSdkRawEvent,
  MatrixSdkRoom,
} from "./sdk-types";
import type {
  CreateConversationRequest,
  DownloadAttachmentRequest,
  EditMessageRequest,
  MatrixEventContextPage,
  MatrixEventContextRequest,
  MatrixHistoryScanPage,
  MatrixHistoryScanRequest,
  MatrixPublicRoomSearchPage,
  MatrixPublicRoomSearchRequest,
  MatrixRoomEventSearchPage,
  MatrixRoomEventSearchRequest,
  MatrixSearchContextItem,
  MatrixSearchRecord,
  MatrixSession,
  RedactMessageRequest,
  SendAttachmentRequest,
  SendMessageRequest,
  SendMessageResult,
  SendReactionRequest,
  TimelinePage,
  UserDirectoryResult,
} from "./types";

let transactionSequence = 0;
const HISTORY_DECRYPTION_CONCURRENCY = 4;
const RECEIPT_MEMBER_LIMIT = 25;
const SEARCH_BODY_MAX_LENGTH = 64 * 1024;
const SEARCH_TERM_MAX_LENGTH = 512;
const SEARCH_CONTEXT_LIMIT = 50;
const SEARCH_PAGE_LIMIT = 100;
const HISTORY_SCAN_PAGE_LIMIT = 100;
const LINK_PATTERN = /\bhttps?:\/\/[^\s<>"']+/iu;

interface CachedEventProjection {
  readonly revision: readonly unknown[];
  readonly message: TimelineMessage | null;
  readonly relation: ReturnType<typeof normalizeMatrixRelation>;
}

interface RoomTimelineProjectionCache {
  contextRevision: readonly unknown[];
  entries: Map<MatrixSdkEvent, CachedEventProjection>;
}

const roomTimelineProjectionCaches = new WeakMap<
  MatrixSdkRoom,
  RoomTimelineProjectionCache
>();

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function sameProjectionRevision(
  left: readonly unknown[],
  right: readonly unknown[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => Object.is(value, right[index]))
  );
}

/** Only fields that affect Delima's normalized models are retained. Nested
 * objects are compared by identity, matching the SDK's immutable event-content
 * contract without copying plaintext bodies, ciphertext, or attachment keys. */
function contentProjectionRevision(
  content: Record<string, unknown> | null | undefined,
): readonly unknown[] {
  if (!content) return [];
  const info = objectValue(content.info);
  const file = objectValue(content.file);
  const relatesTo = objectValue(content["m.relates_to"]);
  const inReplyTo = objectValue(relatesTo?.["m.in_reply_to"]);
  const replacement = objectValue(content["m.new_content"]);
  return [
    content.msgtype,
    content.body,
    content.format,
    content.formatted_body,
    content.filename,
    content.url,
    content.info,
    info?.mimetype,
    info?.size,
    info?.w,
    info?.h,
    content.file,
    file?.url,
    file?.key,
    file?.iv,
    file?.hashes,
    file?.v,
    content["m.relates_to"],
    relatesTo?.rel_type,
    relatesTo?.event_id,
    relatesTo?.key,
    relatesTo?.["m.in_reply_to"],
    inReplyTo?.event_id,
    content["m.new_content"],
    replacement?.msgtype,
    replacement?.body,
    replacement?.format,
    replacement?.formatted_body,
    content.redacts,
    content.reason,
  ];
}

function roomProjectionContextRevision(
  room: MatrixSdkRoom,
  baseUrl: string,
): readonly unknown[] {
  const timeline = room.getLiveTimeline();
  const events = timeline.getEvents();
  const encryptionIndex = events.findIndex(
    (event) => event.getType() === "m.room.encryption",
  );
  const encryptionTransition =
    encryptionIndex >= 0 ? events[encryptionIndex] : undefined;
  return [
    baseUrl,
    room.hasEncryptionStateEvent?.() === true,
    timeline.getPaginationToken?.("b") === null,
    encryptionTransition,
    encryptionTransition?.getId(),
    encryptionTransition?.getTs(),
    encryptionIndex >= 0 ? events.length - encryptionIndex : -1,
  ];
}

export function isIntentionalUserMention(
  client: MatrixSdkClient,
  event: MatrixSdkEvent,
  blockedUserIds = ignoredUserIdsForClient(client),
): boolean {
  const ownId = client.getUserId?.();
  if (!ownId || event.isRedacted?.() === true) return false;
  const sender = event.getSender?.();
  if (!sender || sender === ownId || blockedUserIds.has(sender)) return false;
  const content = event.getContent?.();
  const mentions = content?.["m.mentions"];
  if (!mentions || typeof mentions !== "object") return false;
  const userIds = (mentions as { readonly user_ids?: unknown }).user_ids;
  if (!Array.isArray(userIds) || !userIds.includes(ownId)) return false;
  const overrideRules = client.pushRules?.global?.override;
  if (overrideRules?.some((rule) => rule.rule_id === ".m.rule.master" && rule.enabled === true)) {
    return false;
  }
  const userMentionRule = overrideRules?.find((rule) => rule.rule_id === ".m.rule.is_user_mention");
  if (userMentionRule?.enabled === false) return false;
  return true;
}

function eventPushStatus(
  client: MatrixSdkClient,
  event: MatrixSdkEvent,
  blockedUserIds = ignoredUserIdsForClient(client),
): { highlight: boolean; isNotifiable: boolean } {
  let highlight = false;
  let isNotifiable = false;
  try {
    const pushActions = client.getPushActionsForEvent?.(event);
    highlight = pushActions?.tweaks?.highlight ?? false;
    isNotifiable = pushActions?.notify === true;
  } catch {
    // Matches normalizeClientEvent's safe push-rule fallback.
  }
  if (!highlight && isIntentionalUserMention(client, event, blockedUserIds)) {
    highlight = true;
    isNotifiable = true;
  }
  return { highlight, isNotifiable };
}

function eventProjectionRevision(
  client: MatrixSdkClient,
  event: MatrixSdkEvent,
  room: MatrixSdkRoom,
): readonly unknown[] {
  const { highlight, isNotifiable } = eventPushStatus(client, event);
  const senderId = event.getSender();
  const member = senderId ? room.getMember?.(senderId) : undefined;
  const beingDecrypted = (
    event as MatrixSdkEvent & { isBeingDecrypted?(): boolean }
  ).isBeingDecrypted?.();
  const unsigned = event.getUnsigned?.();
  const stateKey = event.getStateKey?.();
  const targetMember = stateKey ? room.getMember?.(stateKey) : undefined;
  return [
    event.getId(),
    event.getTxnId?.() ?? objectValue(unsigned)?.transaction_id,
    senderId,
    event.getRoomId(),
    event.getTs(),
    event.getType(),
    stateKey,
    targetMember?.name,
    targetMember?.rawDisplayName,
    stateKey ? ignoredUserIdsForClient(client).has(stateKey) : false,
    objectValue(unsigned)?.prev_content,
    event.getWireType?.(),
    event.getAssociatedId?.(),
    event.status,
    event.isEncrypted?.(),
    event.isDecryptionFailure?.(),
    event.decryptionFailureReason,
    beingDecrypted,
    event.isRedacted?.(),
    member?.name,
    member?.rawDisplayName,
    resolvedMatrixRoomMemberAvatar(room, senderId),
    highlight,
    isNotifiable,
    ...contentProjectionRevision(event.getContent()),
    ...contentProjectionRevision(event.getOriginalContent?.()),
    ...contentProjectionRevision(event.getClearContent?.()),
  ];
}

export function createTransactionId(): string {
  try {
    if (typeof globalThis.crypto?.randomUUID === "function") {
      return `delima.${globalThis.crypto.randomUUID()}`;
    }
  } catch {
    // A monotonic suffix below still keeps transactions unique in this process.
  }
  transactionSequence += 1;
  return `delima.${Date.now().toString(36)}.${transactionSequence.toString(36)}`;
}

export function normalizeClientEvent(
  client: MatrixSdkClient,
  event: MatrixSdkEvent,
  room: MatrixSdkRoom,
  baseUrl: string,
): TimelineMessage | null {
  const blocked = ignoredUserIdsForClient(client);
  const { highlight, isNotifiable } = eventPushStatus(client, event, blocked);
  const message = normalizeMatrixEvent(
    event,
    room,
    baseUrl,
    highlight,
    blocked,
  );
  return message ? { ...message, isNotifiable } : null;
}

function isEncryptedMatrixEvent(event: MatrixSdkEvent): boolean {
  return (
    event.isEncrypted?.() === true ||
    event.getWireType?.() === "m.room.encrypted"
  );
}

function eventVisibleUnderIgnorePolicy(
  event: MatrixSdkEvent,
  blockedUserIds: ReadonlySet<string>,
): boolean {
  const senderId = event.getSender();
  return (
    !senderId ||
    !blockedUserIds.has(senderId) ||
    event.getType() === "m.room.redaction"
  );
}

/**
 * Awaits newly paginated decryptions without allowing a large historical page
 * to fan out into an unbounded number of application-owned promises. The SDK
 * may already have started these operations from its event mapper; in that
 * case decryptEventIfNeeded returns the same in-flight promise.
 */
export async function decryptMatrixEventsBounded(
  client: MatrixSdkClient,
  events: readonly MatrixSdkEvent[],
  options: {
    readonly retryFailures?: boolean;
    readonly concurrency?: number;
  } = {},
): Promise<void> {
  const encrypted = events.filter(isEncryptedMatrixEvent);
  if (encrypted.length === 0) return;
  const concurrency = Math.max(
    1,
    Math.min(
      HISTORY_DECRYPTION_CONCURRENCY,
      Math.floor(options.concurrency ?? HISTORY_DECRYPTION_CONCURRENCY),
      encrypted.length,
    ),
  );
  let cursor = 0;
  const run = async (): Promise<void> => {
    while (cursor < encrypted.length) {
      const event = encrypted[cursor];
      cursor += 1;
      if (!event) continue;
      try {
        const crypto = client.getCrypto?.();
        if (
          options.retryFailures === true &&
          event.isDecryptionFailure?.() === true &&
          event.attemptDecryption &&
          crypto
        ) {
          await event.attemptDecryption(crypto, { isRetry: true });
        } else {
          await client.decryptEventIfNeeded?.(event, {
            ...(options.retryFailures ? { isRetry: true } : {}),
          });
        }
      } catch {
        // A missing or withheld key is represented by the normalized secure
        // placeholder. It must not turn successful history pagination into a
        // transport failure.
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => run()));
}

function abortReason(signal: AbortSignal): unknown {
  if (signal.reason instanceof Error) return signal.reason;
  return new DOMException("The operation was cancelled.", "AbortError");
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal);
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  return (
    signal?.aborted === true ||
    (error instanceof DOMException && error.name === "AbortError") ||
    (error !== null &&
      typeof error === "object" &&
      "name" in error &&
      (error as { readonly name?: unknown }).name === "AbortError")
  );
}

/**
 * Some high-level SDK pagination APIs do not accept AbortSignal. This keeps
 * callers responsive and ensures the underlying promise is still observed.
 */
async function awaitWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  throwIfAborted(signal);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  maximum: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(maximum, Math.floor(value)));
}

function safeSearchText(value: string | undefined): string {
  return (value ?? "")
    .replace(/\u0000/gu, "")
    .trim()
    .slice(0, SEARCH_BODY_MAX_LENGTH);
}

function trimmedString(
  value: unknown,
  maximumLength = SEARCH_BODY_MAX_LENGTH,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/\u0000/gu, "").trim();
  return trimmed ? trimmed.slice(0, maximumLength) : undefined;
}

function firstLink(value: string): string | undefined {
  const candidate = value.match(LINK_PATTERN)?.[0]?.replace(/[),.;!?]+$/u, "");
  if (!candidate) return undefined;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function profileMemberForSearch(
  client: MatrixSdkClient,
  userId: string,
  profiles:
    | Readonly<
        Record<
          string,
          {
            readonly displayname?: string;
            readonly avatar_url?: string;
          }
        >
      >
    | undefined,
): MatrixSdkMember | undefined {
  const profile = profiles?.[userId];
  if (!profile) return undefined;
  const displayName = trimmedString(profile.displayname, 255);
  const rawAvatarMxc = trimmedString(profile.avatar_url, 2_048);
  const avatarMxc = isMatrixContentUri(rawAvatarMxc)
    ? rawAvatarMxc
    : undefined;
  return {
    userId,
    ...(displayName ? { name: displayName, rawDisplayName: displayName } : {}),
    ...(avatarMxc
      ? {
          getMxcAvatarUrl: () => avatarMxc,
          getAvatarUrl: (
            baseUrl,
            width,
            height,
            resizeMethod,
            allowDefault,
            allowDirectLinks,
            useAuthentication,
          ) =>
            client.mxcUrlToHttp?.(
              avatarMxc,
              width,
              height,
              resizeMethod,
              allowDirectLinks,
              false,
              useAuthentication,
            ) ?? null,
        }
      : {}),
  };
}

/**
 * Search may include a departed room which is not currently materialized in
 * the SDK store. This tiny room facade supplies only the metadata required by
 * normalizeMatrixEvent and uses search profile_info as a member fallback.
 */
function roomForSearchEvent(
  client: MatrixSdkClient,
  roomId: string,
  profiles:
    | Readonly<
        Record<
          string,
          {
            readonly displayname?: string;
            readonly avatar_url?: string;
          }
        >
      >
    | undefined,
): MatrixSdkRoom {
  const actual = client.getRoom(roomId);
  return {
    roomId,
    ...(actual?.name ? { name: actual.name } : {}),
    getMember: (userId) =>
      actual?.getMember?.(userId) ??
      profileMemberForSearch(client, userId, profiles) ??
      null,
    hasEncryptionStateEvent: () =>
      actual?.hasEncryptionStateEvent?.() === true,
    getLiveTimeline: () =>
      actual?.getLiveTimeline() ?? {
        getEvents: () => [],
      },
  };
}

function searchContextItem(
  message: TimelineMessage | null,
): MatrixSearchContextItem | undefined {
  if (!message?.eventId) return undefined;
  if (
    message.kind === "encrypted" ||
    message.kind === "redacted" ||
    message.kind === "membership" ||
    message.kind === "unsupported"
  ) {
    return undefined;
  }
  const body = safeSearchText(message.body ?? message.attachment?.name);
  return {
    eventId: message.eventId,
    senderId: message.senderId,
    senderName: message.senderName,
    ...(message.senderAvatarUrl
      ? { senderAvatarUrl: message.senderAvatarUrl }
      : {}),
    timestamp: message.timestamp,
    ...(body ? { body } : {}),
  };
}

function searchRecordFromMessage(
  message: TimelineMessage | null,
  event: MatrixSdkEvent,
  source: MatrixSearchRecord["source"],
  options: {
    readonly rank?: number;
    readonly context?: MatrixSearchRecord["context"];
  } = {},
): MatrixSearchRecord | undefined {
  if (!message?.eventId) return undefined;
  if (
    message.kind === "encrypted" ||
    message.kind === "redacted" ||
    message.kind === "membership" ||
    message.kind === "unsupported"
  ) {
    return undefined;
  }
  const attachment = message.attachment;
  const body = safeSearchText(message.body ?? attachment?.name);
  if (!body) return undefined;
  const linkUrl = attachment ? undefined : firstLink(body);
  const kind: MatrixSearchRecord["kind"] = attachment
    ? "file"
    : linkUrl
      ? "link"
      : "message";
  return {
    roomId: message.roomId,
    eventId: message.eventId,
    senderId: message.senderId,
    senderName: message.senderName,
    ...(message.senderAvatarUrl
      ? { senderAvatarUrl: message.senderAvatarUrl }
      : {}),
    body,
    timestamp: message.timestamp,
    kind,
    source,
    ...(options.rank !== undefined ? { rank: options.rank } : {}),
    encrypted: isEncryptedMatrixEvent(event),
    ...(linkUrl ? { linkUrl } : {}),
    ...(attachment
      ? {
          attachmentName: attachment.name,
          attachmentMimeType: attachment.mimeType,
          ...(attachment.size !== undefined
            ? { attachmentSize: attachment.size }
            : {}),
        }
      : {}),
    ...(options.context ? { context: options.context } : {}),
  };
}

function eventMapper(
  client: MatrixSdkClient,
  code: "history-failed" | "search-failed",
): (raw: MatrixSdkRawEvent) => MatrixSdkEvent {
  const mapper = client.getEventMapper?.({
    preventReEmit: true,
    decrypt: false,
  });
  if (mapper) return mapper;
  throw new MatrixGatewayError(
    code,
    code === "search-failed"
      ? "Message search is not available in this environment."
      : "Older messages are not available in this environment.",
    false,
  );
}

function safeMapEvents(
  mapper: (raw: MatrixSdkRawEvent) => MatrixSdkEvent,
  rawEvents: readonly MatrixSdkRawEvent[],
): MatrixSdkEvent[] {
  const events: MatrixSdkEvent[] = [];
  for (const raw of rawEvents) {
    if (!raw || typeof raw !== "object") continue;
    try {
      events.push(mapper(raw));
    } catch {
      // One malformed event must not discard an otherwise useful search page.
    }
  }
  return events;
}

function finiteTimestamp(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function capabilitySearchError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as {
    readonly errcode?: unknown;
    readonly httpStatus?: unknown;
    readonly status?: unknown;
  };
  const status =
    typeof value.httpStatus === "number"
      ? value.httpStatus
      : typeof value.status === "number"
        ? value.status
        : undefined;
  return (
    value.errcode === "M_UNRECOGNIZED" ||
    value.errcode === "M_NOT_FOUND" ||
    status === 404 ||
    status === 405 ||
    status === 501
  );
}

function unavailableRoomSearchPage(): MatrixRoomEventSearchPage {
  return {
    records: [],
    hasMore: false,
    highlights: [],
    availability: "unavailable",
  };
}

/**
 * Searches only server-visible plaintext m.room.message bodies. Encrypted-room
 * plaintext is never supplied to this function or placed in its request body.
 */
export async function searchMatrixRoomEvents(
  client: MatrixSdkClient,
  session: MatrixSession,
  request: MatrixRoomEventSearchRequest,
): Promise<MatrixRoomEventSearchPage> {
  const term = safeSearchText(request.term).slice(0, SEARCH_TERM_MAX_LENGTH);
  if (!term) {
    return {
      records: [],
      hasMore: false,
      highlights: [],
      availability: "available",
    };
  }
  if (!client.search || !client.getEventMapper) {
    return unavailableRoomSearchPage();
  }
  throwIfAborted(request.signal);
  const limit = boundedInteger(request.limit, 30, SEARCH_PAGE_LIMIT);
  const roomIds = [...new Set(request.roomIds.filter(Boolean))];
  if (!roomIds.length) {
    return {
      records: [],
      hasMore: false,
      highlights: [],
      availability: "available",
    };
  }
  const senderIds = [...new Set(request.senderIds?.filter(Boolean) ?? [])];
  const filter = {
    limit,
    types: ["m.room.message"] as const,
    rooms: roomIds,
    ...(senderIds.length ? { senders: senderIds } : {}),
  };
  const body = {
    search_categories: {
      room_events: {
        search_term: term,
        keys: ["content.body"] as const,
        order_by: request.order ?? "rank",
        filter,
        event_context: {
          before_limit: 1,
          after_limit: 1,
          include_profile: true,
        },
      },
    },
  } as const;

  try {
    const response = await client.search(
      {
        body,
        ...(request.nextToken ? { next_batch: request.nextToken } : {}),
      },
      request.signal,
    );
    throwIfAborted(request.signal);
    const roomEvents = response.search_categories?.room_events;
    if (!roomEvents) return unavailableRoomSearchPage();
    const mapper = eventMapper(client, "search-failed");
    const blockedUserIds = ignoredUserIdsForClient(client);
    const records: MatrixSearchRecord[] = [];
    const seen = new Set<string>();
    for (const result of roomEvents.results ?? []) {
      if (!result.result) continue;
      const profiles = result.context?.profile_info;
      let event: MatrixSdkEvent;
      try {
        event = mapper(result.result);
      } catch {
        continue;
      }
      // Synapse cannot search ciphertext. Ignore an encrypted result rather
      // than decrypting server search context and accidentally broadening this
      // provider's security boundary.
      if (isEncryptedMatrixEvent(event)) continue;
      if (!eventVisibleUnderIgnorePolicy(event, blockedUserIds)) continue;
      const roomId = trimmedString(
        event.getRoomId() ?? result.result.room_id,
        1_024,
      );
      if (!roomId) continue;
      const room = roomForSearchEvent(client, roomId, profiles);
      const before = safeMapEvents(
        mapper,
        result.context?.events_before ?? [],
      )
        .filter(
          (contextEvent) =>
            !isEncryptedMatrixEvent(contextEvent) &&
            eventVisibleUnderIgnorePolicy(contextEvent, blockedUserIds),
        )
        .map((contextEvent) =>
          searchContextItem(
            normalizeMatrixEvent(
              contextEvent,
              roomForSearchEvent(
                client,
                contextEvent.getRoomId() ?? roomId,
                profiles,
              ),
              session.serverUrl,
              false,
              blockedUserIds,
            ),
          ),
        )
        .filter(
          (item): item is MatrixSearchContextItem => item !== undefined,
        );
      const after = safeMapEvents(
        mapper,
        result.context?.events_after ?? [],
      )
        .filter(
          (contextEvent) =>
            !isEncryptedMatrixEvent(contextEvent) &&
            eventVisibleUnderIgnorePolicy(contextEvent, blockedUserIds),
        )
        .map((contextEvent) =>
          searchContextItem(
            normalizeMatrixEvent(
              contextEvent,
              roomForSearchEvent(
                client,
                contextEvent.getRoomId() ?? roomId,
                profiles,
              ),
              session.serverUrl,
              false,
              blockedUserIds,
            ),
          ),
        )
        .filter(
          (item): item is MatrixSearchContextItem => item !== undefined,
        );
      const rank =
        typeof result.rank === "number" && Number.isFinite(result.rank)
          ? result.rank
          : undefined;
      const record = searchRecordFromMessage(
        normalizeMatrixEvent(
          event,
          room,
          session.serverUrl,
          false,
          blockedUserIds,
        ),
        event,
        "server",
        {
          ...(rank !== undefined ? { rank } : {}),
          ...((before.length || after.length)
            ? { context: { before, after } }
            : {}),
        },
      );
      if (!record || seen.has(record.eventId)) continue;
      const afterBound = finiteTimestamp(request.after);
      const beforeBound = finiteTimestamp(request.before);
      if (
        (afterBound !== undefined && record.timestamp < afterBound) ||
        (beforeBound !== undefined && record.timestamp >= beforeBound)
      ) {
        continue;
      }
      seen.add(record.eventId);
      records.push(record);
      if (records.length >= limit) break;
    }
    const nextToken = trimmedString(roomEvents.next_batch, 4_096);
    const total =
      typeof roomEvents.count === "number" &&
      Number.isFinite(roomEvents.count) &&
      roomEvents.count >= 0
        ? Math.floor(roomEvents.count)
        : undefined;
    return {
      records,
      ...(nextToken ? { nextToken } : {}),
      hasMore: Boolean(nextToken),
      ...(total !== undefined ? { total } : {}),
      highlights: (roomEvents.highlights ?? [])
        .filter((value): value is string => typeof value === "string")
        .slice(0, 50)
        .map((value) => value.slice(0, 200)),
      availability: "available",
    };
  } catch (error) {
    if (isAbortError(error, request.signal)) throw error;
    if (capabilitySearchError(error)) return unavailableRoomSearchPage();
    throw new MatrixGatewayError(
      "search-failed",
      "Messages could not be searched right now. Try again.",
      true,
    );
  }
}

function redactedTarget(event: MatrixSdkEvent): string | undefined {
  if (event.getType() !== "m.room.redaction") return undefined;
  const content = event.getContent();
  const target =
    event.getAssociatedId?.() ??
    (typeof content.redacts === "string" ? content.redacts : undefined);
  return target?.trim() || undefined;
}

/**
 * An m.replace can arrive on a different /messages page from its target.
 * Project it under the target event ID so an index upsert replaces stale
 * original plaintext without retaining either page or the edit event itself.
 */
function historicalEditSearchRecord(
  event: MatrixSdkEvent,
  room: MatrixSdkRoom,
  baseUrl: string,
): MatrixSearchRecord | undefined {
  const relation = normalizeMatrixRelation(event, room.roomId);
  if (relation?.kind !== "edit") return undefined;
  const replacementContent: Record<string, unknown> = {
    msgtype: "m.text",
    body: relation.body,
    ...(relation.formattedBody
      ? {
          format: "org.matrix.custom.html",
          formatted_body: relation.formattedBody,
        }
      : {}),
  };
  const encrypted = isEncryptedMatrixEvent(event);
  const projected: MatrixSdkEvent = {
    status: event.status,
    getId: () => relation.targetEventId,
    getTxnId: () => event.getTxnId?.(),
    getSender: () => event.getSender(),
    getRoomId: () => room.roomId,
    getTs: () => event.getTs(),
    getType: () => "m.room.message",
    getWireType: () => event.getWireType?.() ?? event.getType(),
    getContent: () => replacementContent,
    getOriginalContent: () => replacementContent,
    getUnsigned: () => event.getUnsigned?.() ?? {},
    getAssociatedId: () => undefined,
    isEncrypted: () => encrypted,
    isDecryptionFailure: () => false,
    isRedacted: () => false,
    getClearContent: () => (encrypted ? replacementContent : null),
  };
  return searchRecordFromMessage(
    normalizeMatrixEvent(projected, room, baseUrl),
    projected,
    "history",
  );
}

/** Fetches, decrypts, projects, and releases exactly one historical page. */
export async function scanMatrixRoomHistoryPage(
  client: MatrixSdkClient,
  session: MatrixSession,
  request: MatrixHistoryScanRequest,
): Promise<MatrixHistoryScanPage> {
  const room = requireRoom(client, request.roomId);
  if (!client.createMessagesRequest || !client.getEventMapper) {
    throw new MatrixGatewayError(
      "history-failed",
      "Older messages are not available in this environment.",
      false,
    );
  }
  throwIfAborted(request.signal);
  const limit = boundedInteger(
    request.limit,
    HISTORY_SCAN_PAGE_LIMIT,
    HISTORY_SCAN_PAGE_LIMIT,
  );
  try {
    const response = await awaitWithAbort(
      client.createMessagesRequest(
        request.roomId,
        request.fromToken ?? null,
        limit,
        "b",
      ),
      request.signal,
    );
    throwIfAborted(request.signal);
    const rawEvents = response.chunk ?? [];
    const mapper = eventMapper(client, "history-failed");
    const events = safeMapEvents(mapper, rawEvents);
    const initiallyBlockedUserIds = ignoredUserIdsForClient(client);
    await decryptMatrixEventsBounded(
      client,
      events.filter((event) =>
        eventVisibleUnderIgnorePolicy(event, initiallyBlockedUserIds),
      ),
    );
    throwIfAborted(request.signal);
    const blockedUserIds = ignoredUserIdsForClient(client);

    const recordsByEventId = new Map<string, MatrixSearchRecord>();
    const editedEventIds = new Set<string>();
    const redactedEventIds = new Set<string>();
    let decryptionFailureCount = 0;
    for (const event of events) {
      const eventIsRedacted = event.isRedacted?.() === true;
      if (eventIsRedacted) {
        const ownEventId = event.getId();
        if (ownEventId) redactedEventIds.add(ownEventId);
      }
      const redacted = redactedTarget(event);
      if (redacted) redactedEventIds.add(redacted);
      if (!eventVisibleUnderIgnorePolicy(event, blockedUserIds)) continue;
      if (
        isEncryptedMatrixEvent(event) &&
        (event.isDecryptionFailure?.() === true ||
          event.getClearContent?.() == null)
      ) {
        decryptionFailureCount += 1;
      }
      const editedRecord = eventIsRedacted
        ? undefined
        : historicalEditSearchRecord(event, room, session.serverUrl);
      if (editedRecord) {
        const existing = recordsByEventId.get(editedRecord.eventId);
        if (
          !existing ||
          !editedEventIds.has(editedRecord.eventId) ||
          editedRecord.timestamp > existing.timestamp
        ) {
          recordsByEventId.set(editedRecord.eventId, editedRecord);
          editedEventIds.add(editedRecord.eventId);
        }
        continue;
      }
      const record = searchRecordFromMessage(
        normalizeMatrixEvent(
          event,
          room,
          session.serverUrl,
          false,
          blockedUserIds,
        ),
        event,
        "history",
      );
      if (
        !record ||
        editedEventIds.has(record.eventId) ||
        recordsByEventId.has(record.eventId)
      ) {
        continue;
      }
      recordsByEventId.set(record.eventId, record);
    }

    const rawNextToken = trimmedString(response.end, 4_096);
    const nextToken =
      rawNextToken && rawNextToken !== request.fromToken
        ? rawNextToken
        : undefined;
    const complete = rawEvents.length === 0 || !nextToken;
    return {
      roomId: request.roomId,
      records: [...recordsByEventId.values()],
      ...(nextToken ? { nextToken } : {}),
      hasMore: !complete,
      complete,
      scannedEventCount: rawEvents.length,
      decryptionFailureCount,
      redactedEventIds: [...redactedEventIds],
    };
  } catch (error) {
    if (isAbortError(error, request.signal)) throw error;
    throw mapOperationError(error, "history-failed");
  }
}

function contextMessages(
  client: MatrixSdkClient,
  session: MatrixSession,
  room: MatrixSdkRoom,
  events: readonly MatrixSdkEvent[],
): readonly TimelineMessage[] {
  const blockedUserIds = ignoredUserIdsForClient(client);
  const privacyEvents = events.filter((event) =>
    eventVisibleUnderIgnorePolicy(event, blockedUserIds),
  );
  const messages = privacyEvents
    .map((event) =>
      normalizeMatrixEvent(
        event,
        room,
        session.serverUrl,
        false,
        blockedUserIds,
      ),
    )
    .filter((message): message is TimelineMessage => message !== null);
  const relations = privacyEvents
    .map((event) => normalizeMatrixRelation(event, room.roomId))
    .filter(
      (
        relation,
      ): relation is NonNullable<
        ReturnType<typeof normalizeMatrixRelation>
      > => relation !== null,
    );
  return deduplicateTimeline(
    projectNormalizedMatrixRelations(
      messages,
      relations,
      session.userId,
    ),
  );
}

/**
 * Loads the SDK's isolated event timeline and returns only a bounded window
 * around the target, suitable for insertion and focus by the controller.
 */
export async function loadMatrixEventContext(
  client: MatrixSdkClient,
  session: MatrixSession,
  request: MatrixEventContextRequest,
): Promise<MatrixEventContextPage> {
  const room = requireRoom(client, request.roomId);
  throwIfAborted(request.signal);
  const radius = boundedInteger(request.limit, 20, SEARCH_CONTEXT_LIMIT);
  const timelineSet = room.getUnfilteredTimelineSet?.();
  let timeline = timelineSet?.getTimelineForEvent?.(request.eventId) ?? null;
  const loadedTarget = room.findEventById?.(request.eventId);
  if (!timeline && loadedTarget) {
    const liveTimeline = room.getLiveTimeline();
    if (
      liveTimeline
        .getEvents()
        .some((event) => event.getId() === request.eventId)
    ) {
      timeline = liveTimeline;
    }
  }
  if (!timeline && timelineSet && client.getEventTimeline) {
    try {
      timeline = await awaitWithAbort(
        client.getEventTimeline(timelineSet, request.eventId),
        request.signal,
      );
    } catch (error) {
      if (isAbortError(error, request.signal)) throw error;
      throw mapOperationError(error, "history-failed");
    }
  }
  throwIfAborted(request.signal);
  if (!timeline) {
    if (!loadedTarget) {
      throw new MatrixGatewayError(
        "event-not-found",
        "That message is no longer available.",
        true,
      );
    }
    timeline = {
      getEvents: () => [loadedTarget],
    };
  }

  const allEvents = timeline.getEvents();
  const targetIndex = allEvents.findIndex(
    (event) => event.getId() === request.eventId,
  );
  if (targetIndex < 0) {
    throw new MatrixGatewayError(
      "event-not-found",
      "That message is no longer available.",
      true,
    );
  }
  const sliceStart = Math.max(0, targetIndex - radius);
  const sliceEnd = Math.min(allEvents.length, targetIndex + radius + 1);
  const selected = allEvents.slice(sliceStart, sliceEnd);
  const blockedUserIds = ignoredUserIdsForClient(client);
  await decryptMatrixEventsBounded(
    client,
    selected.filter((event) => !blockedUserIds.has(event.getSender() ?? "")),
  );
  throwIfAborted(request.signal);
  const messages = contextMessages(client, session, room, selected);
  const focusIndex = messages.findIndex(
    (message) => message.eventId === request.eventId,
  );
  if (focusIndex < 0) {
    throw new MatrixGatewayError(
      "event-not-found",
      "That event is not a displayable message.",
      true,
    );
  }
  const beforeToken = trimmedString(
    timeline.getPaginationToken?.("b"),
    4_096,
  );
  const afterToken = trimmedString(
    timeline.getPaginationToken?.("f"),
    4_096,
  );
  return {
    roomId: request.roomId,
    eventId: request.eventId,
    messages,
    focusIndex,
    ...(beforeToken ? { beforeToken } : {}),
    ...(afterToken ? { afterToken } : {}),
    hasMoreBefore: sliceStart > 0 || Boolean(beforeToken),
    hasMoreAfter: sliceEnd < allEvents.length || Boolean(afterToken),
  };
}

/** Searches the public room directory without mixing it into joined-room state. */
export async function searchMatrixPublicRooms(
  client: MatrixSdkClient,
  request: MatrixPublicRoomSearchRequest,
): Promise<MatrixPublicRoomSearchPage> {
  const term = safeSearchText(request.term).slice(0, SEARCH_TERM_MAX_LENGTH);
  if (!term) return { rooms: [], hasMore: false };
  if (!client.publicRooms) {
    throw new MatrixGatewayError(
      "directory-failed",
      "Public room search is not available on this server.",
      false,
    );
  }
  throwIfAborted(request.signal);
  const limit = boundedInteger(request.limit, 20, 50);
  try {
    const response = await awaitWithAbort(
      client.publicRooms({
        limit,
        ...(request.nextToken ? { since: request.nextToken } : {}),
        ...(request.server ? { server: request.server } : {}),
        filter: { generic_search_term: term },
      }),
      request.signal,
    );
    throwIfAborted(request.signal);
    const rooms = (response.chunk ?? []).flatMap((entry) => {
      const roomId = trimmedString(entry.room_id, 1_024);
      if (!roomId || isNonChatRoomType(entry.room_type)) return [];
      const canonicalAlias = trimmedString(entry.canonical_alias, 255);
      const name =
        trimmedString(entry.name, 255) || canonicalAlias || roomId;
      const topic = trimmedString(entry.topic, 2_000);
      const rawAvatarMxcUrl = trimmedString(entry.avatar_url, 2_048);
      const avatarMxcUrl = isMatrixContentUri(rawAvatarMxcUrl)
        ? rawAvatarMxcUrl
        : undefined;
      const avatarUrl = avatarMxcUrl
        ? client.mxcUrlToHttp?.(
            avatarMxcUrl,
            48,
            48,
            "crop",
            false,
            false,
            true,
          ) ?? undefined
        : undefined;
      const memberCount =
        typeof entry.num_joined_members === "number" &&
        Number.isFinite(entry.num_joined_members) &&
        entry.num_joined_members >= 0
          ? Math.floor(entry.num_joined_members)
          : undefined;
      const localRoom = client.getRoom(roomId);
      const encrypted = localRoom?.hasEncryptionStateEvent
        ? localRoom.hasEncryptionStateEvent?.() === true
        : undefined;
      return [
        {
          roomId,
          name,
          ...(canonicalAlias ? { canonicalAlias } : {}),
          ...(topic ? { topic } : {}),
          ...(avatarUrl ? { avatarUrl } : {}),
          ...(avatarMxcUrl ? { avatarMxcUrl } : {}),
          ...(memberCount !== undefined ? { memberCount } : {}),
          ...(encrypted !== undefined ? { encrypted } : {}),
        },
      ];
    });
    const nextToken = trimmedString(response.next_batch, 4_096);
    const total =
      typeof response.total_room_count_estimate === "number" &&
      Number.isFinite(response.total_room_count_estimate) &&
      response.total_room_count_estimate >= 0
        ? Math.floor(response.total_room_count_estimate)
        : undefined;
    return {
      rooms,
      ...(nextToken ? { nextToken } : {}),
      hasMore: Boolean(nextToken),
      ...(total !== undefined ? { total } : {}),
    };
  } catch (error) {
    if (isAbortError(error, request.signal)) throw error;
    throw mapOperationError(error, "directory-failed");
  }
}

export function conversationsForClient(
  client: MatrixSdkClient,
  session: MatrixSession,
): readonly Conversation[] {
  return client
    .getRooms()
    .filter(isMatrixChat)
    .map((room) =>
      normalizeMatrixRoom(room, client, session.serverUrl, session.userId),
    );
}

function requireRoom(client: MatrixSdkClient, roomId: string): MatrixSdkRoom {
  const room = client.getRoom(roomId);
  if (!room) {
    throw new MatrixGatewayError(
      "room-not-found",
      "This conversation is no longer available.",
      false,
    );
  }
  return room;
}

export function timelineForRoom(
  client: MatrixSdkClient,
  session: MatrixSession,
  roomId: string,
  deduplicator: MatrixEventDeduplicator,
): readonly TimelineMessage[] {
  const room = requireRoom(client, roomId);
  return timelineForSdkRoom(client, session, room, deduplicator);
}

export function timelineForSdkRoom(
  client: MatrixSdkClient,
  session: MatrixSession,
  room: MatrixSdkRoom,
  deduplicator: MatrixEventDeduplicator,
): readonly TimelineMessage[] {
  const roomId = room.roomId;
  const blockedUserIds = ignoredUserIdsForClient(client);
  const events = room
    .getLiveTimeline()
    .getEvents()
    .filter((event) => eventVisibleUnderIgnorePolicy(event, blockedUserIds));
  const contextRevision = roomProjectionContextRevision(
    room,
    session.serverUrl,
  );
  const previous = roomTimelineProjectionCaches.get(room);
  const cache =
    previous &&
    sameProjectionRevision(previous.contextRevision, contextRevision)
      ? previous
      : {
          contextRevision,
          entries: new Map<MatrixSdkEvent, CachedEventProjection>(),
        };
  const nextEntries = new Map<MatrixSdkEvent, CachedEventProjection>();
  const messages: TimelineMessage[] = [];
  const relations: NonNullable<CachedEventProjection["relation"]>[] = [];
  for (const event of events) {
    const revision = eventProjectionRevision(client, event, room);
    const cached = cache.entries.get(event);
    const projection =
      cached && sameProjectionRevision(cached.revision, revision)
        ? cached
        : {
            revision,
            message: normalizeClientEvent(
              client,
              event,
              room,
              session.serverUrl,
            ),
            relation: normalizeMatrixRelation(event, roomId),
          };
    nextEntries.set(event, projection);
    if (projection.message) messages.push(projection.message);
    if (projection.relation) relations.push(projection.relation);
  }
  cache.entries = nextEntries;
  roomTimelineProjectionCaches.set(room, cache);
  const deduplicated = deduplicateTimeline(
    projectNormalizedMatrixRelations(
      messages,
      relations,
      session.userId,
    ),
  );
  const withReadReceipts = projectReadReceipts(
    deduplicated,
    room,
    session.userId,
    session.serverUrl,
    blockedUserIds,
  );
  withReadReceipts.forEach((message) =>
    deduplicator.remember(roomId, message.eventId),
  );
  return withReadReceipts;
}

/**
 * Teams-style receipts are deliberately compact: each public receipt is shown
 * once, beneath the newest outgoing message known to have been read by that
 * participant. We never render a trailing receipt marker after every incoming
 * event as Element does. Private receipts are not exposed by the SDK here.
 */
function projectReadReceipts(
  messages: readonly TimelineMessage[],
  room: MatrixSdkRoom,
  currentUserId: string,
  baseUrl: string,
  blockedUserIds: ReadonlySet<string> = new Set(),
): readonly TimelineMessage[] {
  if (!room.hasUserReadEvent || messages.length === 0) return messages;
  const outgoing = messages.filter(
    (message) =>
      message.senderId === currentUserId &&
      Boolean(message.eventId) &&
      message.deliveryState === "sent" &&
      message.kind !== "redacted" && message.kind !== "membership",
  );
  if (outgoing.length === 0) return messages;

  const participants = (room.getJoinedMembers?.() ?? room.getMembers?.() ?? [])
    .filter(
      (member) =>
        member.userId !== currentUserId &&
        !blockedUserIds.has(member.userId) &&
        (member.membership === undefined || member.membership === "join"),
    )
    .slice(0, RECEIPT_MEMBER_LIMIT);
  if (participants.length === 0) return messages;

  const receiptsByEventId = new Map<string, MessageReadReceipt[]>();
  for (const participant of participants) {
    const recipient = receiptRecipient(participant, room, baseUrl);
    for (let index = outgoing.length - 1; index >= 0; index -= 1) {
      const message = outgoing[index];
      if (!message?.eventId) continue;
      let hasRead = false;
      try {
        hasRead = room.hasUserReadEvent(participant.userId, message.eventId) === true;
      } catch {
        // Receipt state is auxiliary. A homeserver/SDK discrepancy must never
        // interrupt timeline rendering or claim a read state we cannot prove.
      }
      if (!hasRead) continue;
      const existing = receiptsByEventId.get(message.eventId) ?? [];
      receiptsByEventId.set(message.eventId, [...existing, recipient]);
      break;
    }
  }

  if (receiptsByEventId.size === 0) return messages;
  return messages.map((message) => {
    if (!message.eventId) return message;
    const readBy = receiptsByEventId.get(message.eventId);
    return readBy?.length ? { ...message, readBy } : message;
  });
}

function receiptRecipient(
  member: MatrixSdkMember,
  room: MatrixSdkRoom,
  baseUrl: string,
): MessageReadReceipt {
  let avatarUrl = resolvedMatrixRoomMemberAvatar(room, member.userId);
  if (!avatarUrl) {
    try {
      avatarUrl =
        member.getAvatarUrl?.(baseUrl, 28, 28, "crop", false, false) ??
        undefined;
    } catch {
      // A malformed avatar must not affect a read receipt.
    }
  }
  const readAt = publicReceiptTimestamp(room, member.userId);
  return {
    userId: member.userId,
    name: member.name ?? member.rawDisplayName ?? member.userId,
    ...(avatarUrl ? { avatarUrl } : {}),
    ...(readAt !== undefined ? { readAt } : {}),
  };
}

function publicReceiptTimestamp(
  room: MatrixSdkRoom,
  userId: string,
): number | undefined {
  try {
    const timestamp = room.getLastUnthreadedReceiptFor?.(userId)?.ts;
    return typeof timestamp === "number" && Number.isFinite(timestamp)
      ? timestamp
      : undefined;
  } catch {
    // Receipt details are supplementary. Never block rendering because a
    // homeserver or SDK does not expose the timestamp for a public receipt.
    return undefined;
  }
}

export async function paginateRoom(
  client: MatrixSdkClient,
  session: MatrixSession,
  roomId: string,
  limit: number,
  deduplicator: MatrixEventDeduplicator,
): Promise<TimelinePage> {
  const room = requireRoom(client, roomId);
  if (!client.paginateEventTimeline) {
    throw new MatrixGatewayError(
      "history-failed",
      "Older messages are not available in this environment.",
      false,
    );
  }

  const timeline = room.getLiveTimeline();
  const eventsBefore = timeline.getEvents();
  const beforeReferences = new Set(eventsBefore);
  const beforeEventIds = new Set(
    eventsBefore
      .map((event) => event.getId())
      .filter((eventId): eventId is string => Boolean(eventId)),
  );
  try {
    const hasMore = await client.paginateEventTimeline(timeline, {
      backwards: true,
      limit: Math.max(1, Math.min(100, Math.floor(limit))),
    });
    const allEvents = timeline.getEvents();
    const newEvents = allEvents.filter((event) => {
      if (beforeReferences.has(event)) return false;
      const eventId = event.getId();
      return !eventId || !beforeEventIds.has(eventId);
    });
    const blockedUserIds = ignoredUserIdsForClient(client);
    await decryptMatrixEventsBounded(
      client,
      newEvents.filter(
        (event) => !blockedUserIds.has(event.getSender() ?? ""),
      ),
    );

    // Return the complete refreshed projection. Relations can cross page
    // boundaries: notably, a reply already loaded in the newer page becomes
    // jumpable only when its target arrives in this older page.
    const messages = timelineForRoom(
      client,
      session,
      roomId,
      deduplicator,
    );
    return { roomId, messages, hasMore };
  } catch (error) {
    throw mapOperationError(error, "history-failed");
  }
}

export async function retryMatrixDecryption(
  client: MatrixSdkClient,
  session: MatrixSession,
  roomId: string,
  eventId: string | undefined,
  deduplicator: MatrixEventDeduplicator,
): Promise<readonly TimelineMessage[]> {
  const room = requireRoom(client, roomId);
  const events = room.getLiveTimeline().getEvents();
  const blockedUserIds = ignoredUserIdsForClient(client);
  const selected = eventId
    ? events.filter(
        (event) =>
          event.getId() === eventId &&
          !blockedUserIds.has(event.getSender() ?? ""),
      )
    : events.filter(
        (event) =>
          isEncryptedMatrixEvent(event) &&
          !blockedUserIds.has(event.getSender() ?? ""),
      );
  if (
    selected.length === 0 ||
    (eventId !== undefined && !selected.some(isEncryptedMatrixEvent))
  ) {
    throw new MatrixGatewayError(
      "event-not-found",
      "This secure message is no longer loaded.",
      false,
    );
  }
  await decryptMatrixEventsBounded(client, selected, {
    retryFailures: true,
  });
  return timelineForRoom(client, session, roomId, deduplicator);
}

async function encryptionEnabledForRoom(
  client: MatrixSdkClient,
  room: MatrixSdkRoom,
): Promise<boolean> {
  // Room state and the crypto store are independent signals during sync. Treat
  // either affirmative answer as irreversible so a transiently stale crypto
  // response can never downgrade an encrypted room to clear media.
  if (room.hasEncryptionStateEvent?.() === true) return true;
  const crypto = client.getCrypto?.();
  if (!crypto) return false;
  try {
    return await crypto.isEncryptionEnabledInRoom(room.roomId);
  } catch {
    throw new MatrixGatewayError(
      "crypto-unavailable",
      "Delima could not confirm this conversation's encryption state.",
      true,
    );
  }
}

function uniqueMemberLookup(
  room: MatrixSdkRoom,
  ownId: string | null,
  blocked: ReadonlySet<string>,
): {
  byLocalpart: Map<string, MatrixSdkMember | null>;
  byDisplayName: Map<string, MatrixSdkMember | null>;
} {
  const byLocalpart = new Map<string, MatrixSdkMember | null>();
  const byDisplayName = new Map<string, MatrixSdkMember | null>();
  const members = room.getJoinedMembers?.() ?? room.getMembers?.() ?? [];
  for (const member of members) {
    if (!member.userId || member.userId === ownId || blocked.has(member.userId)) continue;
    if (member.membership && member.membership !== "join") continue;
    const colon = member.userId.indexOf(":");
    if (colon > 1) {
      const localpart = member.userId.slice(1, colon).toLowerCase();
      byLocalpart.set(localpart, byLocalpart.has(localpart) ? null : member);
    }
    const rawName = (member.name || member.rawDisplayName || "").trim();
    if (rawName && !/\s/u.test(rawName)) {
      const key = rawName.toLowerCase();
      byDisplayName.set(key, byDisplayName.has(key) ? null : member);
    }
  }
  return { byLocalpart, byDisplayName };
}

// Resolve full Matrix IDs (@user:server) and unambiguous @username tokens against
// the room at send time, before adding any quoted reply fallback.
export function messageMentions(client: MatrixSdkClient, room: MatrixSdkRoom, body: string) {
  if (!body.includes("@")) return;
  const blocked = ignoredUserIdsForClient(client);
  const ownId = client.getUserId();
  let shortLookup: ReturnType<typeof uniqueMemberLookup> | undefined;
  const userIds = new Set<string>();
  let formatted = "";
  let offset = 0;
  const tokens = /(?:^|[\s([{])(@[^\s@:,!?()[\]{}]+(?::(?:\[[\da-fA-F:.]+\]|[\w.-]*[\w-])(?::\d+)?)?)(?=$|[\s.,!?;:)}\]])/gu;
  for (const match of body.matchAll(tokens)) {
    const token = match[1];
    let member: MatrixSdkMember | null | undefined;
    if (token.includes(":")) {
      if (token === ownId || blocked.has(token)) continue;
      member = room.getMember?.(token);
      if (!member || (member.membership && member.membership !== "join")) continue;
    } else {
      shortLookup ??= uniqueMemberLookup(room, ownId, blocked);
      const handle = token.slice(1).toLowerCase();
      member = shortLookup.byLocalpart.get(handle) ?? shortLookup.byDisplayName.get(handle);
      if (!member) continue;
    }
    const id = member.userId;
    const end = match.index + match[0].length;
    formatted += escapeMessageText(body.slice(offset, end - token.length));
    const name = member.name || member.rawDisplayName || id;
    const label = name.startsWith("@") ? name : `@${name}`;
    formatted += `<a href="https://matrix.to/#/${encodeURIComponent(id)}">${escapeMessageText(label)}</a>`;
    offset = end;
    userIds.add(id);
  }
  if (!userIds.size) return;
  return {
    "m.mentions": { user_ids: [...userIds] },
    format: "org.matrix.custom.html",
    formatted_body: formatted + escapeMessageText(body.slice(offset)),
  };
}

function escapeMessageText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\n", "<br>");
}

export async function sendMatrixMessage(
  client: MatrixSdkClient,
  request: SendMessageRequest,
  transactionId: string,
): Promise<SendMessageResult> {
  if (!request.body.trim()) {
    throw new MatrixGatewayError(
      "invalid-message",
      "Enter a message before sending.",
      true,
    );
  }
  const room = requireRoom(client, request.roomId);
  if (!client.sendEvent) {
    throw new MatrixGatewayError(
      "send-failed",
      "Messages cannot be sent in this environment.",
      false,
    );
  }
  if (request.body.includes("@") && room.membersLoaded && !room.membersLoaded()) {
    await room.loadMembersIfNeeded?.().catch(() => undefined);
  }
  const content: Record<string, unknown> = {
    msgtype: "m.text",
    ...messageMentions(client, room, request.body),
    body: request.replyTo
      ? `${request.replyTo.body
          .split("\n")
          .map((line) => `> <${request.replyTo!.senderId}> ${line}`)
          .join("\n")}\n\n${request.body}`
      : request.body,
    ...(request.replyTo
      ? {
          "m.relates_to": {
            "m.in_reply_to": { event_id: request.replyTo.eventId },
          },
        }
      : {}),
    ...(request.formattedBody
      ? {
          format: "org.matrix.custom.html",
          formatted_body: request.formattedBody,
        }
      : {}),
  };
  try {
    const response = await client.sendEvent(
      request.roomId,
      "m.room.message",
      content,
      transactionId,
    );
    return { eventId: response.event_id, transactionId };
  } catch (error) {
    throw new MatrixSendError(
      transactionId,
      mapOperationError(error, "send-failed"),
    );
  }
}

/** Keep typing state short-lived; the homeserver expires a true state itself. */
export async function sendMatrixTyping(
  client: MatrixSdkClient,
  roomId: string,
  isTyping: boolean,
): Promise<void> {
  requireRoom(client, roomId);
  if (!client.sendTyping) return;
  try {
    await client.sendTyping(roomId, isTyping, isTyping ? 5_000 : 0);
  } catch (error) {
    throw mapOperationError(error, "send-failed");
  }
}

function requireEvent(
  client: MatrixSdkClient,
  roomId: string,
  eventId: string,
): MatrixSdkEvent {
  const room = requireRoom(client, roomId);
  const event = room.findEventById?.(eventId);
  if (!event) {
    throw new MatrixGatewayError(
      "event-not-found",
      "That message is not currently available.",
      true,
    );
  }
  return event;
}

export async function editMatrixMessage(
  client: MatrixSdkClient,
  request: EditMessageRequest,
  transactionId: string,
): Promise<SendMessageResult> {
  const body = request.body.trim();
  if (!body) {
    throw new MatrixGatewayError(
      "invalid-message",
      "An edited message cannot be empty.",
      true,
    );
  }
  const original = requireEvent(client, request.roomId, request.eventId);
  const room = requireRoom(client, request.roomId);
  if (body.includes("@") && room.membersLoaded && !room.membersLoaded()) {
    await room.loadMembersIfNeeded?.().catch(() => undefined);
  }
  const mentions = messageMentions(client, room, body);
  const previous = original.getContent()["m.mentions"] as { user_ids?: unknown } | undefined;
  const previousIds = new Set(Array.isArray(previous?.user_ids) ? previous.user_ids : []);
  if (!client.sendEvent) {
    throw new MatrixGatewayError(
      "relation-failed",
      "Message editing is not available in this environment.",
      false,
    );
  }
  try {
    const response = await client.sendEvent(
      request.roomId,
      "m.room.message",
      {
        msgtype: "m.text",
        body: `* ${body}`,
        ...(mentions || previousIds.size ? {
          "m.mentions": { user_ids: mentions?.["m.mentions"].user_ids.filter((id) => !previousIds.has(id)) ?? [] },
        } : {}),
        "m.new_content": { msgtype: "m.text", body, ...mentions },
        "m.relates_to": {
          rel_type: "m.replace",
          event_id: request.eventId,
        },
      },
      transactionId,
    );
    return { eventId: response.event_id, transactionId };
  } catch (error) {
    throw mapOperationError(error, "relation-failed");
  }
}

export async function redactMatrixEvent(
  client: MatrixSdkClient,
  request: RedactMessageRequest,
  transactionId: string,
): Promise<SendMessageResult> {
  requireEvent(client, request.roomId, request.eventId);
  if (!client.redactEvent) {
    throw new MatrixGatewayError(
      "relation-failed",
      "Message removal is not available in this environment.",
      false,
    );
  }
  try {
    const response = await client.redactEvent(
      request.roomId,
      request.eventId,
      transactionId,
      request.reason?.trim() ? { reason: request.reason.trim() } : undefined,
    );
    return { eventId: response.event_id, transactionId };
  } catch (error) {
    throw mapOperationError(error, "relation-failed");
  }
}

export async function sendMatrixReaction(
  client: MatrixSdkClient,
  request: SendReactionRequest,
  transactionId: string,
): Promise<SendMessageResult> {
  const key = request.key.trim();
  if (!key || Array.from(key).length > 64) {
    throw new MatrixGatewayError(
      "invalid-message",
      "Choose a valid reaction.",
      true,
    );
  }
  requireEvent(client, request.roomId, request.eventId);
  if (!client.sendEvent) {
    throw new MatrixGatewayError(
      "relation-failed",
      "Reactions are not available in this environment.",
      false,
    );
  }
  try {
    const response = await client.sendEvent(
      request.roomId,
      "m.reaction",
      {
        "m.relates_to": {
          rel_type: "m.annotation",
          event_id: request.eventId,
          key,
        },
      },
      transactionId,
    );
    return { eventId: response.event_id, transactionId };
  } catch (error) {
    throw mapOperationError(error, "relation-failed");
  }
}

export async function sendMatrixAttachment(
  client: MatrixSdkClient,
  request: SendAttachmentRequest,
  transactionId: string,
  beforeSend?: () => void,
): Promise<SendMessageResult> {
  const room = requireRoom(client, request.roomId);
  if (!client.uploadContent || !client.sendEvent) {
    throw new MatrixGatewayError(
      "media-failed",
      "Attachments are not available in this environment.",
      false,
    );
  }
  const declared = validateAttachment({
    name: request.name,
    size: request.file.size,
    type: request.mimeType,
  });
  const intrinsic = request.file.type
    ? validateAttachment({
        name: request.name,
        size: request.file.size,
        type: request.file.type,
      })
    : declared;
  if (
    !declared.ok ||
    !intrinsic.ok ||
    declared.kind !== request.kind ||
    intrinsic.mimeType !== declared.mimeType
  ) {
    throw new MatrixGatewayError(
      "media-invalid",
      !declared.ok
        ? declared.message
        : !intrinsic.ok
          ? intrinsic.message
          : "The attachment type does not match the selected file.",
      true,
    );
  }
  const name = sanitizeAttachmentName(request.name);
  const mimeType = declared.mimeType;
  const encrypted = await encryptionEnabledForRoom(client, room);
  try {
    let uploaded: { readonly content_uri: string };
    let fileInfo: Record<string, unknown> | undefined;
    if (encrypted) {
      const payload = await encryptAttachmentPayload(
        await request.file.arrayBuffer(),
      );
      uploaded = await client.uploadContent(
        new Blob([payload.data], { type: "application/octet-stream" }),
        {
          type: "application/octet-stream",
          includeFilename: false,
          abortController: request.abortController,
          progressHandler: (progress) =>
            request.onProgress?.(progress.loaded, progress.total),
        },
      );
      fileInfo = { ...payload.info, url: uploaded.content_uri };
    } else {
      uploaded = await client.uploadContent(request.file, {
        name,
        type: mimeType,
        includeFilename: true,
        abortController: request.abortController,
        progressHandler: (progress) =>
          request.onProgress?.(progress.loaded, progress.total),
      });
    }
    if (!isMatrixContentUri(uploaded.content_uri)) {
      throw new MatrixGatewayError(
        "media-failed",
        "The server returned an invalid attachment address.",
        true,
      );
    }
    beforeSend?.();
    if (request.abortController?.signal.aborted) {
      throw request.abortController.signal.reason instanceof Error
        ? request.abortController.signal.reason
        : new DOMException("The attachment upload was cancelled.", "AbortError");
    }
    const voice = request.kind === "audio" && Number.isFinite(request.voiceDurationMs) && request.voiceDurationMs! > 0;
    const info = {
      mimetype: mimeType,
      size: request.file.size,
      ...(request.width !== undefined ? { w: request.width } : {}),
      ...(request.height !== undefined ? { h: request.height } : {}),
      ...(voice ? { duration: request.voiceDurationMs } : {}),
    };
    const response = await client.sendEvent(
      request.roomId,
      "m.room.message",
      {
        msgtype: `m.${request.kind}`,
        body: name,
        filename: name,
        info,
        ...(voice ? { "org.matrix.msc3245.voice": {}, "org.matrix.msc1767.audio": { duration: request.voiceDurationMs } } : {}),
        ...(fileInfo ? { file: fileInfo } : { url: uploaded.content_uri }),
      },
      transactionId,
    );
    return { eventId: response.event_id, transactionId };
  } catch (error) {
    if (request.abortController?.signal.aborted) {
      throw new MatrixGatewayError(
        "media-failed",
        "The attachment upload was cancelled.",
        true,
      );
    }
    throw mapOperationError(error, "media-failed");
  }
}

const MAX_ATTACHMENT_DOWNLOAD_BYTES = 100 * 1024 * 1024;

function attachmentTooLargeError(): MatrixGatewayError {
  return new MatrixGatewayError(
    "media-invalid",
    "This attachment is too large to open safely in the browser.",
    false,
  );
}

function declaredContentLength(response: Response): number | undefined {
  const value = response.headers.get("content-length")?.trim();
  if (!value || !/^\d+$/.test(value)) return undefined;
  const length = Number(value);
  return Number.isSafeInteger(length) ? length : Number.POSITIVE_INFINITY;
}

/**
 * Reads a response without ever allowing an untrusted body to be buffered past
 * the supplied limit. Content-Length is only an early-rejection hint: the
 * streamed byte count remains authoritative because servers may omit or lie
 * about the header.
 */
export async function readBoundedResponseBody(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new TypeError("The response byte limit must be a non-negative safe integer.");
  }
  const body = response.body;
  if (signal?.aborted) {
    void body?.cancel(signal.reason).catch(() => {
      // The abort remains authoritative even if transport cleanup fails.
    });
    throw signal.reason ?? new Error("The download was aborted.");
  }
  if (!body) return new Uint8Array(0);

  const reader = body.getReader();
  const cancel = () => {
    void reader.cancel(signal?.reason).catch(() => {
      // Cancellation is cleanup; the original abort remains authoritative.
    });
  };
  signal?.addEventListener("abort", cancel, { once: true });

  try {
    const declaredLength = declaredContentLength(response);
    if (declaredLength !== undefined && declaredLength > maxBytes) {
      void reader.cancel().catch(() => {
        // Preserve the stable size-limit error if transport cleanup fails.
      });
      throw attachmentTooLargeError();
    }

    const chunks: Uint8Array<ArrayBufferLike>[] = [];
    let receivedBytes = 0;
    while (true) {
      if (signal?.aborted) {
        throw signal.reason ?? new Error("The download was aborted.");
      }
      const { done, value } = await reader.read();
      if (signal?.aborted) {
        throw signal.reason ?? new Error("The download was aborted.");
      }
      if (done) break;
      if (!value.byteLength) continue;
      if (value.byteLength > maxBytes - receivedBytes) {
        void reader.cancel().catch(() => {
          // Preserve the stable size-limit error if transport cleanup fails.
        });
        throw attachmentTooLargeError();
      }
      chunks.push(value);
      receivedBytes += value.byteLength;
    }

    const bytes = new Uint8Array(receivedBytes);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export async function downloadMatrixAttachment(
  client: MatrixSdkClient,
  request: DownloadAttachmentRequest,
  fetcher: typeof fetch = fetch,
): Promise<Blob> {
  const room = requireRoom(client, request.roomId);
  const attachment = request.attachment;
  const encryptedRoom = await encryptionEnabledForRoom(client, room);
  const mustHaveEncryptedFile =
    attachment.encryptionProvenance === "encrypted-event" ||
    attachment.encryptionProvenance === "unexpected-clear-event" ||
    (encryptedRoom &&
      attachment.encryptionProvenance !== "pre-encryption-event");
  if (mustHaveEncryptedFile && !attachment.encryptedFile) {
    throw new MatrixGatewayError(
      "media-invalid",
      "This secure conversation contains an attachment without encryption information.",
      false,
    );
  }
  const mxcUrl = attachment.encryptedFile?.url ?? attachment.mxcUrl;
  if (!isMatrixContentUri(mxcUrl) || !client.mxcUrlToHttp) {
    throw new MatrixGatewayError(
      "media-invalid",
      "This attachment does not have a valid Matrix media address.",
      false,
    );
  }
  if (
    attachment.encryptedFile &&
    !isUsableEncryptedFile(attachment.encryptedFile)
  ) {
    throw new MatrixGatewayError(
      "media-invalid",
      "This encrypted attachment has invalid security information.",
      false,
    );
  }
  const url = client.mxcUrlToHttp(
    mxcUrl,
    undefined,
    undefined,
    undefined,
    false,
    true,
    true,
  );
  if (!url) {
    throw new MatrixGatewayError(
      "media-failed",
      "The attachment address could not be resolved.",
      true,
    );
  }
  try {
    const fetchMedia = (token?: string | null) => fetcher(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      redirect: "follow",
      signal: request.signal,
    });
    const token = client.getAccessToken?.();
    let response = await fetchMedia(token);
    if (response.status === 401 && token && client.whoami) {
      await response.body?.cancel().catch(() => undefined);
      await client.whoami();
      const refreshed = client.getAccessToken?.();
      if (refreshed && refreshed !== token) response = await fetchMedia(refreshed);
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {
        // Preserve the stable transfer error if response cleanup fails.
      });
      throw new Error("media-download-failed");
    }
    const bytes = await readBoundedResponseBody(
      response,
      MAX_ATTACHMENT_DOWNLOAD_BYTES,
      request.signal,
    );
    if (!attachment.encryptedFile) {
      return new Blob([bytes], { type: attachment.mimeType });
    }
    const plain = await decryptAttachmentPayload(
      bytes.buffer,
      attachment.encryptedFile,
    );
    return new Blob([plain], { type: attachment.mimeType });
  } catch (error) {
    throw mapOperationError(error, "media-failed");
  }
}

export async function searchMatrixUsers(
  client: MatrixSdkClient,
  query: string,
  limit = 20,
  signal?: AbortSignal,
): Promise<readonly UserDirectoryResult[]> {
  const term = query.trim();
  if (term.length < 2) return [];
  throwIfAborted(signal);
  if (!client.searchUserDirectory) {
    throw new MatrixGatewayError(
      "directory-failed",
      "People search is not available on this server.",
      false,
    );
  }
  try {
    const response = await awaitWithAbort(
      client.searchUserDirectory({
        term,
        limit: Math.max(1, Math.min(50, Math.floor(limit))),
      }),
      signal,
    );
    throwIfAborted(signal);
    const blockedUserIds = ignoredUserIdsForClient(client);
    return response.results.flatMap((result) =>
      typeof result.user_id === "string" &&
      result.user_id.startsWith("@") &&
      !blockedUserIds.has(result.user_id)
        ? [
            {
              userId: result.user_id,
              ...(result.display_name?.trim()
                ? { displayName: result.display_name.trim() }
                : {}),
              ...(isMatrixContentUri(result.avatar_url)
                ? { avatarMxcUrl: result.avatar_url }
                : {}),
            },
          ]
        : [],
    );
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    throw mapOperationError(error, "directory-failed");
  }
}

export async function createMatrixConversation(
  client: MatrixSdkClient,
  request: CreateConversationRequest,
): Promise<string> {
  if (!client.createRoom) {
    throw new MatrixGatewayError(
      "room-create-failed",
      "Conversation creation is not available on this server.",
      false,
    );
  }
  const invite = Array.from(
    new Set(request.inviteUserIds.map((id) => id.trim()).filter(Boolean)),
  ).slice(0, 100);
  if (invite.some((userId) => ignoredUserIdsForClient(client).has(userId))) {
    throw new MatrixGatewayError(
      "privacy-blocked",
      "Unblock this person before starting a conversation with them.",
      true,
    );
  }
  if (request.direct && invite.length !== 1) {
    throw new MatrixGatewayError(
      "room-create-failed",
      "Choose one person for a direct conversation.",
      true,
    );
  }
  try {
    const response = await client.createRoom({
      preset: "private_chat",
      visibility: "private",
      is_direct: request.direct,
      invite,
      ...(request.name?.trim() ? { name: request.name.trim().slice(0, 255) } : {}),
      ...(request.topic?.trim()
        ? { topic: request.topic.trim().slice(0, 1_000) }
        : {}),
      ...(request.encrypted
        ? {
            initial_state: [
              {
                type: "m.room.encryption",
                state_key: "",
                content: { algorithm: "m.megolm.v1.aes-sha2" },
              },
            ],
          }
        : {}),
    });
    return response.room_id;
  } catch (error) {
    throw mapOperationError(error, "room-create-failed");
  }
}

export async function inviteMatrixUser(
  client: MatrixSdkClient,
  roomId: string,
  userId: string,
): Promise<void> {
  requireRoom(client, roomId);
  const normalizedUserId = userId.trim();
  if (ignoredUserIdsForClient(client).has(normalizedUserId)) {
    throw new MatrixGatewayError(
      "privacy-blocked",
      "Unblock this person before inviting them.",
      true,
    );
  }
  if (!client.invite || !userId.trim().startsWith("@")) {
    throw new MatrixGatewayError(
      "membership-failed",
      "Enter a complete Matrix account address to invite.",
      true,
    );
  }
  try {
    await client.invite(roomId, normalizedUserId);
  } catch (error) {
    throw mapOperationError(error, "membership-failed");
  }
}

export async function updateMatrixInvitation(
  client: MatrixSdkClient,
  roomId: string,
  accept: boolean,
): Promise<void> {
  try {
    if (accept) {
      if (!client.joinRoom) throw new Error("join-unavailable");
      await client.joinRoom(roomId);
    } else {
      const room = requireRoom(client, roomId);
      if (!client.leave) throw new Error("leave-unavailable");
      await client.leave(room.roomId);
    }
  } catch (error) {
    throw mapOperationError(error, "membership-failed");
  }
}

export async function joinMatrixRoom(client: MatrixSdkClient, address: string): Promise<string> {
  const room = address.trim();
  if (room.length > 255 || !/^(?:#[^\s:]+:[^\s]+|![^\s!]+)$/u.test(room) || !client.joinRoom) {
    throw new MatrixGatewayError("membership-failed", "Enter a valid Matrix room alias or room ID.", true);
  }
  try {
    return (await client.joinRoom(room)).roomId;
  } catch (error) {
    throw mapOperationError(error, "membership-failed");
  }
}

export async function setMatrixRoomMuted(
  client: MatrixSdkClient,
  roomId: string,
  muted: boolean,
): Promise<void> {
  requireRoom(client, roomId);
  if (!client.setRoomMutePushRule) {
    throw new MatrixGatewayError(
      "membership-failed",
      "Room notification settings are not available on this server.",
      false,
    );
  }
  try {
    await client.setRoomMutePushRule("global", roomId, muted);
  } catch (error) {
    throw mapOperationError(error, "membership-failed");
  }
}

export async function sendMatrixReadReceipt(
  client: MatrixSdkClient,
  roomId: string,
  eventId: string,
  privateReceipt = false,
): Promise<void> {
  const room = requireRoom(client, roomId);
  const event = room.findEventById?.(eventId);
  if (!event) {
    throw new MatrixGatewayError(
      "event-not-found",
      "That message is not currently loaded.",
      true,
    );
  }
  if (!client.setRoomReadMarkers && !client.sendReadReceipt) {
    throw new MatrixGatewayError(
      "receipt-failed",
      "Your read position could not be updated.",
      false,
    );
  }
  try {
    if (privateReceipt) {
      // m.read.private updates the account's unread position without exposing
      // a public receipt to any participant in a shared room.
      if (client.sendReadReceipt) {
        await client.sendReadReceipt(event, "m.read.private", true);
      }
      return;
    }
    if (client.setRoomReadMarkers) {
      // Keep m.fully_read and the public read receipt aligned for the main timeline.
      await client.setRoomReadMarkers(roomId, eventId, event);
    } else {
      // Main-timeline receipts are intentionally unthreaded in Phase 1.
      await client.sendReadReceipt?.(event, undefined, true);
    }
  } catch (error) {
    throw mapOperationError(error, "receipt-failed");
  }
}
