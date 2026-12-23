import type { AccountStatus } from "@/src/domain/account-status";
import type { ModerationMember, RoomModerationAction, RoomModerationView } from "@/src/domain/room-moderation";
import type { MatrixWorkspace } from "@/src/matrix/workspace";

export type DelimaSection = "activity" | "chat" | "settings";
export type ThemePreference = "light" | "dark" | "system" | "ocean" | "paper" | "teams";

import type { CallCommand, CallView } from "@/src/domain/call";

export type ConnectionState =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "offline"
  | "sync-error"
  | "session-expired";

export interface ConnectionViewModel {
  state: ConnectionState;
  /** A plain-language explanation. Never pass tokens or private message content. */
  message?: string;
  retryingInSeconds?: number;
  /** A different Delima tab owns the Matrix sync for this account. */
  isSecondaryTab?: boolean;
}

export interface ProfileViewModel {
  displayName: string;
  accountAddress: string;
  avatarUrl?: string;
  presenceLabel?: string;
  accountStatus?: AccountStatus;
  displayedStatus?: AccountStatus;
  presenceProblem?: "unsupported" | "failed";
}

export type ConversationKind = "direct" | "group";
export type PresenceState = "available" | "away" | "dnd" | "offline" | "unknown";

export interface ParticipantPresenceViewModel {
  userId: string;
  name: string;
  avatarUrl?: string;
  state: PresenceState;
  statusMessage?: string;
}

export interface ConversationListItemViewModel {
  id: string;
  name: string;
  kind?: ConversationKind;
  avatarUrl?: string;
  participantNames?: readonly string[];
  preview?: string;
  /** Unix epoch milliseconds. */
  updatedAt?: number;
  unreadCount?: number;
  mentionCount?: number;
  hasDraft?: boolean;
  hasFailedMessage?: boolean;
  isEncrypted?: boolean;
  isMuted?: boolean;
  isArchived?: boolean;
  presence?: PresenceState;
}

export type MessageStatus = "sent" | "sending" | "failed";

export type MessageSegment =
  | { type: "text" | "strong" | "emphasis" | "code" | "strike" | "quote"; text: string }
  | { type: "link"; text: string; href: string };

export interface MessageViewModel {
  /** Stable event or optimistic transaction id. */
  id: string;
  eventId?: string;
  senderId: string;
  senderName: string;
  senderAvatarUrl?: string;
  body: string;
  /** Sanitized, structured formatting. Raw HTML is intentionally unsupported. */
  segments?: readonly MessageSegment[];
  /** Unix epoch milliseconds. */
  timestamp: number;
  status?: MessageStatus;
  isOwn?: boolean;
  isEdited?: boolean;
  isRedacted?: boolean;
  isMembershipActivity?: boolean;
  decryptionState?: "ready" | "loading" | "unavailable";
  decryptionExplanation?: string;
  attachment?: TimelineAttachment;
  reply?: {
    targetEventId: string;
    state: "available" | "removed" | "unavailable";
    senderName?: string;
    senderId?: string;
    preview: string;
    canJumpToEvent: boolean;
  };
  reactions?: readonly {
    key: string;
    count: number;
    senderIds: readonly string[];
    hasCurrentUser: boolean;
    isPending: boolean;
  }[];
  canReply?: boolean;
  canEdit?: boolean;
  canDelete?: boolean;
  canReact?: boolean;
  isHighlight?: boolean;
  readBy?: readonly {
    userId: string;
    name: string;
    avatarUrl?: string;
    /** Present only for a public Matrix receipt with an authoritative timestamp. */
    readAt?: number;
  }[];
}

