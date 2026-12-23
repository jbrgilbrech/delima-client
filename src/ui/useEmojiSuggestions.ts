import { useEffect, useMemo, useState } from "react";
import type { CompactEmoji } from "emojibase";

interface EmojiToken { start: number; end: number; query: string }
interface EmojiOption { unicode: string; label: string; shortcode: string; aliases: string[]; search: string }
let emojiData: Promise<EmojiOption[]> | undefined;

function loadEmoji(): Promise<EmojiOption[]> {
  if (!emojiData) {
    emojiData = Promise.all([
      import("emojibase-data/en/compact.json"),
      import("emojibase-data/en/shortcodes/github.json"),
    ]).then(([{ default: entries }, { default: codes }]) => {
      const shortcodes = codes as Record<string, string | string[]>;
      return (entries as CompactEmoji[]).flatMap((entry) => {
        if (entry.group === undefined) return [];
        return [entry, ...(entry.skins ?? [])].map((variant) => {
          const aliases = shortcodes[variant.hexcode];
          const names = typeof aliases === "string" ? [aliases] : aliases ?? [];
          const shortcode = names[0] ?? variant.label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
          return { unicode: variant.unicode, label: variant.label, shortcode, aliases: names, search: `${names.join(" ")} ${variant.label} ${(variant.tags ?? []).join(" ")}`.toLowerCase() };
        });
      });
    }).catch((error: unknown) => { emojiData = undefined; throw error; });
  }
  return emojiData;
}

function tokenAt(textarea: HTMLTextAreaElement): EmojiToken | undefined {
  const { value, selectionStart: caret, selectionEnd } = textarea;
  if (caret !== selectionEnd) return;
  const match = /(?:^|[\s([{]):([a-z0-9_+\-]+)$/iu.exec(value.slice(0, caret));
  if (!match) return;
  const rest = /^[a-z0-9_+\-]*/iu.exec(value.slice(caret))?.[0] ?? "";
  const end = caret + rest.length;
  return { start: caret - match[1].length - 1, end: end + (value[end] === ":" ? 1 : 0), query: match[1].toLowerCase() };
}

export function useEmojiSuggestions() {
  const [token, setToken] = useState<EmojiToken>();
  const [entries, setEntries] = useState<EmojiOption[]>();
  const [index, setIndex] = useState(0);
  const active = Boolean(token);
  useEffect(() => {
    if (!active || entries) return;
    let cancelled = false;
    void loadEmoji().then((data) => { if (!cancelled) setEntries(data); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [active, entries]);
  const options = useMemo(() => {
    if (!token || !entries) return [];
    const query = token.query.replace(/-/g, "_");
    return entries.filter((entry) => entry.search.replace(/[ -]/g, "_").includes(query))
      .map((entry) => ({ ...entry, shortcode: entry.aliases.find((name) => name === query) ?? entry.aliases.find((name) => name.startsWith(query)) ?? entry.shortcode }))
      .sort((a, b) => score(a, query) - score(b, query))
      .slice(0, 8);
  }, [entries, token]);
  return {
    token, options, index: Math.min(index, options.length - 1),
    update: (textarea: HTMLTextAreaElement) => { setToken(tokenAt(textarea)); setIndex(0); },
    move: (delta: number) => setIndex((current) => (current + delta + options.length) % options.length),
    close: () => setToken(undefined),
  };
}
function score(entry: EmojiOption, query: string): number {
  if (entry.shortcode === query) return 0;
  if (entry.shortcode.startsWith(query)) return 1;
  return 2;
}
