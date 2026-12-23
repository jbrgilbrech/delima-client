import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  isPermissionGranted,
  requestPermission as requestTauriNotificationPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";

export { isTauri as isDesktop };

export interface DesktopUpdateInfo {
  readonly currentVersion: string;
  readonly available: boolean;
  readonly canAutoInstall: boolean;
  readonly version?: string;
  readonly notes?: string;
  readonly publishedAt?: string;
  readonly downloadUrl?: string;
  readonly releaseUrl?: string;
}

interface DesktopRedirect {
  port: number;
  redirectUri: string;
}

let activeSignIn: { port?: number } | undefined;

export async function desktopSignIn(
  flow: "oauth" | "sso",
  makeRequest: (redirectUri: string) => Promise<{ authorizationUrl: string; expectedState: string }>,
): Promise<URL> {
  const attempt: { port?: number } = {};
  activeSignIn = attempt;
  try {
    const redirect = await invoke<DesktopRedirect>("prepare_desktop_sign_in");
    attempt.port = redirect.port;
    if (activeSignIn !== attempt) throw new DOMException("Browser sign-in cancelled.", "AbortError");
    const request = await makeRequest(redirect.redirectUri);
    if (activeSignIn !== attempt) throw new DOMException("Browser sign-in cancelled.", "AbortError");
    const callback = await invoke<string>("receive_desktop_sign_in", {
      port: redirect.port,
      flow,
      ...request,
    });
    return new URL(callback);
  } catch (error) {
    if (activeSignIn !== attempt) throw new DOMException("Browser sign-in cancelled.", "AbortError");
    throw error;
  } finally {
    if (activeSignIn === attempt) activeSignIn = undefined;
    if (attempt.port !== undefined) {
      await invoke("cancel_desktop_sign_in", { port: attempt.port }).catch(() => undefined);
    }
  }
}

export async function cancelDesktopSignIn() {
  const port = activeSignIn?.port;
  activeSignIn = undefined;
  if (port !== undefined) await invoke("cancel_desktop_sign_in", { port });
}

export async function desktopAppVersion(): Promise<string | undefined> {
  if (!isTauri()) return undefined;
  return invoke<string>("desktop_app_version").catch(() => undefined);
}

export async function checkDesktopUpdate(): Promise<DesktopUpdateInfo> {
  if (!isTauri()) {
    throw new Error("Desktop updates are only available in the Delima desktop app.");
  }
  return invoke<DesktopUpdateInfo>("desktop_update_check");
}

export async function installDesktopUpdate(): Promise<void> {
  if (!isTauri()) {
    throw new Error("Desktop updates are only available in the Delima desktop app.");
  }
  await invoke("desktop_update_install");
}

export async function isDesktopNotificationGranted(): Promise<boolean> {
  if (!isTauri()) return false;
  return isPermissionGranted().catch(() => false);
}

export async function requestDesktopNotificationPermission(): Promise<"granted" | "denied"> {
  if (!isTauri()) return "denied";
  const result = await requestTauriNotificationPermission().catch(() => "denied" as const);
  return result === "granted" ? "granted" : "denied";
}

export async function sendDesktopNotification(title: string, body: string): Promise<void> {
  if (!isTauri()) return;
  sendNotification({ title, body });
}
