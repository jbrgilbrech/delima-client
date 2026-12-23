"use client";

import {
  Component,
  lazy,
  Suspense,
  type CSSProperties,
  type ErrorInfo,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertTriangle,
  Archive,
  FolderOpen,
  ArrowLeft,
  Info,
  LockKeyhole,
  MailPlus,
  MessageCircle,
  Phone,
  Video,
  RefreshCw,
  ShieldAlert,
  UserX,
  WifiOff,
} from "lucide-react";
import { ActivityView, InvitationList } from "./ActivityView";
import { Avatar } from "./Avatar";
import { Composer } from "./Composer";
import { CallPanel } from "./CallPanel";
import { elementCallRoomUrl } from "@/src/domain/call";
import {
  checkDesktopUpdate,
  desktopAppVersion,
  installDesktopUpdate,
  isDesktop,
  type DesktopUpdateInfo,
} from "@/src/platform/desktop";
import { ConversationList } from "./ConversationList";
import { ConversationDetailsDialog } from "./ConversationDetailsDialog";
import { DesktopUpdateContext, type DesktopUpdateContextValue } from "./DesktopUpdates";
import { GiphySettingsContext } from "./GiphySettings";
import { LoginView } from "./LoginView";
import { useMemberModerationMenu } from "./MemberModerationMenu";
import { NavigationRail } from "./NavigationRail";
import { PeopleMenu } from "./PeopleMenu";
import { NewConversationDialog } from "./NewConversationDialog";
import type { SettingsPage } from "./SettingsView";
import { RecoveryDialog } from "./RecoveryDialog";
import { Timeline, type TimelineScrollSnapshot } from "./Timeline";
import { TopBar } from "./TopBar";
import { ToolDialog } from "./ToolDialog";
import type {
  ConnectionViewModel,
  ConversationViewModel,
  DelimaActions,
  DelimaAppProps,
  DelimaSection,
  DelimaSignedInViewModel,
  MessageViewModel,
} from "./types";
import { useExperimental } from "./experimental";
import styles from "./DelimaApp.module.css";

const MIN_PANE_WIDTH = 248;
const MAX_PANE_WIDTH = 440;
const DEFAULT_PANE_WIDTH = 328;
const MatrixGroupCall = lazy(() => import("./MatrixGroupCall").catch(() => ({
  default: function UnavailableGroupCall({ fallbackUrl, close }: { fallbackUrl?: string; close(): void }) {
    return <ToolDialog title="Matrix group call" close={close}>
      <p role="alert">Couldn’t load the group call. Close this window and try again.</p>
      {fallbackUrl ? <a href={fallbackUrl} target="_blank" rel="noopener noreferrer">Open call in a new tab</a> : null}
    </ToolDialog>;
  },
})));

const SettingsView = lazy(() => import("./SettingsView").then(({ SettingsView }) => ({ default: SettingsView })));
const AccountTools = lazy(() => import("./WorkspaceTools").then(({ AccountTools }) => ({ default: AccountTools })));
const RoomNavigator = lazy(() => import("./WorkspaceTools").then(({ RoomNavigator }) => ({ default: RoomNavigator })));
const RoomTools = lazy(() => import("./WorkspaceTools").then(({ RoomTools }) => ({ default: RoomTools })));
const MessageTools = lazy(() => import("./WorkspaceTools").then(({ MessageTools }) => ({ default: MessageTools })));

export function DelimaApp({ view, actions, brandName = "Delima" }: DelimaAppProps) {
  return (
    <DelimaErrorBoundary>
      <div className={styles.delimaRoot} data-theme={view.theme}>
        {view.mode === "auth" ? (
          <LoginView
            key={view.authentication.state === "restoring" ? "restoring" : "login"}
            brandName={brandName}
            authentication={view.authentication}
            onLogin={actions.onLogin}
            onDiscoverLogin={actions.onDiscoverLogin}
            onStartSso={actions.onStartSso}
            onStartOAuth={actions.onStartOAuth}
            onCancelBrowserLogin={actions.onCancelBrowserLogin}
          />
        ) : (
          <SignedInShell key={view.profile.accountAddress} brandName={brandName} view={view} actions={actions} />
        )}
      </div>
    </DelimaErrorBoundary>
  );
}

