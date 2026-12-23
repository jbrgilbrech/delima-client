"use client";

import { type RefObject, useContext, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Bell,
  Check,
  Clipboard,
  Download,
  ExternalLink,
  Server,
  UserRound,
  KeyRound,
  LoaderCircle,
  LockKeyhole,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Sun,
  UserX,
  X,
} from "lucide-react";
import type { EncryptionTrustState } from "@/src/domain/encryption-trust";
import type { NotificationMode, QuietHours } from "@/src/domain/notification-rules";
import type {
  DelimaSettingsViewModel,
  ThemePreference,
  VerificationSasViewModel,
} from "./types";
import type { MatrixWorkspace } from "@/src/matrix/workspace";
import { MatrixAccountPanel } from "./WorkspaceTools";
import { MatrixAccountAccess, MatrixHomeserver, MatrixPushDestinations } from "./MatrixAccountSettings";
import { themeOptions } from "./themes";
import { RecoveryDialog } from "./RecoveryDialog";
import { useModalFocus } from "./useModalFocus";
import { DesktopUpdateContext, DesktopUpdateSettings } from "./DesktopUpdates";
import { GiphySettings } from "./GiphySettings";
import { useExperimental, setExperimental } from "./experimental";
import styles from "./DelimaApp.module.css";

interface SettingsViewProps {
  initialPage?: SettingsPage;
  settings: DelimaSettingsViewModel;
  theme: ThemePreference;
  currentUserId?: string;
  onThemeChange(theme: ThemePreference): void;
  onPrivacyChange?(privacy: NonNullable<DelimaSettingsViewModel["privacy"]>): void;
  onRequestNotificationPermission?(): void | Promise<void>;
  onNotificationsEnabledChange?(enabled: boolean): void;
  onNotificationModeChange?(mode: NotificationMode): void;
  onQuietHoursChange?(quietHours: QuietHours): void;
  onVerifyDevice?(presentSas: (sas: VerificationSasViewModel) => Promise<"match" | "mismatch" | "cancel">): Promise<void>;
  workspace?: MatrixWorkspace;
  onOpenDeviceVerification?(): void;
  onSetupSecureRecovery?(
    presentRecoveryKey: (recoveryKey: string) => Promise<"confirmed-saved" | "cancelled">,
    requestAccountPassword?: () => Promise<string | null>,
    decryptionPassword?: string,
  ): Promise<void>;
  onRecoverSecureHistory?(kind: "recovery-key" | "passphrase", secret: string): Promise<void>;
  onCheckRecoveryCredential?(kind: "recovery-key" | "passphrase", secret: string): Promise<void>;
  onInterruptEncryptionTrust?(): void;
  onSetUserBlocked?(userId: string, blocked: boolean): Promise<void>;
}

const settingsPages = [
  { id: "account", title: "Account", icon: UserRound },
  { id: "appearance", title: "Appearance", icon: Sun },
  { id: "notifications", title: "Notifications", icon: Bell },
  { id: "sessions", title: "Devices", icon: Smartphone },
  { id: "security", title: "Security", icon: ShieldCheck },
  { id: "privacy", title: "Privacy", icon: ShieldAlert },
  { id: "homeserver", title: "Matrix server", icon: Server },
  { id: "experimental", title: "Experimental", icon: AlertCircle },
  { id: "api", title: "API keys", icon: KeyRound },
  { id: "updates", title: "Updates", icon: RefreshCw },
] as const;

export type SettingsPage = typeof settingsPages[number]["id"];

const MATRIX_USER_ID = /^@[^\s:]+:[^\s]+$/u;

const notificationModes: readonly { value: NotificationMode; label: string; description: string }[] = [
  { value: "all", label: "All messages", description: "Alert for every new message" },
  { value: "mentions", label: "Mentions only", description: "Alert only when someone mentions you" },
  { value: "off", label: "Off", description: "Do not show message alerts" },
];

