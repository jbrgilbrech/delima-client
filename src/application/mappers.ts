import { sortConversations } from "@/src/domain/rooms";
import {
  isBlockedDirectConversation,
  isDirectConversationPrivacyRestricted,
} from "@/src/domain/blocked-users";
import type {
  ConnectionState,
  Conversation,
  TimelineMessage,
} from "@/src/domain/models";
import { isUnreadEligibleMessage } from "@/src/domain/unread";
import {
  canEditMessage,
  canReactToMessage,
  canRedactMessage,
  canReplyToMessage,
} from "@/src/domain/relations";
import type { MatrixSession } from "@/src/services/matrix-service";
import type {
  ActivityItemViewModel,
  ConnectionViewModel,
  ConversationListItemViewModel,
  ConversationViewModel,
  MessageViewModel,
  ProfileViewModel,
  DelimaSettingsViewModel,
} from "@/src/ui/types";
import { formattedBodyToSegments } from "./formatting";

const SMALL_ROOM_MEMBER_LIMIT = 10;
const HEADER_PARTICIPANT_NAME_LIMIT = 4;

function authoritativeParticipantCount(
  conversation: Conversation,
): number | undefined {
  const count = conversation.participantCount;
  if (typeof count === "number" && Number.isFinite(count) && count >= 0) {
    return Math.floor(count);
  }
  return conversation.membersComplete === true
    ? conversation.participantNames.length +
        (conversation.membership === "joined" ? 1 : 0)
    : undefined;
}

function participantSummary(
  count: number | undefined,
  archived = false,
): string {
  if (archived) {
    if (count === undefined) return "Archived participants unavailable";
    return `${count} current ${count === 1 ? "participant" : "participants"}`;
  }
  if (count === undefined) return "Participants loading…";
  return `${count} ${count === 1 ? "participant" : "participants"}`;
}

function hasCompleteSmallRoster(
  conversation: Conversation,
  count: number | undefined,
): boolean {
  return (
    conversation.membersComplete === true &&
    count !== undefined &&
    count <= SMALL_ROOM_MEMBER_LIMIT &&
    conversation.participantNames.length +
      (conversation.blockedParticipantIds?.length ?? 0) ===
      Math.max(0, count - (conversation.membership === "joined" ? 1 : 0))
  );
}

function directConversationPresence(
  conversation: Conversation,
  participantCount: number | undefined,
) {
  if (participantCount !== 2) return undefined;
  return conversation.participantPresence?.[0];
}

function presenceLabel(state: NonNullable<Conversation["participantPresence"]>[number]["state"]): string {
  switch (state) {
    case "available":
      return "Available";
    case "away":
      return "Away";
    case "dnd":
      return "Do not disturb";
    case "offline":
      return "Offline";
    default:
      return "Presence unavailable";
  }
}

export function conversationToListItem(
  conversation: Conversation,
  draft?: string,
): ConversationListItemViewModel {
  const participantCount = authoritativeParticipantCount(conversation);
  const directPresence = directConversationPresence(conversation, participantCount);
  const blockedDirect = isBlockedDirectConversation(conversation);
  return {
    id: conversation.id,
    name: conversation.name,
    kind:
      conversation.isDirect === true
        ? "direct"
        : conversation.membership === "left" || participantCount === undefined
        ? conversation.participantNames.length <= 1
          ? "direct"
          : "group"
        : participantCount <= 2
          ? "direct"
          : "group",
    avatarUrl: conversation.avatarUrl,
    participantNames: conversation.participantNames,
    preview: blockedDirect ? "Messages hidden" : conversation.lastMessagePreview,
    updatedAt: conversation.lastActivityAt,
    unreadCount: conversation.unreadCount,
    mentionCount: conversation.mentionCount,
    hasDraft: Boolean(draft?.trim() || conversation.hasDraft),
    hasFailedMessage: conversation.hasFailedSend,
    isEncrypted: conversation.isEncrypted,
    isMuted: conversation.isMuted,
    isArchived: conversation.membership === "left",
    ...(directPresence ? { presence: directPresence.state } : {}),
  };
}

