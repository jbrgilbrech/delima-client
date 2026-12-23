import type {
  Conversation,
  ParticipantPresence,
  PresenceState,
  TimelineMessage,
} from "../domain/models";
import {
  isMatrixContentUri,
  inlineAttachmentKind,
  isUsableEncryptedFile,
  normalizeMimeType,
  sanitizeAttachmentName,
  type MatrixEncryptedFile,
  type TimelineAttachment,
} from "../domain/media";
import { stripMatrixFormattedReplyFallback } from "../domain/relations";
import { matrixDndStatusMessage } from "../domain/account-status";
import { isInvisibleRelationEvent } from "./relations";
import { ignoredUserIdsForClient } from "./ignored-users";
import type {
  MatrixSdkClient,
  MatrixSdkEvent,
  MatrixSdkMember,
  MatrixSdkPresenceUser,
  MatrixSdkRoom,
} from "./sdk-types";

const ROOM_MESSAGE = "m.room.message";
const STICKER = "m.sticker";
const ROOM_ENCRYPTED = "m.room.encrypted";
const ROOM_ENCRYPTION_STATE = "m.room.encryption";
const CUSTOM_HTML = "org.matrix.custom.html";
const SAFE_DECRYPTION_FAILURE_CODES = new Set([
  "MEGOLM_UNKNOWN_INBOUND_SESSION_ID",
  "MEGOLM_KEY_WITHHELD",
  "MEGOLM_KEY_WITHHELD_FOR_UNVERIFIED_DEVICE",
  "OLM_UNKNOWN_MESSAGE_INDEX",
  "HISTORICAL_MESSAGE_NO_KEY_BACKUP",
  "HISTORICAL_MESSAGE_BACKUP_UNCONFIGURED",
  "HISTORICAL_MESSAGE_WORKING_BACKUP",
  "HISTORICAL_MESSAGE_USER_NOT_JOINED",
  "SENDER_IDENTITY_PREVIOUSLY_VERIFIED",
  "UNSIGNED_SENDER_DEVICE",
  "UNKNOWN_SENDER_DEVICE",
  "UNKNOWN_ERROR",
] as const);

/**
 * Matrix 1.11 media can require a bearer token, which a normal <img> request
 * cannot attach. The gateway materializes those MXCs into browser-local object
 * URLs and stores them here. WeakMaps tie every resolved image to its SDK room
 * and prevent any account-scoped media state from being persisted.
 */
const profileAvatarUrlsByRoom = new WeakMap<
  MatrixSdkRoom,
  Map<string, string>
>();
const resolvedRoomAvatarUrls = new WeakMap<MatrixSdkRoom, string>();

export function rememberMatrixRoomProfileAvatar(
  room: MatrixSdkRoom,
  userId: string,
  avatarUrl: string,
): void {
  const cached = profileAvatarUrlsByRoom.get(room) ?? new Map<string, string>();
  cached.set(userId, avatarUrl);
  profileAvatarUrlsByRoom.set(room, cached);
}

export function rememberMatrixRoomAvatar(
  room: MatrixSdkRoom,
  avatarUrl: string,
): void {
  resolvedRoomAvatarUrls.set(room, avatarUrl);
}

export function resolvedMatrixRoomMemberAvatar(
  room: MatrixSdkRoom | undefined,
  userId: string | undefined,
): string | undefined {
  return room && userId
    ? profileAvatarUrlsByRoom.get(room)?.get(userId)
    : undefined;
}