function SignedInShell({
  brandName,
  view,
  actions,
}: {
  brandName: string;
  view: DelimaSignedInViewModel;
  actions: DelimaActions;
}) {
  const callsEnabled = useExperimental("calls");
  useEffect(() => { if (!callsEnabled && view.call) void actions.onControlCall?.("hangup"); }, [callsEnabled, view.call, actions]);
  const [mobilePane, setMobilePane] = useState<"list" | "conversation">(
    view.activeConversation ? "conversation" : "list",
  );
  const [dismissedOpen, setDismissedOpen] = useState<number>();
  const openCount = view.conversationOpenCount ?? 0;
  const activeEncryptedId = view.activeConversation?.isEncrypted ? view.activeConversation.id : undefined;
  const security = view.settings.security;
  const trust = security.trustState;
  const assessment = trust?.assessment;
  const needsDecryption = Boolean(actions.onRecoverSecureHistory && security.secureHistoryRecoveryAvailable &&
    !view.connection.isSecondaryTab && assessment?.cryptoAvailable &&
    assessment.recoveryMethods?.length && assessment.keyBackup !== "ready" &&
    (assessment.keyBackup === "locked" || assessment.secureRecovery === "locked"));
  const [newConversationOpen, setNewConversationOpen] = useState(false);
  const [roomNavigatorOpen, setRoomNavigatorOpen] = useState(false);
  const [giphyKey, setGiphyKey] = useState("");
  const [settingsStart, setSettingsStart] = useState<SettingsPage>("account");
  const desktop = isDesktop();
  const [desktopVersion, setDesktopVersion] = useState<string>();
  const [updateInfo, setUpdateInfo] = useState<DesktopUpdateInfo>();
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [updateError, setUpdateError] = useState<string>();
  const [invitationsOpen, setInvitationsOpen] = useState(false);
  const [accountToolsOpen, setAccountToolsOpen] = useState(false);
  const workspace = view.connection.isSecondaryTab ? undefined : actions.getMatrixWorkspace?.();
  const [detailsConversationId, setDetailsConversationId] = useState<string>();
  const readDetailsModeration = useCallback(() =>
    actions.onReadRoomModeration!(detailsConversationId!), [actions, detailsConversationId]);
  const readDetailsMember = useCallback((userId: string) =>
    actions.onReadRoomMemberModeration!(detailsConversationId!, userId), [actions, detailsConversationId]);
  const watchDetailsPower = useCallback((invalidate: () => void) =>
    detailsConversationId ? actions.onWatchRoomPower?.(detailsConversationId, invalidate) : undefined,
  [actions, detailsConversationId]);
  const [paneWidth, setPaneWidth] = useState(() => initialPaneWidth(view.preferredConversationPaneWidth));
  const paneWidthRef = useRef(paneWidth);
  const resizeStart = useRef<{ pointerX: number; width: number } | undefined>(undefined);
  const [timelinePositionStore] = useState(() => new Map<string, TimelineScrollSnapshot>());
  const composerInputRef = useRef<HTMLTextAreaElement>(null);
  const pendingComposerFocus = useRef<{ conversationId: string; origin: Element | null } | null>(null);

  useEffect(() => {
    const pending = pendingComposerFocus.current;
    if (!pending || view.section !== "chat" || view.activeConversation?.id !== pending.conversationId) return;
    pendingComposerFocus.current = null;
    const input = composerInputRef.current;
    const focusUnchanged = document.activeElement === pending.origin || document.activeElement === document.body;
    if (focusUnchanged && !window.matchMedia("(max-width: 820px), (pointer: coarse)").matches && input && !input.disabled) input.focus();
  }, [view.activeConversation, view.section]);
  const { invitations, activityCount } = useMemo(
    () => ({
      invitations: view.activity.filter((item) => item.kind === "invitation" && item.conversationId),
      activityCount: view.activity.filter((item) => item.kind !== "invitation" && item.isUnread).length,
    }),
    [view.activity],
  );
  const showInvitations = invitationsOpen && invitations.length > 0;

  useEffect(() => {
    function handleSettingsShortcut(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key === ",") {
        event.preventDefault();
        setMobilePane("list");
        setSettingsStart("account");
        actions.onNavigate("settings");
      }
    }
    window.addEventListener("keydown", handleSettingsShortcut);
    return () => window.removeEventListener("keydown", handleSettingsShortcut);
  }, [actions]);

  useEffect(() => {
    const preferred = view.preferredConversationPaneWidth;
    if (preferred === undefined) return;
    const clamped = clampPaneWidth(preferred);
    const frame = requestAnimationFrame(() => {
      paneWidthRef.current = clamped;
      setPaneWidth(clamped);
    });
    return () => cancelAnimationFrame(frame);
  }, [view.preferredConversationPaneWidth]);

  const openConversation = useCallback((conversationId: string, messageId?: string) => {
    pendingComposerFocus.current = !messageId && conversationId !== view.activeConversationId &&
      !window.matchMedia("(max-width: 820px), (pointer: coarse)").matches
      ? { conversationId, origin: document.activeElement }
      : null;
    setMobilePane("conversation");
    if (conversationId === activeEncryptedId) {
      setDismissedOpen(undefined);
    }
    if (view.section !== "chat") actions.onNavigate("chat");
    actions.onOpenConversation(conversationId, messageId);
  }, [actions, view.section, view.activeConversationId, activeEncryptedId]);

  const navigate = useCallback((section: DelimaSection) => {
    pendingComposerFocus.current = null;
    if (section === "chat") setMobilePane("list");
    if (section === "settings") setSettingsStart("account");
    actions.onNavigate(section);
  }, [actions]);

  const checkForUpdates = useCallback(async () => {
    if (!desktop) return;
    setCheckingUpdates(true);
    setUpdateError(undefined);
    try {
      const info = await checkDesktopUpdate();
      setUpdateInfo(info);
      setDesktopVersion(info.currentVersion);
    } catch (error) {
      setUpdateError(error instanceof Error ? error.message : "Updates couldn’t be checked right now.");
    } finally {
      setCheckingUpdates(false);
    }
  }, [desktop]);

  const installUpdate = useCallback(async () => {
    if (!desktop) return;
    setInstallingUpdate(true);
    setUpdateError(undefined);
    try {
      await installDesktopUpdate();
    } catch (error) {
      setUpdateError(error instanceof Error ? error.message : "The update couldn’t be installed.");
    } finally {
      setInstallingUpdate(false);
    }
  }, [desktop]);

  useEffect(() => {
    if (!desktop) return;
    let cancelled = false;
    void desktopAppVersion().then((version) => {
      if (!cancelled && version) setDesktopVersion(version);
    });
    void Promise.resolve().then(() => {
      if (!cancelled) return checkForUpdates();
    });
    return () => { cancelled = true; };
  }, [desktop, checkForUpdates]);

  const desktopUpdates = useMemo<DesktopUpdateContextValue | null>(() => (
    desktop
      ? {
          currentVersion: desktopVersion,
          info: updateInfo,
          checking: checkingUpdates,
          installing: installingUpdate,
          error: updateError,
          checkForUpdates,
          installUpdate,
        }
      : null
  ), [checkForUpdates, checkingUpdates, desktop, desktopVersion, installUpdate, installingUpdate, updateError, updateInfo]);

  const giphySettings = useMemo(() => ({
    key: giphyKey,
    setKey: setGiphyKey,
    openApiSettings() {
      setSettingsStart("api");
      actions.onNavigate("settings");
    },
  }), [actions, giphyKey]);

  function finishResize(width = paneWidthRef.current) {
    const clamped = clampPaneWidth(width);
    paneWidthRef.current = clamped;
    setPaneWidth(clamped);
    actions.onConversationPaneWidthChange?.(clamped);
    resizeStart.current = undefined;
  }

  function handleResizeStart(event: ReactPointerEvent<HTMLDivElement>) {
    resizeStart.current = { pointerX: event.clientX, width: paneWidthRef.current };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function handleResizeMove(event: ReactPointerEvent<HTMLDivElement>) {
    const start = resizeStart.current;
    if (!start) return;
    const nextWidth = clampPaneWidth(start.width + event.clientX - start.pointerX);
    paneWidthRef.current = nextWidth;
    setPaneWidth(nextWidth);
  }

  const rootStyle = { "--conversation-pane-width": `${paneWidth}px` } as CSSProperties;

  return (
    <DesktopUpdateContext.Provider value={desktopUpdates}>
    <GiphySettingsContext.Provider value={giphySettings}>
    <div className={styles.appShell} data-has-invitations={invitations.length > 0} style={rootStyle}>
      <TopBar
        brandName={brandName}
        connection={view.connection}
        profile={view.profile}
        theme={view.theme}
        onThemeChange={actions.onThemeChange}
        conversations={view.conversations}
        activeConversation={view.activeConversation}
        blockedUserIds={view.settings.security.blockedUserIds}
        onOpenConversation={openConversation}
        onSearch={actions.onGlobalSearch}
        onOpenSearchResult={actions.onOpenGlobalSearchResult}
        onOpenSettings={() => navigate("settings")}
        onLogout={actions.onLogout}
        onRetryConnection={actions.onRetryConnection}
        onSetAccountStatus={actions.onSetAccountStatus}
        onOpenHelp={actions.onOpenHelp}
      />

      {callsEnabled && view.call && actions.onControlCall ? <CallPanel key={view.call.roomId} call={view.call} control={actions.onControlCall} /> : null}
      {invitations.length ? (
        <aside className={styles.invitationBanner} aria-label="Pending chat invitations">
          <MailPlus aria-hidden="true" />
          <div role="status">
            <strong>{invitations.length === 1 ? "You’ve been invited to a chat" : `You have ${invitations.length} chat invitations`}</strong>
            {invitations.length === 1 ? <span>{invitations[0].description}</span> : null}
          </div>
          <button type="button" className={styles.secondaryButton} onClick={() => setInvitationsOpen(true)}>
            {invitations.length === 1 ? "Review invitation" : "Review invitations"}
          </button>
        </aside>
      ) : null}

      <div
        className={`${styles.appBody} ${view.section === "chat" ? styles.chatBody : styles.sectionBody}`}
        data-mobile-pane={view.activeConversationId ? mobilePane : "list"}
      >
        <NavigationRail selected={view.section} activityCount={activityCount} onNavigate={navigate} />

        {view.section === "chat" ? (
          <>
            <div className={styles.conversationListCell}>
              {workspace && actions.onJoinRoom ? <div className={styles.workspaceRoomLauncher}><button type="button" className={styles.secondaryButton}
                onClick={() => setRoomNavigatorOpen(true)}><FolderOpen aria-hidden="true" /> Spaces and room directory</button></div> : null}
              <ConversationList
                conversations={view.conversations}
                selectedId={view.activeConversationId}
                loading={view.isConversationListLoading}
                error={view.conversationListError}
                onOpen={openConversation}
                onNewConversation={actions.onCreateConversation ? () => setNewConversationOpen(true) : undefined}
                onRetry={actions.onRetryConnection}
              />
            </div>
            <div
              className={styles.paneResizer}
              role="separator"
              aria-label="Resize conversation list"
              aria-orientation="vertical"
              aria-valuemin={MIN_PANE_WIDTH}
              aria-valuemax={MAX_PANE_WIDTH}
              aria-valuenow={paneWidth}
              tabIndex={0}
              onPointerDown={handleResizeStart}
              onPointerMove={handleResizeMove}
              onPointerUp={() => finishResize()}
              onPointerCancel={() => finishResize()}
              onKeyDown={(event) => {
                if (event.key === "ArrowLeft") { event.preventDefault(); finishResize(paneWidth - 16); }
                if (event.key === "ArrowRight") { event.preventDefault(); finishResize(paneWidth + 16); }
                if (event.key === "Home") { event.preventDefault(); finishResize(MIN_PANE_WIDTH); }
                if (event.key === "End") { event.preventDefault(); finishResize(MAX_PANE_WIDTH); }
              }}
            />
            <div className={styles.mainConversation}>
              {view.activeConversation ? (
                <ConversationView
                  roomCallUrl={elementCallRoomUrl(process.env.NEXT_PUBLIC_DELIMA_ELEMENT_CALL_URL, view.activeConversation.id, view.profile.accountAddress)}
                  key={view.activeConversation.id}
                  composerInputRef={composerInputRef}
                  conversation={view.activeConversation}
                  connection={view.connection}
                  onDecrypt={needsDecryption && activeEncryptedId ? () => setDismissedOpen(undefined) : undefined}
                  currentUserId={view.profile.accountAddress}
                  blockedUserIds={security.blockedUserIds}
                  actions={actions}
                  timelinePositionStore={timelinePositionStore}
                  onBack={() => setMobilePane("list")}
                  onOpenDetails={() => {
                    setDetailsConversationId(view.activeConversation?.id);
                    if (view.activeConversation) actions.onOpenConversationDetails?.(view.activeConversation.id);
                  }}
                />
              ) : (
                <NoConversationSelected />
              )}
            </div>
          </>
        ) : view.section === "activity" ? (
          <ActivityView
            items={view.activity}
            onOpenConversation={openConversation}
            onAcceptInvitation={view.connection.isSecondaryTab || showInvitations ? undefined : actions.onAcceptInvitation}
            onDeclineInvitation={view.connection.isSecondaryTab || showInvitations ? undefined : actions.onDeclineInvitation}
          />
        ) : (
          <Suspense fallback={<main className={styles.sectionView}><p role="status">Loading settings…</p></main>}>
          <SettingsView
            key={settingsStart}
            initialPage={settingsStart}
            settings={view.settings}
            theme={view.theme}
            currentUserId={view.profile.accountAddress}
            onThemeChange={actions.onThemeChange}
            onPrivacyChange={actions.onPrivacyChange}
            onRequestNotificationPermission={actions.onRequestNotificationPermission}
            onNotificationsEnabledChange={actions.onNotificationsEnabledChange}
            onNotificationModeChange={actions.onNotificationModeChange}
            onQuietHoursChange={actions.onQuietHoursChange}
            onVerifyDevice={actions.onVerifyDevice}
            workspace={workspace}
            onOpenDeviceVerification={workspace ? () => setAccountToolsOpen(true) : undefined}
            onSetupSecureRecovery={actions.onSetupSecureRecovery}
            onRecoverSecureHistory={actions.onRecoverSecureHistory}
            onCheckRecoveryCredential={workspace ? actions.onCheckRecoveryCredential : undefined}
            onInterruptEncryptionTrust={actions.onInterruptEncryptionTrust}
            onSetUserBlocked={actions.onSetUserBlocked}
          />
          </Suspense>
        )}
      </div>
      {showInvitations ? (
        <ToolDialog title="Chat invitations" close={() => setInvitationsOpen(false)}>
          {view.connection.isSecondaryTab ? <p>Switch to the active Delima tab to respond.</p> : null}
          <InvitationList
            items={invitations}
            onAcceptInvitation={view.connection.isSecondaryTab ? undefined : actions.onAcceptInvitation}
            onDeclineInvitation={view.connection.isSecondaryTab ? undefined : actions.onDeclineInvitation}
            onResponded={(action) => {
              if (action === "accept" || invitations.length === 1) setInvitationsOpen(false);
              if (action === "accept") setMobilePane("conversation");
            }}
          />
        </ToolDialog>
      ) : null}
      {needsDecryption && trust && actions.onRecoverSecureHistory &&
        view.section === "chat" && !showInvitations && !newConversationOpen && !detailsConversationId &&
        dismissedOpen !== openCount && (openCount === 0 || activeEncryptedId) ? (
        <RecoveryDialog
          trust={trust}
          onRecover={actions.onRecoverSecureHistory}
          onClose={() => setDismissedOpen(openCount)}
        />
      ) : null}
      {newConversationOpen && actions.onCreateConversation ? (
        <NewConversationDialog
          onClose={() => setNewConversationOpen(false)}
          onJoinRoom={view.connection.isSecondaryTab ? undefined : actions.onJoinRoom}
          onSearchUsers={actions.onSearchUsers}
          onCreate={actions.onCreateConversation}
          onCreated={(conversationId) => {
            setNewConversationOpen(false);
            openConversation(conversationId);
          }}
        />
      ) : null}
      {workspace && actions.onJoinRoom && roomNavigatorOpen ? <Suspense fallback={null}><RoomNavigator workspace={workspace} join={actions.onJoinRoom}
        openRoom={openConversation} close={() => setRoomNavigatorOpen(false)} /></Suspense> : null}
      {workspace && accountToolsOpen ? <Suspense fallback={null}>
        <AccountTools workspace={workspace} close={() => setAccountToolsOpen(false)} />
      </Suspense> : null}
      {detailsConversationId && view.activeConversation?.id === detailsConversationId ? (
        <ConversationDetailsDialog
          conversation={view.activeConversation}
          notificationMode={view.settings.notifications.roomModes?.[detailsConversationId] ?? "default"}
          onClose={() => setDetailsConversationId(undefined)}
          onSearchUsers={actions.onSearchUsers}
          onInviteUser={
            actions.onInviteUser &&
            !view.activeConversation.isReadOnly &&
            !view.activeConversation.isBlockedDirect &&
            !view.activeConversation.isBlockVerificationPending
              ? (userId) => actions.onInviteUser!(detailsConversationId, userId)
              : undefined
          }
          onSetUserBlocked={actions.onSetUserBlocked}
          onLeaveRoom={actions.onLeaveRoom && !view.connection.isSecondaryTab && !view.activeConversation.isReadOnly
            ? () => actions.onLeaveRoom!(detailsConversationId) : undefined}
          onReadRoomModeration={actions.onReadRoomModeration && !view.connection.isSecondaryTab && !view.activeConversation.isReadOnly
            ? readDetailsModeration : undefined}
          onReadRoomMemberModeration={actions.onReadRoomMemberModeration && !view.connection.isSecondaryTab && !view.activeConversation.isReadOnly
            ? readDetailsMember : undefined}
          onWatchRoomPower={watchDetailsPower}
          onModerateRoom={actions.onModerateRoom && !view.connection.isSecondaryTab && !view.activeConversation.isReadOnly
            ? (action) => actions.onModerateRoom!(detailsConversationId, action) : undefined}
          onNotificationModeChange={actions.onRoomNotificationModeChange ? (mode) => actions.onRoomNotificationModeChange!(detailsConversationId, mode) : undefined}
        />
      ) : null}
    </div>
    </GiphySettingsContext.Provider>
    </DesktopUpdateContext.Provider>
  );
}

