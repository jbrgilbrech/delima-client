"use client";

import { FormEvent, useId, useRef, useState } from "react";
import Image from "next/image";
import {
  AlertCircle,
  Building2,
  ChevronRight,
  ExternalLink,
  LoaderCircle,
  LockKeyhole,
  Search,
} from "lucide-react";
import { normalizeServerUrl } from "@/src/domain/server-url";
import { MatrixGatewayError } from "@/src/matrix/errors";
import type {
  AuthenticationViewModel,
  LoginDiscoveryViewModel,
  LoginRequest,
} from "./types";
import styles from "./DelimaApp.module.css";

interface LoginViewProps {
  brandName: string;
  authentication: AuthenticationViewModel;
  onLogin(request: LoginRequest): void | Promise<void>;
  onDiscoverLogin?(input: {
    accountAddress?: string;
    serverAddress?: string;
  }): Promise<LoginDiscoveryViewModel>;
  onStartSso?(discovery: LoginDiscoveryViewModel, providerId?: string): Promise<void>;
  onStartOAuth?(discovery: LoginDiscoveryViewModel): Promise<void>;
}

function loginIssue(error: unknown, fallback: string) {
  return error instanceof MatrixGatewayError
    ? { message: error.message, details: error.technicalCode ?? error.code }
    : { message: fallback };
}

