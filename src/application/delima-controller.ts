import {
  createOptimisticMessage,
  markMessageFailed,
  prepareMessageRetry,
  reconcileTimeline,
} from "@/src/domain/messages";
import {
  initialEncryptionTrustState,
  type EncryptionTrustAssessment,
  type EncryptionTrustState,
} from "@/src/domain/encryption-trust";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  decideAdvancedNotification,
  normalizeNotificationPreferences,
  withRoomNotificationMode,
  type NotificationMode,
  type NotificationPreferences,
  type QuietHours,
} from "@/src/domain/notification-rules";
import {
  validateAttachment,
  type TimelineAttachment,
} from "@/src/domain/media";
import {
  mergeConversationCacheSnapshot,
  mergeConversationList,
  mergePreparedConversationSnapshot,
} from "@/src/domain/rooms";
import {
  calculateUnreadState,
  decideReadReceipt,
  selectLatestReceiptCandidate,
} from "@/src/domain/unread";
import {
  matchesSearchIdentity,
  parseGlobalSearchQuery,
} from "@/src/domain/global-search";
import {
  filterBlockedConversation,
  filterBlockedTimeline,
  normalizeBlockedUserIds,
} from "@/src/domain/blocked-users";
import type {
  AppSession,
  Conversation,
  OptimisticMessage,
  TimelineReaction,
  TimelineMessage,
} from "@/src/domain/models";
import type {
  MatrixGateway,
  MatrixGatewayEvent,
  MatrixHistoryScanPage,
  MatrixSession,
} from "@/src/services/matrix-service";
import type {
  MessageSearchIndex,
  SearchDocument,
  SearchIndexStats,
  SearchRoomCheckpoint,
} from "@/src/search";
import {
  openDelimaStorage,
  type DelimaStorage,
} from "@/src/storage";
import type {
  ActivityItemViewModel,
  ConversationViewModel,
  CreateConversationViewRequest,
  GlobalSearchRequest,
  GlobalSearchResponseViewModel,
  GlobalSearchResultViewModel,
  LoginDiscoveryViewModel,
  LoginRequest,
  MessageViewModel,
  DelimaActions,
  DelimaSettingsViewModel,
  ThemePreference,
  UserDirectoryItemViewModel,
  VerificationSasViewModel,
} from "@/src/ui/types";
import { delimaEnvironment } from "@/src/config/environment";
import { diagnostics } from "@/src/services/diagnostics";
import { BrowserNotificationService } from "@/src/services/notification-service";
import type { BackgroundDeliveryState } from "@/src/services/notification-service";
import { fetchMatrixIgnoredUserIds } from "@/src/services/matrix-account-data";
import { DelimaTabCoordinator } from "@/src/services/tab-coordinator";
import {
  createDemoWorkspace,
  type DemoWorkspace,
} from "./demo-workspace";
import {
  conversationSearchResults,
  decodeGlobalSearchCursor,
  encodeGlobalSearchCursor,
  matrixRecordToSearchDocument,
  matrixRecordToViewModel,
  mergeUniqueSearchResults,
  peopleSearchResults,
  searchHitToViewModel,
  timelineMessagesToSearchDocuments,
  type KnownSearchPerson,
} from "./global-search";
import {
  buildActivity,
  buildConversationList,
  buildConversationView,
  connectionToViewModel,
  defaultSettings,
  profileFromSession,
} from "./mappers";
import {
  applyThemePreference,
  loadConversationPaneWidth,
  loadThemePreference,
  saveConversationPaneWidth,
  saveThemePreference,
} from "./preferences";
import { useDelimaStore } from "./delima-store";

const NOTIFICATIONS_ENABLED_KEY = "delima:preference:notifications-enabled";
const NOTIFICATION_RULES_KEY = "delima:preference:notification-rules";
const SSO_STATE_KEY = "delima:sso:state";
const SSO_SERVER_KEY = "delima:sso:server";
const ACTIVE_CONVERSATION_PREFIX = "active-conversation:";
const CONVERSATION_UPDATE_DEBOUNCE_MS = 75;
const CONVERSATION_UPDATE_BATCH_SIZE = 32;
const CONVERSATION_PERSIST_DEBOUNCE_MS = 100;
const TYPING_IDLE_MS = 4_000;
const TYPING_REFRESH_MS = 3_500;
const SEARCH_PROVIDER_TIMEOUT_MS = 2_500;
const SEARCH_HISTORY_PAGE_SIZE = 100;
const SEARCH_HISTORY_CONCURRENCY = 3;
const SEARCH_HISTORY_MAX_RETRIES = 3;

interface SearchBackfillStatus {
  readonly state: "idle" | "indexing" | "ready" | "partial" | "unavailable";
  readonly totalRooms: number;
  readonly completedRooms: number;
  readonly failedRooms: number;
  readonly skippedEncryptedRooms: number;
  readonly scannedEvents: number;
  readonly decryptionFailures: number;
}

interface SearchBackfillTask {
  readonly roomId: string;
  readonly pages: AsyncGenerator<void, void, void>;
}

interface PendingSend {
  roomId: string;
  transactionId: string;
  body: string;
  replyTo?: {
    eventId: string;
    senderId: string;
    body: string;
  };
}

interface TimelineLoadContext {
  readonly run: number;
  readonly session: AppSession | MatrixSession;
  readonly gateway: MatrixGateway | null;
  readonly storage: DelimaStorage | null;
}

function transactionId(): string {
  try {
    return `delima.${crypto.randomUUID()}`;
  } catch {
    return `delima.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}`;
  }
}

function knownError(error: unknown): {
  code?: string;
  message: string;
  technicalCode?: string;
} {
  if (!error || typeof error !== "object") {
    return { message: "The operation could not be completed. Try again." };
  }
  const candidate = error as {
    code?: unknown;
    message?: unknown;
    technicalCode?: unknown;
  };
  const code = typeof candidate.code === "string" ? candidate.code : undefined;
  // Only gateway/storage errors expose an approved plain-language message.
  const approved =
    code !== undefined ||
    ("kind" in candidate && typeof candidate.message === "string");
  return {
    code,
    message:
      approved && typeof candidate.message === "string"
        ? candidate.message
        : "The operation could not be completed. Try again.",
    technicalCode:
      typeof candidate.technicalCode === "string"
        ? candidate.technicalCode
        : undefined,
  };
}

function recoverCachedSends(messages: readonly TimelineMessage[]): TimelineMessage[] {
  return messages.map((message) =>
    message.deliveryState === "sending"
      ? { ...message, deliveryState: "failed" as const }
      : message,
  );
}

function ownsReaction(
  reaction: TimelineReaction,
  currentUserId: string,
): boolean {
  return (
    reaction.hasCurrentUser || reaction.senderIds.includes(currentUserId)
  );
}

function addOwnReaction(
  reaction: TimelineReaction,
  currentUserId: string,
  options: { readonly isPending: boolean; readonly eventId?: string },
): TimelineReaction {
  const alreadyPresent = ownsReaction(reaction, currentUserId);
  const currentUserEventId =
    reaction.currentUserEventId ?? options.eventId;
  return {
    ...reaction,
    count: alreadyPresent ? reaction.count : reaction.count + 1,
    senderIds: alreadyPresent
      ? reaction.senderIds
      : [...reaction.senderIds, currentUserId],
    hasCurrentUser: true,
    isPending: options.isPending,
    ...(currentUserEventId ? { currentUserEventId } : {}),
  };
}

function removeOwnReaction(
  reaction: TimelineReaction,
  currentUserId: string,
  isPending: boolean,
): TimelineReaction | undefined {
  if (!ownsReaction(reaction, currentUserId)) {
    return reaction.isPending === isPending
      ? reaction
      : { ...reaction, isPending };
  }
  const senderIds = reaction.senderIds.filter(
    (senderId) => senderId !== currentUserId,
  );
  const count = Math.max(senderIds.length, reaction.count - 1);
  if (count === 0) return undefined;
  return {
    ...reaction,
    count,
    senderIds,
    hasCurrentUser: false,
    isPending,
    currentUserEventId: undefined,
  };
}

function replaceReaction(
  reactions: TimelineMessage["reactions"],
  key: string,
  update: (reaction: TimelineReaction) => TimelineReaction | undefined,
  create?: () => TimelineReaction,
  insertAt?: number,
): readonly TimelineReaction[] {
  const current = reactions ?? [];
  const index = current.findIndex((reaction) => reaction.key === key);
  if (index < 0) {
    if (!create) return current;
    const next = [...current];
    next.splice(Math.min(insertAt ?? next.length, next.length), 0, create());
    return next;
  }
  const replacement = update(current[index]!);
  return replacement
    ? current.map((reaction, candidateIndex) =>
        candidateIndex === index ? replacement : reaction,
      )
    : current.filter((_, candidateIndex) => candidateIndex !== index);
}

function beginReactionAdd(
  reactions: TimelineMessage["reactions"],
  key: string,
  currentUserId: string,
): readonly TimelineReaction[] {
  return replaceReaction(
    reactions,
    key,
    (reaction) =>
      addOwnReaction(reaction, currentUserId, { isPending: true }),
    () => ({
      key,
      count: 1,
      senderIds: [currentUserId],
      hasCurrentUser: true,
      isPending: true,
    }),
  );
}

function completeReactionAdd(
  reactions: TimelineMessage["reactions"],
  key: string,
  currentUserId: string,
  eventId?: string,
): readonly TimelineReaction[] {
  return replaceReaction(
    reactions,
    key,
    (reaction) =>
      addOwnReaction(reaction, currentUserId, {
        isPending: false,
        ...(eventId ? { eventId } : {}),
      }),
    () => ({
      key,
      count: 1,
      senderIds: [currentUserId],
      hasCurrentUser: true,
      isPending: false,
      ...(eventId ? { currentUserEventId: eventId } : {}),
    }),
  );
}

function rollbackReactionAdd(
  reactions: TimelineMessage["reactions"],
  key: string,
  currentUserId: string,
): readonly TimelineReaction[] {
  return replaceReaction(reactions, key, (reaction) => {
    // A sync echo with a canonical identity supersedes the failed local result.
    // Never remove that newer server contribution during rollback.
    if (ownsReaction(reaction, currentUserId) && reaction.currentUserEventId) {
      return reaction.isPending
        ? { ...reaction, isPending: false }
        : reaction;
    }
    return removeOwnReaction(reaction, currentUserId, false);
  });
}

function beginReactionRemoval(
  reactions: TimelineMessage["reactions"],
  key: string,
  currentUserId: string,
): readonly TimelineReaction[] {
  return replaceReaction(reactions, key, (reaction) =>
    removeOwnReaction(reaction, currentUserId, true),
  );
}

function completeReactionRemoval(
  reactions: TimelineMessage["reactions"],
  key: string,
  currentUserId: string,
  targetEventId: string,
): readonly TimelineReaction[] {
  return replaceReaction(reactions, key, (reaction) => {
    if (
      ownsReaction(reaction, currentUserId) &&
      reaction.currentUserEventId &&
      reaction.currentUserEventId !== targetEventId
    ) {
      // Another device added a newer reaction while the targeted event was
      // being redacted. Its canonical event identity must survive.
      return reaction.isPending
        ? { ...reaction, isPending: false }
        : reaction;
    }
    return removeOwnReaction(reaction, currentUserId, false);
  });
}

function rollbackReactionRemoval(
  reactions: TimelineMessage["reactions"],
  key: string,
  currentUserId: string,
  targetEventId: string,
  originalIndex: number,
): readonly TimelineReaction[] {
  return replaceReaction(
    reactions,
    key,
    (reaction) => {
      if (
        ownsReaction(reaction, currentUserId) &&
        reaction.currentUserEventId &&
        reaction.currentUserEventId !== targetEventId
      ) {
        return reaction.isPending
          ? { ...reaction, isPending: false }
          : reaction;
      }
      return addOwnReaction(reaction, currentUserId, {
        isPending: false,
        eventId: targetEventId,
      });
    },
    () => ({
      key,
      count: 1,
      senderIds: [currentUserId],
      hasCurrentUser: true,
      isPending: false,
      currentUserEventId: targetEventId,
    }),
    originalIndex,
  );
}

function loadNotificationPreference(): boolean {
  try {
    return localStorage.getItem(NOTIFICATIONS_ENABLED_KEY) !== "false";
  } catch {
    return true;
  }
}

function saveNotificationPreference(enabled: boolean): void {
  try {
    localStorage.setItem(NOTIFICATIONS_ENABLED_KEY, String(enabled));
  } catch {
    // Preferences remain usable for the current session when storage is blocked.
  }
}

function loadNotificationRules(): NotificationPreferences {
  try {
    const raw = localStorage.getItem(NOTIFICATION_RULES_KEY);
    return normalizeNotificationPreferences(raw ? JSON.parse(raw) : undefined);
  } catch {
    return structuredClone(DEFAULT_NOTIFICATION_PREFERENCES);
  }
}

function saveNotificationRules(preferences: NotificationPreferences): void {
  try {
    localStorage.setItem(NOTIFICATION_RULES_KEY, JSON.stringify(preferences));
  } catch {
    // The current tab still honors the preference when storage is blocked.
  }
}

function demoTrustState(
  assessment: EncryptionTrustAssessment = {
    cryptoAvailable: true,
    deviceTrust: "unverified",
    secureRecovery: "not-configured",
    keyBackup: "not-configured",
  },
): EncryptionTrustState {
  const ready =
    assessment.deviceTrust === "verified" &&
    assessment.secureRecovery === "ready" &&
    assessment.keyBackup === "ready";
  return {
    ...initialEncryptionTrustState(Date.now()),
    status: ready ? "ready" : "action-required",
    assessment,
    revision: 1,
  };
}