function ConversationView({
  composerInputRef,
  roomCallUrl,
  conversation,
  connection,
  currentUserId,
  onDecrypt,
  blockedUserIds,
  actions,
  timelinePositionStore,
  onBack,
  onOpenDetails,
}: {
  composerInputRef: React.RefObject<HTMLTextAreaElement | null>;
  conversation: ConversationViewModel;
  connection: ConnectionViewModel;
  roomCallUrl?: string;
  currentUserId: string;
  onDecrypt?(): void;
  blockedUserIds?: readonly string[];
  actions: DelimaActions;
  timelinePositionStore: Map<string, TimelineScrollSnapshot>;
  onBack(): void;
  onOpenDetails(): void;
}) {
  const [replyTo, setReplyTo] = useState<ConversationViewModel["messages"][number]>();
  const callsEnabled = useExperimental("calls");
  const [callError, setCallError] = useState("");
  const [groupCallOpen, setGroupCallOpen] = useState(false);
  const [roomToolsOpen, setRoomToolsOpen] = useState(false);
  const [messageTools, setMessageTools] = useState<MessageViewModel & { eventId: string }>();
  const [openAsThread, setOpenAsThread] = useState(false);
  const interactionsDisabled =
    conversation.isReadOnly === true ||
    conversation.isBlockedDirect === true ||
    conversation.isBlockVerificationPending === true;
  const workspace = !interactionsDisabled && !connection.isSecondaryTab && connection.state === "connected" ? actions.getMatrixWorkspace?.() : undefined;
  const visibleReplyTo =
    replyTo &&
    conversation.messages.some(
      (message) =>
        message.id === replyTo.id &&
        !conversation.blockedParticipantIds?.includes(message.senderId),
    )
      ? replyTo
      : undefined;

  const loadOlder = useCallback(
    () => actions.onLoadOlderMessages?.(conversation.id),
    [actions, conversation.id],
  );
  const retryTimeline = useCallback(
    () => actions.onRetryTimeline?.(conversation.id),
    [actions, conversation.id],
  );
  const retryMessage = useCallback(
    (messageId: string) => actions.onRetryMessage(conversation.id, messageId),
    [actions, conversation.id],
  );
  const retryDecryption = useCallback(
    (messageId: string) => actions.onRetryDecryption?.(conversation.id, messageId),
    [actions, conversation.id],
  );
  const reportVisibleMessages = useCallback(
    (messageIds: readonly string[]) => actions.onMessagesVisible?.(conversation.id, messageIds),
    [actions, conversation.id],
  );
  const readMember = useCallback((userId: string) =>
    actions.onReadRoomMemberModeration!(conversation.id, userId), [actions, conversation.id]);
  const watchPower = useCallback((invalidate: () => void) =>
    actions.onWatchRoomPower?.(conversation.id, invalidate), [actions, conversation.id]);
  const moderation = useMemberModerationMenu(
    !interactionsDisabled && !connection.isSecondaryTab && actions.onReadRoomMemberModeration ? readMember : undefined,
    actions.onModerateRoom ? (action) => actions.onModerateRoom!(conversation.id, action) : undefined,
    watchPower,
  );

  return (
    <main className={styles.conversationView} aria-labelledby="active-conversation-title">
      <header className={styles.conversationHeader}>
        <button type="button" className={styles.mobileBack} onClick={onBack} aria-label="Back to conversations" title="Back to conversations">
          <ArrowLeft aria-hidden="true" />
        </button>
        <Avatar
          name={conversation.name}
          src={conversation.avatarUrl}
          presence={conversation.presence === "unknown" ? undefined : conversation.presence}
        />
        <div className={styles.conversationHeading}>
          <h1 id="active-conversation-title">
            {conversation.name}
            {conversation.isEncrypted && !onDecrypt ? <LockKeyhole aria-label="Secure conversation" /> : null}
          </h1>
          <p>{conversation.statusText || conversation.participantSummary || "Conversation"}</p>
        </div>
        {callsEnabled && !interactionsDisabled && !connection.isSecondaryTab && connection.state === "connected" && conversation.participantCount === 2 && actions.onStartCall ? <>
          <button type="button" className={styles.headerAction} aria-label="Start voice call" title="Start voice call" onClick={() => {
            setCallError("");
            void actions.onStartCall?.(conversation.id, false).catch(() => setCallError("Couldn’t start a direct call in this room."));
          }}><Phone aria-hidden="true" /></button>
          <button type="button" className={styles.headerAction} aria-label="Start video call" title="Start video call" onClick={() => {
            setCallError("");
            void actions.onStartCall?.(conversation.id, true).catch(() => setCallError("Couldn’t start a direct call in this room."));
          }}><Video aria-hidden="true" /></button>
        </> : null}
        {callsEnabled && workspace && conversation.participantCount !== 2 ? (
          <button type="button" className={styles.headerAction} onClick={() => setGroupCallOpen(true)} aria-label="Open Matrix group call" title="Open Matrix group call"><Video aria-hidden="true" /></button>
        ) : null}
        {onDecrypt ? (
          <button type="button" className={styles.decryptAction} onClick={onDecrypt}>
            <LockKeyhole aria-hidden="true" />Decrypt
          </button>
        ) : null}
        {actions.onReadRoomModeration && !conversation.isReadOnly && !connection.isSecondaryTab ? <PeopleMenu conversation={conversation} currentUserId={currentUserId} actions={actions} canManage={!interactionsDisabled && connection.state === "connected"} canLeave={connection.state === "connected"} /> : null}
        {workspace ? <button type="button" className={styles.headerAction} onClick={() => setRoomToolsOpen(true)} aria-label="Room tools" title="Room tools"><FolderOpen aria-hidden="true" /></button> : null}
        {actions.onOpenConversationDetails || actions.onInviteUser || actions.onRoomNotificationModeChange || actions.onSetUserBlocked ? (
          <button
            className={styles.headerAction}
            type="button"
            onClick={onOpenDetails}
            aria-label="Conversation details"
            title="Conversation details"
          >
            <Info aria-hidden="true" />
          </button>
        ) : null}
      </header>

      <div className={styles.conversationNotices}>
        {callError ? <p role="alert">{callError}</p> : null}
        <ConnectionNotice connection={connection} onRetry={actions.onRetryConnection} />
        <BlockedConversationNotice conversation={conversation} />
      </div>

      <Timeline
        conversation={conversation}
        positionStore={timelinePositionStore}
        onLoadOlder={
          actions.onLoadOlderMessages && !conversation.isBlockedDirect
            ? loadOlder
            : undefined
        }
        onRetryTimeline={actions.onRetryTimeline ? retryTimeline : undefined}
        onRetryMessage={interactionsDisabled ? undefined : retryMessage}
        onRetryDecryption={actions.onRetryDecryption ? retryDecryption : undefined}
        onReply={interactionsDisabled ? undefined : (message) => { setReplyTo(message); composerInputRef.current?.focus(); }}
        onEditMessage={!interactionsDisabled && actions.onEditMessage ? (messageId, body) => actions.onEditMessage!(conversation.id, messageId, body) : undefined}
        onDeleteMessage={!interactionsDisabled && actions.onDeleteMessage ? (messageId) => actions.onDeleteMessage!(conversation.id, messageId) : undefined}
        onToggleReaction={!interactionsDisabled && actions.onToggleReaction ? (messageId, key) => actions.onToggleReaction!(conversation.id, messageId, key) : undefined}
        onLoadAttachment={actions.onLoadAttachment ? (messageId, signal) => actions.onLoadAttachment!(conversation.id, messageId, signal) : undefined}
        onMessagesVisible={!conversation.isBlockedDirect && actions.onMessagesVisible ? reportVisibleMessages : undefined}
        onOpenMemberModeration={moderation.open}
        onMessageTools={workspace ? (message) => { setOpenAsThread(false); setMessageTools(message); } : undefined}
      />
      {moderation.menu}
      {workspace && roomToolsOpen ? <Suspense fallback={null}><RoomTools workspace={workspace} room={{ id: conversation.id, name: conversation.name, joined: true }}
        close={() => setRoomToolsOpen(false)} jump={(id) => { setRoomToolsOpen(false); actions.onOpenConversation(conversation.id, id); }}
        openThread={(message) => {
          setRoomToolsOpen(false);
          setOpenAsThread(true);
          setMessageTools({ id: message.id, eventId: message.id, senderId: message.sender, senderName: message.sender, body: message.body, timestamp: message.timestamp });
        }} /></Suspense> : null}
      {workspace && messageTools ? <Suspense fallback={null}><MessageTools workspace={workspace} roomId={conversation.id} message={messageTools}
        initialThread={openAsThread}
        forwardAttachment={messageTools.attachment && actions.onLoadAttachment && actions.onSendAttachment ? async (destination) => {
          const controller = new AbortController();
          const payload = await actions.onLoadAttachment!(conversation.id, messageTools.id, controller.signal);
          const file = new File([payload], messageTools.attachment!.name, { type: messageTools.attachment!.mimeType });
          await actions.onSendAttachment!(destination, file, "", { signal: controller.signal, onProgress: () => undefined });
        } : undefined}
        close={() => setMessageTools(undefined)} /></Suspense> : null}
      {callsEnabled && groupCallOpen && workspace ? <Suspense fallback={<ToolDialog title="Matrix group call" close={() => setGroupCallOpen(false)}>
        <p role="status">Loading the call…</p>
      </ToolDialog>}><MatrixGroupCall workspace={workspace} roomId={conversation.id} fallbackUrl={roomCallUrl}
        close={() => setGroupCallOpen(false)} /></Suspense> : null}
      {conversation.isReadOnly ? (
        <div className={styles.archivedComposer} role="note"><Archive aria-hidden="true" /><span><strong>This chat is archived</strong><small>You can browse retained history, but you can’t send messages after leaving.</small></span></div>
      ) : conversation.isBlockedDirect ? (
        <div className={`${styles.archivedComposer} ${styles.blockedComposer}`} role="note"><UserX aria-hidden="true" /><span><strong>You blocked this person</strong><small>Sending and message actions are unavailable. Manage blocked people in Settings.</small></span></div>
      ) : conversation.isBlockVerificationPending ? (
        <div className={`${styles.archivedComposer} ${styles.blockedComposer}`} role="note"><ShieldAlert aria-hidden="true" /><span><strong>Checking blocked people</strong><small>Sending is paused until Delima verifies who is in this conversation.</small></span></div>
      ) : (
        <Composer
          key={conversation.id}
          inputRef={composerInputRef}
          conversation={conversation}
          currentUserId={currentUserId}
          blockedUserIds={blockedUserIds}
          onLoadMentionCandidates={actions.onLoadMentionCandidates}
          connectionState={connection.state}
          isSecondaryTab={connection.isSecondaryTab}
          replyTo={visibleReplyTo}
          onCancelReply={() => setReplyTo(undefined)}
          onDraftChange={(value) => actions.onDraftChange(conversation.id, value)}
          onTypingChange={actions.onTypingChange ? (isTyping) => actions.onTypingChange!(conversation.id, isTyping) : undefined}
          onSend={(body, replyToMessageId) => actions.onSendMessage(conversation.id, body, replyToMessageId)}
          onSendAttachment={actions.onSendAttachment ? (file, caption, options) => actions.onSendAttachment!(conversation.id, file, caption, options) : undefined}
          onSendFormatted={workspace && actions.onSendFormattedMessage ? (body, html) => actions.onSendFormattedMessage!(conversation.id, body, html) : undefined}
        />
      )}
    </main>
  );
}