export function LoginView({
  brandName,
  authentication,
  onLogin,
  onDiscoverLogin,
  onStartSso,
  onStartOAuth,
}: LoginViewProps) {
  const serverId = useId();
  const usernameId = useId();
  const passwordId = useId();
  const errorId = useId();
  const serverInputRef = useRef<HTMLInputElement>(null);
  const [serverAddress, setServerAddress] = useState("");
  const [serverEdited, setServerEdited] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [localError, setLocalError] = useState<{ message: string; details?: string }>();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isDiscovering, setIsDiscovering] = useState(false);
  const [startingSso, setStartingSso] = useState<string>();
  const [discovery, setDiscovery] = useState<LoginDiscoveryViewModel>();

  const busy = authentication.state === "submitting" || isSubmitting || isDiscovering || Boolean(startingSso);

  async function inspectLoginOptions(): Promise<LoginDiscoveryViewModel | undefined> {
    if (!onDiscoverLogin) return undefined;
    const accountAddress = username.trim();
    const result = await onDiscoverLogin({
      accountAddress: accountAddress || undefined,
      serverAddress: (serverEdited || !/^@[^\s:]+:[^\s]+$/u.test(accountAddress))
        ? serverAddress.trim() || undefined : undefined,
    });
    setDiscovery(result);
    setServerAddress(result.serverUrl);
    return result;
  }

  async function discoverLogin() {
    if (!onDiscoverLogin || busy) return;
    if (!username.trim() && !serverAddress.trim()) {
      setLocalError({ message: "Enter your full account address or your server address first." });
      return;
    }
    setIsDiscovering(true);
    setLocalError(undefined);
    try {
      await inspectLoginOptions();
    } catch (error) {
      setLocalError(loginIssue(error, "We couldn’t check sign-in options. Check the homeserver address and your connection."));
    } finally {
      setIsDiscovering(false);
    }
  }

  async function startSso(providerId?: string) {
    if (!onStartSso || !discovery || busy) return;
    setStartingSso(providerId ?? "default");
    setLocalError(undefined);
    try {
      await onStartSso(discovery, providerId);
    } catch (error) {
      setLocalError(loginIssue(error, "Single sign-on couldn’t be started. Check the server address and try again."));
      setStartingSso(undefined);
    }
  }

  async function startOAuth() {
    if (!discovery || !onStartOAuth || busy) return;
    setStartingSso("oauth");
    setLocalError(undefined);
    try {
      await onStartOAuth(discovery);
    } catch (error) {
      setLocalError(loginIssue(error, discovery.ssoSupported
        ? "Browser sign-in couldn’t start. Try the single sign-on option below."
        : "Browser sign-in couldn’t start. Check the server address and try again."));
      setStartingSso(undefined);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;

    const normalizedAddress = normalizeServerUrl(serverAddress);
    if (!normalizedAddress.ok) {
      setLocalError({ message: normalizedAddress.message });
      serverInputRef.current?.focus();
      return;
    }

    if (!username.trim() || !password) return;
    setLocalError(undefined);
    setIsSubmitting(true);
    try {
      let options = discovery;
      try {
        options ??= await inspectLoginOptions();
      } catch (error) {
        setLocalError(loginIssue(error, "We couldn’t check sign-in options. Check the homeserver address and your connection."));
        return;
      }
      if (options?.passwordSupported === false) {
        setPassword("");
        return;
      }
      await onLogin({
        serverAddress: options?.serverUrl ?? normalizedAddress.url,
        username: username.trim(),
        password,
      });
    } catch {
      // The service owns the user-facing error. Keeping the password in the form
      // lets the user correct an address or account-name typo without retyping it.
    } finally {
      setIsSubmitting(false);
    }
  }

  if (authentication.state === "restoring") {
    return (
      <main className={styles.authRoot} aria-labelledby="restore-title">
        <section className={styles.authPanel} aria-live="polite">
          <Brand brandName={brandName} />
          <div className={styles.restoreStatus}>
            <LoaderCircle className={styles.spin} aria-hidden="true" />
            <div>
              <h1 id="restore-title">Opening your conversations</h1>
              <p>Restoring the session saved on this device.</p>
            </div>
          </div>
        </section>
      </main>
    );
  }

  const displayedError = localError?.message ?? authentication.error;
  const errorDetails = localError ? localError.details : authentication.errorDetails;

  return (
    <main className={styles.authRoot}>
      <section className={styles.authPanel} aria-labelledby="login-title">
        <Brand brandName={brandName} />
        <div className={styles.authHeading}>
          <h1 id="login-title">Welcome back</h1>
          <p>Sign in to continue to your conversations.</p>
        </div>

        {displayedError ? (
          <div className={styles.authError} id={errorId} role="alert">
            <AlertCircle aria-hidden="true" />
            <div>
              <strong>Couldn’t sign you in</strong>
              <p>{displayedError}</p>
              {errorDetails ? (
                <details>
                  <summary>Technical details</summary>
                  <p>{errorDetails}</p>
                </details>
              ) : null}
            </div>
          </div>
        ) : null}

        <form className={styles.authForm} onSubmit={handleSubmit} aria-describedby={displayedError ? errorId : undefined}>
          <div className={styles.field}>
            <label htmlFor={serverId}>Server address</label>
            <input
              ref={serverInputRef}
              id={serverId}
              name="server"
              type="text"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoComplete="url"
              value={serverAddress}
              required
              disabled={busy}
              onChange={(event) => {
                setServerAddress(event.currentTarget.value);
                setServerEdited(true);
                setDiscovery(undefined);
                setLocalError(undefined);
              }}
            />
            <span>This is the Matrix server that hosts your account.</span>
          </div>

          <div className={styles.field}>
            <label htmlFor={usernameId}>Username or account address</label>
            <input
              id={usernameId}
              name="username"
              type="text"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoComplete="username"
              value={username}
              required
              disabled={busy}
              onChange={(event) => {
                setUsername(event.currentTarget.value);
                setDiscovery(undefined);
                setLocalError(undefined);
              }}
            />
            {onDiscoverLogin ? (
              <button
                className={styles.discoveryButton}
                type="button"
                disabled={busy || (!username.trim() && !serverAddress.trim())}
                onClick={() => void discoverLogin()}
              >
                {isDiscovering ? <LoaderCircle className={styles.spin} aria-hidden="true" /> : <Search aria-hidden="true" />}
                {isDiscovering ? "Finding sign-in options…" : "Find sign-in options"}
              </button>
            ) : null}
          </div>

          {discovery ? (
            <div className={styles.discoveryResult} role="status">
              <Building2 aria-hidden="true" />
              <span>
                <strong>Connected to {serverLabel(discovery.serverUrl)}</strong>
                <small>
                  {discovery.oauthSupported ? "Browser sign-in is available."
                    : discovery.ssoSupported && discovery.passwordSupported
                    ? "Single sign-on and password sign-in are available."
                    : discovery.ssoSupported
                      ? "This organization uses single sign-on."
                      : "Password sign-in is available."}
                </small>
              </span>
            </div>
          ) : null}

          {discovery?.oauthSupported && onStartOAuth ? (
            <button className={styles.primaryButton} type="button" disabled={busy} onClick={() => void startOAuth()}>
              {startingSso === "oauth" ? <LoaderCircle className={styles.spin} aria-hidden="true" /> : <ExternalLink aria-hidden="true" />}
              Continue in browser
            </button>
          ) : null}

          {discovery?.ssoSupported && onStartSso ? (
            <div className={styles.ssoChoices} aria-label="Single sign-on options">
              {(discovery.providers.length ? discovery.providers : [{ id: "", name: "Single sign-on" }]).map((provider) => (
                <button
                  key={provider.id || "default"}
                  type="button"
                  disabled={busy}
                  onClick={() => void startSso(provider.id || undefined)}
                >
                  {startingSso === (provider.id || "default") ? (
                    <LoaderCircle className={styles.spin} aria-hidden="true" />
                  ) : (
                    <ExternalLink aria-hidden="true" />
                  )}
                  Continue with {provider.name}
                </button>
              ))}
              {discovery.warning ? <p>{discovery.warning}</p> : null}
            </div>
          ) : null}

          {(discovery?.ssoSupported || discovery?.oauthSupported) && discovery.passwordSupported ? (
            <div className={styles.authDivider}><span>or use your password</span></div>
          ) : null}

          {discovery?.passwordSupported === false ? null : <div className={styles.field}>
            <label htmlFor={passwordId}>Password</label>
            <input
              id={passwordId}
              name="password"
              type="password"
              autoComplete="current-password"
              value={password}
              required
              disabled={busy}
              onChange={(event) => setPassword(event.currentTarget.value)}
            />
          </div>}

          <details className={styles.advancedDetails}>
            <summary>
              <ChevronRight aria-hidden="true" />
              Advanced server information
            </summary>
            <div>
              <p>
                {brandName} connects directly to the address above and uses its advertised sign-in service when available.
              </p>
              <p>Secure HTTPS addresses are required. Local development servers may use HTTP on localhost.</p>
            </div>
          </details>

          {discovery?.passwordSupported === false ? null : (
            <button className={styles.primaryButton} type="submit" disabled={busy || !username.trim() || !password}>
              {isSubmitting || authentication.state === "submitting" ? <LoaderCircle className={styles.spin} aria-hidden="true" /> : <LockKeyhole aria-hidden="true" />}
              {isSubmitting || authentication.state === "submitting" ? "Signing in…" : "Sign in"}
            </button>
          )}
        </form>

        <p className={styles.authFootnote}>
          Your password is sent only to your selected server and is never written to application logs.
        </p>
      </section>
    </main>
  );
}

function serverLabel(value: string): string {
  try {
    return new URL(value).host;
  } catch {
    return value;
  }
}

function Brand({ brandName }: { brandName: string }) {
  return (
    <div className={styles.authBrand} aria-label={brandName}>
      <Image className={styles.brandMark} src="/delima-orb-256.png" alt="" width={30} height={30} priority unoptimized />
      <span>{brandName}</span>
    </div>
  );
}