function ssoState(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}`;
  }
}

function isControlledDemoServer(value: string): boolean {
  try {
    return new URL(value).hostname.endsWith("example.com");
  } catch {
    return false;
  }
}

function timelineMessagePreview(
  message: TimelineMessage | undefined,
): string | undefined {
  const value = message?.body?.replace(/\s+/g, " ").trim();
  if (!value) return undefined;
  return value.length <= 140 ? value : `${value.slice(0, 139)}…`;
}

function timelineLoadKey(sessionId: string, roomId: string): string {
  return JSON.stringify([sessionId, roomId]);
}

function searchAbortError(): DOMException {
  return new DOMException("Search was cancelled.", "AbortError");
}

function throwIfSearchAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason ?? searchAbortError();
}

async function withSearchProviderTimeout<T>(
  parentSignal: AbortSignal,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  throwIfSearchAborted(parentSignal);
  const controller = new AbortController();
  const abortFromParent = (): void =>
    controller.abort(parentSignal.reason ?? searchAbortError());
  parentSignal.addEventListener("abort", abortFromParent, { once: true });
  const timer = setTimeout(
    () => controller.abort(searchAbortError()),
    SEARCH_PROVIDER_TIMEOUT_MS,
  );
  const abortRace = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => reject(controller.signal.reason ?? searchAbortError()),
      { once: true },
    );
  });
  try {
    return await Promise.race([
      operation(controller.signal),
      abortRace,
    ]);
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener("abort", abortFromParent);
  }
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? searchAbortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    const abort = (): void => {
      clearTimeout(timer);
      reject(signal.reason ?? searchAbortError());
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

function isAbortFailure(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

function globalSearchContentFiltersActive(
  filters: GlobalSearchRequest["filters"],
  parsed: ReturnType<typeof parseGlobalSearchQuery>,
): boolean {
  return (
    filters.from !== undefined ||
    parsed.from !== undefined ||
    filters.conversationId !== undefined ||
    parsed.conversation !== undefined ||
    filters.since !== undefined ||
    parsed.since !== undefined ||
    filters.until !== undefined ||
    parsed.until !== undefined ||
    filters.hasAttachment !== undefined ||
    parsed.hasAttachment !== undefined
  );
}

export class DelimaController {
  private storage: DelimaStorage | null = null;
  private gateway: MatrixGateway | null = null;
  private unsubscribeGateway: (() => void) | null = null;
  private session: AppSession | MatrixSession | null = null;
  private conversations: Conversation[] = [];
  private readonly timelines = new Map<string, TimelineMessage[]>();
  private readonly encryptedRoomIds = new Set<string>();
  private readonly drafts = new Map<string, string>();
  private readonly pendingSends = new Map<string, PendingSend>();
  private readonly timelineLoads = new Map<string, Promise<void>>();
  private readonly historyLoads = new Map<string, Promise<void>>();
  private readonly receiptTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastReceipts = new Map<string, string>();
  private readonly typingStopTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly typingActiveRooms = new Set<string>();
  private readonly typingLastSentAt = new Map<string, number>();
  private readonly attachmentAbortControllers = new Map<
    string,
    Set<AbortController>
  >();
  private readonly transientTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly pendingConversationUpdates = new Map<string, Conversation>();
  private conversationUpdateTimer: ReturnType<typeof setTimeout> | null = null;
  private conversationPersistTimer: ReturnType<typeof setTimeout> | null = null;
  private conversationPersistRequest: Promise<void> | null = null;
  private conversationPersistDirty = false;
  private readonly demoAttachments = new Map<string, Blob>();
  private readonly demoHistoryDepth = new Map<string, number>();
  private readonly liveActivity = new Map<string, ActivityItemViewModel>();
  private blockedUserIds = new Set<string>();
  private blockedUsersRevision = 0;
  private readonly tabCoordinator = new DelimaTabCoordinator();
  private readonly unsubscribeBlockedUsersBroadcast: () => void;
  private searchIndex: MessageSearchIndex | null = null;

  public constructor() {
    this.unsubscribeBlockedUsersBroadcast =
      this.tabCoordinator.subscribeBlockedUsers((sessionId, userIds) => {
      if (sessionId !== this.session?.id) return;
      this.applyBlockedUserIds(userIds, "broadcast");
    });
  }

  private searchIndexSessionId: string | null = null;
  private searchIndexOpening: Promise<void> | null = null;
  private unsubscribeSearchProgress: (() => void) | null = null;
  private searchIndexStats: SearchIndexStats | null = null;
  private searchBackfillAbort: AbortController | null = null;
  private searchBackfillPromise: Promise<void> | null = null;
  private searchBackfillQueued = false;
  private readonly searchBackfillActiveRoomIds = new Set<string>();
  private readonly searchBackfillCoveredRoomIds = new Set<string>();
  private searchBackfillStatus: SearchBackfillStatus = {
    state: "idle",
    totalRooms: 0,
    completedRooms: 0,
    failedRooms: 0,
    skippedEncryptedRooms: 0,
    scannedEvents: 0,
    decryptionFailures: 0,
  };
  private sessionSyncLeader = true;
  private backgroundDelivery: BackgroundDeliveryState = "unsupported";
  private pendingNotificationTarget:
    | { conversationId: string; eventId: string }
    | undefined;
  private lifecycle = 0;
  private demoSession = false;
  private storageUnavailable = false;
  private notificationEnabled = loadNotificationPreference();
  private notificationPreferences = loadNotificationRules();
  private encryptionTrustState = initialEncryptionTrustState(Date.now());
  private pendingDeviceVerification:
    | DelimaSettingsViewModel["security"]["pendingDeviceVerification"]
    | undefined;
  private readonly notificationService = new BrowserNotificationService({
    onOpen: (conversationId) => this.openConversation(conversationId),
    isDevelopment: process.env.NODE_ENV === "development",
  });

  public readonly actions: DelimaActions = {
    onLogin: (request) => this.login(request),
    onDiscoverLogin: (input) => this.discoverLogin(input),
    onStartSso: (discovery, providerId) => this.startSso(discovery, providerId),
    onStartOAuth: async (discovery) => {
      const { startMatrixOAuth } = await import("@/src/services/matrix-service");
      window.location.assign(await startMatrixOAuth(discovery.serverUrl));
    },
    onLogout: () => this.logout(),
    onJoinRoom: async (address) => {
      const gateway = this.gateway;
      if (!gateway) throw new Error("Room joining requires an active Matrix session.");
      const roomId = await gateway.joinRoom(address);
      if (this.gateway === gateway) {
        this.conversations = mergeConversationList(this.conversations, gateway.getConversations(), false);
        this.applyDomainWorkspace(false);
      }
      return roomId;
    },
    onLeaveRoom: async (roomId) => {
      if (!this.gateway) throw new Error("Leaving a room requires an active Matrix session.");
      await this.gateway.leaveRoom(roomId);
    },
    onNavigate: (section) => useDelimaStore.getState().setSection(section),
    onOpenConversation: (conversationId, messageId) =>
      this.openConversation(conversationId, messageId),
    onDraftChange: (conversationId, value) => this.updateDraft(conversationId, value),
    onSendMessage: (conversationId, body, replyToMessageId) =>
      this.sendMessage(conversationId, body, replyToMessageId),
    onEditMessage: (conversationId, messageId, body) =>
      this.editMessage(conversationId, messageId, body),
    onDeleteMessage: (conversationId, messageId) =>
      this.deleteMessage(conversationId, messageId),
    onToggleReaction: (conversationId, messageId, key) =>
      this.toggleReaction(conversationId, messageId, key),
    onSendAttachment: (conversationId, file, caption, options) =>
      this.sendAttachment(conversationId, file, caption, options),
    onLoadAttachment: (conversationId, messageId, signal) =>
      this.loadAttachment(conversationId, messageId, signal),
    onRetryMessage: (conversationId, messageId) =>
      this.retryMessage(conversationId, messageId),
    onRetryDecryption: (conversationId, messageId) =>
      this.retryDecryption(conversationId, messageId),
    onLoadOlderMessages: (conversationId) => this.loadOlder(conversationId),
    onRetryTimeline: (conversationId) => this.retryTimeline(conversationId),
    onRetryConnection: () => {
      void this.retryConnection();
    },
    onThemeChange: (theme) => this.setTheme(theme),
    onRequestNotificationPermission: () => this.requestNotifications(),
    onNotificationsEnabledChange: (enabled) => this.setNotificationsEnabled(enabled),
    onNotificationModeChange: (mode) => this.setNotificationMode(mode),
    onQuietHoursChange: (quietHours) => this.setQuietHours(quietHours),
    onRoomNotificationModeChange: (conversationId, mode) =>
      this.setRoomNotificationMode(conversationId, mode),
    onGlobalSearch: (request) => this.globalSearch(request),
    onOpenGlobalSearchResult: (result) =>
      this.openGlobalSearchResult(result),
    onSearchUsers: (query) => this.searchUsers(query),
    onCreateConversation: (request) => this.createConversation(request),
    onInviteUser: (conversationId, userId) =>
      this.inviteUser(conversationId, userId),
    onSetUserBlocked: (userId, blocked) =>
      this.setUserBlocked(userId, blocked),
    onAcceptInvitation: (conversationId) =>
      this.acceptInvitation(conversationId),
    onDeclineInvitation: (conversationId) =>
      this.declineInvitation(conversationId),
    onVerifyDevice: (presentSas) => this.verifyDevice(presentSas),
    onSetupSecureRecovery: (presentRecoveryKey, requestAccountPassword) =>
      this.setupSecureRecovery(presentRecoveryKey, requestAccountPassword),
    onRecoverSecureHistory: (kind, secret) =>
      this.recoverSecureHistory(kind, secret),
    onInterruptEncryptionTrust: () => this.interruptEncryptionTrust(),
    onMessagesVisible: (conversationId, messageIds) =>
      this.messagesVisible(conversationId, messageIds),
    onTypingChange: (conversationId, isTyping) =>
      this.updateTyping(conversationId, isTyping),
    onConversationPaneWidthChange: (width) => {
      useDelimaStore.getState().setPaneWidth(saveConversationPaneWidth(width));
    },
  };

  public async boot(): Promise<void> {
    const run = ++this.lifecycle;
    const theme = loadThemePreference();
    useDelimaStore.getState().setTheme(theme);
    applyThemePreference(theme);
    this.installWindowListeners();
    this.pendingNotificationTarget = this.notificationService.takeLaunchTarget();
    this.backgroundDelivery = await this.notificationService.prepareBackgroundDelivery();

    const finishCachedShell = diagnostics.mark("cached-shell");
    try {
      this.storage = await openDelimaStorage({
        onBlocked: () => diagnostics.record({ name: "indexeddb-failure", outcome: "failure", reason: "blocked" }),
        onTerminated: () => diagnostics.record({ name: "indexeddb-failure", outcome: "failure", reason: "terminated" }),
      });
    } catch {
      this.storageUnavailable = true;
      diagnostics.record({ name: "indexeddb-failure", outcome: "failure", reason: "unavailable" });
    }
    if (run !== this.lifecycle) return;

    if (await this.completeSsoLogin(run)) {
      finishCachedShell();
      return;
    }

    let savedSession: AppSession | undefined;
    try {
      savedSession = await this.storage?.getLatestSession();
    } catch {
      this.storageUnavailable = true;
    }
    if (run !== this.lifecycle) return;

    if (!savedSession) {
      finishCachedShell();
      useDelimaStore.getState().setAuthentication({ state: "signed-out" });
      return;
    }

    this.session = savedSession;
    if (delimaEnvironment.demoModeEnabled && savedSession.id.startsWith("demo:")) {
      await this.startDemoWorkspace(savedSession);
      finishCachedShell();
      return;
    }

    const privacyRevisionAtStart = this.blockedUsersRevision;
    let privacyRefreshed = false;
    try {
      const authoritativeBlockedUsers = await fetchMatrixIgnoredUserIds(
        savedSession,
      );
      if (run !== this.lifecycle || this.session?.id !== savedSession.id) return;
      this.blockedUserIds = new Set(
        this.blockedUsersRevision === privacyRevisionAtStart
          ? authoritativeBlockedUsers
          : [...this.blockedUserIds, ...authoritativeBlockedUsers],
      );
      this.blockedUsersRevision += 1;
      privacyRefreshed = true;
      void this.storage
        ?.scrubBlockedUsers(savedSession.id, this.blockedUserIds)
        .catch(() => undefined);
    } catch {
      // Offline startup retains Delima's last privacy snapshot. A later sync
      // performs the same authoritative reconciliation when the server returns.
    }
    await this.loadCachedWorkspace(savedSession, privacyRefreshed);
    finishCachedShell();
    if (run !== this.lifecycle) return;
    await this.restoreRealSession(savedSession, run);
  }

  public dispose(): void {
    this.lifecycle += 1;
    this.unsubscribeBlockedUsersBroadcast();
    this.closeSearchIndex();
    this.clearTimers();
    this.removeWindowListeners();
    this.unsubscribeGateway?.();
    this.unsubscribeGateway = null;
    void this.gateway?.dispose().catch(() => undefined);
    void this.tabCoordinator.release();
    this.tabCoordinator.dispose();
    this.gateway = null;
    this.session = null;
    this.blockedUserIds.clear();
    this.storage?.close();
    this.storage = null;
  }

  private async discoverLogin(input: {
    accountAddress?: string;
    serverAddress?: string;
  }): Promise<LoginDiscoveryViewModel> {
    if (delimaEnvironment.demoModeEnabled && input.serverAddress && isControlledDemoServer(input.serverAddress)) {
      return { serverUrl: input.serverAddress, passwordSupported: true, ssoSupported: false, providers: [] };
    }
    const { discoverMatrixLogin } = await import("@/src/services/matrix-service");
    const discovery = await discoverMatrixLogin(input);
    return {
      serverUrl: discovery.serverUrl,
      passwordSupported: discovery.passwordSupported,
      ssoSupported: discovery.ssoSupported,
      oauthSupported: discovery.oauthSupported,
      providers: discovery.providers.map((provider) => ({
        id: provider.id,
        name: provider.name,
        ...(provider.brand ? { brand: provider.brand } : {}),
      })),
      ...(discovery.warning ? { warning: discovery.warning } : {}),
    };
  }

  private async startSso(
    discovery: LoginDiscoveryViewModel,
    providerId?: string,
  ): Promise<void> {
    const { createMatrixSsoUrl } = await import("@/src/services/matrix-service");
    const state = ssoState();
    const returnUrl = new URL(window.location.href);
    returnUrl.searchParams.delete("loginToken");
    returnUrl.searchParams.set("delima_sso_state", state);
    sessionStorage.setItem(SSO_STATE_KEY, state);
    sessionStorage.setItem(SSO_SERVER_KEY, discovery.serverUrl);
    const url = await createMatrixSsoUrl({
      serverUrl: discovery.serverUrl,
      redirectUrl: returnUrl.toString(),
      ...(providerId ? { providerId } : {}),
    });
    window.location.assign(url);
  }

  /** Exchanges a single-use SSO token without ever putting it in application state. */
  private async completeSsoLogin(run: number): Promise<boolean> {
    const url = new URL(window.location.href);
    const loginToken = url.searchParams.get("loginToken");
    let oauthCallback: (() => Promise<MatrixSession>) | undefined;
    if (url.searchParams.has("state") || url.hash.includes("state=")) {
      const { takeMatrixOAuthCallback } = await import("@/src/services/matrix-service");
      if (run !== this.lifecycle) return true;
      oauthCallback = takeMatrixOAuthCallback(url);
    }
    if (!loginToken && !oauthCallback) return false;

    const suppliedState = url.searchParams.get("delima_sso_state");
    const expectedState = sessionStorage.getItem(SSO_STATE_KEY);
    const serverAddress = sessionStorage.getItem(SSO_SERVER_KEY);
    const removeCallbackParameters = (): void => {
      url.searchParams.delete("loginToken");
      url.searchParams.delete("delima_sso_state");
      history.replaceState(history.state, "", `${url.pathname}${url.search}${url.hash}`);
      sessionStorage.removeItem(SSO_STATE_KEY);
      sessionStorage.removeItem(SSO_SERVER_KEY);
    };

    useDelimaStore.getState().setAuthentication({ state: "submitting" });
    try {
      if (!oauthCallback && (!expectedState || !suppliedState || suppliedState !== expectedState || !serverAddress || !loginToken)) {
        throw new Error("invalid-sso-state");
      }
      const gateway = await this.ensureGateway();
      const session = oauthCallback
        ? await gateway.restoreSession(await oauthCallback())
        : await gateway.loginWithToken({
          serverAddress: serverAddress!,
          loginToken: loginToken!,
          deviceName: "Delima Web",
        });
      if (run !== this.lifecycle) return true;
      this.session = session;
      const privacyRefreshed = await gateway
        .refreshIgnoredUserIds()
        .then(() => true)
        .catch(() => false);
      this.blockedUserIds = new Set(gateway.getIgnoredUserIds());
      this.demoSession = false;
      this.encryptedRoomIds.clear();
      this.encryptionTrustState = gateway.encryptionTrustState;
      await this.saveSession(session);
      if (!(await this.claimSessionLeadership(session.id))) {
        await this.teardownGateway();
        await this.loadCachedWorkspace(session, privacyRefreshed);
        this.showSecondaryTabNotice();
        return true;
      }
      this.conversations = gateway
        .getConversations()
        .map((conversation) => this.preserveRoomEncryption(conversation));
      this.startDomainWorkspace(session, undefined, true);
      await gateway.start({ initialTimelineLimit: 30, lazyLoadMembers: true });
    } catch (error) {
      const safe = knownError(error);
      useDelimaStore.getState().setAuthentication({
        state: "error",
        error:
          error instanceof Error && error.message === "invalid-sso-state"
            ? "Single sign-on could not be verified. Start again from Delima."
            : safe.message,
        errorDetails: safe.technicalCode ?? safe.code,
      });
      await this.teardownGateway();
    } finally {
      if (loginToken && !oauthCallback) removeCallbackParameters();
    }
    return true;
  }

  private async login(request: LoginRequest): Promise<void> {
    // A sign-in attempt is an account boundary even if the previous gateway is
    // still winding down. Invalidate account-scoped async work immediately.
    this.lifecycle += 1;
    const searchCleanup = this.clearSearchIndexForAccountBoundary();
    this.session = null;
    this.blockedUserIds.clear();
    this.liveActivity.clear();
    this.clearTimers();
    this.conversations = [];
    this.timelineLoads.clear();
    this.historyLoads.clear();
    this.timelines.clear();
    this.drafts.clear();
    this.pendingSends.clear();
    this.lastReceipts.clear();
    this.demoAttachments.clear();
    this.demoHistoryDepth.clear();
    useDelimaStore.getState().setAuthentication({ state: "submitting" });
    await searchCleanup;
    await this.teardownGateway();
    this.encryptedRoomIds.clear();

    if (
      delimaEnvironment.demoModeEnabled &&
      isControlledDemoServer(request.serverAddress)
    ) {
      const now = Date.now();
      const session: MatrixSession = {
        id: `demo:${request.username.toLowerCase()}`,
        serverUrl: request.serverAddress,
        userId: request.username.startsWith("@")
          ? request.username
          : `@${request.username}:delima.local`,
        deviceId: "DELIMADEMO",
        accessToken: `demo.${crypto.randomUUID?.() ?? "session"}`,
        createdAt: now,
        lastUsedAt: now,
      };
      this.session = session;
      this.blockedUserIds.clear();
      this.demoSession = true;
      this.sessionSyncLeader = true;
      await this.saveSession(session);
      await this.startDemoWorkspace(session);
      return;
    }

    try {
      const gateway = await this.ensureGateway();
      const session = await gateway.login({
        serverAddress: request.serverAddress,
        username: request.username,
        password: request.password,
        deviceName: "Delima Web",
      });
      this.session = session;
      const privacyRefreshed = await gateway
        .refreshIgnoredUserIds()
        .then(() => true)
        .catch(() => false);
      this.blockedUserIds = new Set(gateway.getIgnoredUserIds());
      this.demoSession = false;
      this.encryptionTrustState = gateway.encryptionTrustState;
      await this.saveSession(session);
      if (!(await this.claimSessionLeadership(session.id))) {
        await this.teardownGateway();
        await this.loadCachedWorkspace(session, privacyRefreshed);
        this.showSecondaryTabNotice();
        return;
      }
      this.conversations = gateway
        .getConversations()
        .map((conversation) => this.preserveRoomEncryption(conversation));
      this.startDomainWorkspace(session, undefined, true);
      await gateway.start({ initialTimelineLimit: 30, lazyLoadMembers: true });
    } catch (error) {
      const safe = knownError(error);
      useDelimaStore.getState().setAuthentication({
        state: "error",
        error: safe.message,
        errorDetails: safe.technicalCode ?? safe.code,
      });
      await this.teardownGateway();
      throw new Error("Delima sign-in failed");
    }
  }

  private async restoreRealSession(
    session: AppSession,
    run: number,
    loadCachedAfterPrivacyRefresh = false,
  ): Promise<void> {
    const finishSync = diagnostics.mark("initial-sync");
    let cachedWorkspaceLoaded = false;
    let privacyRefreshed = false;
    try {
      if (loadCachedAfterPrivacyRefresh) {
        const storedBlockedUsers =
          (await this.storage?.getCachedBlockedUserIds(session.id)) ?? [];
        if (run !== this.lifecycle || this.session?.id !== session.id) return;
        this.blockedUserIds = new Set([
          ...this.blockedUserIds,
          ...normalizeBlockedUserIds(storedBlockedUsers),
        ]);
        this.blockedUsersRevision += 1;
      }
      if (!(await this.claimSessionLeadership(session.id))) {
        const storedBlockedUsers =
          (await this.storage?.getCachedBlockedUserIds(session.id)) ?? [];
        if (run === this.lifecycle && this.session?.id === session.id) {
          this.applyBlockedUserIds(storedBlockedUsers, "cache");
        }
        if (loadCachedAfterPrivacyRefresh) {
          await this.loadCachedWorkspace(session);
          cachedWorkspaceLoaded = true;
        }
        this.showSecondaryTabNotice();
        return;
      }
      const gateway = await this.ensureGateway();
      const restored = await gateway.restoreSession(session);
      if (run !== this.lifecycle) return;
      this.session = restored;
      this.blockedUserIds = new Set([
        ...this.blockedUserIds,
        ...gateway.getIgnoredUserIds(),
      ]);
      gateway.seedIgnoredUserIds([...this.blockedUserIds]);
      privacyRefreshed = await gateway
        .refreshIgnoredUserIds()
        .then(() => true)
        .catch(() => false);
      this.blockedUserIds = new Set(gateway.getIgnoredUserIds());
      this.blockedUsersRevision += 1;
      this.encryptionTrustState = gateway.encryptionTrustState;
      await this.saveSession(restored);
      if (loadCachedAfterPrivacyRefresh) {
        await this.loadCachedWorkspace(restored, privacyRefreshed);
        cachedWorkspaceLoaded = true;
      }
      await gateway.start({ initialTimelineLimit: 30, lazyLoadMembers: true });
      finishSync();
    } catch (error) {
      if (run !== this.lifecycle) return;
      const safe = knownError(error);
      if (safe.code === "invalid-session" || safe.code === "session-expired") {
        await this.expireSession(safe.message);
        return;
      }
      if (loadCachedAfterPrivacyRefresh && !cachedWorkspaceLoaded) {
        await this.loadCachedWorkspace(session);
      }
      useDelimaStore.getState().setConnection({
        state: navigator.onLine ? "sync-error" : "offline",
        message: navigator.onLine
          ? "Saved conversations are available, but the server could not be reached."
          : "Offline — showing saved conversations",
      });
      useDelimaStore.getState().setConversationListStatus(false, safe.message);
    }
  }

  private async loadCachedWorkspace(
    session: AppSession,
    authoritativeBlockedUsers = false,
  ): Promise<void> {
    let activeConversationId: string | undefined;
    const blockedUsersRevisionAtStart = this.blockedUsersRevision;
    try {
      const [conversations, draftRecords, storedActive, storedBlockedUsers] = await Promise.all([
        this.storage?.getConversations(session.id) ?? Promise.resolve([]),
        this.storage?.getDrafts(session.id) ?? Promise.resolve([]),
        this.storage?.getMetadata(`${ACTIVE_CONVERSATION_PREFIX}${session.id}`),
        this.storage?.getCachedBlockedUserIds(session.id) ?? Promise.resolve([]),
      ]);
      if (this.blockedUsersRevision === blockedUsersRevisionAtStart) {
        this.blockedUserIds = new Set(
          authoritativeBlockedUsers
            ? this.blockedUserIds
            : [
                ...this.blockedUserIds,
                ...normalizeBlockedUserIds(storedBlockedUsers),
              ],
        );
        this.blockedUsersRevision += 1;
      }
      const privacySafeConversations = conversations
        .map((conversation) =>
          filterBlockedConversation(conversation, this.blockedUserIds, {
            conservativeCounts: true,
          }),
        )
        .filter(({ blockedInvite }) => blockedInvite !== true);
      this.conversations = privacySafeConversations.map((conversation) =>
        this.preserveRoomEncryption(conversation),
      );
      draftRecords.forEach((draft) => this.drafts.set(draft.roomId, draft.text));
      activeConversationId =
        typeof storedActive === "string"
          ? storedActive
          : privacySafeConversations[0]?.id;
      if (
        activeConversationId &&
        !privacySafeConversations.some(({ id }) => id === activeConversationId)
      ) {
        activeConversationId = privacySafeConversations[0]?.id;
      }
      const storage = this.storage;
      if (storage) {
        const purgeResults = await Promise.allSettled(
          privacySafeConversations
            .filter(({ isEncrypted }) => isEncrypted)
            .map(({ id }) => storage.deleteTimeline(session.id, id)),
        );
        if (purgeResults.some(({ status }) => status === "rejected")) {
          this.storageUnavailable = true;
          diagnostics.record({
            name: "indexeddb-failure",
            outcome: "failure",
            reason: "secure-timeline-purge",
          });
        }
      }
      const activeConversation = privacySafeConversations.find(
        ({ id }) => id === activeConversationId,
      );
      if (
        activeConversationId &&
        activeConversation?.encryptionState === "unencrypted"
      ) {
        const cachedTimeline = await this.storage?.getTimeline(
          session.id,
          activeConversationId,
        );
        if (cachedTimeline) {
          const recovered = filterBlockedTimeline(
            recoverCachedSends(cachedTimeline.messages),
            this.blockedUserIds,
          );
          this.timelines.set(activeConversationId, recovered);
          this.restorePendingSends(recovered);
        }
      }
    } catch {
      this.storageUnavailable = true;
      diagnostics.record({ name: "indexeddb-failure", outcome: "failure", reason: "read" });
    }
    this.startDomainWorkspace(session, activeConversationId, true);
  }

  private startDomainWorkspace(
    session: AppSession | MatrixSession,
    activeConversationId?: string,
    loading = false,
  ): void {
    this.conversations = mergeConversationList(
      [],
      this.conversations
        .filter(({ blockedInvite }) => blockedInvite !== true)
        .map((conversation) =>
          this.withOptimisticUnread(
            this.preserveRoomEncryption(
              filterBlockedConversation(conversation, this.blockedUserIds),
            ),
          ),
        ),
      true,
    );
    const details = this.buildConversationDetails(session.userId);
    const connection = this.gateway
      ? connectionToViewModel(this.gateway.connectionState)
      : { state: "connecting" as const, message: "Connecting…" };
    useDelimaStore.getState().startWorkspace({
      profile: profileFromSession(session),
      conversations: buildConversationList(
        this.conversations,
        Object.fromEntries(this.drafts),
        true,
      ),
      conversationDetails: details,
      activeConversationId,
      activity: this.activityFor(connection),
      connection,
      settings: this.currentSettings(this.gateway?.cryptoState === "ready"),
      preferredConversationPaneWidth: loadConversationPaneWidth(),
    });
    useDelimaStore.getState().setConversationListStatus(loading);
    void this.initializeSearchIndex(session);
    this.openPendingNotificationTarget();
  }

  private async startDemoWorkspace(session: AppSession): Promise<void> {
    this.demoSession = true;
    this.encryptionTrustState = demoTrustState();
    this.pendingDeviceVerification = undefined;
    const fixture = createDemoWorkspace();
    let activeConversationId: string | undefined;
    try {
      const [records, storedActive, storedBlockedUsers] = await Promise.all([
        this.storage?.getDrafts(session.id),
        this.storage?.getMetadata(`${ACTIVE_CONVERSATION_PREFIX}${session.id}`),
        this.storage?.getCachedBlockedUserIds(session.id),
      ]);
      this.blockedUserIds = new Set(
        normalizeBlockedUserIds(storedBlockedUsers ?? []),
      );
      this.blockedUsersRevision += 1;
      records?.forEach((draft) => {
        this.drafts.set(draft.roomId, draft.text);
        const detail = fixture.conversationDetails[draft.roomId];
        if (detail) fixture.conversationDetails[draft.roomId] = { ...detail, draft: draft.text };
        const item = fixture.conversations.find((candidate) => candidate.id === draft.roomId);
        if (item) item.hasDraft = draft.text.trim().length > 0;
      });
      if (
        typeof storedActive === "string" &&
        fixture.conversationDetails[storedActive]
      ) {
        activeConversationId = storedActive;
      }
    } catch {
      this.storageUnavailable = true;
    }
    const settings = this.withStorageNotice(fixture.settings);
    settings.notifications.enabled =
      settings.notifications.permission === "granted" && this.notificationEnabled;
    settings.notifications.mode = this.notificationPreferences.mode;
    settings.notifications.quietHours = this.notificationPreferences.quietHours;
    settings.notifications.roomModes = this.notificationPreferences.roomModes;
    settings.notifications.backgroundDelivery = this.backgroundDelivery;
    settings.security.deviceVerificationAvailable = true;
    settings.security.secureHistoryRecoveryAvailable = true;
    settings.security.trustState = this.encryptionTrustState;
    this.stageDemoDomain(fixture);
    this.conversations = this.conversations.map((conversation) =>
      filterBlockedConversation(conversation, this.blockedUserIds),
    );
    for (const [roomId, messages] of this.timelines) {
      this.timelines.set(
        roomId,
        filterBlockedTimeline(messages, this.blockedUserIds),
      );
    }
    const connection = { state: "connected" as const, message: "Connected" };
    useDelimaStore.getState().startWorkspace({
      profile: fixture.profile,
      conversations: buildConversationList(
        this.conversations,
        Object.fromEntries(this.drafts),
        true,
      ),
      conversationDetails: this.buildConversationDetails(session.userId),
      activity: this.activityFor(connection),
      activeConversationId,
      settings,
      connection,
      preferredConversationPaneWidth: loadConversationPaneWidth(),
    });
    void this.initializeSearchIndex(session);
  }

  private stageDemoDomain(fixture: DemoWorkspace): void {
    const joinedConversations = fixture.conversations.map((item) => {
      const detail = fixture.conversationDetails[item.id];
      const latestMessage = detail?.messages[detail.messages.length - 1];
      return {
        id: item.id,
        name: item.name,
        ...(item.kind === "direct" ? { isDirect: true } : {}),
        ...(detail?.participantCount !== undefined
          ? { participantCount: detail.participantCount }
          : {}),
        ...(detail?.membersComplete !== undefined
          ? { membersComplete: detail.membersComplete }
          : {}),
        participantNames: [
          ...(detail?.participantNames ?? item.participantNames ?? []),
        ],
        ...(detail?.participantPresence?.length
          ? { participantPresence: [...detail.participantPresence] }
          : {}),
        ...(item.avatarUrl ? { avatarUrl: item.avatarUrl } : {}),
        membership: item.isArchived ? "left" as const : "joined" as const,
        isEncrypted: item.isEncrypted === true,
        encryptionState: item.isEncrypted === true
          ? "encrypted" as const
          : "unencrypted" as const,
        isMuted: item.isMuted === true,
        ...(item.updatedAt !== undefined
          ? { lastActivityAt: item.updatedAt }
          : {}),
        ...(latestMessage ? { lastMessageSenderId: latestMessage.senderId } : {}),
        ...(item.preview ? { lastMessagePreview: item.preview } : {}),
        unreadCount: item.unreadCount ?? 0,
        mentionCount: item.mentionCount ?? 0,
        hasDraft: item.hasDraft === true,
        hasFailedSend: item.hasFailedMessage === true,
      } satisfies Conversation;
    });
    const knownRoomIds = new Set(joinedConversations.map(({ id }) => id));
    const invitedConversations = fixture.activity.flatMap((item) => {
      const roomId = item.conversationId;
      if (item.kind !== "invitation" || !roomId || knownRoomIds.has(roomId)) {
        return [];
      }
      knownRoomIds.add(roomId);
      const detail = fixture.conversationDetails[roomId];
      if (!detail) return [];
      return [{
        id: roomId,
        name: detail.name,
        ...(detail.participantCount !== undefined
          ? { participantCount: detail.participantCount }
          : {}),
        ...(detail.membersComplete !== undefined
          ? { membersComplete: detail.membersComplete }
          : {}),
        participantNames: [...(detail.participantNames ?? [])],
        membership: "invited" as const,
        isEncrypted: detail.isEncrypted === true,
        encryptionState: detail.isEncrypted === true
          ? "encrypted" as const
          : "unencrypted" as const,
        isMuted: false,
        ...(item.timestamp !== undefined ? { lastActivityAt: item.timestamp } : {}),
        unreadCount: 0,
        mentionCount: 0,
        hasDraft: false,
        hasFailedSend: false,
      } satisfies Conversation];
    });
    this.conversations = [...joinedConversations, ...invitedConversations];
    this.timelines.clear();
    for (const [roomId, detail] of Object.entries(fixture.conversationDetails)) {
      const listItem = fixture.conversations.find(({ id }) => id === roomId);
      this.timelines.set(
        roomId,
        detail.messages.map((message) => ({
          id: message.id,
          eventId: message.id,
          roomId,
          senderId: message.senderId,
          senderName: message.senderName,
          ...(message.senderAvatarUrl
            ? { senderAvatarUrl: message.senderAvatarUrl }
            : {}),
          timestamp: message.timestamp,
          kind: message.isRedacted
            ? "redacted" as const
            : message.attachment?.kind === "image"
              ? "image" as const
              : message.attachment
                ? "file" as const
                : "text" as const,
          body: message.body,
          ...(message.attachment ? { attachment: message.attachment } : {}),
          ...(message.reply ? { reply: message.reply } : {}),
          ...(message.reactions?.length
            ? { reactions: [...message.reactions] }
            : {}),
          ...(message.readBy?.length ? { readBy: [...message.readBy] } : {}),
          deliveryState:
            message.status === "sending"
              ? "sending" as const
              : message.status === "failed"
                ? "failed" as const
                : "sent" as const,
          isEdited: message.isEdited === true,
          isHighlight:
            detail.firstUnreadMessageId === message.id &&
            (listItem?.mentionCount ?? 0) > 0,
          sendAttempt: 1,
        })),
      );
    }
  }

  private buildConversationDetails(currentUserId: string): Record<string, ConversationViewModel> {
    const previous = useDelimaStore.getState().conversationDetails;
    return Object.fromEntries(
      this.conversations.map((conversation) => {
        const built = buildConversationView(
          conversation,
          this.timelines.get(conversation.id) ?? [],
          currentUserId,
          this.drafts.get(conversation.id),
        );
        const old = previous[conversation.id];
        return [
          conversation.id,
          old
            ? {
                ...built,
                historyState: old.historyState,
                historyError: old.historyError,
                timelineState: old.timelineState,
                timelineError: old.timelineError,
                focusMessageId: old.focusMessageId,
              }
            : built,
        ];
      }),
    );
  }

  private activityFor(
    connection: ReturnType<typeof connectionToViewModel>,
  ): ActivityItemViewModel[] {
    const exactItems = [...this.liveActivity.values()].sort(
      (left, right) => (right.timestamp ?? 0) - (left.timestamp ?? 0),
    );
    const exactRoomIds = new Set(
      exactItems
        .filter((item) => item.kind === "mention" || item.kind === "message" || item.kind === "reply")
        .map((item) => item.conversationId)
        .filter((roomId): roomId is string => Boolean(roomId)),
    );
    const summaryItems = buildActivity(this.conversations, connection).filter(
      (item) =>
        !(
          exactRoomIds.has(item.conversationId ?? "") &&
          (item.kind === "mention" || item.kind === "unread")
        ),
    );
    return [...exactItems, ...summaryItems].sort(
      (left, right) => (right.timestamp ?? 0) - (left.timestamp ?? 0),
    );
  }

  private recordLiveActivity(
    roomId: string,
    messages: readonly TimelineMessage[],
  ): void {
    if (!this.session) return;
    const conversation = this.conversations.find(({ id }) => id === roomId);
    if (!conversation) return;
    const state = useDelimaStore.getState();
    const activelyReading =
      state.view.mode === "app" &&
      state.view.activeConversationId === roomId &&
      document.visibilityState === "visible" &&
      document.hasFocus();
    if (activelyReading) return;

    for (const message of messages) {
      if (
        message.senderId === this.session.userId ||
        !message.eventId ||
        !["text", "notice", "file", "image"].includes(message.kind) ||
        (message.isHighlight !== true && !message.reply && message.isNotifiable !== true)
      ) {
        continue;
      }
      const kind = message.isHighlight
        ? "mention"
        : message.reply
          ? "reply"
          : "message";
      const title =
        kind === "mention"
          ? `${message.senderName} mentioned you`
          : kind === "reply"
            ? `${message.senderName} replied`
            : `New message from ${message.senderName}`;
      const preview = timelineMessagePreview(message);
      const item: ActivityItemViewModel = {
        id: `${kind}:${roomId}:${message.eventId}`,
        kind,
        title,
        description: preview ? `${conversation.name} · ${preview}` : conversation.name,
        timestamp: message.timestamp,
        conversationId: roomId,
        messageId: message.id,
        isUnread: true,
      };
      this.liveActivity.set(item.id, item);
    }

    const retained = [...this.liveActivity.values()]
      .sort((left, right) => (right.timestamp ?? 0) - (left.timestamp ?? 0))
      .slice(0, 100);
    this.liveActivity.clear();
    retained.forEach((item) => this.liveActivity.set(item.id, item));
  }

  private markLiveActivityRead(roomId: string, messageId?: string): void {
    if (!messageId) return;
    let changed = false;
    for (const [id, item] of this.liveActivity) {
      if (item.conversationId === roomId && item.messageId === messageId && item.isUnread) {
        this.liveActivity.set(id, { ...item, isUnread: false });
        changed = true;
      }
    }
    if (!changed) return;
    const state = useDelimaStore.getState();
    if (state.view.mode === "app") {
      state.setActivity(this.activityFor(state.view.connection));
    }
  }

  private applyDomainWorkspace(
    allowReorder: boolean,
    previous: readonly Conversation[] = this.conversations,
  ): void {
    if (!this.session) return;
    const protectedConversations = this.conversations
      .filter(({ blockedInvite }) => blockedInvite !== true)
      .map((conversation) =>
        this.preserveRoomEncryption(
          filterBlockedConversation(conversation, this.blockedUserIds),
        ),
      );
    const ordered = allowReorder
      ? mergeConversationList([], protectedConversations, true)
      : mergeConversationList(previous, protectedConversations, false);
    this.conversations = ordered;
    const state = useDelimaStore.getState();
    const connection =
      state.view.mode === "app"
        ? state.view.connection
        : { state: "connecting" as const, message: "Connecting…" };
    state.replaceWorkspaceData(
      buildConversationList(ordered, Object.fromEntries(this.drafts), true),
      this.buildConversationDetails(this.session.userId),
      this.activityFor(connection),
    );
    state.setConversationListStatus(false);
    this.openPendingNotificationTarget();
    this.persistConversations();
  }

  private async ensureGateway(): Promise<MatrixGateway> {
    if (this.gateway) return this.gateway;
    const { createMatrixGateway } = await import("@/src/services/matrix-service");
    const gateway = createMatrixGateway({
      onSessionRefresh: async (session) => {
        if (this.gateway === gateway && this.session?.id === session.id) {
          this.session = session;
          await this.saveSession(session);
        }
      },
    });
    this.unsubscribeGateway = gateway.subscribe(this.handleGatewayEvent);
    this.gateway = gateway;
    return gateway;
  }

  private readonly handleGatewayEvent = (event: MatrixGatewayEvent): void => {
    if (!this.session) return;
    if (event.type === "ignored-users") {
      this.applyBlockedUserIds(event.userIds, event.source);
      return;
    }
    if (event.type === "connection") {
      const connection = connectionToViewModel(event.state);
      useDelimaStore.getState().setConnection(connection);
      useDelimaStore.getState().setActivity(this.activityFor(connection));
      if (event.state.status === "connected") {
        this.searchBackfillCoveredRoomIds.clear();
        this.scheduleSearchBackfill(true);
      }
      return;
    }
    if (event.type === "conversations") {
      this.discardPendingConversationUpdates();
      const previous = this.conversations;
      const incoming = event.conversations
        .filter(({ blockedInvite }) => blockedInvite !== true)
        .map((conversation) =>
          this.withOptimisticUnread(
            this.preserveRoomEncryption(
              filterBlockedConversation(conversation, this.blockedUserIds),
            ),
          ),
        );
      this.conversations =
        event.source === "cache"
          ? mergeConversationCacheSnapshot(previous, incoming)
          : event.source === "sync"
            ? mergePreparedConversationSnapshot(previous, incoming)
            : incoming;
      // A prepared/incremental snapshot is authoritative, while the SDK's
      // earlier cache snapshot is merged above. Both are ordered by the best
      // recent activity now known instead of freezing a stale restored order.
      this.applyDomainWorkspace(true, previous);
      this.indexLoadedTimelines();
      this.scheduleSearchBackfill();
      const currentView = useDelimaStore.getState().view;
      const activeId =
        currentView.mode === "app" ? currentView.activeConversationId : undefined;
      if (this.gateway?.connectionState.status === "connected") {
        // This also catches rooms imported by syncLeftRooms after the first
        // PREPARED snapshot; the gateway de-duplicates already-attempted IDs.
        void this.gateway.hydrateConversationSummaries();
      }
      if (event.source === "sync") {
        if (activeId) {
          void this.gateway?.hydrateRoomMembers(activeId, 10);
          void this.loadConversationTimeline(activeId);
        }
      } else if (activeId && !this.timelines.has(activeId)) {
        this.loadLiveTimeline(activeId);
      }
      return;
    }
    if (event.type === "conversation") {
      if (event.conversation.blockedInvite === true) {
        this.removeConversation(event.conversation.id);
        return;
      }
      const updated = this.withOptimisticUnread(
        this.withTimelineActivity(
          this.preserveRoomEncryption(
            filterBlockedConversation(
              event.conversation,
              this.blockedUserIds,
            ),
          ),
        ),
      );
      if (event.coalesce === true) {
        this.queueConversationUpdate(updated);
        return;
      }
      // A newer immediate SDK update wins over any background projection that
      // was waiting for the coalescing window.
      this.pendingConversationUpdates.delete(updated.id);
      const existing = this.conversations.findIndex(({ id }) => id === updated.id);
      if (existing >= 0) {
        this.conversations = this.conversations.map((conversation, index) =>
          index === existing ? updated : conversation,
        );
      } else {
        this.conversations = [...this.conversations, updated];
      }
      this.applySingleConversation(updated.id);
      this.indexTimelineMessages(
        updated.id,
        this.timelines.get(updated.id) ?? [],
      );
      if (existing < 0) this.scheduleSearchBackfill();
      return;
    }
    if (event.type === "conversation-removed") {
      this.removeConversation(event.roomId);
      return;
    }
    if (event.type === "messages") {
      const removed = new Set(event.removedEventIds ?? []);
      const current = (this.timelines.get(event.roomId) ?? []).filter(
        (message) => !message.eventId || !removed.has(message.eventId),
      );
      const safeIncoming = filterBlockedTimeline(
        event.messages,
        this.blockedUserIds,
      );
      const next =
        event.mode === "replace"
          ? reconcileTimeline([], safeIncoming)
          : reconcileTimeline(current, safeIncoming);
      this.timelines.set(event.roomId, next);
      if (event.live === true) {
        this.recordLiveActivity(event.roomId, safeIncoming);
        this.notifyForMessages(event.roomId, safeIncoming);
      }
      this.refreshConversation(event.roomId);
      this.persistTimeline(event.roomId);
      if (removed.size) {
        void this.searchIndex
          ?.removeDocuments([...removed])
          .catch(() => undefined);
      }
      this.indexTimelineMessages(event.roomId, safeIncoming);
      return;
    }
    if (event.type === "session-expired") {
      void this.expireSession("Your session has expired. Sign in again.");
      return;
    }
    if (event.type === "crypto") {
      useDelimaStore.getState().setSettings(this.currentSettings(event.state === "ready"));
      if (event.state === "ready") this.scheduleSearchBackfill(true);
      return;
    }
    if (event.type === "encryption-trust") {
      this.encryptionTrustState = event.state;
      useDelimaStore.getState().setSettings(
        this.currentSettings(this.gateway?.cryptoState === "ready"),
      );
      return;
    }
    if (event.type === "incoming-device-verification") {
      this.pendingDeviceVerification = event.request ?? undefined;
      useDelimaStore.getState().setSettings(
        this.currentSettings(this.gateway?.cryptoState === "ready"),
      );
      return;
    }
    if (event.type === "error" && event.error.code === "sync-failed") {
      useDelimaStore.getState().setConversationListStatus(false, event.error.message);
    }
  };

  private applyBlockedUserIds(
    userIds: readonly string[],
    source: "cache" | "sync" | "local" | "broadcast",
  ): void {
    if (!this.session) return;
    const received = normalizeBlockedUserIds(userIds);
    // The application cache is the startup privacy barrier. Never reveal
    // previously blocked content merely because the SDK cache has not loaded
    // account data yet; a prepared sync or explicit local action can reconcile
    // the authoritative list moments later.
    const next = new Set(
      source === "cache"
        ? [...this.blockedUserIds, ...received]
        : received,
    );
    next.delete(this.session.userId);
    const added = [...next].filter((userId) => !this.blockedUserIds.has(userId));
    const removed = [...this.blockedUserIds].filter((userId) => !next.has(userId));
    const changed = added.length > 0 || removed.length > 0;
    this.blockedUserIds = next;
    if (changed) this.blockedUsersRevision += 1;
    if (added.length) this.notificationService.hideSenders(added);

    // Discover participant associations before the blocked messages disappear
    // from the in-memory timelines. The subsequent Matrix room projection
    // supplies an authoritative roster for small rooms and direct chats.
    this.conversations = this.conversations
      .filter(({ blockedInvite }) => blockedInvite !== true)
      .map((conversation) => {
        const associated = new Set(conversation.blockedParticipantIds ?? []);
        for (const participant of conversation.participantPresence ?? []) {
          if (next.has(participant.userId)) associated.add(participant.userId);
        }
        for (const message of this.timelines.get(conversation.id) ?? []) {
          if (next.has(message.senderId)) associated.add(message.senderId);
        }
        return filterBlockedConversation(
          {
            ...conversation,
            blockedParticipantIds: [...associated],
          },
          next,
        );
      });
    for (const [roomId, messages] of this.timelines) {
      this.timelines.set(roomId, filterBlockedTimeline(messages, next));
    }
    for (const conversation of this.conversations) {
      if (conversation.blockedParticipantIds?.length) {
        this.stopTyping(conversation.id);
        if (
          conversation.isDirect === true ||
          conversation.participantCount === 2
        ) {
          this.abortAttachmentUploads(conversation.id);
        }
      }
    }
    if (added.length) this.stopAllTyping();
    // Activity cards are denormalized snippets. Rebuilding them from the
    // privacy-filtered room state is cheaper and safer than trying to infer the
    // sender of entries written by an older build.
    this.liveActivity.clear();

    if (changed) {
      this.searchBackfillAbort?.abort(searchAbortError());
      this.searchBackfillAbort = null;
      this.searchBackfillPromise = null;
      this.searchBackfillQueued = false;
      this.searchBackfillActiveRoomIds.clear();
      if (added.length) {
        void this.searchIndex?.removeSenders(added).catch(() => undefined);
      }
      if (removed.length && this.searchIndex) {
        const index = this.searchIndex;
        void index
          .clear()
          .then(() => {
            if (this.searchIndex !== index) return;
            this.searchBackfillCoveredRoomIds.clear();
            this.indexLoadedTimelines();
            this.scheduleSearchBackfill(true);
          })
          .catch(() => undefined);
      }
    }

    const sessionId = this.session.id;
    void this.storage
      ?.scrubBlockedUsers(sessionId, next)
      .catch(() => {
        this.storageUnavailable = true;
      });
    if (changed && source !== "broadcast" && this.sessionSyncLeader) {
      this.tabCoordinator.broadcastBlockedUsers(sessionId, [...next]);
    }

    this.applyDomainWorkspace(true);
    useDelimaStore.getState().setSettings(
      this.currentSettings(this.gateway?.cryptoState === "ready" || this.demoSession),
    );
  }

  private queueConversationUpdate(conversation: Conversation): void {
    this.pendingConversationUpdates.set(conversation.id, conversation);
    if (
      this.pendingConversationUpdates.size >= CONVERSATION_UPDATE_BATCH_SIZE
    ) {
      this.flushPendingConversationUpdates();
      return;
    }
    if (this.conversationUpdateTimer) {
      clearTimeout(this.conversationUpdateTimer);
      this.transientTimers.delete(this.conversationUpdateTimer);
    }
    const timer = setTimeout(() => {
      this.transientTimers.delete(timer);
      if (this.conversationUpdateTimer === timer) {
        this.conversationUpdateTimer = null;
      }
      this.flushPendingConversationUpdates();
    }, CONVERSATION_UPDATE_DEBOUNCE_MS);
    this.conversationUpdateTimer = timer;
    this.transientTimers.add(timer);
  }

  private discardPendingConversationUpdates(): void {
    if (this.conversationUpdateTimer) {
      clearTimeout(this.conversationUpdateTimer);
      this.transientTimers.delete(this.conversationUpdateTimer);
      this.conversationUpdateTimer = null;
    }
    this.pendingConversationUpdates.clear();
  }

  private flushPendingConversationUpdates(): void {
    if (this.conversationUpdateTimer) {
      clearTimeout(this.conversationUpdateTimer);
      this.transientTimers.delete(this.conversationUpdateTimer);
      this.conversationUpdateTimer = null;
    }
    if (!this.session || this.pendingConversationUpdates.size === 0) return;
    const updates = new Map(this.pendingConversationUpdates);
    this.pendingConversationUpdates.clear();
    const knownIds = new Set(this.conversations.map(({ id }) => id));
    this.conversations = this.conversations.map(
      (conversation) => updates.get(conversation.id) ?? conversation,
    );
    for (const conversation of updates.values()) {
      if (!knownIds.has(conversation.id)) this.conversations.push(conversation);
    }
    this.conversations = mergeConversationList([], this.conversations, true);

    const state = useDelimaStore.getState();
    const details = { ...state.conversationDetails };
    for (const roomId of updates.keys()) {
      const conversation = this.conversations.find(({ id }) => id === roomId);
      if (!conversation) continue;
      const previous = details[roomId];
      const built = buildConversationView(
        conversation,
        this.timelines.get(roomId) ?? [],
        this.session.userId,
        this.drafts.get(roomId),
      );
      details[roomId] = {
        ...built,
        historyState: previous?.historyState ?? built.historyState,
        historyError: previous?.historyError,
        timelineState: previous?.timelineState ?? built.timelineState,
        timelineError: previous?.timelineError,
      };
    }
    const connection =
      state.view.mode === "app"
        ? state.view.connection
        : { state: "connecting" as const, message: "Connecting…" };
    state.replaceWorkspaceData(
      buildConversationList(
        this.conversations,
        Object.fromEntries(this.drafts),
        true,
      ),
      details,
      this.activityFor(connection),
    );
    state.setConversationListStatus(false);
    this.persistConversations();
  }

  private withTimelineActivity(conversation: Conversation): Conversation {
    const timeline = this.timelines.get(conversation.id) ?? [];
    if (timeline.length === 0) return conversation;
    const latest = timeline.reduce<TimelineMessage | undefined>(
      (candidate, message) =>
        !candidate || message.timestamp >= candidate.timestamp
          ? message
          : candidate,
      undefined,
    );
    if (
      !latest ||
      (conversation.lastActivityAt !== undefined &&
        latest.timestamp < conversation.lastActivityAt)
    ) {
      return {
        ...conversation,
        hasFailedSend: timeline.some(
          (message) => message.deliveryState === "failed",
        ),
      };
    }
    const preview = timelineMessagePreview(latest);
    return {
      ...conversation,
      lastActivityAt: latest.timestamp,
      ...(preview ? { lastMessagePreview: preview } : {}),
      hasFailedSend: timeline.some(
        (message) => message.deliveryState === "failed",
      ),
    };
  }

  private refreshConversation(roomId: string): void {
    if (!this.session) return;
    const conversationIndex = this.conversations.findIndex(({ id }) => id === roomId);
    const currentConversation = this.conversations[conversationIndex];
    if (!currentConversation) return;
    const conversation = this.withOptimisticUnread(
      this.withTimelineActivity(currentConversation),
    );
    this.conversations = this.conversations.map((candidate, index) =>
      index === conversationIndex ? conversation : candidate,
    );
    this.applySingleConversation(roomId);
  }

  private removeConversation(roomId: string): void {
    this.pendingConversationUpdates.delete(roomId);
    this.conversations = this.conversations.filter(({ id }) => id !== roomId);
    this.timelines.delete(roomId);
    this.searchBackfillCoveredRoomIds.delete(roomId);
    void this.searchIndex?.removeRoom(roomId).catch(() => undefined);
    const state = useDelimaStore.getState();
    const connection =
      state.view.mode === "app"
        ? state.view.connection
        : { state: "connecting" as const, message: "Connecting…" };
    state.removeConversationData(
      roomId,
      this.activityFor(connection),
    );
    this.persistConversations();
  }

  private applySingleConversation(roomId: string): void {
    if (!this.session) return;
    this.conversations = mergeConversationList([], this.conversations, true);
    const conversation = this.conversations.find(({ id }) => id === roomId);
    if (!conversation) return;
    const state = useDelimaStore.getState();
    const previous = state.conversationDetails[roomId];
    const built = buildConversationView(
      conversation,
      this.timelines.get(roomId) ?? [],
      this.session.userId,
      this.drafts.get(roomId),
    );
    const detail: ConversationViewModel = {
      ...built,
      historyState: previous?.historyState ?? built.historyState,
      historyError: previous?.historyError,
      timelineState: previous?.timelineState ?? built.timelineState,
      timelineError: previous?.timelineError,
      focusMessageId: previous?.focusMessageId,
    };
    const connection =
      state.view.mode === "app"
        ? state.view.connection
        : { state: "connecting" as const, message: "Connecting…" };
    state.replaceWorkspaceData(
      buildConversationList(
        this.conversations,
        Object.fromEntries(this.drafts),
        true,
      ),
      {
        ...state.conversationDetails,
        [roomId]: detail,
      },
      this.activityFor(connection),
    );
    state.setConversationListStatus(false);
    this.persistConversations();
  }

  private loadLiveTimeline(roomId: string): readonly TimelineMessage[] {
    try {
      const messages = this.gateway?.getTimeline(roomId);
      if (!messages) {
        const cached = this.timelines.get(roomId) ?? [];
        this.indexTimelineMessages(roomId, cached);
        return cached;
      }
      const reconciled = reconcileTimeline(
        this.timelines.get(roomId) ?? [],
        filterBlockedTimeline(messages, this.blockedUserIds),
      );
      this.timelines.set(roomId, reconciled);
      this.indexTimelineMessages(roomId, reconciled);
      this.refreshConversation(roomId);
      this.persistTimeline(roomId);
      return reconciled;
    } catch {
      // Cached messages stay visible; explicit retry is available in the view.
      return this.timelines.get(roomId) ?? [];
    }
  }

  private openConversation(conversationId: string, messageId?: string): void {
    const done = diagnostics.mark("conversation-switch");
    useDelimaStore.getState().openConversation(conversationId);
    this.markLiveActivityRead(conversationId, messageId);
    if (messageId) {
      const detail = useDelimaStore.getState().conversationDetails[conversationId];
      if (detail) {
        useDelimaStore.getState().setConversation({
          ...detail,
          focusMessageId: messageId,
        });
      }
    }
    if (this.session) {
      void this.storage?.setMetadata(
        `${ACTIVE_CONVERSATION_PREFIX}${this.session.id}`,
        conversationId,
      );
    }
    if (!this.demoSession) {
      void this.gateway?.hydrateRoomMembers(conversationId, 10);
    }
    if (!this.timelines.has(conversationId) && this.session && !this.demoSession) {
      const detail = useDelimaStore.getState().conversationDetails[conversationId];
      if (detail) {
        useDelimaStore.getState().setConversation({
          ...detail,
          timelineState: "loading",
          timelineError: undefined,
        });
      }
      void this.loadConversationTimeline(conversationId);
    } else if (!this.demoSession) {
      const messages = this.loadLiveTimeline(conversationId);
      if (
        messages.length === 0 &&
        this.gateway?.connectionState.status === "connected"
      ) {
        void this.assureVisibleHistory(conversationId);
      }
    }
    done();
  }

  private loadConversationTimeline(roomId: string): Promise<void> {
    const session = this.session;
    if (!session) return Promise.resolve();
    const key = timelineLoadKey(session.id, roomId);
    const current = this.timelineLoads.get(key);
    if (current) return current;
    const context: TimelineLoadContext = {
      run: this.lifecycle,
      session,
      gateway: this.gateway,
      storage: this.storage,
    };
    const request = this.performConversationTimelineLoad(roomId, context).finally(() => {
      if (this.timelineLoads.get(key) === request) {
        this.timelineLoads.delete(key);
      }
    });
    this.timelineLoads.set(key, request);
    return request;
  }

  private isTimelineLoadCurrent(context: TimelineLoadContext): boolean {
    return (
      context.run === this.lifecycle &&
      context.session === this.session &&
      context.session.id === this.session?.id &&
      context.gateway === this.gateway &&
      context.storage === this.storage
    );
  }

  private async performConversationTimelineLoad(
    roomId: string,
    context: TimelineLoadContext,
  ): Promise<void> {
    if (!this.isTimelineLoadCurrent(context)) return;
    try {
      if (!this.canPersistTimeline(roomId)) {
        try {
          await context.storage?.deleteTimeline(context.session.id, roomId);
        } catch {
          if (!this.isTimelineLoadCurrent(context)) return;
          this.storageUnavailable = true;
          diagnostics.record({
            name: "indexeddb-failure",
            outcome: "failure",
            reason: "secure-timeline-purge",
          });
        }
        if (!this.isTimelineLoadCurrent(context)) return;
      } else {
        const cached = await context.storage?.getTimeline(
          context.session.id,
          roomId,
        );
        if (!this.isTimelineLoadCurrent(context)) return;
        if (cached && this.canPersistTimeline(roomId)) {
          const recovered = filterBlockedTimeline(
            recoverCachedSends(cached.messages),
            this.blockedUserIds,
          );
          this.timelines.set(roomId, recovered);
          this.restorePendingSends(recovered);
        } else if (cached) {
          // Encryption state may have become authoritative while IndexedDB was
          // reading. Do not surface that stale plaintext cache.
          await context.storage?.deleteTimeline(context.session.id, roomId);
          if (!this.isTimelineLoadCurrent(context)) return;
        }
      }
      if (!this.isTimelineLoadCurrent(context)) return;
      const messages = this.loadLiveTimeline(roomId);
      if (
        messages.length === 0 &&
        context.gateway?.connectionState.status === "connected" &&
        this.isActiveConversation(roomId)
      ) {
        await this.assureVisibleHistory(roomId);
      }
      if (!this.isTimelineLoadCurrent(context)) return;
      const detail = useDelimaStore.getState().conversationDetails[roomId];
      if (detail) useDelimaStore.getState().setConversation({ ...detail, timelineState: "ready" });
    } catch {
      if (!this.isTimelineLoadCurrent(context)) return;
      const detail = useDelimaStore.getState().conversationDetails[roomId];
      if (detail) {
        useDelimaStore.getState().setConversation({
          ...detail,
          timelineState: "error",
          timelineError: "Saved messages could not be loaded. Try again.",
        });
      }
    }
  }

  private async assureVisibleHistory(roomId: string): Promise<void> {
    if (this.isDirectConversationBlocked(roomId)) return;
    const run = this.lifecycle;
    const gateway = this.gateway;
    const sessionId = this.session?.id;
    // Usually one server page is sufficient. A few bounded continuations also
    // cover state/relation-only windows without making a room switch wait on
    // an unbounded archive scan.
    for (let page = 0; page < 3; page += 1) {
      if (
        !gateway ||
        run !== this.lifecycle ||
        gateway !== this.gateway ||
        sessionId !== this.session?.id ||
        !this.isActiveConversation(roomId) ||
        (this.timelines.get(roomId)?.length ?? 0) > 0
      ) {
        return;
      }
      const detail = useDelimaStore.getState().conversationDetails[roomId];
      if (
        detail?.historyState === "complete" ||
        detail?.historyState === "error"
      ) {
        return;
      }
      await this.loadOlder(roomId);
    }
  }

  private isActiveConversation(roomId: string): boolean {
    const view = useDelimaStore.getState().view;
    return view.mode === "app" && view.activeConversationId === roomId;
  }

  private updateDraft(roomId: string, value: string): void {
    this.drafts.set(roomId, value);
    useDelimaStore.getState().setDraft(roomId, value);
    if (!this.session || !this.storage) return;
    // Start the IndexedDB write immediately so the final keystrokes are not
    // stranded behind a debounce when a tab reloads or closes.
    void this.storage.saveDraft(this.session.id, roomId, value).catch(() =>
      diagnostics.record({ name: "indexeddb-failure", outcome: "failure", reason: "draft" }),
    );
  }

  private updateTyping(roomId: string, isTyping: boolean): void {
    if (this.demoSession || !this.gateway || !this.session) return;
    if (
      this.conversations.find(({ id }) => id === roomId)
        ?.blockedParticipantIds?.length
    ) {
      this.stopTyping(roomId);
      return;
    }
    const existingStop = this.typingStopTimers.get(roomId);
    if (existingStop) {
      clearTimeout(existingStop);
      this.typingStopTimers.delete(roomId);
    }

    if (!isTyping) {
      this.stopTyping(roomId);
      return;
    }

    const now = Date.now();
    const lastSent = this.typingLastSentAt.get(roomId) ?? 0;
    if (!this.typingActiveRooms.has(roomId) || now - lastSent >= TYPING_REFRESH_MS) {
      this.typingActiveRooms.add(roomId);
      this.typingLastSentAt.set(roomId, now);
      void this.gateway.sendTyping(roomId, true).catch(() => {
        // Typing is an ephemeral enhancement. A failure must not surface as a
        // message-send error or leave a stale local composing state.
        this.typingActiveRooms.delete(roomId);
      });
    }

    const timer = setTimeout(() => {
      this.transientTimers.delete(timer);
      this.typingStopTimers.delete(roomId);
      this.stopTyping(roomId);
    }, TYPING_IDLE_MS);
    this.typingStopTimers.set(roomId, timer);
    this.transientTimers.add(timer);
  }

  private stopTyping(roomId: string): void {
    const timer = this.typingStopTimers.get(roomId);
    if (timer) {
      clearTimeout(timer);
      this.typingStopTimers.delete(roomId);
      this.transientTimers.delete(timer);
    }
    if (!this.typingActiveRooms.delete(roomId)) return;
    this.typingLastSentAt.delete(roomId);
    void this.gateway?.sendTyping(roomId, false).catch(() => undefined);
  }

  private stopAllTyping(): void {
    [...this.typingActiveRooms].forEach((roomId) => this.stopTyping(roomId));
    this.typingStopTimers.forEach((timer) => {
      clearTimeout(timer);
      this.transientTimers.delete(timer);
    });
    this.typingStopTimers.clear();
    this.typingLastSentAt.clear();
  }

  private restorePendingSends(messages: readonly TimelineMessage[]): void {
    if (!this.session) return;
    for (const message of messages) {
      if (
        message.deliveryState !== "failed" ||
        message.senderId !== this.session.userId ||
        !message.transactionId ||
        !message.body
      ) {
        continue;
      }
      this.pendingSends.set(message.id, {
        roomId: message.roomId,
        transactionId: message.transactionId,
        body: message.body,
      });
    }
  }

  private isDirectConversationBlocked(roomId: string): boolean {
    const conversation = this.conversations.find(({ id }) => id === roomId);
    return Boolean(
      (conversation?.isDirect === true || conversation?.participantCount === 2) &&
        (conversation.blockedParticipantIds?.length ||
          conversation.blockedMembershipUnknown === true),
    );
  }

  private assertDirectConversationNotBlocked(roomId: string): void {
    if (this.isDirectConversationBlocked(roomId)) {
      throw new Error("Unblock this person before sending them a message.");
    }
  }

  private sendMessage(roomId: string, body: string, replyToMessageId?: string): void {
    this.assertDirectConversationNotBlocked(roomId);
    if (!this.session || !body.trim()) return;
    if (this.demoSession) {
      this.sendDemoMessage(roomId, body, replyToMessageId);
      return;
    }
    const target = replyToMessageId
      ? (this.timelines.get(roomId) ?? []).find(
          (message) => message.id === replyToMessageId,
        )
      : undefined;
    const replyTo =
      target?.eventId && target.body
        ? {
            eventId: target.eventId,
            senderId: target.senderId,
            body: target.body,
          }
        : undefined;
    const txnId = transactionId();
    const base = createOptimisticMessage({
      roomId,
      senderId: this.session.userId,
      senderName: profileFromSession(this.session).displayName,
      body,
      transactionId: txnId,
      timestamp: Date.now(),
    });
    const optimistic: TimelineMessage = replyTo && target
      ? {
          ...base,
          reply: {
            targetEventId: replyTo.eventId,
            state: target.kind === "redacted" ? "removed" : "available",
            senderName: target.senderName,
            preview: target.kind === "redacted" ? "Message removed" : target.body ?? "Message preview unavailable",
            canJumpToEvent: true,
          },
        }
      : base;
    const localId = optimistic.id;
    this.pendingSends.set(localId, {
      roomId,
      transactionId: txnId,
      body,
      ...(replyTo ? { replyTo } : {}),
    });
    this.timelines.set(roomId, reconcileTimeline(this.timelines.get(roomId) ?? [], [optimistic]));
    this.drafts.set(roomId, "");
    useDelimaStore.getState().setDraft(roomId, "");
    void this.storage?.deleteDraft(this.session.id, roomId);
    this.refreshConversation(roomId);
    this.persistTimeline(roomId);

    void this.gateway
      ?.sendMessage({
        roomId,
        body,
        transactionId: txnId,
        ...(replyTo ? { replyTo } : {}),
      })
      .then((result) => {
        const timeline = this.timelines.get(roomId) ?? [];
        const current = timeline.find((message) => message.id === localId);
        if (!current) return;
        this.timelines.set(
          roomId,
          reconcileTimeline(timeline, [
            {
              ...current,
              eventId: result.eventId,
              transactionId: result.transactionId,
              deliveryState: "sent",
            },
          ]),
        );
        this.pendingSends.delete(localId);
        this.indexTimelineMessages(
          roomId,
          this.timelines.get(roomId) ?? [],
        );
        this.refreshConversation(roomId);
        this.persistTimeline(roomId);
      })
      .catch(() => this.failOptimisticMessage(roomId, localId));
  }

  private sendDemoMessage(
    roomId: string,
    body: string,
    replyToMessageId?: string,
  ): void {
    const txnId = transactionId();
    const id = `local:${txnId}`;
    const currentView = useDelimaStore.getState().view;
    const target =
      currentView.mode === "app"
        ? currentView.activeConversation?.messages.find(
            ({ id }) => id === replyToMessageId,
          )
        : undefined;
    const message: MessageViewModel = {
      id,
      senderId: this.session?.userId ?? "@demo:example.com",
      senderName: currentView.mode === "app" ? currentView.profile.displayName : "You",
      body,
      timestamp: Date.now(),
      status: "sending",
      isOwn: true,
      canReply: false,
      canEdit: false,
      canDelete: false,
      canReact: false,
      ...(target
        ? {
            reply: {
              targetEventId: target.id,
              state: target.isRedacted ? "removed" as const : "available" as const,
              senderName: target.senderName,
              preview: target.isRedacted ? "Message removed" : target.body,
              canJumpToEvent: true,
            },
          }
        : {}),
    };
    this.pendingSends.set(id, { roomId, transactionId: txnId, body });
    useDelimaStore.getState().appendMessage(roomId, message);
    this.updateDraft(roomId, "");
    const timer = setTimeout(() => {
      this.transientTimers.delete(timer);
      if (/needs retry/i.test(body)) {
        useDelimaStore.getState().updateMessage(roomId, id, { status: "failed" });
      } else {
        useDelimaStore.getState().updateMessage(roomId, id, {
          status: "sent",
          canReply: true,
          canEdit: true,
          canDelete: true,
          canReact: true,
        });
        this.pendingSends.delete(id);
      }
    }, 180);
    this.transientTimers.add(timer);
  }

  private async editMessage(
    roomId: string,
    messageId: string,
    value: string,
  ): Promise<void> {
    this.assertDirectConversationNotBlocked(roomId);
    const body = value.trim();
    if (!body) throw new Error("An edited message cannot be empty.");
    if (this.demoSession) {
      useDelimaStore.getState().updateMessage(roomId, messageId, {
        body,
        segments: undefined,
        isEdited: true,
      });
      return;
    }
    const timeline = this.timelines.get(roomId) ?? [];
    const target = timeline.find(({ id }) => id === messageId);
    if (!target?.eventId || target.senderId !== this.session?.userId) {
      throw new Error("That message can no longer be edited.");
    }
    const optimisticTarget: TimelineMessage = {
      ...target,
      body,
      formattedBody: undefined,
      isEdited: true,
    };
    this.timelines.set(
      roomId,
      timeline.map((message) =>
        message.id === messageId ? optimisticTarget : message,
      ),
    );
    this.indexTimelineMessages(roomId, [optimisticTarget]);
    this.refreshConversation(roomId);
    try {
      await this.gateway?.editMessage({ roomId, eventId: target.eventId, body });
      this.persistTimeline(roomId);
    } catch (error) {
      this.timelines.set(
        roomId,
        (this.timelines.get(roomId) ?? []).map((message) => {
          if (message.id !== messageId || message.eventId !== target.eventId) {
            return message;
          }
          const stillHasOptimisticEdit =
            message.body === optimisticTarget.body &&
            message.formattedBody === optimisticTarget.formattedBody &&
            message.isEdited === optimisticTarget.isEdited;
          return stillHasOptimisticEdit
            ? {
                ...message,
                body: target.body,
                formattedBody: target.formattedBody,
                isEdited: target.isEdited,
              }
            : message;
        }),
      );
      this.indexTimelineMessages(
        roomId,
        this.timelines.get(roomId) ?? [],
      );
      this.refreshConversation(roomId);
      this.persistTimeline(roomId);
      throw error;
    }
  }

  private async deleteMessage(roomId: string, messageId: string): Promise<void> {
    this.assertDirectConversationNotBlocked(roomId);
    if (this.demoSession) {
      useDelimaStore.getState().updateMessage(roomId, messageId, {
        body: "Message removed",
        segments: undefined,
        attachment: undefined,
        reactions: [],
        isEdited: false,
        isRedacted: true,
        canReply: false,
        canEdit: false,
        canDelete: false,
        canReact: false,
      });
      return;
    }
    const timeline = this.timelines.get(roomId) ?? [];
    const target = timeline.find(({ id }) => id === messageId);
    if (!target?.eventId) throw new Error("That message can no longer be removed.");
    const optimisticTarget: TimelineMessage = {
      ...target,
      kind: "redacted",
      body: undefined,
      formattedBody: undefined,
      attachment: undefined,
      reactions: [],
      isEdited: false,
    };
    this.timelines.set(
      roomId,
      timeline.map((message) =>
        message.id === messageId ? optimisticTarget : message,
      ),
    );
    void this.searchIndex?.redactDocument(target.eventId).catch(() => undefined);
    this.refreshConversation(roomId);
    try {
      await this.gateway?.redactMessage({ roomId, eventId: target.eventId });
      this.persistTimeline(roomId);
    } catch (error) {
      this.timelines.set(
        roomId,
        (this.timelines.get(roomId) ?? []).map((message) => {
          if (message.id !== messageId || message.eventId !== target.eventId) {
            return message;
          }
          return {
            ...message,
            ...(message.kind === optimisticTarget.kind
              ? { kind: target.kind }
              : {}),
            ...(message.body === optimisticTarget.body
              ? { body: target.body }
              : {}),
            ...(message.formattedBody === optimisticTarget.formattedBody
              ? { formattedBody: target.formattedBody }
              : {}),
            ...(message.attachment === optimisticTarget.attachment
              ? { attachment: target.attachment }
              : {}),
            ...(message.reactions === optimisticTarget.reactions
              ? { reactions: target.reactions }
              : {}),
            ...(message.isEdited === optimisticTarget.isEdited
              ? { isEdited: target.isEdited }
              : {}),
          };
        }),
      );
      this.indexTimelineMessages(roomId, [target]);
      this.refreshConversation(roomId);
      this.persistTimeline(roomId);
      throw error;
    }
  }

  private async toggleReaction(
    roomId: string,
    messageId: string,
    rawKey: string,
  ): Promise<void> {
    this.assertDirectConversationNotBlocked(roomId);
    const key = rawKey.trim();
    if (!key) return;
    if (this.demoSession) {
      const state = useDelimaStore.getState();
      const detail = state.conversationDetails[roomId];
      const target = detail?.messages.find(({ id }) => id === messageId);
      if (!target || target.isRedacted) return;
      const existing = target.reactions?.find((reaction) => reaction.key === key);
      const ownId = this.session?.userId ?? "@alex:delima.local";
      const reactions = existing
        ? existing.hasCurrentUser
          ? (target.reactions ?? []).flatMap((reaction) => {
              if (reaction.key !== key) return [reaction];
              if (reaction.count <= 1) return [];
              return [{
                ...reaction,
                count: reaction.count - 1,
                senderIds: reaction.senderIds.filter((id) => id !== ownId),
                hasCurrentUser: false,
                isPending: false,
              }];
            })
          : (target.reactions ?? []).map((reaction) =>
              reaction.key === key
                ? {
                    ...reaction,
                    count: reaction.count + 1,
                    senderIds: [...reaction.senderIds, ownId],
                    hasCurrentUser: true,
                    isPending: false,
                  }
                : reaction,
            )
        : [
            ...(target.reactions ?? []),
            {
              key,
              count: 1,
              senderIds: [ownId],
              hasCurrentUser: true,
              isPending: false,
            },
          ];
      state.updateMessage(roomId, messageId, { reactions });
      return;
    }

    const timeline = this.timelines.get(roomId) ?? [];
    const target = timeline.find(({ id }) => id === messageId);
    if (!target?.eventId || !this.session) {
      throw new Error("That message is not ready for reactions.");
    }
    const currentUserId = this.session.userId;
    const existing = target.reactions?.find((reaction) => reaction.key === key);
    const removing = existing?.hasCurrentUser === true;
    if (removing && !existing.currentUserEventId) {
      throw new Error("That reaction is still being synchronized. Try again shortly.");
    }
    const originalReactionIndex =
      target.reactions?.findIndex((reaction) => reaction.key === key) ?? -1;
    const applyReactions = (
      update: (
        reactions: TimelineMessage["reactions"],
      ) => TimelineMessage["reactions"],
    ): void => {
      this.timelines.set(
        roomId,
        (this.timelines.get(roomId) ?? []).map((message) =>
          message.id === messageId && message.eventId === target.eventId
            ? { ...message, reactions: update(message.reactions) }
            : message,
        ),
      );
      this.refreshConversation(roomId);
    };
    applyReactions((reactions) =>
      removing
        ? beginReactionRemoval(reactions, key, currentUserId)
        : beginReactionAdd(reactions, key, currentUserId),
    );
    try {
      if (removing) {
        await this.gateway?.redactMessage({
          roomId,
          eventId: existing.currentUserEventId!,
        });
        applyReactions((reactions) =>
          completeReactionRemoval(
            reactions,
            key,
            currentUserId,
            existing.currentUserEventId!,
          ),
        );
      } else {
        const result = await this.gateway?.sendReaction({
          roomId,
          eventId: target.eventId,
          key,
        });
        applyReactions((reactions) =>
          completeReactionAdd(
            reactions,
            key,
            currentUserId,
            result?.eventId,
          ),
        );
      }
      this.persistTimeline(roomId);
    } catch (error) {
      applyReactions((reactions) =>
        removing
          ? rollbackReactionRemoval(
              reactions,
              key,
              currentUserId,
              existing.currentUserEventId!,
              originalReactionIndex,
            )
          : rollbackReactionAdd(reactions, key, currentUserId),
      );
      this.persistTimeline(roomId);
      throw error;
    }
  }

  private async sendAttachment(
    roomId: string,
    file: File,
    caption: string,
    options: {
      signal: AbortSignal;
      onProgress(loaded: number, total: number): void;
    },
  ): Promise<void> {
    this.assertDirectConversationNotBlocked(roomId);
    if (!this.session) throw new Error("Sign in before sharing a file.");
    const validation = validateAttachment(file);
    if (!validation.ok) throw new Error(validation.message);
    const attachment: TimelineAttachment = {
      kind: validation.kind,
      name: validation.name,
      mimeType: validation.mimeType,
      size: validation.size,
    };
    const id = `local:${transactionId()}`;
    if (this.demoSession) {
      this.demoAttachments.set(id, file);
      const state = useDelimaStore.getState();
      state.appendMessage(roomId, {
        id,
        senderId: this.session.userId,
        senderName:
          state.view.mode === "app" ? state.view.profile.displayName : "You",
        body: caption.trim() || validation.name,
        timestamp: Date.now(),
        status: "sending",
        isOwn: true,
        attachment,
      });
      options.onProgress(file.size, file.size);
      await Promise.resolve();
      state.updateMessage(roomId, id, {
        status: "sent",
        canReply: true,
        canDelete: true,
        canReact: true,
      });
      return;
    }

    const abortController = new AbortController();
    const roomControllers =
      this.attachmentAbortControllers.get(roomId) ??
      new Set<AbortController>();
    roomControllers.add(abortController);
    this.attachmentAbortControllers.set(roomId, roomControllers);
    const abort = () => abortController.abort();
    options.signal.addEventListener("abort", abort, { once: true });
    if (options.signal.aborted) abort();
    const optimistic: TimelineMessage = {
      id,
      transactionId: id.slice("local:".length),
      roomId,
      senderId: this.session.userId,
      senderName: profileFromSession(this.session).displayName,
      timestamp: Date.now(),
      kind: validation.kind,
      body: validation.name,
      attachment,
      deliveryState: "sending",
      isEdited: false,
      isHighlight: false,
      sendAttempt: 1,
    };
    this.timelines.set(
      roomId,
      reconcileTimeline(this.timelines.get(roomId) ?? [], [optimistic]),
    );
    this.refreshConversation(roomId);
    try {
      const result = await this.gateway?.sendAttachment({
        roomId,
        file,
        name: validation.name,
        mimeType: validation.mimeType,
        kind: validation.kind,
        transactionId: optimistic.transactionId,
        abortController,
        onProgress: options.onProgress,
      });
      const timeline = this.timelines.get(roomId) ?? [];
      this.timelines.set(
        roomId,
        timeline.map((message) =>
          message.id === id
            ? {
                ...message,
                eventId: result?.eventId,
                deliveryState: "sent" as const,
              }
            : message,
          ),
      );
      this.indexTimelineMessages(
        roomId,
        this.timelines.get(roomId) ?? [],
      );
      this.refreshConversation(roomId);
      this.persistTimeline(roomId);
      if (caption.trim()) this.sendMessage(roomId, caption.trim());
    } catch (error) {
      this.timelines.set(
        roomId,
        (this.timelines.get(roomId) ?? []).filter((message) => message.id !== id),
      );
      this.refreshConversation(roomId);
      throw error;
    } finally {
      options.signal.removeEventListener("abort", abort);
      roomControllers.delete(abortController);
      if (roomControllers.size === 0) {
        this.attachmentAbortControllers.delete(roomId);
      }
    }
  }

  private async loadAttachment(
    roomId: string,
    messageId: string,
    signal?: AbortSignal,
  ): Promise<Blob> {
    if (this.demoSession) {
      const blob = this.demoAttachments.get(messageId);
      if (blob) return blob;
      const attachment = useDelimaStore
        .getState()
        .conversationDetails[roomId]?.messages.find(({ id }) => id === messageId)
        ?.attachment;
      if (attachment) {
        return new Blob([`Delima demo attachment: ${attachment.name}`], {
          type: attachment.mimeType,
        });
      }
      throw new Error("This attachment is no longer available.");
    }
    const attachment = (this.timelines.get(roomId) ?? []).find(
      ({ id }) => id === messageId,
    )?.attachment;
    if (!attachment || !this.gateway) {
      throw new Error("This attachment is no longer available.");
    }
    return this.gateway.downloadAttachment({ roomId, attachment, signal });
  }

  private async globalSearch(
    request: GlobalSearchRequest,
  ): Promise<GlobalSearchResponseViewModel> {
    throwIfSearchAborted(request.signal);
    await this.searchIndexOpening?.catch(() => undefined);
    throwIfSearchAborted(request.signal);

    const parsed = parseGlobalSearchQuery(request.query);
    const query = parsed.text;
    const limit = Math.max(1, Math.min(100, Math.floor(request.limit || 30)));
    const cursor = decodeGlobalSearchCursor(request.cursor);
    const hasContentFilters = globalSearchContentFiltersActive(
      request.filters,
      parsed,
    );
    const wantsPeople =
      !hasContentFilters &&
      (request.scope === "all" || request.scope === "people");
    const wantsConversations =
      !hasContentFilters &&
      (request.scope === "all" || request.scope === "conversations");
    const wantsContent = ["all", "messages", "files"].includes(request.scope);
    const firstPage = !request.cursor;

    const peopleQuota =
      wantsPeople && firstPage
        ? request.scope === "people"
          ? limit
          : Math.min(4, Math.floor(limit / 4))
        : 0;
    const conversationQuota =
      wantsConversations && firstPage
        ? request.scope === "conversations"
          ? limit
          : Math.min(4, Math.floor(limit / 4))
        : wantsConversations && request.scope === "conversations"
          ? limit
          : 0;
    const contentQuota = wantsContent
      ? request.scope === "all"
        ? Math.max(0, limit - peopleQuota - conversationQuota)
        : limit
      : 0;

    const state = useDelimaStore.getState();
    const viewConversations =
      state.view.mode === "app" ? state.view.conversations : [];
    const conversationFilter =
      request.filters.conversationId ?? parsed.conversation;
    const matchingRoomIds = conversationFilter
      ? viewConversations
          .filter(
            (conversation) =>
              matchesSearchIdentity(
                conversation.id,
                `${conversation.name} ${conversation.participantNames?.join(" ") ?? ""}`,
                conversationFilter,
              ) ||
              this.conversations.some(
                (domainConversation) =>
                  domainConversation.id === conversation.id &&
                  matchesSearchIdentity(
                    domainConversation.canonicalAlias,
                    domainConversation.name,
                    conversationFilter,
                  ),
              ),
          )
          .map(({ id }) => id)
      : undefined;
    const impossibleRoomFilter =
      conversationFilter !== undefined && matchingRoomIds?.length === 0;

    const knownPeople = this.knownSearchPeople();
    const senderFilter = request.filters.from ?? parsed.from;
    const directoryTerm = senderFilter ?? (wantsPeople ? query : "");
    const directoryPromise: Promise<readonly UserDirectoryItemViewModel[]> =
      directoryTerm.trim().length >= 2
        ? withSearchProviderTimeout(request.signal, (signal) =>
            this.searchUsers(directoryTerm, signal),
          ).catch((error) => {
            if (request.signal.aborted) throw error;
            return [];
          })
        : Promise.resolve([]);

    const resolvedPeoplePromise = directoryPromise.then((directory) =>
      this.mergeKnownAndDirectoryPeople(knownPeople, directory),
    );
    const exactSenderId =
      senderFilter &&
      /^@[^\s:]+:[^\s]+$/u.test(senderFilter.trim())
        ? senderFilter.trim()
        : undefined;
    const senderIdsPromise = senderFilter
      ? exactSenderId
        ? Promise.resolve<readonly string[]>([exactSenderId])
        : resolvedPeoplePromise.then((people) =>
            people
              .filter((person) =>
                matchesSearchIdentity(
                  person.userId,
                  person.displayName,
                  senderFilter,
                ),
              )
              .map(({ userId }) => userId),
          )
      : Promise.resolve<readonly string[] | undefined>(undefined);

    const peopleResultsPromise =
      peopleQuota > 0 && query
        ? resolvedPeoplePromise.then((people) =>
            peopleSearchResults(people, query, peopleQuota),
          )
        : Promise.resolve<GlobalSearchResultViewModel[]>([]);

    const localConversationResults =
      conversationQuota > 0 && query && firstPage
        ? conversationSearchResults(
            viewConversations,
            query,
            conversationQuota,
          )
        : [];
    const remainingPublicRoomQuota = Math.max(
      0,
      conversationQuota - localConversationResults.length,
    );
    const publicRoomsPromise =
      remainingPublicRoomQuota > 0 &&
      query.length >= 2 &&
      !this.demoSession &&
      !cursor.publicRoomExhausted &&
      this.gateway
        ? withSearchProviderTimeout(request.signal, (signal) =>
            this.gateway!.searchPublicRooms({
              term: query,
              limit: remainingPublicRoomQuota,
              ...(cursor.publicRoomToken
                ? { nextToken: cursor.publicRoomToken }
                : {}),
              signal,
            }),
          ).catch((error) => {
            if (request.signal.aborted) throw error;
            return undefined;
          })
        : Promise.resolve(undefined);

    const since = request.filters.since ?? parsed.since;
    const until = request.filters.until ?? parsed.until;
    const hasAttachment =
      request.scope === "files"
        ? true
        : request.filters.hasAttachment ?? parsed.hasAttachment;
    const canSearchContent =
      contentQuota > 0 && !impossibleRoomFilter;
    const explicitlyUnencryptedRoomIds = this.conversations
      .filter(
        ({ id, membership, isEncrypted, encryptionState }) =>
          membership !== "invited" &&
          !isEncrypted &&
          encryptionState === "unencrypted" &&
          (!matchingRoomIds || matchingRoomIds.includes(id)),
      )
      .map(({ id }) => id);
    const canUseServerSearch =
      canSearchContent &&
      query.length > 0 &&
      !this.demoSession &&
      explicitlyUnencryptedRoomIds.length > 0 &&
      !cursor.serverExhausted &&
      Boolean(this.gateway);
    const serverNeedsPostFiltering =
      request.scope === "files" ||
      request.scope === "messages" ||
      hasAttachment !== undefined;
    const localQuota =
      canUseServerSearch
        ? Math.max(1, Math.ceil(contentQuota * 0.72))
        : contentQuota;

    const localContentPromise = Promise.resolve().then(() => {
      if (
        !canSearchContent ||
        !this.searchIndex ||
        cursor.localExhausted
      ) {
        return {
          results: [] as GlobalSearchResultViewModel[],
          hasMore: false,
          consumed: 0,
        };
      }
      const response = this.searchIndex.search({
        text: query,
        excludedSenderIds: [...this.blockedUserIds],
        ...(matchingRoomIds ? { roomId: matchingRoomIds } : {}),
        ...(senderFilter ? { sender: senderFilter } : {}),
        ...(since !== undefined ? { since } : {}),
        ...(until !== undefined ? { until } : {}),
        ...(hasAttachment !== undefined ? { hasAttachment } : {}),
        ...(request.scope === "files"
          ? { kind: "file" as const }
          : request.scope === "messages"
            ? { kind: ["message", "link"] as const }
            : {}),
        limit: localQuota,
        offset: cursor.localOffset ?? 0,
      });
      return {
        results: response.hits.map((hit) =>
          searchHitToViewModel(
            hit,
            this.conversations.find(
              ({ id }) => id === hit.document.roomId,
            ),
          ),
        ),
        hasMore: response.hasMore,
        consumed: response.hits.length,
      };
    });

    const serverContentPromise = Promise.all([
      senderIdsPromise,
      localContentPromise,
    ]).then(async ([senderIds, localContent]) => {
      const serverQuota = Math.max(
        0,
        contentQuota - localContent.results.length,
      );
      if (
        serverQuota <= 0 ||
        !canUseServerSearch ||
        !this.gateway ||
        (senderFilter !== undefined && senderIds?.length === 0)
      ) {
        return undefined;
      }
      const page = await withSearchProviderTimeout(
        request.signal,
        async (signal) => {
          let nextToken = cursor.serverToken;
          let latestPage:
            | Awaited<ReturnType<MatrixGateway["searchRoomEvents"]>>
            | undefined;
          const records: NonNullable<typeof latestPage>["records"][number][] =
            [];
          const maxPages = serverNeedsPostFiltering ? 3 : 1;

          for (
            let pageNumber = 0;
            pageNumber < maxPages && records.length < serverQuota;
            pageNumber += 1
          ) {
            const candidate = await this.gateway!.searchRoomEvents({
              term: query,
              limit: Math.max(1, serverQuota - records.length),
              roomIds: explicitlyUnencryptedRoomIds,
              ...(senderIds ? { senderIds } : {}),
              ...(since !== undefined ? { after: since } : {}),
              ...(until !== undefined ? { before: until + 1 } : {}),
              order: "rank",
              ...(nextToken ? { nextToken } : {}),
              signal,
            });
            latestPage = candidate;
            records.push(
              ...candidate.records.filter((record) => {
                if (request.scope === "files") return record.kind === "file";
                if (request.scope === "messages") {
                  return record.kind !== "file";
                }
                if (hasAttachment === true) return record.kind === "file";
                if (hasAttachment === false) return record.kind !== "file";
                return true;
              }),
            );
            if (!candidate.hasMore || !candidate.nextToken) break;
            nextToken = candidate.nextToken;
          }

          return latestPage
            ? {
                ...latestPage,
                records,
              }
            : undefined;
        },
      ).catch((error) => {
        if (request.signal.aborted) throw error;
        return undefined;
      });
      if (!page) return undefined;
      return {
        ...page,
        results: page.records.map((record) =>
          matrixRecordToViewModel(
            record,
            this.conversations.find(({ id }) => id === record.roomId),
          ),
        ),
      };
    });

    const [
      peopleResults,
      localContent,
      serverContent,
      publicRooms,
    ] = await Promise.all([
      peopleResultsPromise,
      localContentPromise,
      serverContentPromise,
      publicRoomsPromise,
    ]);
    throwIfSearchAborted(request.signal);

    const publicRoomResults: GlobalSearchResultViewModel[] =
      publicRooms?.rooms.map((room) => ({
        id: `public-room:${room.roomId}`,
        kind: "conversation",
        title: room.name,
        subtitle:
          room.topic ??
          (room.memberCount !== undefined
            ? `${room.memberCount.toLocaleString()} members`
            : room.canonicalAlias),
        ...(room.avatarUrl ? { avatarUrl: room.avatarUrl } : {}),
        conversationId: room.roomId,
        conversationName: room.name,
      })) ?? [];
    const conversationResults = mergeUniqueSearchResults(
      localConversationResults,
      publicRoomResults,
    ).slice(0, conversationQuota);
    const contentResults = mergeUniqueSearchResults(
      localContent.results,
      serverContent?.results ?? [],
    ).slice(0, contentQuota);
    const results = [
      ...peopleResults,
      ...conversationResults,
      ...contentResults,
    ]
      .filter(
        ({ userId }) => !userId || !this.blockedUserIds.has(userId),
      )
      .slice(0, limit);

    const nextLocalOffset =
      (cursor.localOffset ?? 0) + localContent.consumed;
    const localHasMore = localContent.hasMore;
    const serverHasMore =
      serverContent?.hasMore === true && Boolean(serverContent.nextToken);
    const publicRoomsHaveMore =
      publicRooms?.hasMore === true && Boolean(publicRooms.nextToken);
    const nextCursor =
      localHasMore || serverHasMore || publicRoomsHaveMore
        ? encodeGlobalSearchCursor({
            localOffset: nextLocalOffset,
            ...(!localHasMore ? { localExhausted: true } : {}),
            ...(serverContent?.nextToken
              ? { serverToken: serverContent.nextToken }
              : {}),
            ...(!serverHasMore ? { serverExhausted: true } : {}),
            ...(publicRooms?.nextToken
              ? { publicRoomToken: publicRooms.nextToken }
              : {}),
            ...(!publicRoomsHaveMore
              ? { publicRoomExhausted: true }
              : {}),
          })
        : undefined;
    const indexStatus = this.globalSearchIndexStatus();
    return {
      results,
      ...(nextCursor ? { nextCursor } : {}),
      ...(indexStatus.state !== "ready"
        ? { incomplete: true }
        : {}),
      indexStatus,
    };
  }

  private knownSearchPeople(): KnownSearchPerson[] {
    if (!this.session) return [];
    const state = useDelimaStore.getState();
    const viewConversations =
      state.view.mode === "app" ? state.view.conversations : [];
    const people = new Map<string, KnownSearchPerson>();
    const add = (person: KnownSearchPerson): void => {
      if (
        !person.userId ||
        person.userId === this.session?.userId ||
        this.blockedUserIds.has(person.userId)
      ) return;
      const previous = people.get(person.userId);
      people.set(person.userId, {
        userId: person.userId,
        displayName:
          person.displayName || previous?.displayName || person.userId,
        ...(person.avatarUrl ?? previous?.avatarUrl
          ? { avatarUrl: person.avatarUrl ?? previous?.avatarUrl }
          : {}),
        ...(person.conversationId ?? previous?.conversationId
          ? {
              conversationId:
                person.conversationId ?? previous?.conversationId,
            }
          : {}),
        ...(person.conversationName ?? previous?.conversationName
          ? {
              conversationName:
                person.conversationName ?? previous?.conversationName,
            }
          : {}),
      });
    };

    for (const conversation of this.conversations) {
      const viewConversation = viewConversations.find(
        ({ id }) => id === conversation.id,
      );
      const isDirect =
        viewConversation?.kind === "direct" ||
        conversation.participantCount === 2;
      for (const participant of conversation.participantPresence ?? []) {
        add({
          userId: participant.userId,
          displayName: participant.name,
          ...(participant.avatarUrl
            ? { avatarUrl: participant.avatarUrl }
            : {}),
          ...(isDirect ? { conversationId: conversation.id } : {}),
          ...(isDirect ? { conversationName: conversation.name } : {}),
        });
      }
      if (isDirect) {
        for (const message of this.timelines.get(conversation.id) ?? []) {
          if (message.senderId === this.session.userId) continue;
          add({
            userId: message.senderId,
            displayName: message.senderName,
            ...(message.senderAvatarUrl
              ? { avatarUrl: message.senderAvatarUrl }
              : {}),
            conversationId: conversation.id,
            conversationName: conversation.name,
          });
        }
      }
    }

    if (state.view.mode === "app") {
      for (const detail of Object.values(state.conversationDetails)) {
        const viewConversation = viewConversations.find(
          ({ id }) => id === detail.id,
        );
        const isDirect = viewConversation?.kind === "direct";
        for (const participant of detail.participantPresence ?? []) {
          add({
            userId: participant.userId,
            displayName: participant.name,
            ...(participant.avatarUrl
              ? { avatarUrl: participant.avatarUrl }
              : {}),
            ...(isDirect ? { conversationId: detail.id } : {}),
            ...(isDirect ? { conversationName: detail.name } : {}),
          });
        }
        for (const message of detail.messages) {
          add({
            userId: message.senderId,
            displayName: message.senderName,
            ...(message.senderAvatarUrl
              ? { avatarUrl: message.senderAvatarUrl }
              : {}),
            ...(isDirect ? { conversationId: detail.id } : {}),
            ...(isDirect ? { conversationName: detail.name } : {}),
          });
        }
      }
    }
    return [...people.values()];
  }

  private mergeKnownAndDirectoryPeople(
    known: readonly KnownSearchPerson[],
    directory: readonly UserDirectoryItemViewModel[],
  ): KnownSearchPerson[] {
    const people = new Map(known.map((person) => [person.userId, person]));
    for (const item of directory) {
      if (
        !item.userId ||
        item.userId === this.session?.userId ||
        this.blockedUserIds.has(item.userId)
      ) continue;
      const previous = people.get(item.userId);
      const directConversation = this.conversations.find((conversation) => {
        const view = useDelimaStore
          .getState()
          .view;
        const isDirect =
          view.mode === "app" &&
          view.conversations.find(({ id }) => id === conversation.id)?.kind ===
            "direct";
        return (
          isDirect &&
          (conversation.participantPresence?.some(
            ({ userId }) => userId === item.userId,
          ) ||
            (this.timelines.get(conversation.id) ?? []).some(
              ({ senderId }) => senderId === item.userId,
            ))
        );
      });
      people.set(item.userId, {
        userId: item.userId,
        displayName:
          item.displayName || previous?.displayName || item.userId,
        ...(item.avatarUrl ?? previous?.avatarUrl
          ? { avatarUrl: item.avatarUrl ?? previous?.avatarUrl }
          : {}),
        ...(previous?.conversationId ?? directConversation?.id
          ? {
              conversationId:
                previous?.conversationId ?? directConversation?.id,
            }
          : {}),
        ...(previous?.conversationName ?? directConversation?.name
          ? {
              conversationName:
                previous?.conversationName ?? directConversation?.name,
            }
          : {}),
      });
    }
    return [...people.values()];
  }

  private globalSearchIndexStatus(): NonNullable<
    GlobalSearchResponseViewModel["indexStatus"]
  > {
    const stats = this.searchIndexStats ?? this.searchIndex?.getStats();
    if (!this.searchIndex || !stats) {
      return {
        state: "unavailable",
        message: "Local message search is unavailable in this browser.",
      };
    }
    if (stats.hydrationState === "failed") {
      return {
        state: "unavailable",
        message: "Saved search data could not be loaded.",
      };
    }
    if (stats.hydrationState !== "ready") {
      return {
        state: "indexing",
        progress: Math.min(0.2, stats.hydrationProgress * 0.2),
        message: "Loading this device’s search index…",
      };
    }
    const status = this.searchBackfillStatus;
    if (status.state === "indexing") {
      const roomProgress =
        status.totalRooms > 0
          ? status.completedRooms / status.totalRooms
          : 0;
      return {
        state: "indexing",
        progress: Math.min(0.99, 0.2 + roomProgress * 0.8),
        message: `Indexing message history · ${status.completedRooms} of ${status.totalRooms} chats`,
      };
    }
    if (status.state === "partial") {
      return {
        state: "partial",
        progress:
          status.totalRooms > 0
            ? status.completedRooms / status.totalRooms
            : undefined,
        message:
          status.decryptionFailures > 0
            ? "Search is ready for available history; some encrypted messages are missing keys."
            : "Search is ready for available history; some chats could not be fully indexed.",
      };
    }
    if (status.state === "ready" || this.demoSession) {
      return {
        state: "ready",
        progress: 1,
        message: `${stats.indexedDocumentCount.toLocaleString()} messages and files indexed on this device`,
      };
    }
    return {
      state: "partial",
      message:
        "Showing history already indexed on this device while Delima reconnects.",
    };
  }

  private async openGlobalSearchResult(
    result: GlobalSearchResultViewModel,
  ): Promise<void> {
    if (result.userId && this.blockedUserIds.has(result.userId)) return;
    const run = this.lifecycle;
    const sessionId = this.session?.id;
    const gateway = this.gateway;
    const demoSession = this.demoSession;
    const isCurrent = (): boolean =>
      run === this.lifecycle &&
      sessionId === this.session?.id &&
      gateway === this.gateway &&
      demoSession === this.demoSession;

    if (result.kind === "person") {
      if (result.conversationId) {
        this.openConversation(result.conversationId);
        return;
      }
      if (!result.userId || result.userId === this.session?.userId) return;
      const roomId = await this.createConversation({
        inviteUserIds: [result.userId],
        direct: true,
        encrypted: true,
      });
      if (!isCurrent()) return;
      this.openConversation(roomId);
      return;
    }

    const roomId =
      result.conversationId ??
      (result.kind === "conversation"
        ? result.id.replace(/^conversation:/u, "")
        : undefined);
    if (!roomId) return;

    if (
      result.kind === "conversation" &&
      !this.conversations.some(({ id }) => id === roomId) &&
      !this.demoSession &&
      gateway
    ) {
      await gateway.acceptInvitation(roomId);
      if (!isCurrent()) return;
      this.conversations = mergeConversationList(
        this.conversations,
        gateway.getConversations(),
        false,
      );
      this.applyDomainWorkspace(false);
    }

    if (
      (result.kind === "message" || result.kind === "file") &&
      result.messageId &&
      !this.demoSession &&
      gateway
    ) {
      let target = (this.timelines.get(roomId) ?? []).find(
        (message) =>
          message.id === result.messageId ||
          message.eventId === result.messageId,
      );
      if (!target) {
        try {
          const context = await gateway.loadEventContext({
            roomId,
            eventId: result.messageId,
            limit: 24,
          });
          if (!isCurrent()) return;
          const safeContextMessages = filterBlockedTimeline(
            context.messages,
            this.blockedUserIds,
          );
          const messages = reconcileTimeline(
            this.timelines.get(roomId) ?? [],
            safeContextMessages,
          );
          this.timelines.set(roomId, messages);
          this.indexTimelineMessages(roomId, safeContextMessages);
          this.refreshConversation(roomId);
          this.persistTimeline(roomId);
          target = messages.find(
            (message) =>
              message.id === result.messageId ||
              message.eventId === result.messageId,
          );
        } catch {
          if (!isCurrent()) return;
          this.openConversation(roomId);
          return;
        }
      }
      this.openConversation(roomId, target?.id ?? result.messageId);
      return;
    }
    this.openConversation(roomId, result.messageId);
  }

  private async initializeSearchIndex(
    session: AppSession | MatrixSession,
  ): Promise<void> {
    if (this.searchIndexSessionId === session.id) {
      await this.searchIndexOpening?.catch(() => undefined);
      this.indexLoadedTimelines();
      if (this.demoSession) this.indexDemoWorkspace();
      this.scheduleSearchBackfill();
      return;
    }

    this.closeSearchIndex();
    this.searchIndexSessionId = session.id;
    const run = this.lifecycle;
    const opening = (async () => {
      try {
        const { openMessageSearchIndex } = await import("@/src/search");
        const index = await openMessageSearchIndex({
          sessionId: session.id,
          persistence: "preferred",
          batchSize: 750,
        });
        if (
          run !== this.lifecycle ||
          this.searchIndexSessionId !== session.id ||
          this.session?.id !== session.id
        ) {
          index.close();
          return;
        }
        this.searchIndex = index;
        if (this.blockedUserIds.size) {
          await index.removeSenders([...this.blockedUserIds]);
          if (
            run !== this.lifecycle ||
            this.searchIndex !== index ||
            this.session?.id !== session.id
          ) {
            index.close();
            return;
          }
        }
        this.unsubscribeSearchProgress = index.onProgress((stats) => {
          if (this.searchIndex === index) this.searchIndexStats = stats;
        });
        this.searchIndexStats = index.getStats();
        this.indexLoadedTimelines();
        if (this.demoSession) {
          this.indexDemoWorkspace();
          this.searchBackfillStatus = {
            state: "ready",
            totalRooms: 0,
            completedRooms: 0,
            failedRooms: 0,
            skippedEncryptedRooms: 0,
            scannedEvents: 0,
            decryptionFailures: 0,
          };
        } else {
          this.scheduleSearchBackfill();
        }
      } catch {
        if (
          run === this.lifecycle &&
          this.searchIndexSessionId === session.id
        ) {
          this.searchBackfillStatus = {
            state: "unavailable",
            totalRooms: 0,
            completedRooms: 0,
            failedRooms: 0,
            skippedEncryptedRooms: 0,
            scannedEvents: 0,
            decryptionFailures: 0,
          };
        }
      }
    })();
    this.searchIndexOpening = opening;
    try {
      await opening;
    } finally {
      if (this.searchIndexOpening === opening) {
        this.searchIndexOpening = null;
      }
    }
  }

  private async clearSearchIndexForAccountBoundary(): Promise<void> {
    const index = this.searchIndex;
    this.searchBackfillAbort?.abort(searchAbortError());
    if (index) {
      await index.clear().catch(() => undefined);
    }
    if (!index || this.searchIndex === index) {
      this.closeSearchIndex();
    }
  }

  private closeSearchIndex(): void {
    this.searchBackfillAbort?.abort(searchAbortError());
    this.searchBackfillAbort = null;
    this.searchBackfillPromise = null;
    this.searchBackfillQueued = false;
    this.searchBackfillActiveRoomIds.clear();
    this.searchBackfillCoveredRoomIds.clear();
    this.unsubscribeSearchProgress?.();
    this.unsubscribeSearchProgress = null;
    this.searchIndex?.close();
    this.searchIndex = null;
    this.searchIndexSessionId = null;
    this.searchIndexOpening = null;
    this.searchIndexStats = null;
    this.searchBackfillStatus = {
      state: "idle",
      totalRooms: 0,
      completedRooms: 0,
      failedRooms: 0,
      skippedEncryptedRooms: 0,
      scannedEvents: 0,
      decryptionFailures: 0,
    };
  }

  private indexLoadedTimelines(): void {
    for (const [roomId, messages] of this.timelines) {
      this.indexTimelineMessages(roomId, messages);
    }
  }

  private indexTimelineMessages(
    roomId: string,
    messages: readonly TimelineMessage[],
  ): void {
    const index = this.searchIndex;
    const conversation = this.conversations.find(({ id }) => id === roomId);
    if (!index || !conversation || messages.length === 0) return;
    const documents = timelineMessagesToSearchDocuments(
      conversation,
      filterBlockedTimeline(messages, this.blockedUserIds),
    );
    const redactedEventIds = messages
      .filter(({ kind, eventId }) => kind === "redacted" && Boolean(eventId))
      .map(({ eventId }) => eventId!);
    if (documents.length) {
      void index.upsertDocuments(documents).catch(() => undefined);
    }
    if (redactedEventIds.length) {
      void index.removeDocuments(redactedEventIds).catch(() => undefined);
    }
  }

  private indexDemoWorkspace(): void {
    const index = this.searchIndex;
    const state = useDelimaStore.getState();
    if (!index || state.view.mode !== "app") return;
    const documents: SearchDocument[] = [];
    for (const detail of Object.values(state.conversationDetails)) {
      const conversation = state.view.conversations.find(
        ({ id }) => id === detail.id,
      );
      if (!conversation) continue;
      documents.push(
        ...timelineMessagesToSearchDocuments(
          {
            id: detail.id,
            name: detail.name,
            isEncrypted: detail.isEncrypted === true,
          },
          detail.messages.map((message) => ({
            id: message.id,
            eventId: message.id,
            roomId: detail.id,
            senderId: message.senderId,
            senderName: message.senderName,
            ...(message.senderAvatarUrl
              ? { senderAvatarUrl: message.senderAvatarUrl }
              : {}),
            timestamp: message.timestamp,
            kind: message.isRedacted
              ? "redacted" as const
              : message.attachment?.kind === "image"
                ? "image" as const
                : message.attachment
                  ? "file" as const
                  : "text" as const,
            body: message.body,
            ...(message.attachment
              ? { attachment: message.attachment }
              : {}),
            deliveryState:
              message.status === "sending"
                ? "sending" as const
                : message.status === "failed"
                  ? "failed" as const
                  : "sent" as const,
            isEdited: message.isEdited === true,
            isHighlight: false,
            sendAttempt: 1,
          })),
        ),
      );
    }
    if (documents.length) {
      void index.upsertDocuments(documents).catch(() => undefined);
    }
  }

  private scheduleSearchBackfill(force = false): void {
    if (
      this.demoSession ||
      !this.searchIndex ||
      !this.gateway ||
      !this.session ||
      !this.sessionSyncLeader ||
      this.gateway.connectionState.status !== "connected"
    ) {
      return;
    }
    const cryptoReady = this.gateway.cryptoState === "ready";
    const hasUncoveredRoom = this.conversations.some(
      ({ id, membership, isEncrypted }) =>
        membership !== "invited" &&
        (!isEncrypted || cryptoReady) &&
        !this.searchBackfillCoveredRoomIds.has(id),
    );
    if (!force && !hasUncoveredRoom) return;
    if (this.searchBackfillPromise) {
      const hasNewRoom = this.conversations.some(
        ({ id, membership }) =>
          membership !== "invited" &&
          !this.searchBackfillActiveRoomIds.has(id),
      );
      if (force || hasNewRoom) this.searchBackfillQueued = true;
      return;
    }

    const controller = new AbortController();
    this.searchBackfillAbort = controller;
    const request = this.runSearchBackfill(controller.signal);
    this.searchBackfillPromise = request;
    void request
      .catch(() => {
        if (!controller.signal.aborted) {
          this.searchBackfillStatus = {
            ...this.searchBackfillStatus,
            state: "partial",
          };
        }
      })
      .finally(() => {
        if (this.searchBackfillPromise !== request) return;
        this.searchBackfillPromise = null;
        if (this.searchBackfillAbort === controller) {
          this.searchBackfillAbort = null;
        }
        this.searchBackfillActiveRoomIds.clear();
        const queued = this.searchBackfillQueued;
        this.searchBackfillQueued = false;
        if (queued && !controller.signal.aborted) {
          this.scheduleSearchBackfill();
        }
      });
  }

  private async runSearchBackfill(signal: AbortSignal): Promise<void> {
    const index = this.searchIndex;
    const gateway = this.gateway;
    const sessionId = this.session?.id;
    const run = this.lifecycle;
    if (!index || !gateway || !sessionId) return;
    const rooms = this.conversations
      .filter(({ membership }) => membership !== "invited")
      .sort(
        (left, right) =>
          (right.lastActivityAt ?? 0) - (left.lastActivityAt ?? 0),
      );
    rooms.forEach(({ id }) => this.searchBackfillActiveRoomIds.add(id));
    const checkpoints = new Map(
      (await index.listRoomCheckpoints()).map((checkpoint) => [
        checkpoint.roomId,
        checkpoint,
      ]),
    );
    throwIfSearchAborted(signal);
    if (
      run !== this.lifecycle ||
      sessionId !== this.session?.id ||
      index !== this.searchIndex ||
      gateway !== this.gateway
    ) {
      return;
    }

    const cryptoReady = gateway.cryptoState === "ready";
    const eligibleRooms = rooms.filter(
      (room) =>
        !(
          (room.isDirect === true || room.participantCount === 2) &&
          (room.blockedParticipantIds?.length ||
            room.blockedMembershipUnknown === true)
        ) &&
        (!room.isEncrypted || cryptoReady) &&
        !this.searchBackfillCoveredRoomIds.has(room.id),
    );
    const skippedEncryptedRooms = rooms.filter(
      (room) =>
        room.isEncrypted &&
        !cryptoReady &&
        !this.searchBackfillCoveredRoomIds.has(room.id),
    ).length;
    const alreadyCompletedRooms = rooms.filter(({ id }) =>
      this.searchBackfillCoveredRoomIds.has(id),
    ).length;
    this.searchBackfillStatus = {
      state: "indexing",
      totalRooms: rooms.length,
      completedRooms: alreadyCompletedRooms,
      failedRooms: 0,
      skippedEncryptedRooms,
      scannedEvents: 0,
      decryptionFailures: [...checkpoints.values()].reduce(
        (total, checkpoint) =>
          total + checkpoint.decryptionFailureCount,
        0,
      ),
    };

    const queue: SearchBackfillTask[] = eligibleRooms.map((room) => ({
      roomId: room.id,
      pages: this.scanSearchRoomHistoryPages(
        room,
        checkpoints.get(room.id),
        index,
        gateway,
        signal,
      ),
    }));
    let queueHead = 0;
    const takeTask = (): SearchBackfillTask | undefined => {
      const task = queue[queueHead];
      queueHead += 1;
      if (queueHead > 512 && queueHead * 2 > queue.length) {
        queue.splice(0, queueHead);
        queueHead = 0;
      }
      return task;
    };
    const requeueTask = (task: SearchBackfillTask): void => {
      queue.push(task);
    };
    const worker = async (): Promise<void> => {
      while (!signal.aborted) {
        const task = takeTask();
        if (!task) return;
        try {
          const page = await task.pages.next();
          if (page.done) {
            this.searchBackfillCoveredRoomIds.add(task.roomId);
            this.searchBackfillStatus = {
              ...this.searchBackfillStatus,
              completedRooms:
                this.searchBackfillStatus.completedRooms + 1,
            };
          } else {
            requeueTask(task);
          }
        } catch (error) {
          if (signal.aborted || isAbortFailure(error)) return;
          this.searchBackfillStatus = {
            ...this.searchBackfillStatus,
            completedRooms:
              this.searchBackfillStatus.completedRooms + 1,
            failedRooms: this.searchBackfillStatus.failedRooms + 1,
          };
        }
        await abortableDelay(0, signal).catch(() => undefined);
      }
    };
    await Promise.all(
      Array.from(
        {
          length: Math.min(
            SEARCH_HISTORY_CONCURRENCY,
            eligibleRooms.length,
          ),
        },
        () => worker(),
      ),
    );
    if (signal.aborted) return;
    const finalStatus = this.searchBackfillStatus;
    this.searchBackfillStatus = {
      ...finalStatus,
      state:
        finalStatus.failedRooms > 0 ||
        finalStatus.skippedEncryptedRooms > 0 ||
        finalStatus.decryptionFailures > 0
          ? "partial"
          : "ready",
    };
  }

  private async *scanSearchRoomHistoryPages(
    room: Conversation,
    initialCheckpoint: SearchRoomCheckpoint | undefined,
    index: MessageSearchIndex,
    gateway: MatrixGateway,
    signal: AbortSignal,
  ): AsyncGenerator<void, void, void> {
    let checkpoint = initialCheckpoint;
    let catchupToken: string | undefined;
    let catchupComplete = false;
    const newestIndexedTimestamp =
      initialCheckpoint?.newestIndexedTimestamp;
    const newestIndexedEventId = initialCheckpoint?.newestEventId;

    if (newestIndexedTimestamp !== undefined) {
      let token: string | undefined;
      while (!signal.aborted) {
        const page = await this.fetchSearchHistoryPage(
          gateway,
          room.id,
          token,
          signal,
        );
        checkpoint = await this.applySearchHistoryPage(
          room,
          page,
          index,
          false,
        );
        catchupToken = page.nextToken;
        catchupComplete = page.complete;
        const overlapsExistingCoverage = newestIndexedEventId
          ? page.records.some(
              ({ eventId }) => eventId === newestIndexedEventId,
            )
          : page.records.some(
              ({ timestamp }) => timestamp <= newestIndexedTimestamp,
            );
        yield;
        if (overlapsExistingCoverage || page.complete || !page.nextToken) {
          break;
        }
        token = page.nextToken;
      }
      throwIfSearchAborted(signal);
      if (checkpoint?.complete) return;
      if (catchupComplete) {
        await index.setRoomCheckpoint({
          roomId: room.id,
          nextBatchToken: null,
          complete: true,
        });
        return;
      }
    }

    let token = checkpoint?.nextBatchToken ?? catchupToken;
    while (!signal.aborted) {
      const page = await this.fetchSearchHistoryPage(
        gateway,
        room.id,
        token,
        signal,
      );
      checkpoint = await this.applySearchHistoryPage(
        room,
        page,
        index,
        true,
      );
      const complete = page.complete || !page.nextToken;
      yield;
      if (complete) return;
      token = page.nextToken;
    }
  }

  private async fetchSearchHistoryPage(
    gateway: MatrixGateway,
    roomId: string,
    fromToken: string | undefined,
    signal: AbortSignal,
  ): Promise<MatrixHistoryScanPage> {
    let attempt = 0;
    while (true) {
      throwIfSearchAborted(signal);
      try {
        return await gateway.scanRoomHistoryPage({
          roomId,
          ...(fromToken ? { fromToken } : {}),
          limit: SEARCH_HISTORY_PAGE_SIZE,
          signal,
        });
      } catch (error) {
        if (signal.aborted || isAbortFailure(error)) throw error;
        const code =
          error && typeof error === "object" && "code" in error
            ? (error as { code?: unknown }).code
            : undefined;
        attempt += 1;
        if (
          attempt >= SEARCH_HISTORY_MAX_RETRIES ||
          (code !== "rate-limited" && code !== "history-failed")
        ) {
          throw error;
        }
        await abortableDelay(600 * 2 ** (attempt - 1), signal);
      }
    }
  }

  private async applySearchHistoryPage(
    room: Conversation,
    page: MatrixHistoryScanPage,
    index: MessageSearchIndex,
    advanceCheckpoint: boolean,
  ): Promise<SearchRoomCheckpoint> {
    const documents = page.records
      .filter(({ senderId }) => !this.blockedUserIds.has(senderId))
      .map((record) => matrixRecordToSearchDocument(record, room.name));
    if (documents.length) await index.upsertDocuments(documents);
    if (page.redactedEventIds.length) {
      await index.removeDocuments(page.redactedEventIds);
    }
    const current =
      (await index.getRoomCheckpoint(room.id)) ?? {
        roomId: room.id,
        indexedDocumentCount: 0,
        scannedEventCount: 0,
        decryptionFailureCount: 0,
        complete: false,
        updatedAt: Date.now(),
      };
    const checkpoint = await index.setRoomCheckpoint({
      roomId: room.id,
      ...(advanceCheckpoint
        ? {
            nextBatchToken: page.nextToken ?? null,
            complete: page.complete,
          }
        : {}),
      scannedEventCount:
        current.scannedEventCount + page.scannedEventCount,
      decryptionFailureCount:
        current.decryptionFailureCount + page.decryptionFailureCount,
    });
    this.searchBackfillStatus = {
      ...this.searchBackfillStatus,
      scannedEvents:
        this.searchBackfillStatus.scannedEvents + page.scannedEventCount,
      decryptionFailures:
        this.searchBackfillStatus.decryptionFailures +
        page.decryptionFailureCount,
    };
    return checkpoint;
  }

  private async resetFailedEncryptedSearchHistory(): Promise<void> {
    const index = this.searchIndex;
    if (!index) return;
    const encryptedRoomIds = new Set(
      this.conversations
        .filter(({ isEncrypted }) => isEncrypted)
        .map(({ id }) => id),
    );
    const checkpoints = await index.listRoomCheckpoints();
    const failed = checkpoints.filter(
      (checkpoint) =>
        encryptedRoomIds.has(checkpoint.roomId) &&
        checkpoint.decryptionFailureCount > 0,
    );
    failed.forEach(({ roomId }) =>
      this.searchBackfillCoveredRoomIds.delete(roomId),
    );
    await Promise.all(
      failed
        .map((checkpoint) =>
          index.setRoomCheckpoint({
            roomId: checkpoint.roomId,
            nextBatchToken: null,
            complete: false,
            scannedEventCount: 0,
            decryptionFailureCount: 0,
          }),
        ),
    );
  }

  private async searchUsers(
    query: string,
    signal?: AbortSignal,
  ): Promise<readonly UserDirectoryItemViewModel[]> {
    const term = query.trim().toLocaleLowerCase();
    if (term.length < 2) return [];
    if (!this.demoSession) {
      return ((await this.gateway?.searchUsers(query, 20, signal)) ?? []).filter(
        ({ userId }) => !this.blockedUserIds.has(userId),
      );
    }
    return [
      { userId: "@maya:delima.local", displayName: "Maya Chen" },
      { userId: "@theo:delima.local", displayName: "Theo Brooks" },
      { userId: "@priya:delima.local", displayName: "Priya Shah" },
      { userId: "@jordan:delima.local", displayName: "Jordan Lee" },
      { userId: "@marcus:delima.local", displayName: "Marcus Webb" },
    ].filter(
      (person) =>
        !this.blockedUserIds.has(person.userId) &&
        `${person.displayName} ${person.userId}`
          .toLocaleLowerCase()
          .includes(term),
    );
  }

  private async setUserBlocked(
    userId: string,
    blocked: boolean,
  ): Promise<void> {
    if (!this.session) throw new Error("Sign in before changing blocked people.");
    const normalized = userId.trim();
    if (!/^@[^\s:]+:[^\s]+$/u.test(normalized)) {
      throw new Error("Enter a complete Matrix account address.");
    }
    if (normalized === this.session.userId) {
      throw new Error("You cannot block your own Matrix account.");
    }
    if (!blocked && !this.blockedUserIds.has(normalized)) return;
    if (this.demoSession) {
      const next = new Set(this.blockedUserIds);
      if (blocked) next.add(normalized);
      else next.delete(normalized);
      this.applyBlockedUserIds([...next], "local");
      return;
    }
    const gateway = this.gateway;
    if (!gateway) throw new Error("Delima is still connecting.");
    await gateway.setUserIgnored(normalized, blocked);
  }

  private async createConversation(
    request: CreateConversationViewRequest,
  ): Promise<string> {
    if (!this.session) throw new Error("Sign in before creating a conversation.");
    if (request.inviteUserIds.some((userId) => this.blockedUserIds.has(userId.trim()))) {
      throw new Error("Unblock this person before starting a conversation with them.");
    }
    if (!this.demoSession) {
      const run = this.lifecycle;
      const sessionId = this.session.id;
      const gateway = this.gateway;
      if (!gateway) throw new Error("Delima is still connecting.");
      const roomId = await gateway.createConversation(request);
      if (
        run !== this.lifecycle ||
        sessionId !== this.session?.id ||
        gateway !== this.gateway
      ) {
        throw new Error("Your account changed before the conversation opened.");
      }
      const fromGateway = gateway.getConversations();
      const created = fromGateway.find(({ id }) => id === roomId);
      this.conversations = created
        ? mergeConversationList(this.conversations, fromGateway, false)
        : [
            ...this.conversations,
            {
              id: roomId,
              name:
                request.name?.trim() ||
                (request.direct ? request.inviteUserIds[0] : undefined) ||
                "New conversation",
              participantNames: [...request.inviteUserIds],
              membership: "joined",
              isEncrypted: request.encrypted,
              encryptionState: request.encrypted ? "encrypted" : "unknown",
              isMuted: false,
              unreadCount: 0,
              mentionCount: 0,
              hasDraft: false,
              hasFailedSend: false,
              lastActivityAt: Date.now(),
            },
          ];
      this.applyDomainWorkspace(false);
      this.openConversation(roomId);
      return roomId;
    }

    const suffix = ssoState().replaceAll("-", "").slice(0, 12);
    const roomId = `!demo${suffix}:delima.local`;
    const demoNames: Readonly<Record<string, string>> = {
      "@maya:delima.local": "Maya Chen",
      "@theo:delima.local": "Theo Brooks",
      "@priya:delima.local": "Priya Shah",
      "@jordan:delima.local": "Jordan Lee",
      "@marcus:delima.local": "Marcus Webb",
    };
    const name =
      request.name?.trim() ||
      (request.direct
        ? demoNames[request.inviteUserIds[0] ?? ""] ??
          request.inviteUserIds[0]?.replace(/^@/, "").split(":")[0]
        : undefined) ||
      "New conversation";
    const participantNames = request.inviteUserIds.map(
      (userId) => demoNames[userId] ?? userId,
    );
    const participantCount = participantNames.length + 1;
    const completeSmallRoster = participantCount <= 10;
    const state = useDelimaStore.getState();
    const detail: ConversationViewModel = {
      id: roomId,
      name,
      participantCount,
      participantNames: completeSmallRoster ? participantNames : [],
      membersComplete: completeSmallRoster,
      participantSummary: request.direct
        ? "Direct conversation"
        : `${participantCount} participants`,
      statusText:
        request.topic?.trim() || request.inviteUserIds.join(", ") || "Private conversation",
      isEncrypted: request.encrypted,
      messages: [],
      historyState: "complete",
      timelineState: "ready",
    };
    const summary = {
      id: roomId,
      name,
      kind: request.direct ? "direct" as const : "group" as const,
      participantNames: request.inviteUserIds,
      preview: "Conversation created",
      updatedAt: Date.now(),
      isEncrypted: request.encrypted,
    };
    const activity = state.view.mode === "app" ? state.view.activity : [];
    state.upsertConversationData(summary, detail, activity);
    this.openConversation(roomId);
    return roomId;
  }

  private async inviteUser(roomId: string, userId: string): Promise<void> {
    const clean = userId.trim();
    if (!clean.startsWith("@") || !clean.includes(":")) {
      throw new Error("Enter a complete Matrix account address.");
    }
    if (this.blockedUserIds.has(clean)) {
      throw new Error("Unblock this person before inviting them.");
    }
    if (!this.demoSession) {
      await this.gateway?.inviteUser(roomId, clean);
      return;
    }
    const detail = useDelimaStore.getState().conversationDetails[roomId];
    if (detail) {
      const displayName = clean.replace(/^@/, "").split(":")[0] || clean;
      const currentNames = detail.participantNames ?? [];
      const participantCount = Math.max(
        1,
        detail.participantCount ?? currentNames.length + 1,
      ) + 1;
      const completeSmallRoster =
        detail.membersComplete === true && participantCount <= 10;
      useDelimaStore.getState().setConversation({
        ...detail,
        participantCount,
        participantNames: completeSmallRoster
          ? [...currentNames, displayName]
          : [],
        membersComplete: completeSmallRoster,
        participantSummary: `${participantCount} participants`,
        statusText: `${detail.statusText ?? "Conversation"} · Invited ${clean}`,
      });
    }
  }

  private async acceptInvitation(roomId: string): Promise<void> {
    if (!this.demoSession) {
      await this.gateway?.acceptInvitation(roomId);
      return;
    }
    const state = useDelimaStore.getState();
    if (state.view.mode !== "app") return;
    const detail = state.conversationDetails[roomId] ?? {
      id: roomId,
      name: "Invited conversation",
      messages: [],
      historyState: "complete" as const,
      timelineState: "ready" as const,
    };
    state.upsertConversationData(
      {
        id: roomId,
        name: detail.name,
        kind: "group",
        preview: "You joined the conversation",
        updatedAt: Date.now(),
        unreadCount: 0,
      },
      detail,
      state.view.activity.filter(
        (item) => !(item.kind === "invitation" && item.conversationId === roomId),
      ),
    );
    this.openConversation(roomId);
  }

  private async declineInvitation(roomId: string): Promise<void> {
    if (!this.demoSession) {
      await this.gateway?.declineInvitation(roomId);
      return;
    }
    const state = useDelimaStore.getState();
    const activity =
      state.view.mode === "app"
        ? state.view.activity.filter(
            (item) => !(item.kind === "invitation" && item.conversationId === roomId),
          )
        : [];
    state.removeConversationData(roomId, activity);
  }

  private publishTrustState(state: EncryptionTrustState): void {
    this.encryptionTrustState = state;
    useDelimaStore.getState().setSettings(
      this.currentSettings(this.gateway?.cryptoState === "ready" || this.demoSession),
    );
  }

  private async verifyDevice(
    presentSas: (
      sas: VerificationSasViewModel,
    ) => Promise<"match" | "mismatch" | "cancel">,
  ): Promise<void> {
    if (!this.demoSession) {
      const state = await this.gateway?.verifyCurrentDevice(presentSas);
      if (state) this.publishTrustState(state);
      return;
    }
    const decision = await presentSas({
      emoji: [
        { symbol: "🦄", name: "Unicorn" },
        { symbol: "🌙", name: "Moon" },
        { symbol: "🎸", name: "Guitar" },
        { symbol: "🌲", name: "Tree" },
        { symbol: "🚲", name: "Bicycle" },
        { symbol: "🐙", name: "Octopus" },
        { symbol: "🎁", name: "Gift" },
      ],
      decimal: [1842, 7365, 2914],
    });
    if (decision === "mismatch") throw new Error("The verification did not match. No trust was added.");
    if (decision !== "match") return;
    this.publishTrustState(
      demoTrustState({
        ...this.encryptionTrustState.assessment,
        cryptoAvailable: true,
        deviceTrust: "verified",
      }),
    );
  }

  private async setupSecureRecovery(
    presentRecoveryKey: (
      recoveryKey: string,
    ) => Promise<"confirmed-saved" | "cancelled">,
    requestAccountPassword?: () => Promise<string | null>,
  ): Promise<void> {
    if (!this.demoSession) {
      const state = await this.gateway?.setupSecureRecovery(
        presentRecoveryKey,
        requestAccountPassword,
      );
      if (state) this.publishTrustState(state);
      return;
    }
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const key = Array.from(bytes, (value) => value.toString(16).padStart(2, "0"))
      .join("")
      .match(/.{1,4}/g)!
      .join(" ")
      .toUpperCase();
    const decision = await presentRecoveryKey(key);
    if (decision !== "confirmed-saved") return;
    this.publishTrustState(
      demoTrustState({
        ...this.encryptionTrustState.assessment,
        cryptoAvailable: true,
        secureRecovery: "ready",
        keyBackup: "ready",
      }),
    );
  }

  private async recoverSecureHistory(
    kind: "recovery-key" | "passphrase",
    secret: string,
  ): Promise<void> {
    if (!secret.trim()) throw new Error("Enter your recovery credential.");
    if (!this.demoSession) {
      const state = await this.gateway?.recoverSecureHistory(async (consumer) =>
        consumer(kind, secret),
      );
      if (state) {
        this.publishTrustState(state);
        if (state.status === "interrupted") {
          throw new DOMException("Secure history recovery was interrupted.", "AbortError");
        }
        if (state.issue?.operation === "recover-history") {
          throw new Error("secure-history-recovery-failed");
        }
        await this.resetFailedEncryptedSearchHistory();
        this.scheduleSearchBackfill(true);
      }
      return;
    }
    await Promise.resolve();
    this.publishTrustState(
      demoTrustState({
        ...this.encryptionTrustState.assessment,
        cryptoAvailable: true,
        secureRecovery: "ready",
        keyBackup: "ready",
      }),
    );
  }

  private interruptEncryptionTrust(): void {
    if (!this.demoSession) {
      this.gateway?.interruptEncryptionTrust();
      return;
    }
    if (!this.encryptionTrustState.activeOperation) return;
    this.publishTrustState({
      ...this.encryptionTrustState,
      status: "interrupted",
      changedAt: Date.now(),
      revision: this.encryptionTrustState.revision + 1,
      activeOperation: undefined,
      progress: undefined,
    });
  }

  private failOptimisticMessage(roomId: string, localId: string): void {
    const timeline = this.timelines.get(roomId) ?? [];
    const failed = timeline.map((message) =>
      message.id === localId &&
      message.transactionId &&
      (message.deliveryState === "sending" || message.deliveryState === "failed")
        ? markMessageFailed(message as OptimisticMessage)
        : message,
    );
    this.timelines.set(roomId, failed);
    this.refreshConversation(roomId);
    this.persistTimeline(roomId);
  }

  private retryMessage(roomId: string, messageId: string): void {
    this.assertDirectConversationNotBlocked(roomId);
    const pending = this.pendingSends.get(messageId);
    if (this.demoSession) {
      if (!pending) return;
      useDelimaStore.getState().updateMessage(roomId, messageId, { status: "sending" });
      const timer = setTimeout(() => {
        this.transientTimers.delete(timer);
        useDelimaStore.getState().updateMessage(roomId, messageId, {
          status: "sent",
          canReply: true,
          canEdit: true,
          canDelete: true,
          canReact: true,
        });
        this.pendingSends.delete(messageId);
      }, 150);
      this.transientTimers.add(timer);
      return;
    }
    if (!pending || !this.gateway) return;
    const timeline = this.timelines.get(roomId) ?? [];
    const current = timeline.find((message) => message.id === messageId);
    if (!current || !current.transactionId) return;
    const retrying = prepareMessageRetry(current as OptimisticMessage);
    this.timelines.set(
      roomId,
      timeline.map((message) => (message.id === messageId ? retrying : message)),
    );
    this.refreshConversation(roomId);
    void this.gateway
      .retryMessage({
        roomId,
        body: pending.body,
        transactionId: pending.transactionId,
        ...(pending.replyTo ? { replyTo: pending.replyTo } : {}),
      })
      .then((result) => {
        const next = this.timelines.get(roomId) ?? [];
        const retried = next.find((message) => message.id === messageId);
        if (!retried) return;
        this.timelines.set(
          roomId,
          reconcileTimeline(next, [
            { ...retried, eventId: result.eventId, deliveryState: "sent" },
          ]),
        );
        this.pendingSends.delete(messageId);
        this.refreshConversation(roomId);
        this.persistTimeline(roomId);
      })
      .catch(() => this.failOptimisticMessage(roomId, messageId));
  }

  private loadOlder(roomId: string): Promise<void> {
    if (this.isDirectConversationBlocked(roomId)) {
      return Promise.resolve();
    }
    const currentRequest = this.historyLoads.get(roomId);
    if (currentRequest) return currentRequest;
    const request = this.performHistoryLoad(roomId).finally(() => {
      if (this.historyLoads.get(roomId) === request) {
        this.historyLoads.delete(roomId);
      }
    });
    this.historyLoads.set(roomId, request);
    return request;
  }

  private async performHistoryLoad(roomId: string): Promise<void> {
    const current = useDelimaStore.getState().conversationDetails[roomId];
    if (!current) return;
    const run = this.lifecycle;
    const gateway = this.gateway;
    const sessionId = this.session?.id;
    useDelimaStore.getState().setConversation({
      ...current,
      historyState: "loading",
      historyError: undefined,
    });
    if (this.demoSession) {
      const timer = setTimeout(() => {
        this.transientTimers.delete(timer);
        const detail = useDelimaStore.getState().conversationDetails[roomId];
        if (!detail) return;
        const depth = (this.demoHistoryDepth.get(roomId) ?? 0) + 1;
        this.demoHistoryDepth.set(roomId, depth);
        const historical = depth === 1
          ? [
              {
                id: `demo-history-2023:${roomId}`,
                senderId: "@maya:delima.local",
                senderName: "Maya Chen",
                body: "This retained encrypted message is from the 2023 project archive.",
                timestamp: Date.UTC(2023, 5, 14, 15, 30),
                decryptionState: "ready" as const,
              },
            ]
          : [
              {
                id: `demo-history-2021:${roomId}`,
                senderId: "@alex:delima.local",
                senderName: "Alex Morgan",
                body: "Delima reached the beginning of the available secure history.",
                timestamp: Date.UTC(2021, 1, 8, 14, 0),
                isOwn: true,
                decryptionState: "ready" as const,
              },
            ];
        const existingIds = new Set(detail.messages.map(({ id }) => id));
        useDelimaStore.getState().setConversation({
          ...detail,
          messages: [
            ...historical.filter(({ id }) => !existingIds.has(id)),
            ...detail.messages,
          ],
          historyState: depth >= 2 ? "complete" : "idle",
        });
      }, 120);
      this.transientTimers.add(timer);
      return;
    }
    try {
      const page = await gateway?.paginate(roomId, 100);
      if (
        !page ||
        run !== this.lifecycle ||
        gateway !== this.gateway ||
        sessionId !== this.session?.id
      ) return;
      // Pagination returns the complete refreshed room projection, including
      // cross-page relation updates. Avoid reconciling the same full history a
      // second time as multi-year timelines grow.
      const safeMessages = filterBlockedTimeline(
        page.messages,
        this.blockedUserIds,
      );
      this.timelines.set(roomId, safeMessages);
      this.indexTimelineMessages(roomId, safeMessages);
      this.refreshConversation(roomId);
      const detail = useDelimaStore.getState().conversationDetails[roomId];
      if (detail) {
        useDelimaStore.getState().setConversation({
          ...detail,
          historyState: page.hasMore ? "idle" : "complete",
        });
      }
      this.persistTimeline(roomId);
    } catch {
      if (
        run !== this.lifecycle ||
        gateway !== this.gateway ||
        sessionId !== this.session?.id
      ) return;
      const detail = useDelimaStore.getState().conversationDetails[roomId];
      if (detail) {
        useDelimaStore.getState().setConversation({
          ...detail,
          historyState: "error",
          historyError: "Older messages could not be loaded. Try again.",
        });
      }
    }
  }

  private async retryTimeline(roomId: string): Promise<void> {
    const detail = useDelimaStore.getState().conversationDetails[roomId];
    if (!detail) return;
    useDelimaStore.getState().setConversation({ ...detail, timelineState: "loading" });
    if (this.demoSession) {
      useDelimaStore.getState().setConversation({ ...detail, timelineState: "ready" });
      return;
    }
    try {
      const messages = this.gateway?.getTimeline(roomId) ?? [];
      this.timelines.set(
        roomId,
        reconcileTimeline(
          [],
          filterBlockedTimeline(messages, this.blockedUserIds),
        ),
      );
      this.refreshConversation(roomId);
    } catch {
      const latest = useDelimaStore.getState().conversationDetails[roomId];
      if (latest) {
        useDelimaStore.getState().setConversation({
          ...latest,
          timelineState: "error",
          timelineError: "Messages are still unavailable.",
        });
      }
    }
  }

  private async retryDecryption(
    roomId: string,
    messageId: string,
  ): Promise<void> {
    if (this.demoSession) {
      const detail = useDelimaStore.getState().conversationDetails[roomId];
      if (!detail) return;
      useDelimaStore.getState().setConversation({
        ...detail,
        messages: detail.messages.map((message) =>
          message.id === messageId
            ? {
                ...message,
                decryptionState: "unavailable" as const,
                decryptionExplanation:
                  "No backed-up key is available for this demo message.",
              }
            : message,
        ),
      });
      return;
    }
    await this.gateway?.retryDecryption(roomId, messageId);
  }

  private messagesVisible(roomId: string, messageIds: readonly string[]): void {
    if (!this.session) return;
    const timeline = this.timelines.get(roomId);
    if (!timeline || timeline.length === 0 || this.demoSession) {
      if (this.demoSession) this.clearDemoUnread(roomId);
      return;
    }
    const visible = new Set(messageIds);
    const previous = this.receiptTimers.get(roomId);
    if (previous) {
      clearTimeout(previous);
      this.receiptTimers.delete(roomId);
    }
    const candidateEventId = selectLatestReceiptCandidate({
      messages: timeline,
      visibility: timeline.flatMap((message) =>
        visible.has(message.id) && message.eventId
          ? [{ eventId: message.eventId, visibleRatio: 1, visibleForMs: 650 }]
          : [],
      ),
      minimumVisibleRatio: 0.6,
      minimumVisibleMs: 650,
    });
    if (!candidateEventId) return;
    const timer = setTimeout(() => {
      this.receiptTimers.delete(roomId);
      const currentView = useDelimaStore.getState().view;
      const currentTimeline = this.timelines.get(roomId) ?? [];
      const knownReceiptEventId =
        this.lastReceipts.get(roomId) ??
        this.conversations.find((conversation) => conversation.id === roomId)
          ?.readMarkerEventId;
      const decision = decideReadReceipt({
        messages: currentTimeline,
        candidateEventId,
        lastReceiptEventId: knownReceiptEventId,
        isConversationActive:
          currentView.mode === "app" && currentView.activeConversationId === roomId,
        isDocumentVisible: document.visibilityState === "visible",
        isWindowFocused: document.hasFocus(),
        now: Date.now(),
        debounceMs: 0,
      });
      if (decision.action !== "send") {
        diagnostics.record({
          name: "read-receipt-decision",
          outcome: "suppressed",
          reason: decision.action === "ignore" ? decision.reason : "debounced",
        });
        return;
      }
      void this.gateway
        ?.sendReadReceipt(roomId, decision.eventId)
        .then(() => {
          this.lastReceipts.set(roomId, decision.eventId);
          this.applyOptimisticUnread(roomId);
          diagnostics.record({ name: "read-receipt-decision", outcome: "success", reason: "visible" });
        })
        .catch(() =>
          diagnostics.record({ name: "read-receipt-decision", outcome: "failure", reason: "send" }),
        );
    }, 650);
    this.receiptTimers.set(roomId, timer);
  }

  private withOptimisticUnread(conversation: Conversation): Conversation {
    const receiptEventId = this.lastReceipts.get(conversation.id);
    if (!this.session) return conversation;
    const messages = this.timelines.get(conversation.id) ?? [];
    const serverReceiptEventId = conversation.readMarkerEventId;
    const unread = calculateUnreadState({
      messages,
      currentUserId: this.session.userId,
      serverUnreadCount: conversation.unreadCount,
      serverMentionCount: conversation.mentionCount,
      serverReceiptEventId,
      optimisticReceiptEventId: receiptEventId,
      timelineCompleteSinceReceipt: Boolean(
        serverReceiptEventId &&
          messages.some((message) => message.eventId === serverReceiptEventId),
      ),
    });
    return {
      ...conversation,
      unreadCount: unread.unreadCount,
      mentionCount: unread.mentionCount,
      ...(unread.receiptEventId
        ? { readMarkerEventId: unread.receiptEventId }
        : {}),
    };
  }

  private applyOptimisticUnread(roomId: string): void {
    this.conversations = this.conversations.map((conversation) =>
      conversation.id === roomId
        ? this.withOptimisticUnread(conversation)
        : conversation,
    );
    this.applySingleConversation(roomId);
  }

  private clearDemoUnread(roomId: string): void {
    const state = useDelimaStore.getState();
    if (state.view.mode !== "app") return;
    state.setConversations(
      state.view.conversations.map((conversation) =>
        conversation.id === roomId
          ? { ...conversation, unreadCount: 0, mentionCount: 0 }
          : conversation,
      ),
    );
    state.setActivity(
      state.view.activity.filter((item) => item.conversationId !== roomId),
    );
  }

  private notifyForMessages(roomId: string, messages: readonly TimelineMessage[]): void {
    if (!this.sessionSyncLeader || !this.notificationEnabled || !this.session) return;
    const conversation = this.conversations.find(({ id }) => id === roomId);
    if (!conversation) return;
    const state = useDelimaStore.getState();
    const activelyReading =
      state.view.mode === "app" &&
      state.view.activeConversationId === roomId &&
      document.visibilityState === "visible" &&
      document.hasFocus();
    for (const message of messages) {
      if (
        !message.eventId ||
        message.isNotifiable !== true ||
        !["text", "notice", "file", "image"].includes(message.kind)
      ) {
        continue;
      }
      const decision = decideAdvancedNotification({
        preferences: this.notificationPreferences,
        roomId,
        isHighlight: message.isHighlight,
        isRoomMuted: conversation.isMuted,
        activelyReading,
      });
      if (!decision.notify) continue;
      this.notificationService.show({
        eventId: message.eventId,
        conversationId: roomId,
        senderId: message.senderId,
        currentUserId: this.session.userId,
        conversationName: conversation.name,
        preview:
          message.kind === "file" || message.kind === "image"
            ? `Shared ${message.attachment?.name ?? "an attachment"}`
            : message.body ?? "New message",
        muted: false,
        visibleAndActive: false,
      });
    }
  }

  private setTheme(theme: ThemePreference): void {
    saveThemePreference(theme);
    applyThemePreference(theme);
    useDelimaStore.getState().setTheme(theme);
  }

  private async requestNotifications(): Promise<void> {
    const permission = await this.notificationService.requestPermission();
    this.notificationEnabled = permission === "granted";
    saveNotificationPreference(this.notificationEnabled);
    useDelimaStore.getState().setSettings(
      this.currentSettings(this.gateway?.cryptoState === "ready" || this.demoSession),
    );
  }

  private setNotificationsEnabled(enabled: boolean): void {
    this.notificationEnabled =
      enabled && this.notificationService.permission() === "granted";
    saveNotificationPreference(this.notificationEnabled);
    useDelimaStore.getState().setSettings(
      this.currentSettings(this.gateway?.cryptoState === "ready" || this.demoSession),
    );
  }

  private setNotificationMode(mode: NotificationMode): void {
    this.notificationPreferences = {
      ...this.notificationPreferences,
      mode,
    };
    saveNotificationRules(this.notificationPreferences);
    useDelimaStore.getState().setSettings(
      this.currentSettings(this.gateway?.cryptoState === "ready" || this.demoSession),
    );
  }

  private setQuietHours(quietHours: QuietHours): void {
    this.notificationPreferences = normalizeNotificationPreferences({
      ...this.notificationPreferences,
      quietHours,
    });
    saveNotificationRules(this.notificationPreferences);
    useDelimaStore.getState().setSettings(
      this.currentSettings(this.gateway?.cryptoState === "ready" || this.demoSession),
    );
  }

  private async setRoomNotificationMode(
    roomId: string,
    mode: NotificationMode | "default",
  ): Promise<void> {
    const previous = this.notificationPreferences;
    this.notificationPreferences = withRoomNotificationMode(previous, roomId, mode);
    saveNotificationRules(this.notificationPreferences);
    useDelimaStore.getState().setSettings(
      this.currentSettings(this.gateway?.cryptoState === "ready" || this.demoSession),
    );
    if (this.demoSession) {
      const state = useDelimaStore.getState();
      if (state.view.mode === "app") {
        state.setConversations(
          state.view.conversations.map((conversation) =>
            conversation.id === roomId
              ? { ...conversation, isMuted: mode === "off" }
              : conversation,
          ),
        );
      }
      return;
    }
    try {
      await this.gateway?.setRoomMuted(roomId, mode === "off");
    } catch (error) {
      this.notificationPreferences = previous;
      saveNotificationRules(previous);
      useDelimaStore.getState().setSettings(
        this.currentSettings(this.gateway?.cryptoState === "ready"),
      );
      throw error;
    }
  }

  private currentSettings(encryptedMessagingAvailable: boolean): DelimaSettingsViewModel {
    const settings = this.withStorageNotice(defaultSettings(encryptedMessagingAvailable));
    settings.accountManagementUrl = this.session?.oauth?.accountManagementUrl;
    settings.notifications.enabled =
      settings.notifications.permission === "granted" && this.notificationEnabled;
    settings.notifications.mode = this.notificationPreferences.mode;
    settings.notifications.quietHours = this.notificationPreferences.quietHours;
    settings.notifications.roomModes = this.notificationPreferences.roomModes;
    settings.notifications.backgroundDelivery = this.backgroundDelivery;
    settings.security.deviceVerificationAvailable = encryptedMessagingAvailable;
    settings.security.secureHistoryRecoveryAvailable = encryptedMessagingAvailable;
    settings.security.trustState = this.encryptionTrustState;
    settings.security.blockedUserIds = [...this.blockedUserIds].sort();
    if (this.pendingDeviceVerification) {
      settings.security.pendingDeviceVerification = this.pendingDeviceVerification;
    }
    return settings;
  }

  private openPendingNotificationTarget(): void {
    const target = this.pendingNotificationTarget;
    if (!target || !this.conversations.some(({ id }) => id === target.conversationId)) return;
    this.pendingNotificationTarget = undefined;
    this.openConversation(target.conversationId, target.eventId);
  }

  private withStorageNotice(settings: DelimaSettingsViewModel): DelimaSettingsViewModel {
    if (!this.storageUnavailable) return structuredClone(settings);
    return {
      ...structuredClone(settings),
      security: {
        ...settings.security,
        browserStorageNotice:
          "Local storage is unavailable. Drafts and this session will not survive closing the browser.",
      },
    };
  }

  private async retryConnection(): Promise<void> {
    if (this.demoSession) {
      useDelimaStore.getState().setConnection({ state: "reconnecting", message: "Reconnecting…" });
      const timer = setTimeout(() => {
        this.transientTimers.delete(timer);
        useDelimaStore.getState().setConnection({ state: "connected", message: "Connected" });
      }, 180);
      this.transientTimers.add(timer);
      return;
    }
    if (!this.session) return;
    if (!(await this.claimSessionLeadership(this.session.id))) {
      this.showSecondaryTabNotice();
      return;
    }
    useDelimaStore.getState().setConnection({ state: "reconnecting", message: "Reconnecting…" });
    try {
      const gateway = await this.ensureGateway();
      if (!gateway.currentSession) {
        const latest = await this.storage?.getSession(this.session.id);
        this.session = await gateway.restoreSession(latest ?? this.session);
        await this.saveSession(this.session);
      }
      gateway.seedIgnoredUserIds([...this.blockedUserIds]);
      gateway.stop();
      await gateway.start({ initialTimelineLimit: 30, lazyLoadMembers: true });
    } catch (error) {
      const safe = knownError(error);
      useDelimaStore.getState().setConnection({ state: "sync-error", message: safe.message });
    }
  }

  private async claimSessionLeadership(sessionId: string): Promise<boolean> {
    this.sessionSyncLeader = (await this.tabCoordinator.claim(sessionId)) === "leader";
    return this.sessionSyncLeader;
  }

  private showSecondaryTabNotice(): void {
    useDelimaStore.getState().setConnection({
      state: "reconnecting",
      isSecondaryTab: true,
      message: "This account is active in another Delima tab. That tab handles sync and alerts; close it, then choose Try again here.",
    });
  }

  private async logout(): Promise<void> {
    const sessionId = this.session?.id;
    const pendingPersistence = this.conversationPersistRequest;
    this.lifecycle += 1;
    const searchCleanup = this.clearSearchIndexForAccountBoundary();
    this.session = null;
    this.blockedUserIds.clear();
    this.liveActivity.clear();
    this.conversations = [];
    this.timelineLoads.clear();
    this.historyLoads.clear();
    this.timelines.clear();
    this.drafts.clear();
    this.pendingSends.clear();
    this.lastReceipts.clear();
    this.demoAttachments.clear();
    this.demoHistoryDepth.clear();
    this.clearTimers();
    this.unsubscribeGateway?.();
    this.unsubscribeGateway = null;
    await searchCleanup;
    try {
      await this.gateway?.logout({ clearLocalData: true });
    } catch {
      // Local cleanup below remains authoritative even if the server is offline.
    }
    await pendingPersistence?.catch(() => undefined);
    let cleanupFailed = false;
    if (sessionId) {
      try {
        await this.storage?.clearSession(sessionId);
      } catch {
        cleanupFailed = true;
      }
    }
    this.gateway = null;
    this.session = null;
    this.demoSession = false;
    this.conversations = [];
    this.encryptedRoomIds.clear();
    this.timelines.clear();
    this.drafts.clear();
    this.pendingSends.clear();
    this.lastReceipts.clear();
    this.demoAttachments.clear();
    this.demoHistoryDepth.clear();
    this.timelineLoads.clear();
    this.historyLoads.clear();
    this.encryptionTrustState = initialEncryptionTrustState(Date.now());
    this.pendingDeviceVerification = undefined;
    this.notificationService.clearSession();
    await this.tabCoordinator.release();
    this.sessionSyncLeader = true;
    useDelimaStore.getState().signOut();
    if (cleanupFailed) {
      useDelimaStore.getState().setAuthentication({
        state: "error",
        error: "You’re signed out, but this browser could not remove all saved data. Clear this site’s data before using a shared device.",
      });
    }
  }

  private async expireSession(message: string): Promise<void> {
    const sessionId = this.session?.id;
    const pendingPersistence = this.conversationPersistRequest;
    this.lifecycle += 1;
    const searchCleanup = this.clearSearchIndexForAccountBoundary();
    this.session = null;
    this.blockedUserIds.clear();
    this.liveActivity.clear();
    this.conversations = [];
    this.timelineLoads.clear();
    this.historyLoads.clear();
    this.timelines.clear();
    this.drafts.clear();
    this.pendingSends.clear();
    this.lastReceipts.clear();
    this.demoAttachments.clear();
    this.demoHistoryDepth.clear();
    this.clearTimers();
    this.unsubscribeGateway?.();
    this.unsubscribeGateway = null;
    await searchCleanup;
    try {
      await this.gateway?.clearSession();
    } catch {
      // Continue with application-owned cleanup.
    }
    await pendingPersistence?.catch(() => undefined);
    if (sessionId) {
      try {
        await this.storage?.clearSession(sessionId);
      } catch {
        // The sign-in error explains the recovery path without exposing details.
      }
    }
    this.gateway = null;
    this.session = null;
    this.encryptedRoomIds.clear();
    this.encryptionTrustState = initialEncryptionTrustState(Date.now());
    this.pendingDeviceVerification = undefined;
    await this.tabCoordinator.release();
    this.sessionSyncLeader = true;
    useDelimaStore.getState().setAuthentication({ state: "error", error: message });
  }

  private async teardownGateway(): Promise<void> {
    this.unsubscribeGateway?.();
    this.unsubscribeGateway = null;
    await this.gateway?.dispose().catch(() => undefined);
    this.gateway = null;
    this.pendingDeviceVerification = undefined;
  }

  private async saveSession(session: AppSession | MatrixSession): Promise<void> {
    try {
      await this.storage?.saveSession(session);
    } catch {
      this.storageUnavailable = true;
      diagnostics.record({ name: "indexeddb-failure", outcome: "failure", reason: "session" });
    }
  }

  private persistConversations(): void {
    if (!this.storage || !this.session) return;
    this.conversationPersistDirty = true;
    if (this.conversationPersistTimer || this.conversationPersistRequest) return;
    this.scheduleConversationPersistence();
  }

  private scheduleConversationPersistence(
    delay = CONVERSATION_PERSIST_DEBOUNCE_MS,
  ): void {
    if (this.conversationPersistTimer || this.conversationPersistRequest) return;
    const timer = setTimeout(() => {
      this.transientTimers.delete(timer);
      if (this.conversationPersistTimer === timer) {
        this.conversationPersistTimer = null;
      }
      this.flushConversationPersistence();
    }, delay);
    this.conversationPersistTimer = timer;
    this.transientTimers.add(timer);
  }

  private flushConversationPersistence(): void {
    if (
      this.conversationPersistRequest ||
      !this.conversationPersistDirty ||
      !this.storage ||
      !this.session
    ) {
      return;
    }
    this.conversationPersistDirty = false;
    const storage = this.storage;
    const sessionId = this.session.id;
    const protectedConversations = this.conversations.map((conversation) => {
      const protectedConversation = filterBlockedConversation(
        this.preserveRoomEncryption(conversation),
        this.blockedUserIds,
        { conservativeCounts: true },
      );
      const withoutRosterCompleteness = { ...protectedConversation };
      delete withoutRosterCompleteness.membersComplete;
      delete withoutRosterCompleteness.participantPresence;
      delete withoutRosterCompleteness.typingParticipants;
      // Roster names are account PII and change frequently. Persist only the
      // count; opening a small room rehydrates its names from Matrix.
      const safeConversation = {
        ...withoutRosterCompleteness,
        participantNames: [] as readonly string[],
      };
      if (
        safeConversation.encryptionState !== "unencrypted" &&
        safeConversation.lastMessagePreview !== undefined
      ) {
        delete safeConversation.lastMessagePreview;
      }
      return safeConversation;
    });
    let request: Promise<void>;
    try {
      request = storage
        .putConversations(sessionId, protectedConversations)
        .catch(() =>
          diagnostics.record({
            name: "indexeddb-failure",
            outcome: "failure",
            reason: "conversations",
          }),
        );
    } catch {
      diagnostics.record({
        name: "indexeddb-failure",
        outcome: "failure",
        reason: "conversations",
      });
      return;
    }
    this.conversationPersistRequest = request;
    void request.finally(() => {
      if (this.conversationPersistRequest !== request) return;
      this.conversationPersistRequest = null;
      if (this.conversationPersistDirty && this.storage && this.session) {
        this.scheduleConversationPersistence(0);
      }
    });
  }

  private persistTimeline(roomId: string): void {
    if (!this.storage || !this.session) return;
    if (!this.canPersistTimeline(roomId)) {
      void this.storage.deleteTimeline(this.session.id, roomId).catch(() =>
        diagnostics.record({
          name: "indexeddb-failure",
          outcome: "failure",
          reason: "secure-timeline-purge",
        }),
      );
      return;
    }
    const messages = filterBlockedTimeline(
      this.timelines.get(roomId) ?? [],
      this.blockedUserIds,
    );
    // Receipts are live public room state. Persisting them would let an old
    // "Seen" indicator survive a receipt update or account switch.
    const persistedMessages = messages.map((message) => {
      const { readBy, ...persistedMessage } = message;
      void readBy;
      return persistedMessage;
    });
    void this.storage.putTimeline(this.session.id, roomId, persistedMessages).catch(() =>
      diagnostics.record({ name: "indexeddb-failure", outcome: "failure", reason: "timeline" }),
    );
  }

  private preserveRoomEncryption(conversation: Conversation): Conversation {
    if (
      conversation.isEncrypted ||
      conversation.encryptionState === "encrypted"
    ) {
      this.encryptedRoomIds.add(conversation.id);
      return {
        ...conversation,
        isEncrypted: true,
        encryptionState: "encrypted",
      };
    }
    return this.encryptedRoomIds.has(conversation.id)
      ? { ...conversation, isEncrypted: true, encryptionState: "encrypted" }
      : {
          ...conversation,
          encryptionState:
            conversation.encryptionState === "unencrypted"
              ? "unencrypted"
              : "unknown",
        };
  }

  private canPersistTimeline(roomId: string): boolean {
    if (this.encryptedRoomIds.has(roomId)) return false;
    return this.conversations.some(
      ({ id, isEncrypted, encryptionState }) =>
        id === roomId &&
        isEncrypted === false &&
        encryptionState === "unencrypted",
    );
  }

  private readonly handleOffline = (): void => {
    if (useDelimaStore.getState().view.mode === "app") {
      useDelimaStore.getState().setConnection({
        state: "offline",
        message: "Offline — showing saved conversations",
      });
    }
  };

  private readonly handleOnline = (): void => {
    if (useDelimaStore.getState().view.mode !== "app") return;
    if (this.demoSession) {
      void this.retryConnection();
    } else {
      useDelimaStore.getState().setConnection({
        state: "reconnecting",
        message: "Connection restored. Catching up…",
      });
    }
  };

  private readonly handleSystemTheme = (): void => {
    if (useDelimaStore.getState().view.theme === "system") {
      applyThemePreference("system");
    }
  };

  private installWindowListeners(): void {
    window.addEventListener("offline", this.handleOffline);
    window.addEventListener("online", this.handleOnline);
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", this.handleSystemTheme);
  }

  private removeWindowListeners(): void {
    window.removeEventListener("offline", this.handleOffline);
    window.removeEventListener("online", this.handleOnline);
    window.matchMedia("(prefers-color-scheme: dark)").removeEventListener("change", this.handleSystemTheme);
  }

  private clearTimers(): void {
    this.stopAllTyping();
    this.abortAttachmentUploads();
    this.receiptTimers.forEach(clearTimeout);
    this.transientTimers.forEach(clearTimeout);
    this.receiptTimers.clear();
    this.transientTimers.clear();
    this.conversationUpdateTimer = null;
    this.conversationPersistTimer = null;
    this.pendingConversationUpdates.clear();
    this.conversationPersistDirty = false;
  }

  private abortAttachmentUploads(roomId?: string): void {
    const entries = roomId
      ? [[roomId, this.attachmentAbortControllers.get(roomId)] as const]
      : [...this.attachmentAbortControllers.entries()];
    for (const [targetRoomId, controllers] of entries) {
      controllers?.forEach((controller) => controller.abort());
      this.attachmentAbortControllers.delete(targetRoomId);
    }
  }
}