function decryptionFailureCode(
  event: MatrixSdkEvent,
): TimelineMessage["decryptionFailureCode"] {
  const value = (event as MatrixSdkEvent & {
    readonly decryptionFailureReason?: unknown;
  }).decryptionFailureReason;
  return typeof value === "string" &&
    (SAFE_DECRYPTION_FAILURE_CODES as ReadonlySet<string>).has(value)
    ? (value as TimelineMessage["decryptionFailureCode"])
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function encryptedFileValue(value: unknown): MatrixEncryptedFile | undefined {
  const file = objectValue(value);
  const key = objectValue(file?.key);
  const hashes = objectValue(file?.hashes);
  if (!file || !key || !hashes) return undefined;
  const keyOps = Array.isArray(key.key_ops)
    ? key.key_ops.filter((item): item is string => typeof item === "string")
    : [];
  const candidate: MatrixEncryptedFile = {
    url: stringValue(file.url) ?? "",
    key: {
      alg: stringValue(key.alg) ?? "",
      key_ops: keyOps,
      kty: stringValue(key.kty) ?? "",
      k: stringValue(key.k) ?? "",
      ext: key.ext === true,
    },
    iv: stringValue(file.iv) ?? "",
    hashes: Object.fromEntries(
      Object.entries(hashes).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    ),
    v: stringValue(file.v) ?? "",
  };
  return isUsableEncryptedFile(candidate) ? candidate : undefined;
}

function attachmentFromContent(
  content: Record<string, unknown>,
  messageType: string,
): TimelineAttachment | undefined {
  const info = objectValue(content.info);
  const mimeType = normalizeMimeType(stringValue(info?.mimetype));
  const encryptedFile = encryptedFileValue(content.file);
  const mxcUrl = stringValue(content.url);
  if (!encryptedFile && !isMatrixContentUri(mxcUrl)) return undefined;
  const inlineKind = inlineAttachmentKind(mimeType);
  const kind = messageType === `m.${inlineKind}` ? inlineKind : "file";
  return {
    kind,
    name: sanitizeAttachmentName(
      stringValue(content.filename) ??
        stringValue(content.body) ??
        (kind === "image" ? "image" : "attachment"),
    ),
    mimeType,
    ...(finiteNumber(info?.size) !== undefined
      ? { size: finiteNumber(info?.size) }
      : {}),
    ...(finiteNumber(info?.w) !== undefined
      ? { width: finiteNumber(info?.w) }
      : {}),
    ...(finiteNumber(info?.h) !== undefined
      ? { height: finiteNumber(info?.h) }
      : {}),
    ...(encryptedFile ? { encryptedFile } : { mxcUrl: mxcUrl! }),
  };
}

function attachmentEncryptionProvenance(
  event: MatrixSdkEvent,
  room: MatrixSdkRoom,
  encryptedEvent: boolean,
): NonNullable<TimelineAttachment["encryptionProvenance"]> {
  if (encryptedEvent) return "encrypted-event";
  if (room.hasEncryptionStateEvent?.() !== true) return "unencrypted-room";

  const timeline = room.getLiveTimeline();
  // origin_server_ts is controlled by the sending server and cannot prove a
  // clear event predates encryption. Permit legacy media only after pagination
  // has reached the room beginning and the ordered timeline itself contains
  // the causal encryption transition after this exact event.
  if (timeline.getPaginationToken?.("b") !== null) {
    return "unexpected-clear-event";
  }
  const events = timeline.getEvents();
  const eventId = event.getId();
  const eventIndex = events.findIndex(
    (candidate) =>
      candidate === event ||
      (eventId !== undefined && candidate.getId() === eventId),
  );
  const encryptionIndex = events.findIndex(
    (candidate) => candidate.getType() === ROOM_ENCRYPTION_STATE,
  );

  return eventIndex >= 0 &&
    encryptionIndex >= 0 &&
    eventIndex < encryptionIndex
    ? "pre-encryption-event"
    : "unexpected-clear-event";
}

function stripReplyFallback(body: string | undefined): string | undefined {
  if (!body?.startsWith(">")) return body;
  const separator = body.indexOf("\n\n");
  return separator >= 0 ? body.slice(separator + 2) : body;
}

function eventStatus(status: string | null | undefined): TimelineMessage["deliveryState"] {
  if (status === "not_sent" || status === "cancelled") return "failed";
  if (status === "sending" || status === "encrypting" || status === "queued") {
    return "sending";
  }
  return "sent";
}

function memberAvatar(
  member: MatrixSdkMember | null | undefined,
  baseUrl: string,
  room?: MatrixSdkRoom,
): string | undefined {
  const resolvedAvatar = resolvedMatrixRoomMemberAvatar(room, member?.userId);
  if (resolvedAvatar) return resolvedAvatar;
  try {
    return (
      member?.getAvatarUrl?.(baseUrl, 40, 40, "crop", false, false) ??
      undefined
    );
  } catch {
    return undefined;
  }
}

function presenceState(presence: string | undefined, statusMessage: string | undefined): PresenceState {
  if ((presence === "online" || presence === "unavailable") && statusMessage === matrixDndStatusMessage) return "dnd";
  if (presence === "online") return "available";
  if (presence === "unavailable") return "away";
  if (presence === "offline") return "offline";
  return "unknown";
}

function toParticipantPresence(
  member: MatrixSdkMember,
  baseUrl: string,
  room: MatrixSdkRoom,
  user: MatrixSdkPresenceUser | undefined,
): ParticipantPresence {
  const avatarUrl = memberAvatar(member, baseUrl, room);
  const latest = user?.events?.presence?.getContent();
  const statusMessage = latest ? stringValue(latest.status_msg)?.trim() : user?.presenceStatusMsg?.trim();
  // A User can exist in the SDK cache before the server sends any presence.
  const presence = user?.events?.presence === null ? undefined : stringValue(latest?.presence) ?? user?.presence;
  return {
    userId: member.userId,
    name: member.name ?? member.rawDisplayName ?? member.userId,
    ...(avatarUrl ? { avatarUrl } : {}),
    state: presenceState(presence, statusMessage),
    ...(statusMessage ? { statusMessage } : {}),
  };
}

function isEdited(event: MatrixSdkEvent, content: Record<string, unknown>): boolean {
  const original = event.getOriginalContent?.();
  if (!original) return false;
  return (
    stringValue(original.body) !== stringValue(content.body) ||
    stringValue(original.formatted_body) !== stringValue(content.formatted_body)
  );
}

function membershipActivity(event: MatrixSdkEvent, room: MatrixSdkRoom, blockedUserIds: ReadonlySet<string>): string | undefined {
  const target = event.getStateKey?.();
  const actor = event.getSender();
  if (!target || !actor || blockedUserIds.has(target) || blockedUserIds.has(actor) || event.isRedacted?.()) return;
  const content = event.getContent();
  const membership = stringValue(content.membership);
  const previousContent = event.getUnsigned?.().prev_content;
  const previous = previousContent && typeof previousContent === "object"
    ? stringValue((previousContent as Record<string, unknown>).membership) : undefined;
  if (membership === previous) return;
  const name = (id: string) => room.getMember?.(id)?.name ?? room.getMember?.(id)?.rawDisplayName ?? id;
  const priorName = previousContent && typeof previousContent === "object"
    ? stringValue((previousContent as Record<string, unknown>).displayname) : undefined;
  const targetName = room.getMember?.(target)?.name ?? room.getMember?.(target)?.rawDisplayName ?? stringValue(content.displayname) ?? priorName ?? target;
  const actorName = actor === target ? targetName : name(actor);
  if (membership === "join") return actor === target ? `${targetName} joined the chat` : `${actorName} added ${targetName} to the chat`;
  if (membership === "invite") return `${actorName} invited ${targetName} to the chat`;
  if (membership === "ban") return `${actorName} banned ${targetName} from the chat`;
  if (membership === "knock") return `${targetName} requested to join the chat`;
  if (membership === "leave") {
    if (previous === "ban") return `${actorName} unbanned ${targetName}`;
    if (previous === "invite") return actor === target ? `${targetName} declined the invitation` : `${actorName} withdrew the invitation for ${targetName}`;
    if (previous === "knock") return actor === target ? `${targetName} withdrew their request to join` : `${actorName} declined ${targetName}’s request to join`;
    return actor === target ? `${targetName} left the chat` : `${actorName} removed ${targetName} from the chat`;
  }
  return undefined;
}

export function normalizeMatrixEvent(
  event: MatrixSdkEvent,
  room: MatrixSdkRoom,
  baseUrl: string,
  isHighlight = false,
  blockedUserIds: ReadonlySet<string> = new Set(),
): TimelineMessage | null {
  const eventId = event.getId();
  const senderId = event.getSender() ?? "unknown";
  if (blockedUserIds.has(senderId)) return null;
  const transactionId =
    event.getTxnId?.() ?? stringValue(event.getUnsigned?.().transaction_id);
  const redacted = event.isRedacted?.() ?? false;
  const encrypted =
    (event.isEncrypted?.() ?? false) || event.getWireType?.() === ROOM_ENCRYPTED;
  const decryptionFailed = encrypted && (event.isDecryptionFailure?.() ?? false);
  const failureCode = decryptionFailed ? decryptionFailureCode(event) : undefined;
  const beingDecrypted =
    (event as MatrixSdkEvent & { isBeingDecrypted?(): boolean })
      .isBeingDecrypted?.() ?? false;
  const decrypted = encrypted && event.getClearContent?.() != null;
  const eventType = event.getType();

  if (isInvisibleRelationEvent(event)) return null;

  const isMessage = eventType === ROOM_MESSAGE || eventType === STICKER;
  const activity = eventType === "m.room.member" ? membershipActivity(event, room, blockedUserIds) : undefined;
  if (eventType === "m.room.member" && !activity) return null;
  if (!isMessage && !encrypted && !activity) return null;
  if (encrypted && decrypted && !isMessage) return null;

  const content = event.getContent?.() ?? {};
  const member = room.getMember?.(senderId);
  const senderName = member?.name ?? member?.rawDisplayName ?? senderId;
  const senderAvatarUrl = memberAvatar(member, baseUrl, room);

  let kind: TimelineMessage["kind"];
  let body: string | undefined;
  let formattedBody: string | undefined;
  let attachment: TimelineAttachment | undefined;

  if (activity) {
    kind = "membership";
    body = activity;
  } else if (redacted) {
    kind = "redacted";
    body = "Message removed";
  } else if (encrypted && (!decrypted || decryptionFailed)) {
    kind = "encrypted";
    body = decryptionFailed && !beingDecrypted && failureCode !== "HISTORICAL_MESSAGE_WORKING_BACKUP"
      ? "Could not load this message securely."
      : "Decrypting message…";
  } else {
    const messageType = eventType === STICKER ? "m.image" : stringValue(content.msgtype);
    if (messageType === "m.text" || messageType === "m.emote") kind = "text";
    else if (messageType === "m.notice") kind = "notice";
    else if (messageType === "m.file" || messageType === "m.image" ||
             messageType === "m.audio" || messageType === "m.video") {
      const parsedAttachment = attachmentFromContent(content, messageType);
      attachment = parsedAttachment
        ? {
            ...parsedAttachment,
            encryptionProvenance: attachmentEncryptionProvenance(
              event,
              room,
              encrypted,
            ),
          }
        : undefined;
      kind = attachment?.kind ?? "unsupported";
    }
    else kind = "unsupported";

    body = stripReplyFallback(stringValue(content.body));
    if (
      stringValue(content.format) === CUSTOM_HTML &&
      typeof content.formatted_body === "string"
    ) {
      // This remains untrusted input. Rendering code must sanitize it.
      formattedBody = stripMatrixFormattedReplyFallback(content.formatted_body);
    }
  }

  const timestamp = Number.isFinite(event.getTs()) ? event.getTs() : Date.now();
  const fallbackId = transactionId
    ? `local:${transactionId}`
    : `event:${room.roomId}:${senderId}:${timestamp}`;

  return {
    id: eventId ?? fallbackId,
    ...(eventId ? { eventId } : {}),
    ...(transactionId ? { transactionId } : {}),
    roomId: room.roomId,
    senderId,
    senderName,
    ...(senderAvatarUrl ? { senderAvatarUrl } : {}),
    timestamp,
    kind,
    ...(body === undefined ? {} : { body }),
    ...(formattedBody === undefined ? {} : { formattedBody }),
    ...(attachment ? { attachment } : {}),
    deliveryState: eventStatus(event.status),
    isEdited: isEdited(event, content),
    isHighlight,
    ...(failureCode ? { decryptionFailureCode: failureCode } : {}),
    sendAttempt: 1,
  };
}

function membership(room: MatrixSdkRoom): Conversation["membership"] {
  const value = room.getMyMembership?.();
  if (value === "invite") return "invited";
  if (value === "leave" || value === "ban") return "left";
  return "joined";
}

function safeAvatar(room: MatrixSdkRoom, baseUrl: string): string | undefined {
  const resolvedAvatar = resolvedRoomAvatarUrls.get(room);
  if (resolvedAvatar) return resolvedAvatar;
  try {
    return room.getAvatarUrl?.(baseUrl, 48, 48, "crop", false) ?? undefined;
  } catch {
    return undefined;
  }
}

function directUserIdFromAccountData(
  client: MatrixSdkClient,
  roomId: string,
): string | undefined {
  try {
    const content = client.getAccountData?.("m.direct")?.getContent();
    for (const [userId, roomIds] of Object.entries(content ?? {})) {
      if (
        userId.startsWith("@") &&
        Array.isArray(roomIds) &&
        roomIds.includes(roomId)
      ) {
        return userId;
      }
    }
  } catch {
    // A malformed m.direct event must not affect room rendering.
  }
  return undefined;
}

/**
 * Matrix stores a direct-message photo on the other member's profile, not on
 * the room itself. Room.getAvatarUrl therefore correctly returns nothing for
 * many DMs; Delima deliberately supplies the participant photo in that case.
 * Group conversations stay neutral unless their room has an explicit avatar.
 */
function directRoomAvatar(
  roomAvatarUrl: string | undefined,
  participantCount: number | undefined,
  liveMembers: readonly MatrixSdkMember[],
  baseUrl: string,
  room: MatrixSdkRoom,
  client: MatrixSdkClient,
  currentUserId: string,
  blockedUserIds: ReadonlySet<string>,
): string | undefined {
  if (roomAvatarUrl) return roomAvatarUrl;
  const mappedUserId = directUserIdFromAccountData(client, room.roomId);
  let fallbackMember: MatrixSdkMember | undefined;
  if (mappedUserId || participantCount === 2) {
    try {
      fallbackMember = room.getAvatarFallbackMember?.();
    } catch {
      // Continue with the already-projected room members.
    }
  }
  const directMember =
    (mappedUserId
      ? liveMembers.find(({ userId }) => userId === mappedUserId) ??
        room.getMember?.(mappedUserId) ??
        (fallbackMember?.userId === mappedUserId
          ? fallbackMember
          : { userId: mappedUserId })
      : undefined) ??
    (participantCount === 2 && liveMembers.length === 1
      ? liveMembers[0]
      : participantCount === 2 &&
          fallbackMember?.userId !== currentUserId
        ? fallbackMember
        : undefined);
  if (directMember && blockedUserIds.has(directMember.userId)) return undefined;
  return memberAvatar(directMember, baseUrl, room);
}

function isMuted(client: MatrixSdkClient, roomId: string): boolean {
  const rule = client.getRoomPushRule?.("global", roomId);
  return Boolean(
    rule &&
      rule.enabled !== false &&
      rule.actions?.some((action) => action === "dont_notify"),
  );
}

function fullyReadEventId(room: MatrixSdkRoom): string | undefined {
  try {
    const eventId = room.getAccountData?.("m.fully_read")?.getContent().event_id;
    return typeof eventId === "string" && eventId ? eventId : undefined;
  } catch {
    return undefined;
  }
}

function receiptEventId(
  room: MatrixSdkRoom,
  currentUserId: string,
): string | undefined {
  try {
    // matrix-js-sdk combines the newest valid m.read and m.read.private here.
    // Ignore synthesized receipts so a locally inferred own-event position
    // cannot override a real marker from another device.
    return room.getEventReadUpTo?.(currentUserId, true) ?? undefined;
  } catch {
    return undefined;
  }
}

function eventIndex(
  events: readonly MatrixSdkEvent[],
  eventId: string | undefined,
): number {
  if (!eventId) return -1;
  return events.findIndex((event) => event.getId() === eventId);
}

/**
 * m.fully_read and read receipts are separate Matrix positions. Prefer the
 * later position whenever both can be ordered in the current live timeline;
 * an SDK receipt in the loaded tail is still useful when an older fully-read
 * marker has already fallen outside that tail.
 */
function effectiveReadMarkerEventId(
  room: MatrixSdkRoom,
  currentUserId: string,
  events: readonly MatrixSdkEvent[],
): string | undefined {
  const fullyRead = fullyReadEventId(room);
  const receipt = receiptEventId(room, currentUserId);
  if (!receipt || receipt === fullyRead) return fullyRead ?? receipt;
  if (!fullyRead) return receipt;

  const fullyReadIndex = eventIndex(events, fullyRead);
  const receiptIndex = eventIndex(events, receipt);
  if (receiptIndex >= 0 && fullyReadIndex >= 0) {
    return receiptIndex >= fullyReadIndex ? receipt : fullyRead;
  }
  if (receiptIndex >= 0) return receipt;
  return fullyRead;
}

function latestVisibleEventIsRead(
  room: MatrixSdkRoom,
  currentUserId: string,
  events: readonly MatrixSdkEvent[],
  latest: TimelineMessage | undefined,
  readMarkerEventId: string | undefined,
): boolean {
  const latestEventId = latest?.eventId;
  if (!latestEventId) return false;

  const latestEvent = events.find((event) => event.getId() === latestEventId);
  // A receipt for a thread only proves that thread was read. Delima does not
  // currently expose per-thread counts, so never use it to repair the main
  // room's notification count.
  if (latestEvent?.threadRootId && latestEvent.isThreadRoot !== true) {
    return false;
  }

  try {
    if (room.hasUserReadEvent?.(currentUserId, latestEventId) === true) {
      return true;
    }
  } catch {
    // Fall through to the explicit marker ordering check.
  }

  const latestIndex = eventIndex(events, latestEventId);
  const markerIndex = eventIndex(events, readMarkerEventId);
  return latestIndex >= 0 && markerIndex >= latestIndex;
}

function latestMessage(
  room: MatrixSdkRoom,
  baseUrl: string,
  blockedUserIds: ReadonlySet<string>,
): TimelineMessage | undefined {
  const events = room.getLiveTimeline().getEvents();
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event) continue;
    const message = normalizeMatrixEvent(
      event,
      room,
      baseUrl,
      false,
      blockedUserIds,
    );
    if (message && message.kind !== "membership") return message;
  }
  return undefined;
}