export function messageToViewModel(
  message: TimelineMessage,
  currentUserId: string,
  moderatorCanDelete = false,
): MessageViewModel {
  const body =
    message.kind === "redacted"
      ? "Message removed"
      : message.body ??
        message.attachment?.name ??
        "This message type is not shown yet.";
  const encrypted = message.kind === "encrypted";
  const loadingSecureMessage =
    encrypted &&
    (/decrypting|loading/i.test(body) ||
      message.decryptionFailureCode === "HISTORICAL_MESSAGE_WORKING_BACKUP");

  return {
    id: message.id,
    eventId: message.eventId,
    senderId: message.senderId,
    senderName: message.senderName,
    senderAvatarUrl: message.senderAvatarUrl,
    body,
    segments: message.formattedBody
      ? formattedBodyToSegments(message.formattedBody, body)
      : undefined,
    timestamp: message.timestamp,
    status: message.deliveryState,
    isOwn: message.senderId === currentUserId,
    isEdited: message.isEdited,
    isRedacted: message.kind === "redacted",
    isMembershipActivity: message.kind === "membership",
    decryptionState: encrypted
      ? loadingSecureMessage
        ? "loading"
        : "unavailable"
      : "ready",
    decryptionExplanation:
      encrypted && !loadingSecureMessage
        ? decryptionExplanation(message.decryptionFailureCode)
        : undefined,
    attachment: message.attachment,
    reply: message.reply,
    reactions: message.reactions,
    readBy: message.readBy,
    canReply: canReplyToMessage(message),
    canEdit: canEditMessage(message, currentUserId),
    canDelete: canRedactMessage(message, currentUserId) || (moderatorCanDelete && message.kind !== "redacted" && message.kind !== "membership"),
    canReact: canReactToMessage(message),
    ...(message.isHighlight ? { isHighlight: true } : {}),
  };
}

function decryptionExplanation(
  reason: TimelineMessage["decryptionFailureCode"],
): string {
  switch (reason) {
    case "HISTORICAL_MESSAGE_NO_KEY_BACKUP":
      return "No backed-up key exists for this older message.";
    case "HISTORICAL_MESSAGE_BACKUP_UNCONFIGURED":
      return "Unlock secure history in Settings to retrieve this message key.";
    case "HISTORICAL_MESSAGE_USER_NOT_JOINED":
      return "This message was sent before you joined the conversation.";
    case "MEGOLM_KEY_WITHHELD_FOR_UNVERIFIED_DEVICE":
      return "Approve this device in Settings to request the message key.";
    case "MEGOLM_KEY_WITHHELD":
      return "The sending device withheld this message key.";
    case "SENDER_IDENTITY_PREVIOUSLY_VERIFIED":
      return "The sender’s verified identity changed, so Delima did not decrypt this message.";
    case "UNSIGNED_SENDER_DEVICE":
    case "UNKNOWN_SENDER_DEVICE":
      return "Delima could not verify the device that sent this message.";
    case "OLM_UNKNOWN_MESSAGE_INDEX":
      return "The available session key starts after this message.";
    default:
      return "The message key is not available yet. Delima will retry when a device or backup provides it.";
  }
}

export function buildConversationView(
  conversation: Conversation,
  messages: readonly TimelineMessage[],
  currentUserId: string,
  draft?: string,
  canModerate?: (eventId: string) => boolean,
): ConversationViewModel {
  const participantCount = authoritativeParticipantCount(conversation);
  const archived = conversation.membership === "left";
  const completeSmallRoster = hasCompleteSmallRoster(
    conversation,
    participantCount,
  );
  const directPresence = directConversationPresence(conversation, participantCount);
  const blockedDirect = isBlockedDirectConversation(conversation);
  const blockVerificationPending =
    isDirectConversationPrivacyRestricted(conversation) && !blockedDirect;
  const receiptIndex = conversation.readMarkerEventId
    ? messages.findIndex(
        (message) => message.eventId === conversation.readMarkerEventId,
      )
    : -1;
  const firstUnread =
    conversation.unreadCount > 0
      ? messages
          .slice(receiptIndex + 1)
          .find((message) => isUnreadEligibleMessage(message, currentUserId))
      : undefined;
  return {
    id: conversation.id,
    name: conversation.name,
    avatarUrl: conversation.avatarUrl,
    participantCount,
    participantNames: conversation.participantNames,
    membersComplete: conversation.membersComplete === true,
    participantSummary: participantSummary(participantCount, archived),
    statusText:
      archived
        ? "Archived conversation · Read only"
        : blockedDirect
          ? "Blocked · Messages hidden"
        : conversation.typingParticipants?.length
          ? typingSummary(conversation.typingParticipants)
          : directPresence
            ? directPresence.statusMessage || presenceLabel(directPresence.state)
            : completeSmallRoster &&
                conversation.participantNames.length <=
                  HEADER_PARTICIPANT_NAME_LIMIT
              ? conversation.participantNames.join(", ") || "Just you"
              : participantSummary(participantCount),
    ...(directPresence ? { presence: directPresence.state } : {}),
    participantPresence: conversation.participantPresence,
    typingParticipants: conversation.typingParticipants,
    blockedParticipantIds: conversation.blockedParticipantIds,
    blockedMembershipUnknown: conversation.blockedMembershipUnknown,
    isBlockedDirect: blockedDirect,
    isBlockVerificationPending: blockVerificationPending,
    isEncrypted: conversation.isEncrypted,
    isReadOnly: conversation.membership === "left",
    messages: messages.map((message) => messageToViewModel(message, currentUserId,
      Boolean(message.eventId && canModerate?.(message.eventId)),
    )),
    firstUnreadMessageId: firstUnread?.id,
    draft,
    historyState: "idle",
    timelineState: "ready",
  };
}

