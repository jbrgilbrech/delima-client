/**
 * Small application-facing models. Matrix SDK objects are deliberately not
 * exposed here so the domain layer is usable by web and future desktop shells.
 */

export type SessionId = string;
export type ConversationId = string;
export type EventId = string;
export type TransactionId = string;
export type UserId = string;

export interface OAuthSession {
  readonly issuer: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly tokenEndpoint: string;
  readonly revocationEndpoint: string;
  readonly accountManagementUrl?: string;
  readonly refreshToken: string;
}

export interface AppSession {
  readonly id: SessionId;
  readonly serverUrl: string;
  readonly userId: UserId;
  readonly deviceId?: string;
  /** Sensitive. This value must never be included in logs or user-facing errors. */
  readonly accessToken: string;
  readonly oauth?: OAuthSession;
  readonly expiresAt?: number;
  readonly createdAt: number;
  readonly lastUsedAt: number;
}

export type ConversationMembership = "joined" | "invited" | "left";
export type ConversationEncryptionState =
  | "encrypted"
  | "unencrypted"
  | "unknown";

/** A deliberately small, display-only presence projection. */
export type PresenceState = "available" | "away" | "dnd" | "offline" | "unknown";

export interface ParticipantPresence {
  readonly userId: UserId;
  readonly name: string;
  readonly avatarUrl?: string;
  readonly state: PresenceState;
  /** A status message supplied by the member, never used in diagnostics. */
  readonly statusMessage?: string;
}

/** Public read receipts only. Private receipts must never be projected here. */
export interface MessageReadReceipt {
  readonly userId: UserId;
  readonly name: string;
  readonly avatarUrl?: string;
  /** Timestamp of the participant's public Matrix receipt, when the SDK has it. */
  readonly readAt?: number;
}

export interface Conversation {
  readonly id: ConversationId;
  readonly name: string;
  /** True when Matrix m.direct maps this room to another account. */
  readonly isDirect?: boolean;
  /** The other Matrix account from m.direct, retained for privacy checks. */
  readonly directUserId?: UserId;
  readonly canonicalAlias?: string;
  /**
   * Joined members reported by the room summary. For a joined room this
   * includes the current account; for an archived room it describes the
   * members still joined after the current account left. It must not be
   * inferred from a lazily loaded participant list.
   */
  readonly participantCount?: number;
  /** True when participantNames contains every other joined room member. */
  readonly membersComplete?: boolean;
  readonly participantNames: readonly string[];
  /** Current presence for known joined participants. This is intentionally transient. */
  readonly participantPresence?: readonly ParticipantPresence[];
  /** Members currently typing. This is intentionally transient. */
  readonly typingParticipants?: readonly ParticipantPresence[];
  /** Joined/inviting room members present in the account's Matrix ignore list. */
  readonly blockedParticipantIds?: readonly UserId[];
  /** True when lazy membership prevents proving that a shared room excludes blocked users. */
  readonly blockedMembershipUnknown?: boolean;
  /** True when an invitation was sent by an ignored Matrix account. */
  readonly blockedInvite?: boolean;
  readonly avatarUrl?: string;
  readonly membership: ConversationMembership;
  readonly isEncrypted: boolean;
  /**
   * Persistence certainty, kept separate from the UI boolean. Plaintext Delima
   * caches are allowed only when both room state and crypto explicitly agree
   * on `unencrypted`; missing values from older records are fail-closed.
   */
  readonly encryptionState?: ConversationEncryptionState;
  readonly isMuted: boolean;
  readonly lastActivityAt?: number;
  /** Provenance for privacy-safe cached previews and room ordering. */
  readonly lastMessageSenderId?: UserId;
  /** A display-safe preview prepared by the service layer. */
  readonly lastMessagePreview?: string;
  readonly unreadCount: number;
  readonly mentionCount: number;
  /** Server or newer optimistic m.fully_read position when known locally. */
  readonly readMarkerEventId?: EventId;
  readonly hasDraft: boolean;
  readonly hasFailedSend: boolean;
}

export type TimelineMessageKind =
  | "text"
  | "membership"
  | "notice"
  | "file"
  | "image"
  | "audio"
  | "video"
  | "encrypted"
  | "redacted"
  | "unsupported";

export type MessageDeliveryState = "sending" | "sent" | "failed";