function inviterId(room: MatrixSdkRoom, currentUserId: string): string | undefined {
  try {
    const direct = room.getDMInviter?.();
    if (direct) return direct;
  } catch {
    // Fall back to the current account's invite membership event.
  }
  try {
    return room.getMember?.(currentUserId)?.events?.member?.getSender();
  } catch {
    return undefined;
  }
}

function blockedParticipants(
  room: MatrixSdkRoom,
  client: MatrixSdkClient,
  currentUserId: string,
  blockedUserIds: ReadonlySet<string>,
  knownMembers: readonly MatrixSdkMember[],
): string[] {
  const matches = new Set<string>();
  for (const userId of blockedUserIds) {
    let member: MatrixSdkMember | null | undefined;
    try {
      member = room.getMember?.(userId);
    } catch {
      member = undefined;
    }
    if (
      member &&
      (member.membership === undefined ||
        member.membership === "join" ||
        member.membership === "invite")
    ) {
      matches.add(userId);
    }
  }
  try {
    const fallbackMember = room.getAvatarFallbackMember?.();
    if (
      fallbackMember &&
      blockedUserIds.has(fallbackMember.userId) &&
      (fallbackMember.membership === undefined ||
        fallbackMember.membership === "join" ||
        fallbackMember.membership === "invite")
    ) {
      matches.add(fallbackMember.userId);
    }
  } catch {
    // Continue with other room and m.direct evidence.
  }
  for (const member of knownMembers) {
    if (blockedUserIds.has(member.userId)) matches.add(member.userId);
  }
  const directUserId = directUserIdFromAccountData(client, room.roomId);
  if (directUserId && directUserId !== currentUserId && blockedUserIds.has(directUserId)) {
    matches.add(directUserId);
  }
  return [...matches].sort();
}

