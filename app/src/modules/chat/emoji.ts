/**
 * Emoji names follow the chat server's naming so reactions and `:name:` markdown resolve there.
 * `emoji-data.json` is generated from the chat server's emoji_codes.json.
 * Its names are Apache-2.0 and its catalog comes from the MIT-licensed emoji-data project.
 * Shape: `[category, [[codepoint, name, ...aliases], ...]][]`.
 */

export interface EmojiEntry {
  code: string;
  name: string;
  aliases: string[];
}

/** A small built-in set, available before the full catalog loads. */
export const QUICK: readonly EmojiEntry[] = [
  ["1f44d", "+1"],
  ["2764", "heart"],
  ["1f602", "joy"],
  ["1f389", "tada"],
  ["1f440", "eyes"],
  ["1f680", "rocket"],
  ["2705", "check"],
  ["1f64f", "pray"],
  ["1f525", "fire"],
  ["1f4af", "100"],
  ["1f914", "thinking"],
  ["1f44f", "clap"],
  ["1f604", "smile"],
  ["1f642", "slight_smile"],
  ["1f605", "sweat_smile"],
  ["1f62d", "sob"],
  ["1f44b", "wave"],
  ["1f64c", "raised_hands"],
  ["1f4aa", "muscle"],
  ["2728", "sparkles"],
  ["1f44e", "-1"],
  ["274c", "cross_mark"],
  ["26a0", "warning"],
  ["1f4a1", "bulb"],
  ["1f6e0", "working_on_it"],
  ["1f4c5", "calendar"],
  ["2615", "coffee"],
  ["1f60e", "sunglasses"],
].map(([code, name]) => ({ code: code ?? "", name: name ?? "", aliases: [] }));

/** The character for a dash-joined hex codepoint string. */
export function emojiChar(code: string): string {
  try {
    return String.fromCodePoint(...code.split("-").map((hex) => Number.parseInt(hex, 16)));
  } catch {
    return "";
  }
}

export interface EmojiCatalog {
  categories: { name: string; emoji: EmojiEntry[] }[];
  byName: Map<string, EmojiEntry>;
}

let catalog: Promise<EmojiCatalog> | null = null;

export function parseCatalog(data: [string, string[][]][]): EmojiCatalog {
  const byName = new Map<string, EmojiEntry>();
  const categories = data.map(([name, rows]) => ({
    name,
    emoji: rows.map(([code = "", canonical = "", ...aliases]) => {
      const entry = { code, name: canonical, aliases };
      for (const n of [canonical, ...aliases]) byName.set(n, entry);
      return entry;
    }),
  }));
  return { categories, byName };
}

/** Loads the full catalog once, in its own chunk. */
export function loadCatalog(): Promise<EmojiCatalog> {
  catalog ??= import("./emoji-data.json").then((m) => parseCatalog(m.default as [string, string[][]][]));
  return catalog;
}

/** Emoji whose name or alias starts with (then contains) the query, best matches first. */
export function searchEmoji(all: readonly EmojiEntry[], query: string, limit = 50): EmojiEntry[] {
  return rankEmoji([...QUICK, ...all], query, limit);
}

function rankEmoji(all: readonly EmojiEntry[], query: string, limit: number): EmojiEntry[] {
  const q = query.toLowerCase().replace(/^:/, "");
  const starts: EmojiEntry[] = [];
  const contains: EmojiEntry[] = [];
  const seen = new Set<string>();
  for (const e of all) {
    if (seen.has(e.code)) continue;
    const names = [e.name, ...e.aliases];
    if (names.some((n) => n.startsWith(q))) {
      starts.push(e);
      seen.add(e.code);
    } else if (names.some((n) => n.includes(q))) {
      contains.push(e);
      seen.add(e.code);
    }
  }
  return [...starts, ...contains].slice(0, limit);
}