export interface TimelineReplyContext {
  readonly targetEventId: EventId;
  readonly state: "available" | "removed" | "unavailable";
  readonly senderName?: string;
  readonly senderId?: UserId;
  readonly preview: string;
  readonly canJumpToEvent: boolean;
}

export interface TimelineReaction {
  readonly key: string;
  readonly count: number;
  readonly senderIds: readonly UserId[];
  readonly hasCurrentUser: boolean;
  readonly isPending: boolean;
  /** Canonical reaction event ID used to remove the current user's reaction. */
  readonly currentUserEventId?: EventId;
}

export interface TimelineMessage {
  /** Stable application identity, retained when an optimistic event is reconciled. */
  readonly id: string;
  readonly eventId?: EventId;
  readonly transactionId?: TransactionId;
  readonly roomId: ConversationId;
  readonly senderId: UserId;
  readonly senderName: string;
  readonly senderAvatarUrl?: string;
  readonly timestamp: number;
  readonly kind: TimelineMessageKind;
  /** Plain text only. Diagnostics must never include this value. */
  readonly body?: string;
  /** Untrusted Matrix input. Sanitize before converting it to renderable UI. */
  readonly formattedBody?: string;
  readonly attachment?: import("./media").TimelineAttachment;
  readonly reply?: TimelineReplyContext;
  readonly reactions?: readonly TimelineReaction[];
  /** Members whose public read receipt has reached this outgoing message. */
  readonly readBy?: readonly MessageReadReceipt[];
  readonly deliveryState: MessageDeliveryState;
  readonly isEdited: boolean;
  readonly isHighlight: boolean;
  /** True only when the active Matrix push rules request a notification. */
  readonly isNotifiable?: boolean;
  /** Safe SDK reason code; never raw crypto errors or ciphertext. */
  readonly decryptionFailureCode?:
    | "MEGOLM_UNKNOWN_INBOUND_SESSION_ID"
    | "MEGOLM_KEY_WITHHELD"
    | "MEGOLM_KEY_WITHHELD_FOR_UNVERIFIED_DEVICE"
    | "OLM_UNKNOWN_MESSAGE_INDEX"
    | "HISTORICAL_MESSAGE_NO_KEY_BACKUP"
    | "HISTORICAL_MESSAGE_BACKUP_UNCONFIGURED"
    | "HISTORICAL_MESSAGE_WORKING_BACKUP"
    | "HISTORICAL_MESSAGE_USER_NOT_JOINED"
    | "SENDER_IDENTITY_PREVIOUSLY_VERIFIED"
    | "UNSIGNED_SENDER_DEVICE"
    | "UNKNOWN_SENDER_DEVICE"
    | "UNKNOWN_ERROR";
  readonly sendAttempt: number;
}

export interface OptimisticMessage extends TimelineMessage {
  readonly transactionId: TransactionId;
  readonly kind: "text" | "notice";
  readonly body: string;
  readonly deliveryState: "sending" | "failed";
}

export type ConnectionStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "offline"
  | "sync-error"
  | "session-expired";

export interface ConnectionState {
  readonly status: ConnectionStatus;
  readonly changedAt: number;
  readonly attempt: number;
  readonly nextRetryAt?: number;
  /** Safe, plain-language classification; never an SDK error or secret. */
  readonly reason?:
    | "network"
    | "server"
    | "authentication"
    | "unknown";
}

export type ActivityKind =
  | "mention"
  | "message"
  | "reply"
  | "unread"
  | "failed-send"
  | "connection"
  | "invitation";

export interface ActivityItem {
  readonly id: string;
  readonly kind: ActivityKind;
  readonly roomId?: ConversationId;
  readonly eventId?: EventId;
  readonly timestamp: number;
  readonly title: string;
  /** Display-safe summary; callers must not include this in diagnostics. */
  readonly summary?: string;
  readonly count: number;
  readonly isRead: boolean;
}

export type UnreadSource =
  | "none"
  | "server"
  | "loaded-timeline"
  | "optimistic-receipt";

export interface UnreadState {
  readonly unreadCount: number;
  readonly mentionCount: number;
  readonly isUnread: boolean;
  readonly source: UnreadSource;
  readonly receiptEventId?: EventId;
  /** Identifiers only. Safe for local development diagnostics. */
  readonly diagnosticReasons: readonly string[];
}