function BlockedConversationNotice({
  conversation,
}: {
  conversation: ConversationViewModel;
}) {
  const blockedCount = conversation.blockedParticipantIds?.length ?? 0;
  if (blockedCount === 0 && !conversation.blockedMembershipUnknown) return null;
  if (blockedCount === 0) {
    return (
      <div className={styles.privacyNotice} role="status">
        <ShieldAlert aria-hidden="true" />
        <span><strong>{conversation.isBlockVerificationPending ? "Checking this person against your blocked list." : "This room’s full member list is still loading."}</strong><small>{conversation.isBlockVerificationPending ? "Sending stays paused until Delima verifies the participant." : "Delima keeps typing and read receipts private because it cannot yet verify whether a blocked person is here. A blocked room member could still see messages you send."}</small></span>
      </div>
    );
  }
  if (conversation.isBlockedDirect) {
    return (
      <div className={`${styles.privacyNotice} ${styles.privacyNoticeBlocked}`} role="status">
        <UserX aria-hidden="true" />
        <span><strong>You blocked this person.</strong><small>Their messages and activity are hidden in Delima.</small></span>
      </div>
    );
  }
  return (
    <div className={styles.privacyNotice} role="status">
      <ShieldAlert aria-hidden="true" />
      <span><strong>{blockedCount === 1 ? "A blocked person is" : `${blockedCount} blocked people are`} in this conversation.</strong><small>Typing and read receipts stay private, but they may still see messages you send here.</small></span>
    </div>
  );
}

