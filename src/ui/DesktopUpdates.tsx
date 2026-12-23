"use client";

import { createContext, useContext } from "react";
import { AlertCircle, Download, LoaderCircle } from "lucide-react";
import type { DesktopUpdateInfo } from "@/src/platform/desktop";
import styles from "./DelimaApp.module.css";

export interface DesktopUpdateContextValue {
  readonly currentVersion?: string;
  readonly info?: DesktopUpdateInfo;
  readonly checking: boolean;
  readonly installing: boolean;
  readonly error?: string;
  checkForUpdates(): Promise<void>;
  installUpdate(): Promise<void>;
}

export const DesktopUpdateContext = createContext<DesktopUpdateContextValue | null>(null);

export function DesktopUpdateSettings() {
  const updates = useContext(DesktopUpdateContext);
  if (!updates) return null;

  const { currentVersion, info, checking, installing, error, checkForUpdates, installUpdate } = updates;
  const busy = checking || installing;

  return (
    <div className={styles.apiKeyForm}>
      <h3>Delima desktop</h3>
      <p>
        {currentVersion ? `Installed version: ${currentVersion}. ` : ""}
        Delima checks GitHub releases for new desktop versions.
      </p>
      <div className={styles.settingsActions}>
        {info?.available ? (
          <button
            type="button"
            className={styles.primaryButton}
            disabled={busy}
            onClick={() => void installUpdate()}
          >
            {installing ? <LoaderCircle className={styles.spin} aria-hidden="true" /> : <Download aria-hidden="true" />}
            {installing
              ? "Installing…"
              : info.canAutoInstall
                ? `Install ${info.version} and restart`
                : `Download ${info.version}`}
          </button>
        ) : null}
      </div>
      {checking ? <p role="status">Checking for updates…</p> : null}
      {info?.available ? (
        <div className={styles.settingNotice} role="status">
          <strong>Update available: version {info.version}</strong>
          <p>
            {info.canAutoInstall
              ? "Delima will download the signed update, verify it, and restart."
              : "This build opens the GitHub release installer in your browser."}
          </p>
          {info.notes ? <p>{info.notes.slice(0, 600)}</p> : null}
        </div>
      ) : info && !checking && !error ? (
        <p role="status">You’re up to date.</p>
      ) : null}
      {error ? (
        <div className={styles.settingsActions}>
          <p className={styles.settingError} role="alert"><AlertCircle aria-hidden="true" />{error}</p>
          <button type="button" className={styles.secondaryButton} disabled={busy} onClick={() => void checkForUpdates()}>Retry update check</button>
        </div>
      ) : null}
    </div>
  );
}