function privacyUnreadCounts(
  client: MatrixSdkClient,
  room: MatrixSdkRoom,
  currentUserId: string,
  events: readonly MatrixSdkEvent[],
  readMarkerEventId: string | undefined,
  blockedUserIds: ReadonlySet<string>,
  serverUnreadCount: number,
  serverMentionCount: number,
): { unreadCount: number; mentionCount: number } {
  if (serverUnreadCount <= 0) return { unreadCount: 0, mentionCount: 0 };
  const markerIndex = eventIndex(events, readMarkerEventId);
  const candidates: Array<{
    readonly index: number;
    readonly blocked: boolean;
    readonly highlighted: boolean;
  }> = [];
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (!event) continue;
    const senderId = event.getSender();
    if (!senderId || senderId === currentUserId) {
      continue;
    }
    const eventId = event.getId();
    if (!eventId) continue;
    const message = normalizeMatrixEvent(
      event,
      room,
      client.getHomeserverUrl?.() ?? "",
      false,
      // Normalize the shape even for a blocked sender so it can occupy its
      // position in the server-provided unread tail. The message itself is
      // never returned from this helper.
      new Set(),
    );
    if (
      !message ||
      message.deliveryState !== "sent" ||
      message.kind === "redacted" ||
      message.kind === "membership" ||
      message.kind === "unsupported"
    ) {
      continue;
    }
    let read = markerIndex >= 0 && index <= markerIndex;
    try {
      read = read || room.hasUserReadEvent?.(currentUserId, eventId) === true;
    } catch {
      // Unknown ordering is treated as read so blocked server counters cannot
      // manufacture an unread badge Delima cannot attribute safely.
    }
    if (read) continue;
    let highlighted = false;
    try {
      if (client.getPushActionsForEvent?.(event)?.tweaks?.highlight === true) {
        highlighted = true;
      }
    } catch {
      // A missing push-rule evaluation cannot invent a mention.
    }
    if (!highlighted) {
      const mentions = event.getContent?.()?.["m.mentions"];
      const userIds =
        mentions && typeof mentions === "object"
          ? (mentions as { readonly user_ids?: unknown }).user_ids
          : undefined;
      if (Array.isArray(userIds) && userIds.includes(currentUserId)) {
        highlighted = true;
      }
    }
    candidates.push({
      index,
      blocked: blockedUserIds.has(senderId),
      highlighted,
    });
  }
  // The SDK count is authoritative when an older read marker has fallen out of
  // the loaded window. Select only that recent tail before removing blocked
  // contributions; otherwise years of loaded history could become "unread".
  const unreadTail = candidates.slice(-serverUnreadCount);
  const visible = unreadTail.filter(({ blocked }) => !blocked);
  const mentionCount = Math.min(
    serverMentionCount,
    visible.filter(({ highlighted }) => highlighted).length,
  );
  return {
    unreadCount: Math.max(visible.length, mentionCount),
    mentionCount,
  };
}