export function SettingsView({
  initialPage = "account",
  settings,
  theme,
  currentUserId,
  onThemeChange,
  onPrivacyChange,
  onRequestNotificationPermission,
  onNotificationsEnabledChange,
  onNotificationModeChange,
  onQuietHoursChange,
  onVerifyDevice,
  workspace,
  onOpenDeviceVerification,
  onSetupSecureRecovery,
  onRecoverSecureHistory,
  onCheckRecoveryCredential,
  onInterruptEncryptionTrust,
  onSetUserBlocked,
}: SettingsViewProps) {
  const [page, setPage] = useState(initialPage);
  const callsEnabled = useExperimental("calls");
  const gifsEnabled = useExperimental("gifs");
  const pageContent = useRef<HTMLDivElement>(null);
  const desktopUpdates = useContext(DesktopUpdateContext);
  const visiblePages = desktopUpdates
    ? settingsPages
    : settingsPages.filter((entry) => entry.id !== "updates");
  const notifications = settings.notifications;
  const security = settings.security;
  const [requestingNotifications, setRequestingNotifications] = useState(false);
  const [notificationRequestError, setNotificationRequestError] = useState<string>();
  const [securityError, setSecurityError] = useState<string>();
  const [securityAction, setSecurityAction] = useState<"verify" | "setup">();
  const [reviewingDeviceId, setReviewingDeviceId] = useState<string | null>();
  const [sas, setSas] = useState<VerificationSasViewModel>();
  const sasResolver = useRef<((decision: "match" | "mismatch" | "cancel") => void) | undefined>(undefined);
  const [setupOpen, setSetupOpen] = useState(false);
  const [usingPassword, setUsingPassword] = useState(false);
  const [recoveryKey, setRecoveryKey] = useState<string>();
  const [recoverySaved, setRecoverySaved] = useState(false);
  const recoveryResolver = useRef<((decision: "confirmed-saved" | "cancelled") => void) | undefined>(undefined);
  const [accountPasswordDialogOpen, setAccountPasswordDialogOpen] = useState(false);
  const [accountPassword, setAccountPassword] = useState("");
  const accountPasswordResolver = useRef<((password: string | null) => void) | undefined>(undefined);
  const [recoverDialogOpen, setRecoverDialogOpen] = useState(false);
  const [checkingCredential, setCheckingCredential] = useState(false);
  const [checkedCredential, setCheckedCredential] = useState(false);
  const [copied, setCopied] = useState(false);
  const [blockedAccountAddress, setBlockedAccountAddress] = useState("");
  const [blockedUserAction, setBlockedUserAction] = useState<{
    userId: string;
    blocked: boolean;
  }>();
  const [blockedUserError, setBlockedUserError] = useState<string>();
  const modalReturnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => () => {
    sasResolver.current?.("cancel");
    recoveryResolver.current?.("cancelled");
    accountPasswordResolver.current?.(null);
    setRecoveryKey(undefined);
    setAccountPassword("");
  }, []);

  async function requestNotifications() {
    if (!onRequestNotificationPermission || requestingNotifications) return;
    setRequestingNotifications(true);
    setNotificationRequestError(undefined);
    try {
      await onRequestNotificationPermission();
    } catch {
      setNotificationRequestError("Couldn’t update notification permission. Try again from your browser settings.");
    } finally {
      setRequestingNotifications(false);
    }
  }

  async function blockAccount() {
    const userId = blockedAccountAddress.trim();
    if (!onSetUserBlocked || blockedUserAction) return;
    setBlockedUserError(undefined);
    if (!MATRIX_USER_ID.test(userId)) {
      setBlockedUserError(
        "Enter a complete Matrix account address, such as @name:example.org.",
      );
      return;
    }
    if (userId === currentUserId) {
      setBlockedUserError("You can’t block your own Matrix account.");
      return;
    }
    setBlockedUserAction({ userId, blocked: true });
    try {
      await onSetUserBlocked(userId, true);
      setBlockedAccountAddress("");
    } catch {
      setBlockedUserError(
        "Delima is keeping this account hidden here, but Matrix couldn’t save the block. Try again to sync it to your other sessions.",
      );
    } finally {
      setBlockedUserAction(undefined);
    }
  }

  async function unblockAccount(userId: string) {
    if (!onSetUserBlocked || blockedUserAction) return;
    setBlockedUserError(undefined);
    setBlockedUserAction({ userId, blocked: false });
    try {
      await onSetUserBlocked(userId, false);
    } catch {
      setBlockedUserError(
        `${userId} couldn’t be unblocked. Your existing block remains in place.`,
      );
    } finally {
      setBlockedUserAction(undefined);
    }
  }

  async function verifyDevice() {
    if (!onVerifyDevice || securityAction) return;
    const incomingDevice = security.pendingDeviceVerification;
    if (incomingDevice) setReviewingDeviceId(incomingDevice.deviceId ?? null);
    setSecurityAction("verify");
    setSecurityError(undefined);
    try {
      await onVerifyDevice((nextSas) => new Promise((resolve) => {
        sasResolver.current = resolve;
        setSas(nextSas);
      }));
    } catch {
      setSecurityError("Device verification didn’t finish. You can safely try again.");
    } finally {
      setSecurityAction(undefined);
      setReviewingDeviceId(undefined);
      setSas(undefined);
      sasResolver.current = undefined;
    }
  }

  function resolveSas(decision: "match" | "mismatch" | "cancel") {
    sasResolver.current?.(decision);
    sasResolver.current = undefined;
    setSas(undefined);
  }

  async function setupRecovery(decryptionPassword?: string) {
    if (!onSetupSecureRecovery || securityAction) return;
    setSetupOpen(false);
    setUsingPassword(Boolean(decryptionPassword));
    setSecurityAction("setup");
    setSecurityError(undefined);
    setRecoverySaved(false);
    try {
      await onSetupSecureRecovery(
        (key) => new Promise((resolve) => {
          recoveryResolver.current = resolve;
          setRecoveryKey(key);
        }),
        () => new Promise((resolve) => {
          accountPasswordResolver.current = resolve;
          setAccountPassword("");
          setAccountPasswordDialogOpen(true);
        }),
        decryptionPassword,
      );
    } catch {
      setSecurityError("Secure recovery couldn’t be set up. No recovery secret was saved by Delima.");
    } finally {
      setSecurityAction(undefined);
      setRecoveryKey(undefined);
      setRecoverySaved(false);
      recoveryResolver.current = undefined;
      accountPasswordResolver.current?.(null);
      accountPasswordResolver.current = undefined;
      setAccountPassword("");
      setAccountPasswordDialogOpen(false);
    }
  }

  function resolveAccountPassword(password: string | null) {
    const resolver = accountPasswordResolver.current;
    accountPasswordResolver.current = undefined;
    setAccountPassword("");
    setAccountPasswordDialogOpen(false);
    resolver?.(password);
  }

  function resolveRecovery(decision: "confirmed-saved" | "cancelled") {
    recoveryResolver.current?.(decision);
    recoveryResolver.current = undefined;
    setRecoveryKey(undefined);
    setRecoverySaved(false);
  }

  async function copyRecoveryKey() {
    if (!recoveryKey) return;
    try {
      await navigator.clipboard.writeText(recoveryKey);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setSecurityError("Clipboard access is unavailable. Select and copy the recovery key manually.");
    }
  }

  function downloadRecoveryKey() {
    if (!recoveryKey) return;
    const url = URL.createObjectURL(new Blob([`Delima secure recovery key\n\n${recoveryKey}\n\nStore this somewhere safe and private.\n`], { type: "text/plain" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "delima-recovery-key.txt";
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  const quietHours = notifications.quietHours ?? { enabled: false, startMinutes: 22 * 60, endMinutes: 8 * 60 };
  const trust = security.trustState;
  const recoveryMethods = trust?.assessment.recoveryMethods ?? [];
  const incomingVerification = security.pendingDeviceVerification;
  const reviewingIncomingVerification = reviewingDeviceId !== undefined;
  const incomingDeviceId = incomingVerification?.deviceId ?? reviewingDeviceId ?? undefined;
  const finishKeyBackup =
    trust?.assessment.secureRecovery === "ready" &&
    trust.assessment.keyBackup === "not-configured";
  const canUseRecoveryCredential = recoveryMethods.length > 0;
  const recoveryCredentialAction = checkingCredential ? onCheckRecoveryCredential : onRecoverSecureHistory;
  const blockedUserIds = [...new Set(security.blockedUserIds ?? [])].sort(
    (left, right) => left.localeCompare(right),
  );

  function openRecoveryDialog(opener: HTMLElement, checkOnly = false) {
    modalReturnFocusRef.current = opener;
    setSecurityError(undefined);
    setCheckingCredential(checkOnly);
    setCheckedCredential(false);
    setRecoverDialogOpen(true);
  }

  return (
    <main className={styles.sectionView} aria-labelledby="settings-title">
      <header className={styles.sectionHeader}>
        <h1 id="settings-title">Settings</h1>
      </header>
      <div className={styles.settingsLayout}>
        <nav className={styles.settingsNavigation} aria-label="Settings pages">
          {visiblePages.map(({ id, title, icon: Icon }) => (
            <button key={id} type="button" aria-current={page === id ? "page" : undefined} onClick={() => {
              setPage(id);
              if (pageContent.current) pageContent.current.scrollTop = 0;
            }}>
              <Icon aria-hidden="true" />
              {title}
            </button>
          ))}
        </nav>
        <div ref={pageContent} className={`${styles.sectionScroll} ${styles.settingsScroll}`}>
        {page === "account" ? (
          <section className={styles.settingsSection} aria-labelledby="account-title">
            <div className={styles.settingsHeading}>
              <h2 id="account-title">Account</h2>
              <p>{currentUserId ? `Signed in as ${currentUserId}` : "Manage your profile, signed-in devices, and alert words."}</p>
            </div>
            {settings.accountManagementUrl ? <a className={styles.secondaryButton} href={settings.accountManagementUrl} target="_blank" rel="noopener noreferrer"><ExternalLink aria-hidden="true" />Manage Matrix account</a> : null}
            {workspace ? <>
              <MatrixAccountPanel workspace={workspace} page="profile" />
              <MatrixAccountAccess workspace={workspace} delegated={settings.usesDelegatedAuthentication === true} />
            </> : <p>Account tools are available in an active Matrix session.</p>}
          </section>
        ) : null}
        {page === "appearance" ? (
        <section className={styles.settingsSection} aria-labelledby="appearance-title">
          <div className={styles.settingsHeading}>
            <h2 id="appearance-title">Appearance</h2>
            <p>Pick how Delima looks on this device.</p>
          </div>
          <fieldset className={styles.themeChoices}>
            <legend className={styles.srOnly}>Theme</legend>
            {themeOptions.map(({ value, label, description, Icon }) => (
              <label className={styles.themeChoice} key={value}>
                <input type="radio" name="delima-theme" value={value} checked={theme === value} onChange={() => onThemeChange(value)} />
                <span className={styles.themeIcon}><Icon aria-hidden="true" /></span>
                <span><strong>{label}</strong><small>{description}</small></span>
                {theme === value ? <Check className={styles.choiceCheck} aria-hidden="true" /> : null}
              </label>
            ))}
          </fieldset>
        </section>) : null}

        {page === "notifications" ? (
        <section className={styles.settingsSection} aria-labelledby="notifications-title">
          <div className={styles.settingsHeading}>
            <h2 id="notifications-title">Notifications</h2>
            <p>Choose when Delima alerts you on this device.</p>
          </div>
          <div>
            {!notifications.supported ? (
              <div className={styles.settingNotice}><strong>Notifications aren’t available here</strong><p>You’ll still see unread messages and mentions while Delima is open.</p></div>
            ) : notifications.permission === "default" ? (
              <div className={styles.settingAction}>
                <div><strong>Turn on alerts for new messages</strong><p>{notifications.description ?? "Delima will ask for permission before showing alerts."}</p></div>
                {onRequestNotificationPermission ? <button type="button" disabled={requestingNotifications} onClick={() => void requestNotifications()}>{requestingNotifications ? "Requesting…" : "Set up notifications"}</button> : null}
              </div>
            ) : notifications.permission === "denied" ? (
              <div className={styles.settingNotice} role="status"><strong>Notifications are turned off</strong><p>Allow notifications for Delima in your browser or system settings.</p></div>
            ) : onNotificationsEnabledChange ? (
              <label className={styles.toggleRow}>
                <span><strong>Message alerts</strong><small>Show alerts while Delima is open.</small></span>
                <input type="checkbox" role="switch" checked={notifications.enabled} onChange={(event) => onNotificationsEnabledChange(event.currentTarget.checked)} />
              </label>
            ) : null}

            {notifications.permission === "granted" && notifications.enabled && onNotificationModeChange ? (
              <fieldset className={styles.notificationChoices}>
                <legend>Notify me about</legend>
                {notificationModes.map((mode) => (
                  <label key={mode.value}>
                    <input type="radio" name="notification-mode" checked={(notifications.mode ?? "all") === mode.value} onChange={() => onNotificationModeChange(mode.value)} />
                    <span><strong>{mode.label}</strong><small>{mode.description}</small></span>
                    {(notifications.mode ?? "all") === mode.value ? <Check aria-hidden="true" /> : null}
                  </label>
                ))}
              </fieldset>
            ) : null}

            {notifications.permission === "granted" && notifications.enabled && onQuietHoursChange ? (
              <div className={styles.quietHours}>
                <label className={styles.toggleRow}>
                  <span><strong>Quiet hours</strong><small>Pause alerts at the same time each day.</small></span>
                  <input type="checkbox" role="switch" checked={quietHours.enabled} onChange={(event) => onQuietHoursChange({ ...quietHours, enabled: event.currentTarget.checked })} />
                </label>
                {quietHours.enabled ? (
                  <div className={styles.timeRange}>
                    <label>From <input type="time" value={minutesToTime(quietHours.startMinutes)} onChange={(event) => onQuietHoursChange({ ...quietHours, startMinutes: timeToMinutes(event.currentTarget.value) })} /></label>
                    <span>to</span>
                    <label><span className={styles.srOnly}>Until </span><input type="time" value={minutesToTime(quietHours.endMinutes)} onChange={(event) => onQuietHoursChange({ ...quietHours, endMinutes: timeToMinutes(event.currentTarget.value) })} /></label>
                  </div>
                ) : null}
              </div>
            ) : null}
            {notifications.error ? <p className={styles.settingError} role="alert">{notifications.error}</p> : null}
            {notificationRequestError ? <p className={styles.settingError} role="alert">{notificationRequestError}</p> : null}
            {notifications.backgroundDelivery === "unconfigured" ? (
              <p className={styles.limitation}>Keep Delima open to receive alerts. The server hasn’t been set up to send them in the background.</p>
            ) : notifications.backgroundDelivery === "unsupported" ? (
              <p className={styles.limitation}>Alerts work while Delima is open.</p>
            ) : (
              <p className={styles.limitation}>Delima can send alerts in the background if your device allows them.</p>
            )}
          </div>
          {workspace ? <>
            <MatrixAccountPanel workspace={workspace} page="notifications" />
            <MatrixPushDestinations workspace={workspace} />
          </> : null}
        </section>
        ) : null}

        {page === "sessions" ? (
          <section className={styles.settingsSection} aria-labelledby="sessions-title">
            <div className={styles.settingsHeading}><Smartphone aria-hidden="true" />
              <div><h2 id="sessions-title">Devices and sessions</h2><p>Review which devices are signed into your Matrix account.</p></div>
            </div>
            {workspace ? <MatrixAccountPanel workspace={workspace} page="sessions" /> : <p>Session management is available in an active Matrix session.</p>}
          </section>
        ) : null}

        {page === "security" ? (
        <section className={styles.settingsSection} aria-labelledby="security-title">
          <div className={styles.settingsHeading}>
            <ShieldCheck aria-hidden="true" />
            <div><h2 id="security-title">Encryption and device security</h2><p>Set up a decryption password, recover encrypted chats, or verify this device.</p></div>
          </div>
          <div className={styles.capabilityList}>
            <Capability available={security.encryptedMessagingAvailable} label="End-to-end encryption" detail={security.encryptedMessagingAvailable ? "Messages and attachments are encrypted in secure conversations." : "Encryption could not start for this session."} />
            <Capability available={trust?.assessment.deviceTrust === "verified"} label="Device approval" detail={deviceTrustLabel(trust)} />
            <Capability available={trust?.assessment.keyBackup === "ready"} label="Recovery and key backup" detail={recoveryTrustLabel(trust)} />
          </div>

          {trust ? <TrustStatus trust={trust} /> : null}

          <div className={styles.securityActions}>
            {security.secureHistoryRecoveryAvailable && onRecoverSecureHistory && canUseRecoveryCredential && (trust?.assessment.secureRecovery === "locked" || trust?.assessment.keyBackup === "locked" || finishKeyBackup) ? (
              <button type="button" className={styles.decryptAction} onClick={(event) => openRecoveryDialog(event.currentTarget)} disabled={Boolean(securityAction) || trust.status === "working"}><LockKeyhole aria-hidden="true" />{finishKeyBackup ? "Finish key backup" : "Decrypt chats"}</button>
            ) : null}
            {security.deviceVerificationAvailable && onVerifyDevice && (Boolean(incomingVerification) || reviewingIncomingVerification || trust?.assessment.deviceTrust !== "verified") ? (
              <button
                type="button"
                onClick={(event) => {
                  modalReturnFocusRef.current = event.currentTarget; void verifyDevice();
                }}
                disabled={Boolean(securityAction) || trust?.status === "working"}
                title={incomingDeviceId ? `Request from Matrix device ${incomingDeviceId}` : undefined}
              >
                <Smartphone aria-hidden="true" />
                {incomingVerification || reviewingIncomingVerification
                  ? `Review device request${incomingDeviceId ? ` · ${incomingDeviceId}` : ""}`
                  : "Approve from another device"}
              </button>
            ) : null}
            {security.deviceVerificationAvailable && onOpenDeviceVerification ? <button type="button" onClick={onOpenDeviceVerification}><Smartphone aria-hidden="true" />Verify with QR code</button> : null}
            {security.secureHistoryRecoveryAvailable && onSetupSecureRecovery && trust?.assessment.secureRecovery === "not-configured" && trust.assessment.keyBackup === "not-configured" ? (
              <button type="button" onClick={(event) => { modalReturnFocusRef.current = event.currentTarget; setSetupOpen(true); }} disabled={Boolean(securityAction) || trust.status === "working"}><KeyRound aria-hidden="true" />Set up a decryption password</button>
            ) : null}
            {onCheckRecoveryCredential && canUseRecoveryCredential && trust?.assessment.keyBackup === "ready" ? (
              <button type="button" onClick={(event) => openRecoveryDialog(event.currentTarget, true)} disabled={Boolean(securityAction) || trust.status === "working"}>
                <KeyRound aria-hidden="true" />Check password or recovery key
              </button>
            ) : null}
            {(trust?.status === "working" || securityAction) && onInterruptEncryptionTrust ? <button type="button" className={styles.secondaryButton} onClick={onInterruptEncryptionTrust}><X aria-hidden="true" />Cancel</button> : null}
          </div>
          {securityError ? <p className={styles.securityError} role="alert"><AlertCircle aria-hidden="true" />{securityError}</p> : null}
          {checkedCredential ? <p role="status">Your recovery credential matches this account.</p> : null}
          <div className={styles.securityNotice}><LockKeyhole aria-hidden="true" /><p>{security.browserStorageNotice ?? "Use a trusted device and sign out when you’re finished on a shared computer."}</p></div>
        </section>) : null}

        {page === "privacy" ? (
        <section className={styles.settingsSection} aria-labelledby="privacy-title">
          <div className={styles.settingsHeading}><ShieldAlert aria-hidden="true" />
            <div><h2 id="privacy-title">Privacy</h2><p>Choose what Delima shares and manage blocked accounts.</p></div>
          </div>
          {settings.privacy && onPrivacyChange ? <div className={styles.settingsBody}>
            <label className={styles.toggleRow}>
              <span><strong>Send typing indicators</strong><small>Let people in the room see when you’re composing a message.</small></span>
              <input type="checkbox" role="switch" checked={settings.privacy.sendTyping} onChange={(event) => {
                if (settings.privacy) onPrivacyChange({ ...settings.privacy, sendTyping: event.currentTarget.checked });
              }} />
            </label>
            <label className={styles.toggleRow}>
              <span><strong>Use private read receipts</strong><small>Sync your read position with Matrix without showing others what you’ve read.</small></span>
              <input type="checkbox" role="switch" checked={settings.privacy.privateReceipts} onChange={(event) => {
                if (settings.privacy) onPrivacyChange({ ...settings.privacy, privateReceipts: event.currentTarget.checked });
              }} />
            </label>
          </div> : null}
          <div className={styles.blockedPeople}>
            <div className={styles.blockedPeopleHeading}>
              <UserX aria-hidden="true" />
              <span>
                <h3>Blocked people</h3>
                <p>Hide someone’s messages and activity across Delima.</p>
              </span>
            </div>
            {onSetUserBlocked ? (
              <form
                className={styles.blockedPeopleForm}
                onSubmit={(event) => {
                  event.preventDefault();
                  void blockAccount();
                }}
              >
                <label htmlFor="delima-block-account">Matrix account address</label>
                <span>
                  <input
                    id="delima-block-account"
                    type="text"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    placeholder="@name:example.org"
                    value={blockedAccountAddress}
                    disabled={Boolean(blockedUserAction)}
                    onChange={(event) => {
                      setBlockedAccountAddress(event.currentTarget.value);
                      setBlockedUserError(undefined);
                    }}
                  />
                  <button
                    type="submit"
                    disabled={!blockedAccountAddress.trim() || Boolean(blockedUserAction)}
                  >
                    {blockedUserAction?.blocked ? <LoaderCircle className={styles.spin} aria-hidden="true" /> : <UserX aria-hidden="true" />}
                    {blockedUserAction?.blocked ? "Blocking…" : "Block"}
                  </button>
                </span>
              </form>
            ) : null}

            {blockedUserIds.length ? (
              <ul className={styles.blockedPeopleList} aria-label="Blocked Matrix accounts">
                {blockedUserIds.map((userId) => {
                  const unblocking =
                    blockedUserAction?.userId === userId &&
                    blockedUserAction.blocked === false;
                  return (
                    <li key={userId}>
                      <span className={styles.blockedAccountIcon} aria-hidden="true"><UserX /></span>
                      <span><strong>{userId}</strong><small>Messages and activity hidden</small></span>
                      {onSetUserBlocked ? (
                        <button
                          type="button"
                          disabled={Boolean(blockedUserAction)}
                          onClick={() => void unblockAccount(userId)}
                          aria-label={`Unblock ${userId}`}
                        >
                          {unblocking ? <LoaderCircle className={styles.spin} aria-hidden="true" /> : null}
                          {unblocking ? "Unblocking…" : "Unblock"}
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className={styles.blockedPeopleEmpty}>No blocked people.</p>
            )}
            {blockedUserError ? <p className={styles.blockedPeopleError} role="alert"><AlertCircle aria-hidden="true" />{blockedUserError}</p> : null}
            <div className={styles.blockingNotice}>
              <ShieldAlert aria-hidden="true" />
              <p>When you block someone, Delima shows you as offline and sends private read receipts in shared rooms. People in those rooms can still see your profile and the messages you send there.</p>
            </div>
          </div>
        </section>
        ) : null}

        {page === "homeserver" ? (
          <section className={styles.settingsSection} aria-labelledby="homeserver-title">
            <div className={styles.settingsHeading}><Server aria-hidden="true" />
              <div><h2 id="homeserver-title">Matrix server</h2><p>See which features your Matrix server supports.</p></div>
            </div>
            {workspace ? <MatrixHomeserver workspace={workspace} /> : <p>Server information is available in an active Matrix session.</p>}
          </section>
        ) : null}
        {page === "experimental" ? (
          <section className={styles.settingsSection} aria-labelledby="experimental-title">
            <div className={styles.settingsHeading}><h2 id="experimental-title">Experimental features</h2><p>These features are still being tested and may not work reliably.</p></div>
            <p><label><input type="checkbox" checked={callsEnabled} onChange={(event) => setExperimental("calls", event.currentTarget.checked)} /> Enable voice and video calls</label></p>
            <p><label><input type="checkbox" checked={gifsEnabled} onChange={(event) => setExperimental("gifs", event.currentTarget.checked)} /> Enable GIF search</label></p>
          </section>
        ) : null}
        {page === "api" ? (
          <section className={styles.settingsSection} aria-labelledby="api-keys-title">
            <div className={styles.settingsHeading}>
              <h2 id="api-keys-title">API keys</h2>
              <p>Add your own keys for optional extras like GIF search.</p>
            </div>
            <GiphySettings />
          </section>
        ) : null}
        {page === "updates" && desktopUpdates ? (
          <section className={styles.settingsSection} aria-labelledby="updates-title">
            <div className={styles.settingsHeading}>
              <h2 id="updates-title">Updates</h2>
              <p>Check GitHub for newer desktop versions of Delima.</p>
            </div>
            <DesktopUpdateSettings />
          </section>
        ) : null}
        </div>
      </div>

      {sas ? <SasDialog sas={sas} returnFocusRef={modalReturnFocusRef} onResolve={resolveSas} /> : null}
      {setupOpen ? (
        <SetupRecoveryDialog
          onCancel={() => setSetupOpen(false)}
          onContinue={(password) => void setupRecovery(password)}
          returnFocusRef={modalReturnFocusRef}
        />
      ) : null}
      {recoveryKey ? (
        <RecoveryKeyDialog
          usingPassword={usingPassword}
          recoveryKey={recoveryKey}
          saved={recoverySaved}
          copied={copied}
          onSavedChange={setRecoverySaved}
          onCopy={() => void copyRecoveryKey()}
          onDownload={downloadRecoveryKey}
          returnFocusRef={modalReturnFocusRef}
          onResolve={resolveRecovery}
        />
      ) : null}
      {accountPasswordDialogOpen ? (
        <AccountPasswordDialog
          password={accountPassword}
          onPasswordChange={setAccountPassword}
          onResolve={resolveAccountPassword}
          returnFocusRef={modalReturnFocusRef}
        />
      ) : null}
      {recoverDialogOpen && recoveryCredentialAction && trust ? (
        <RecoveryDialog
          trust={trust}
          onRecover={async (kind, secret) => {
            await recoveryCredentialAction(kind, secret);
            if (checkingCredential) setCheckedCredential(true);
          }}
          onClose={() => setRecoverDialogOpen(false)}
          finishBackup={!checkingCredential && finishKeyBackup}
          checkOnly={checkingCredential}
          returnFocusRef={modalReturnFocusRef}
        />
      ) : null}
    </main>
  );
}

function Capability({ available, label, detail }: { available: boolean; label: string; detail: string }) {
  return <div className={styles.capability}><span className={available ? styles.capabilityAvailable : styles.capabilityLimited} aria-hidden="true">{available ? <Check /> : <span>—</span>}</span><span><strong>{label}</strong><small>{detail}</small></span></div>;
}

function TrustStatus({ trust }: { trust: EncryptionTrustState }) {
  if (trust.status === "checking" || trust.status === "working") {
    return <div className={styles.trustStatus} role="status"><LoaderCircle className={styles.spin} aria-hidden="true" /><span><strong>{trust.status === "checking" ? "Checking encryption status…" : progressLabel(trust)}</strong>{trust.progress?.total ? <small>{trust.progress.completed ?? 0} of {trust.progress.total} items restored</small> : null}</span></div>;
  }
  if (trust.issue) return <div className={`${styles.trustStatus} ${styles.trustProblem}`} role="alert"><AlertCircle aria-hidden="true" /><span><strong>Security action needs attention</strong><small>{trust.issue.message}</small></span></div>;
  if (trust.status === "ready") return <div className={styles.trustStatus}><ShieldCheck aria-hidden="true" /><span><strong>This device is ready</strong><small>The backup key is unlocked. Older messages decrypt on demand as you browse.</small></span></div>;
  return null;
}

function SasDialog({ sas, returnFocusRef, onResolve }: { sas: VerificationSasViewModel; returnFocusRef: RefObject<HTMLElement | null>; onResolve(decision: "match" | "mismatch" | "cancel"): void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef, () => onResolve("cancel"), returnFocusRef);

  return <div className={styles.modalBackdrop} role="presentation"><div ref={dialogRef} className={`${styles.dialog} ${styles.securityDialog}`} role="dialog" aria-modal="true" aria-labelledby="sas-title"><header className={styles.dialogHeader}><span className={styles.dialogIcon}><Smartphone aria-hidden="true" /></span><div><h2 id="sas-title">Compare security codes</h2><p>Check the other verified device. Both screens must show the same code in the same order.</p></div><button type="button" onClick={() => onResolve("cancel")} aria-label="Cancel verification"><X aria-hidden="true" /></button></header><div className={styles.dialogBody}>{sas.emoji?.length ? <div className={styles.sasEmoji}>{sas.emoji.map((emoji, index) => <span key={`${emoji.name}-${index}`}><b>{emoji.symbol}</b><small>{emoji.name}</small></span>)}</div> : null}{sas.decimal ? <div className={styles.sasDecimal} aria-label={`Security code ${sas.decimal.join(" ")}`}>{sas.decimal.map((value) => <strong key={value}>{value}</strong>)}</div> : null}<div className={styles.verificationWarning}><ShieldCheck aria-hidden="true" /><p>Only choose “They match” after comparing with the other device. Delima will never ask you to send this code to someone.</p></div></div><footer className={styles.dialogFooter}><button type="button" className={styles.secondaryButton} onClick={() => onResolve("mismatch")}>They don’t match</button><button type="button" className={styles.primaryButton} onClick={() => onResolve("match")}><Check aria-hidden="true" />They match</button></footer></div></div>;
}

function RecoveryKeyDialog({ usingPassword, recoveryKey, saved, copied, onSavedChange, onCopy, onDownload, returnFocusRef, onResolve }: { usingPassword: boolean; recoveryKey: string; saved: boolean; copied: boolean; onSavedChange(value: boolean): void; onCopy(): void; onDownload(): void; returnFocusRef: RefObject<HTMLElement | null>; onResolve(decision: "confirmed-saved" | "cancelled"): void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef, () => onResolve("cancelled"), returnFocusRef);

  const keyTools = (
    <>
      <output className={styles.recoveryKey} aria-label="Recovery key">{recoveryKey}</output>
      <div className={styles.recoveryKeyActions}>
        <button type="button" onClick={onCopy}>{copied ? <Check aria-hidden="true" /> : <Clipboard aria-hidden="true" />}{copied ? "Copied" : "Copy"}</button>
        <button type="button" onClick={onDownload}><Download aria-hidden="true" />Save as file</button>
      </div>
    </>
  );
  return (
    <div className={styles.modalBackdrop} role="presentation">
      <div ref={dialogRef} className={`${styles.dialog} ${styles.securityDialog}`} role="dialog" aria-modal="true" aria-labelledby="recovery-key-title">
        <header className={styles.dialogHeader}>
          <span className={styles.dialogIcon}><LockKeyhole aria-hidden="true" /></span>
          <div>
            <h2 id="recovery-key-title">{usingPassword ? "Save your decryption password" : "Save your recovery key"}</h2>
            <p>{usingPassword ? "You’ll need it to decrypt older chats on a new device." : "This is the only time Delima will display it. Keep it somewhere private and separate from this device."}</p>
          </div>
          <button type="button" onClick={() => onResolve("cancelled")} aria-label="Cancel setup"><X aria-hidden="true" /></button>
        </header>
        <div className={styles.dialogBody}>
          {usingPassword ? (
            <details><summary className={styles.alternateMethod}>Save a recovery key as a backup</summary>{keyTools}</details>
          ) : keyTools}
          <label className={styles.confirmSaved}>
            <input type="checkbox" checked={saved} onChange={(event) => onSavedChange(event.currentTarget.checked)} />
            <span><strong>{usingPassword ? "I saved my decryption password" : "I saved this recovery key"}</strong><small>Delima can’t show it again.</small></span>
          </label>
        </div>
        <footer className={styles.dialogFooter}>
          <button type="button" className={styles.secondaryButton} onClick={() => onResolve("cancelled")}>Cancel</button>
          <button type="button" className={styles.primaryButton} disabled={!saved} onClick={() => onResolve("confirmed-saved")}><ShieldCheck aria-hidden="true" />Finish setup</button>
        </footer>
      </div>
    </div>
  );
}

function AccountPasswordDialog({ password, onPasswordChange, onResolve, returnFocusRef }: { password: string; onPasswordChange(value: string): void; onResolve(password: string | null): void; returnFocusRef: RefObject<HTMLElement | null> }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef, () => onResolve(null), returnFocusRef);

  return <div className={styles.modalBackdrop} role="presentation"><div ref={dialogRef} className={`${styles.dialog} ${styles.securityDialog}`} role="dialog" aria-modal="true" aria-labelledby="account-password-title"><header className={styles.dialogHeader}><span className={styles.dialogIcon}><ShieldCheck aria-hidden="true" /></span><div><h2 id="account-password-title">Confirm it’s you</h2><p>Your homeserver requires your Matrix password before it can publish this device’s identity.</p></div><button type="button" onClick={() => onResolve(null)} aria-label="Cancel password confirmation"><X aria-hidden="true" /></button></header><form className={styles.dialogForm} onSubmit={(event) => { event.preventDefault(); if (password) onResolve(password); }}><div className={styles.dialogBody}><div className={styles.dialogFields}><label htmlFor="delima-account-password">Matrix password</label><input id="delima-account-password" type="password" autoFocus data-modal-initial-focus autoComplete="current-password" value={password} onChange={(event) => onPasswordChange(event.currentTarget.value)} /></div><p className={styles.secretNotice}><LockKeyhole aria-hidden="true" />Used only for this homeserver confirmation and cleared immediately afterward.</p></div><footer className={styles.dialogFooter}><button type="button" className={styles.secondaryButton} onClick={() => onResolve(null)}>Cancel</button><button type="submit" className={styles.primaryButton} disabled={!password}>Continue</button></footer></form></div></div>;
}

function minutesToTime(minutes: number): string {
  const safe = Math.max(0, Math.min(1439, Math.floor(minutes)));
  return `${String(Math.floor(safe / 60)).padStart(2, "0")}:${String(safe % 60).padStart(2, "0")}`;
}

function timeToMinutes(value: string): number {
  const [hours = "0", minutes = "0"] = value.split(":");
  return Number(hours) * 60 + Number(minutes);
}

function deviceTrustLabel(trust: EncryptionTrustState | undefined): string {
  if (!trust) return "Device trust has not been checked yet.";
  if (trust.assessment.deviceTrust === "verified") return "Verified by your encrypted account identity.";
  if (trust.assessment.deviceTrust === "unverified") return "Compare a security code with another verified device.";
  return "Device trust is being checked.";
}

function recoveryTrustLabel(trust: EncryptionTrustState | undefined): string {
  if (!trust) return "Secure recovery status has not been checked yet.";
  if (trust.assessment.keyBackup === "ready") return `${trust.assessment.backupKeyCount !== undefined ? `${trust.assessment.backupKeyCount.toLocaleString()} encrypted sessions backed up. ` : ""}The matching backup key is available on this device.`;
  if (trust.assessment.secureRecovery === "not-configured" && trust.assessment.keyBackup === "not-configured") return "Recovery has not been configured yet.";
  if (trust.assessment.secureRecovery === "locked" || trust.assessment.keyBackup === "locked") return "Decrypt your chats to read older messages on this device.";
  if (trust.assessment.keyBackup === "untrusted") return "The server’s key backup could not be trusted.";
  return "No encrypted key backup is active.";
}

function progressLabel(trust: EncryptionTrustState): string {
  switch (trust.progress?.step) {
    case "requesting-device": return "Requesting another verified device…";
    case "waiting-for-device": return "Waiting for the other device…";
    case "comparing-verification": return "Comparing security codes…";
    case "creating-recovery": return "Creating secure recovery…";
    case "enabling-backup": return "Enabling encrypted backup…";
    case "unlocking-storage": return "Unlocking secure storage…";
    case "restoring-keys": return "Loading encrypted message keys…";
    case "finishing": return "Finishing…";
    default: return "Securing this device…";
  }
}

function SetupRecoveryDialog({ onCancel, onContinue, returnFocusRef }: {
  onCancel(): void;
  onContinue(password?: string): void;
  returnFocusRef: RefObject<HTMLElement | null>;
}) {
  const dialogRef = useRef<HTMLFormElement>(null);
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const valid = password.trim() && password === confirmation;
  useModalFocus(dialogRef, onCancel, returnFocusRef);
  return (
    <div className={styles.modalBackdrop} role="presentation">
      <form ref={dialogRef} className={`${styles.dialog} ${styles.unlockDialog}`} role="dialog" aria-modal="true" aria-labelledby="setup-title"
        onSubmit={(event) => { event.preventDefault(); if (valid) onContinue(password); }}>
        <header className={styles.dialogHeader}>
          <span className={styles.dialogIcon}><LockKeyhole aria-hidden="true" /></span>
          <div>
            <h2 id="setup-title">Create a decryption password</h2>
            <p>Choose a long, unique password to unlock your chat history on other devices.</p>
          </div>
          <button type="button" onClick={onCancel} aria-label="Cancel setup"><X aria-hidden="true" /></button>
        </header>
        <div className={styles.dialogBody}>
          <div className={styles.dialogFields}>
            <label htmlFor="new-decryption-password">Decryption password</label>
            <input id="new-decryption-password" type="password" data-modal-initial-focus autoComplete="new-password"
              value={password} onChange={(event) => setPassword(event.currentTarget.value)} />
            <label htmlFor="confirm-decryption-password">Confirm decryption password</label>
            <input id="confirm-decryption-password" type="password" autoComplete="new-password"
              value={confirmation} onChange={(event) => setConfirmation(event.currentTarget.value)} />
          </div>
          {confirmation && !valid ? <p className={styles.credentialHelp}>The passwords don’t match.</p> : null}
          <button type="button" className={styles.alternateMethod} onClick={() => onContinue()}>Use only a recovery key instead</button>
        </div>
        <footer className={styles.dialogFooter}>
          <button type="button" className={styles.secondaryButton} onClick={onCancel}>Cancel</button>
          <button type="submit" className={styles.primaryButton} disabled={!valid}>Continue</button>
        </footer>
      </form>
    </div>
  );
}