export interface ConversationViewModel {
  id: string;
  name: string;
  avatarUrl?: string;
  /** Joined members; includes the current account only while still joined. */
  participantCount?: number;
  /** Every other joined member when membersComplete is true. */
  participantNames?: readonly string[];
  membersComplete?: boolean;
  participantSummary?: string;
  statusText?: string;
  presence?: PresenceState;
  participantPresence?: readonly ParticipantPresenceViewModel[];
  typingParticipants?: readonly ParticipantPresenceViewModel[];
  /** Exact Matrix IDs whose visible room membership intersects the account block list. */
  blockedParticipantIds?: readonly string[];
  /** Delima could not verify the full shared-room roster against the block list. */
  blockedMembershipUnknown?: boolean;
  /** Blocking makes a joined one-to-one conversation non-interactive. */
  isBlockedDirect?: boolean;
  /** A two-person room stays non-interactive until its lazy roster is verified. */
  isBlockVerificationPending?: boolean;
  isEncrypted?: boolean;
  /** Left rooms remain browsable when retained by the homeserver. */
  isReadOnly?: boolean;
  messages: readonly MessageViewModel[];
  /** The first unread event. The UI renders the new-message divider before it. */
  firstUnreadMessageId?: string;
  draft?: string;
  historyState?: "idle" | "loading" | "error" | "complete";
  historyError?: string;
  timelineState?: "ready" | "loading" | "error";
  timelineError?: string;
  /** A one-shot, event-level navigation target from Activity/notifications. */
  focusMessageId?: string;
}

export type ActivityKind =
  | "mention"
  | "message"
  | "reply"
  | "unread"
  | "failed-send"
  | "connection"
  | "invitation";

export interface ActivityItemViewModel {
  id: string;
  kind: ActivityKind;
  title: string;
  description: string;
  timestamp?: number;
  conversationId?: string;
  messageId?: string;
  isUnread?: boolean;
}

export interface NotificationSettingsViewModel {
  supported: boolean;
  permission: "default" | "granted" | "denied";
  enabled: boolean;
  description?: string;
  error?: string;
  mode?: NotificationMode;
  quietHours?: QuietHours;
  roomModes?: Readonly<Record<string, NotificationMode>>;
  backgroundDelivery?: "ready" | "unconfigured" | "unsupported";
}

export interface SecuritySettingsViewModel {
  encryptedMessagingAvailable: boolean;
  deviceVerificationAvailable: boolean;
  secureHistoryRecoveryAvailable: boolean;
  /** An own-device verification request received from another Matrix device. */
  pendingDeviceVerification?: {
    readonly deviceId?: string;
  };
  browserStorageNotice?: string;
  trustState?: EncryptionTrustState;
  /** Matrix account addresses from the global m.ignored_user_list account data. */
  blockedUserIds?: readonly string[];
}

export interface DelimaSettingsViewModel {
  accountManagementUrl?: string;
  usesDelegatedAuthentication?: boolean;
  privacy?: { sendTyping: boolean; privateReceipts: boolean };
  notifications: NotificationSettingsViewModel;
  security: SecuritySettingsViewModel;
}

export type AuthenticationState =
  | "signed-out"
  | "restoring"
  | "submitting"
  | "error";

export interface AuthenticationViewModel {
  state: AuthenticationState;
  error?: string;
  errorDetails?: string;
}

export interface DelimaSignedOutViewModel {
  mode: "auth";
  authentication: AuthenticationViewModel;
  theme: ThemePreference;
}

export interface DelimaSignedInViewModel {
  call?: CallView;
  mode: "app";
  section: DelimaSection;
  theme: ThemePreference;
  connection: ConnectionViewModel;
  profile: ProfileViewModel;
  conversations: readonly ConversationListItemViewModel[];
  activeConversationId?: string;
  /** Increments even when the user reopens the selected chat. */
  conversationOpenCount?: number;
  activeConversation?: ConversationViewModel;
  activity: readonly ActivityItemViewModel[];
  settings: DelimaSettingsViewModel;
  isConversationListLoading?: boolean;
  conversationListError?: string;
  preferredConversationPaneWidth?: number;
}

export type DelimaViewModel = DelimaSignedOutViewModel | DelimaSignedInViewModel;