function preview(body: string | undefined): string | undefined {
  if (!body) return undefined;
  const singleLine = body.replace(/\s+/g, " ").trim();
  if (!singleLine) return undefined;
  return singleLine.length <= 140 ? singleLine : `${singleLine.slice(0, 139)}…`;
}

export function normalizeMatrixRoom(
  room: MatrixSdkRoom,
  client: MatrixSdkClient,
  baseUrl: string,
  currentUserId: string,
): Conversation {
  const liveEvents = room.getLiveTimeline().getEvents();
  const blockedUserIds = ignoredUserIdsForClient(client);
  const encrypted =
    room.hasEncryptionStateEvent?.() === true ||
    liveEvents.some(
      (event) =>
        event.isEncrypted?.() === true ||
        event.getWireType?.() === ROOM_ENCRYPTED,
    );
  const latest = latestMessage(room, baseUrl, blockedUserIds);
  const roomMembership = membership(room);
  const joinedMemberCount = room.getJoinedMemberCount?.();
  const participantCount =
    typeof joinedMemberCount === "number" &&
    Number.isFinite(joinedMemberCount) &&
    joinedMemberCount >= (roomMembership === "joined" ? 1 : 0)
      ? Math.floor(joinedMemberCount)
      : undefined;
  // Never ask the SDK to expand or copy a large room roster merely to render a
  // summary. A complete name list is a deliberate small-room affordance only.
  const shouldCollectParticipantNames =
    participantCount !== undefined && participantCount <= 10;
  // Do not even ask the SDK for a large-room roster: depending on the client
  // store that can materialize hundreds of members just to render a summary.
  const shouldProjectLiveMembers =
    shouldCollectParticipantNames || participantCount === 2;
  const joinedMembers = shouldProjectLiveMembers
    ? room.getJoinedMembers?.() ?? room.getMembers?.() ?? []
    : [];
  const participantNames: string[] = [];
  if (shouldCollectParticipantNames) {
    const maximumNames = Math.max(
      0,
      participantCount - (roomMembership === "joined" ? 1 : 0),
    );
    for (const member of joinedMembers) {
      if (participantNames.length >= maximumNames) break;
      if (
        member.userId === currentUserId ||
        blockedUserIds.has(member.userId) ||
        (member.membership !== undefined && member.membership !== "join")
      ) {
        continue;
      }
      participantNames.push(
        member.name ?? member.rawDisplayName ?? member.userId,
      );
    }
  }
  // Presence and typing are ephemeral. Restrict the projection to small
  // rooms (or known direct conversations) so a large roster never becomes a
  // recurring sync/render cost merely to paint status dots.
  const liveMembers = shouldProjectLiveMembers
    ? joinedMembers.filter(
        (member) =>
          member.userId !== currentUserId &&
          (member.membership === undefined || member.membership === "join"),
      )
    : [];
  const privacyVisibleMembers = liveMembers.filter(
    ({ userId }) => !blockedUserIds.has(userId),
  );
  const projectPresence = (member: MatrixSdkMember) =>
    toParticipantPresence(member, baseUrl, room, client.getUser?.(member.userId) ?? member.user);
  const participantPresence = privacyVisibleMembers.map(projectPresence);
  const typingParticipants = privacyVisibleMembers
    .filter((member) => member.typing === true)
    .map(projectPresence);
  const alias = room.getCanonicalAlias?.() ?? undefined;
  const avatarUrl = directRoomAvatar(
    safeAvatar(room, baseUrl),
    participantCount,
    liveMembers,
    baseUrl,
    room,
    client,
    currentUserId,
    blockedUserIds,
  );
  const blockedParticipantIds = blockedParticipants(
    room,
    client,
    currentUserId,
    blockedUserIds,
    liveMembers,
  );
  let directUserId = directUserIdFromAccountData(client, room.roomId);
  if (!directUserId && participantCount === 2) {
    directUserId = liveMembers.find(
      ({ userId }) => userId !== currentUserId,
    )?.userId;
    if (!directUserId) {
      try {
        const fallbackUserId = room.getAvatarFallbackMember?.()?.userId;
        if (fallbackUserId && fallbackUserId !== currentUserId) {
          directUserId = fallbackUserId;
        }
      } catch {
        // An unresolved two-person roster remains privacy-gated below.
      }
    }
  }
  const blockedMembershipUnknown = Boolean(
    blockedUserIds.size > 0 &&
      blockedParticipantIds.length === 0 &&
      !directUserId &&
      room.membersLoaded?.() !== true,
  );
  const membersComplete =
    shouldCollectParticipantNames &&
    room.membersLoaded?.() === true &&
    participantNames.length + blockedParticipantIds.length ===
      Math.max(
        0,
        participantCount - (roomMembership === "joined" ? 1 : 0),
      );
  const inviteSenderId =
    roomMembership === "invited" ? inviterId(room, currentUserId) : undefined;
  const blockedInvite = Boolean(
    inviteSenderId && blockedUserIds.has(inviteSenderId),
  );
  const readMarkerEventId = effectiveReadMarkerEventId(
    room,
    currentUserId,
    liveEvents,
  );
  const hasReadLatestVisibleEvent = latestVisibleEventIsRead(
    room,
    currentUserId,
    liveEvents,
    latest,
    readMarkerEventId,
  );
  const lastMessagePreview = preview(latest?.body);
  const failedSend = liveEvents.some((event) => event.status === "not_sent");
  const sdkUnreadCount = Math.max(
    0,
    room.getUnreadNotificationCount?.("total") ?? 0,
  );
  const sdkMentionCount = Math.max(
    0,
    room.getUnreadNotificationCount?.("highlight") ?? 0,
  );
  const roomUnreadCount = room.getRoomUnreadNotificationCount?.("total");
  const roomMentionCount = room.getRoomUnreadNotificationCount?.("highlight");
  // getUnreadNotificationCount aggregates the main room and every thread.
  // Reading the latest main-timeline event may repair stale main-room counts,
  // but must retain any unread/highlight counts which belong to threads. If an
  // SDK cannot expose the room-only portion, fail closed and retain its total.
  let unreadCount = hasReadLatestVisibleEvent && Number.isFinite(roomUnreadCount)
    ? Math.max(0, sdkUnreadCount - Math.max(0, roomUnreadCount!))
    : sdkUnreadCount;
  let mentionCount = hasReadLatestVisibleEvent && Number.isFinite(roomMentionCount)
    ? Math.max(0, sdkMentionCount - Math.max(0, roomMentionCount!))
    : sdkMentionCount;
  const roomHasBlockedHistory =
    blockedParticipantIds.length > 0 ||
    blockedMembershipUnknown ||
    liveEvents.some((event) => blockedUserIds.has(event.getSender() ?? ""));
  if (roomHasBlockedHistory) {
    const privacyCounts = privacyUnreadCounts(
      client,
      room,
      currentUserId,
      liveEvents,
      readMarkerEventId,
      blockedUserIds,
      sdkUnreadCount,
      sdkMentionCount,
    );
    unreadCount = privacyCounts.unreadCount;
    mentionCount = privacyCounts.mentionCount;
  }

  return {
    id: room.roomId,
    name: room.name?.trim() || alias || "Unnamed conversation",
    ...(directUserId ? { isDirect: true } : {}),
    ...(directUserId ? { directUserId } : {}),
    ...(alias ? { canonicalAlias: alias } : {}),
    ...(participantCount !== undefined ? { participantCount } : {}),
    membersComplete,
    participantNames,
    ...(participantPresence.length ? { participantPresence } : {}),
    ...(typingParticipants.length ? { typingParticipants } : {}),
    ...(blockedParticipantIds.length ? { blockedParticipantIds } : {}),
    ...(blockedMembershipUnknown ? { blockedMembershipUnknown: true } : {}),
    ...(blockedInvite ? { blockedInvite: true } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
    membership: roomMembership,
    isEncrypted: encrypted,
    encryptionState: encrypted ? "encrypted" : "unknown",
    isMuted: isMuted(client, room.roomId),
    ...(latest
      ? {
          lastActivityAt: latest.timestamp,
          lastMessageSenderId: latest.senderId,
        }
      : {}),
    ...(lastMessagePreview ? { lastMessagePreview } : {}),
    unreadCount: Math.max(unreadCount, mentionCount),
    mentionCount,
    ...(readMarkerEventId ? { readMarkerEventId } : {}),
    hasDraft: false,
    hasFailedSend: failedSend,
  };
}
