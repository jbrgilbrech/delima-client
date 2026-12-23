import type { ThemePreference } from "@/src/ui/types";

const THEME_KEY = "delima:preference:theme";
const PANE_WIDTH_KEY = "delima:preference:conversation-pane-width";
const MIN_PANE_WIDTH = 264;
const MAX_PANE_WIDTH = 460;

export function loadThemePreference(): ThemePreference {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return value === "light" || value === "dark" || value === "system" || value === "paper" || value === "ocean" || value === "teams"
      ? value
      : "system";
  } catch {
    return "system";
  }
}

export function saveThemePreference(theme: ThemePreference): void {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // The current in-memory preference still applies when storage is blocked.
  }
}

export function applyThemePreference(theme: ThemePreference): void {
  const resolved =
    theme === "system"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : theme;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved === "dark" || resolved === "ocean" ? "dark" : "light";
}

export function loadConversationPaneWidth(): number | undefined {
  try {
    const parsed = Number(localStorage.getItem(PANE_WIDTH_KEY));
    if (!Number.isFinite(parsed)) return undefined;
    return Math.min(MAX_PANE_WIDTH, Math.max(MIN_PANE_WIDTH, parsed));
  } catch {
    return undefined;
  }
}

export function saveConversationPaneWidth(width: number): number {
  const normalized = Math.min(MAX_PANE_WIDTH, Math.max(MIN_PANE_WIDTH, width));
  try {
    localStorage.setItem(PANE_WIDTH_KEY, String(normalized));
  } catch {
    // Preference persistence is best effort and never blocks messaging.
  }
  return normalized;
}