export interface LoginRequest {
  serverAddress: string;
  username: string;
  password: string;
}

export interface LoginDiscoveryViewModel {
  serverUrl: string;
  passwordSupported: boolean;
  ssoSupported: boolean;
  oauthSupported?: boolean;
  providers: readonly {
    id: string;
    name: string;
    brand?: string;
  }[];
  warning?: string;
}

export interface UserDirectoryItemViewModel {
  userId: string;
  displayName?: string;
  avatarUrl?: string;
}

export type SearchScope =
  | "all"
  | "messages"
  | "people"
  | "conversations"
  | "files";

export interface GlobalSearchFilters {
  /** A display name or Matrix account address supplied by the user. */
  from?: string;
  conversationId?: string;
  /** Inclusive Unix epoch millisecond bounds. */
  since?: number;
  until?: number;
  hasAttachment?: boolean;
}

export interface GlobalSearchRequest {
  query: string;
  scope: SearchScope;
  filters: GlobalSearchFilters;
  limit: number;
  cursor?: string;
  /** Search implementations should stop work promptly when this is aborted. */
  signal: AbortSignal;
}

export type GlobalSearchResultKind =
  | "person"
  | "conversation"
  | "message"
  | "file";

export interface GlobalSearchResultViewModel {
  id: string;
  kind: GlobalSearchResultKind;
  title: string;
  subtitle?: string;
  snippet?: string;
  avatarUrl?: string;
  conversationId?: string;
  conversationName?: string;
  messageId?: string;
  userId?: string;
  timestamp?: number;
  mimeType?: string;
}

export interface GlobalSearchIndexStatusViewModel {
  state: "ready" | "indexing" | "partial" | "unavailable";
  /** A value from 0 to 1 when progress can be estimated. */
  progress?: number;
  message?: string;
}

export interface GlobalSearchResponseViewModel {
  results: readonly GlobalSearchResultViewModel[];
  nextCursor?: string;
  incomplete?: boolean;
  indexStatus?: GlobalSearchIndexStatusViewModel;
}

export interface CreateConversationViewRequest {
  name?: string;
  topic?: string;
  inviteUserIds: readonly string[];
  direct: boolean;
  encrypted: boolean;
}

export interface VerificationSasViewModel {
  emoji?: readonly { symbol: string; name: string }[];
  decimal?: readonly [number, number, number];
}