function typingSummary(
  participants: NonNullable<Conversation["typingParticipants"]>,
): string {
  const names = participants.map((participant) => participant.name);
  if (names.length === 1) return `${names[0]} is typing…`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are typing…`;
  return `${names[0]} and ${names.length - 1} others are typing…`;
}

export function buildConversationList(
  conversations: readonly Conversation[],
  drafts: Readonly<Record<string, string>> = {},
  preserveOrder = false,
): ConversationListItemViewModel[] {
  const ordered = preserveOrder ? conversations : sortConversations(conversations);
  return ordered
    .filter((conversation) => conversation.membership === "joined")
    .map((conversation) =>
      conversationToListItem(conversation, drafts[conversation.id]),
    );
}

export function buildActivity(
  conversations: readonly Conversation[],
  connection?: ConnectionViewModel,
): ActivityItemViewModel[] {
  const items: ActivityItemViewModel[] = [];
  for (const conversation of conversations) {
    if (conversation.membership === "left") continue;
    if (conversation.mentionCount > 0) {
      items.push({
        id: `mention:${conversation.id}`,
        kind: "mention",
      title: `${conversation.mentionCount} ${conversation.mentionCount === 1 ? "mention" : "mentions"}`,
        description: conversation.name,
        timestamp: conversation.lastActivityAt,
        conversationId: conversation.id,
        isUnread: true,
      });
    } else if (conversation.unreadCount > 0) {
      items.push({
        id: `unread:${conversation.id}`,
        kind: "unread",
        title: `${conversation.unreadCount} unread ${conversation.unreadCount === 1 ? "message" : "messages"}`,
        description: conversation.name,
        timestamp: conversation.lastActivityAt,
        conversationId: conversation.id,
        isUnread: true,
      });
    }
    if (conversation.hasFailedSend) {
      items.push({
        id: `failed:${conversation.id}`,
        kind: "failed-send",
        title: "A message needs attention",
        description: conversation.name,
        timestamp: conversation.lastActivityAt,
        conversationId: conversation.id,
      });
    }
    if (conversation.membership === "invited") {
      items.push({
        id: `invitation:${conversation.id}`,
        kind: "invitation",
        title: "Conversation invitation",
        description: conversation.name,
        timestamp: conversation.lastActivityAt,
        conversationId: conversation.id,
        isUnread: true,
      });
    }
  }
  if (
    connection &&
    connection.state !== "connected" &&
    connection.state !== "connecting"
  ) {
    items.push({
      id: `connection:${connection.state}`,
      kind: "connection",
      title: connection.message ?? "Connection needs attention",
      description: "Delima will keep trying when it is safe to do so.",
      timestamp: Date.now(),
    });
  }
  const seen = new Set<string>();
  return items
    .sort((left, right) => (right.timestamp ?? 0) - (left.timestamp ?? 0))
    .filter((item) => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    });
}

export function connectionToViewModel(state: ConnectionState): ConnectionViewModel {
  switch (state.status) {
    case "connected":
      return { state: "connected", message: "Connected" };
    case "reconnecting":
      return {
        state: "reconnecting",
        message: "Reconnecting…",
        retryingInSeconds: state.nextRetryAt
          ? Math.max(0, Math.ceil((state.nextRetryAt - Date.now()) / 1000))
          : undefined,
      };
    case "offline":
      return { state: "offline", message: "Offline — showing saved conversations" };
    case "sync-error":
      return {
        state: "sync-error",
        message: "Conversations are not fully up to date",
      };
    case "session-expired":
      return { state: "session-expired", message: "Session expired" };
    case "idle":
    case "connecting":
    default:
      return { state: "connecting", message: "Connecting…" };
  }
}

function displayNameFromUserId(userId: string): string {
  const localpart = userId.replace(/^@/, "").split(":")[0] ?? userId;
  return localpart
    .split(/[._-]+/)
    .filter(Boolean)
    .map((part) => part[0]?.toUpperCase() + part.slice(1))
    .join(" ") || userId;
}

export function profileFromSession(
  session: Pick<MatrixSession, "userId">,
): ProfileViewModel {
  return {
    displayName: displayNameFromUserId(session.userId),
    accountAddress: session.userId,
  };
}

export function defaultSettings(
  encryptedMessagingAvailable: boolean,
): DelimaSettingsViewModel {
  const supported = typeof Notification !== "undefined";
  const permission = supported ? Notification.permission : "denied";
  return {
    notifications: {
      supported,
      permission,
      enabled: permission === "granted",
      description:
        "Delima can alert you while this browser is open. Background delivery is available when your Delima deployment has a configured push gateway.",
      backgroundDelivery:
        typeof navigator !== "undefined" && "serviceWorker" in navigator
          ? "unconfigured"
          : "unsupported",
    },
    security: {
      encryptedMessagingAvailable,
      deviceVerificationAvailable: false,
      secureHistoryRecoveryAvailable: false,
      blockedUserIds: [],
      browserStorageNotice:
        "This web version stores the session on this browser. A future desktop version will use operating-system credential storage.",
    },
  };
}