function ConnectionNotice({ connection, onRetry }: { connection: ConnectionViewModel; onRetry?(): void }) {
  if (connection.state === "connected" || connection.state === "connecting") return null;
  const isProblem = connection.state === "offline" || connection.state === "sync-error" || connection.state === "session-expired";
  return (
    <div className={`${styles.connectionNotice} ${isProblem ? styles.connectionNoticeProblem : ""}`} role="status">
      {connection.state === "offline" ? <WifiOff aria-hidden="true" /> : connection.state === "reconnecting" ? <RefreshCw className={styles.spin} aria-hidden="true" /> : <AlertTriangle aria-hidden="true" />}
      <span>
        <strong>{connectionTitle(connection)}</strong>
        {connection.message ? <small>{connection.message}</small> : null}
      </span>
      {(connection.isSecondaryTab || connection.state === "offline" || connection.state === "sync-error") && onRetry ? (
        <button type="button" onClick={onRetry}>Try again</button>
      ) : null}
    </div>
  );
}

function connectionTitle(connection: ConnectionViewModel): string {
  if (connection.isSecondaryTab) return "Another Delima tab is active";
  if (connection.state === "offline") return "You’re offline";
  if (connection.state === "reconnecting") return "Reconnecting";
  if (connection.state === "session-expired") return "Your session has expired";
  return "Some updates may be delayed";
}

function NoConversationSelected() {
  return (
    <main className={styles.noConversation}>
      <span className={styles.emptyGlyph} aria-hidden="true"><MessageCircle /></span>
      <h1>Select a conversation</h1>
      <p>Choose a conversation from the list to read and send messages.</p>
    </main>
  );
}

function initialPaneWidth(preferred?: number): number {
  return preferred === undefined ? DEFAULT_PANE_WIDTH : clampPaneWidth(preferred);
}

function clampPaneWidth(width: number): number {
  return Math.min(MAX_PANE_WIDTH, Math.max(MIN_PANE_WIDTH, Math.round(width)));
}

interface DelimaErrorBoundaryState {
  failed: boolean;
}

export class DelimaErrorBoundary extends Component<{ children: ReactNode }, DelimaErrorBoundaryState> {
  state: DelimaErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): DelimaErrorBoundaryState {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Intentionally do not log here: view models may reference private content.
    void error;
    void info;
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className={styles.fatalError} role="alert">
        <AlertTriangle aria-hidden="true" />
        <h1>Delima needs to restart this view</h1>
        <p>Your saved conversations and drafts have not been removed.</p>
        <button type="button" onClick={() => window.location.reload()}>Reload Delima</button>
      </main>
    );
  }
}