export interface DelimaActions {
  onPrivacyChange?(privacy: NonNullable<DelimaSettingsViewModel["privacy"]>): void;
  getMatrixWorkspace?(): MatrixWorkspace | undefined;
  onSendFormattedMessage?(roomId: string, body: string, html: string): void | Promise<void>;
  onLogin(request: LoginRequest): void | Promise<void>;
  onDiscoverLogin?(input: {
    accountAddress?: string;
    serverAddress?: string;
  }): Promise<LoginDiscoveryViewModel>;
  onStartSso?(discovery: LoginDiscoveryViewModel, providerId?: string): Promise<void>;
  onStartOAuth?(discovery: LoginDiscoveryViewModel): Promise<void>;
  onCancelBrowserLogin?(): Promise<void>;
  onJoinRoom?(address: string): Promise<string>;
  onLeaveRoom?(roomId: string): Promise<void>;
  onSetAccountStatus?(status: AccountStatus): void;
  onReadRoomModeration?(roomId: string): Promise<RoomModerationView>;
  onReadRoomMemberModeration?(roomId: string, userId: string): Promise<ModerationMember | undefined>;
  onWatchRoomPower?(roomId: string, invalidate: () => void): (() => void) | undefined;
  onModerateRoom?(roomId: string, action: RoomModerationAction): Promise<void>;
  onStartCall?(roomId: string, video: boolean): Promise<void>;
  onControlCall?(command: CallCommand): Promise<void>;
  onLogout(): void | Promise<void>;
  onNavigate(section: DelimaSection): void;
  onOpenConversation(conversationId: string, messageId?: string): void;
  onDraftChange(conversationId: string, value: string): void;
  onSendMessage(
    conversationId: string,
    body: string,
    replyToMessageId?: string,
  ): void | Promise<void>;
  onEditMessage?(conversationId: string, messageId: string, body: string): Promise<void>;
  onDeleteMessage?(conversationId: string, messageId: string): Promise<void>;
  onToggleReaction?(conversationId: string, messageId: string, key: string): Promise<void>;
  onSendAttachment?(
    conversationId: string,
    file: File,
    caption: string,
    options: {
      signal: AbortSignal;
      voiceDurationMs?: number;
      onProgress(loaded: number, total: number): void;
    },
  ): Promise<void>;
  onLoadAttachment?(conversationId: string, messageId: string, signal?: AbortSignal): Promise<Blob>;
  onRetryMessage(conversationId: string, messageId: string): void | Promise<void>;
  onLoadOlderMessages?(conversationId: string): void | Promise<void>;
  onRetryTimeline?(conversationId: string): void | Promise<void>;
  onRetryDecryption?(conversationId: string, messageId: string): void | Promise<void>;
  onOpenConversationDetails?(conversationId: string): void;
  onRetryConnection?(): void;
  onThemeChange(theme: ThemePreference): void;
  onRequestNotificationPermission?(): void | Promise<void>;
  onNotificationsEnabledChange?(enabled: boolean): void;
  onNotificationModeChange?(mode: NotificationMode): void;
  onQuietHoursChange?(quietHours: QuietHours): void;
  onRoomNotificationModeChange?(
    conversationId: string,
    mode: NotificationMode | "default",
  ): void | Promise<void>;
  onGlobalSearch?(
    request: GlobalSearchRequest,
  ): Promise<GlobalSearchResponseViewModel>;
  onOpenGlobalSearchResult?(
    result: GlobalSearchResultViewModel,
  ): void | Promise<void>;
  onLoadMentionCandidates?(conversationId: string): Promise<readonly UserDirectoryItemViewModel[]>;
  onSearchUsers?(query: string): Promise<readonly UserDirectoryItemViewModel[]>;
  onCreateConversation?(request: CreateConversationViewRequest): Promise<string>;
  onInviteUser?(conversationId: string, userId: string): Promise<void>;
  onAcceptInvitation?(conversationId: string): Promise<void>;
  onDeclineInvitation?(conversationId: string): Promise<void>;
  onVerifyDevice?(
    presentSas: (
      sas: VerificationSasViewModel,
    ) => Promise<"match" | "mismatch" | "cancel">,
  ): Promise<void>;
  onSetupSecureRecovery?(
    presentRecoveryKey: (
      recoveryKey: string,
    ) => Promise<"confirmed-saved" | "cancelled">,
    requestAccountPassword?: () => Promise<string | null>,
    decryptionPassword?: string,
  ): Promise<void>;
  onCheckRecoveryCredential?(kind: "recovery-key" | "passphrase", credential: string): Promise<void>;
  onRecoverSecureHistory?(
    kind: "recovery-key" | "passphrase",
    secret: string,
  ): Promise<void>;
  onInterruptEncryptionTrust?(): void;
  onSetUserBlocked?(userId: string, blocked: boolean): Promise<void>;
  /** Called only for messages that cross the timeline's visibility threshold. */
  onMessagesVisible?(conversationId: string, messageIds: readonly string[]): void;
  onTypingChange?(conversationId: string, isTyping: boolean): void;
  onConversationPaneWidthChange?(width: number): void;
  onOpenHelp?(): void;
}

export interface DelimaAppProps {
  view: DelimaViewModel;
  actions: DelimaActions;
  brandName?: string;
}
import type { EncryptionTrustState } from "../domain/encryption-trust";
import type {
  NotificationMode,
  QuietHours,
} from "../domain/notification-rules";
import type { TimelineAttachment } from "../domain/media";

export type { NotificationMode, QuietHours };
