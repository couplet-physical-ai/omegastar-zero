// Emoji access for the editor chunk: the data and its search load together with import() on first use (emojiDb),
// so neither lands in the editor chunk. Until then the sync helpers answer null/false.
import { hasStrings, pushRecent, readRecent } from "./recent";

export interface Emoji {
  char: string;
  /** Primary shortcode (GitHub/Slack style), stored as the node's `name`. */
  name: string;
  label: string;
  group: number;
  order: number;
  codes: string[];
  tags: string[];
}

export interface EmojiData {
  list: Emoji[];
  byName: Map<string, Emoji>;
  groups: { id: number; label: string }[];
}

type Db = typeof import("./emojiDb");

let db: Db | null = null;
let data: EmojiData | null = null;
let loading: Promise<EmojiData> | null = null;

export const emojiData = (): EmojiData | null => data;

export function loadEmoji(): Promise<EmojiData> {
  loading ??= import("./emojiDb")
    .then(async (m) => {
      const d = await m.loadData();
      db = m;
      return (data = d);
    })
    .catch((e: unknown) => {
      loading = null;
      throw e;
    });
  return loading;
}

const RECENT = "emoji";
const isRecent = (x: unknown): x is { char: string; name: string } => hasStrings(x, "char", "name");

export const recentEmoji = (): { char: string; name: string }[] => readRecent(RECENT, isRecent);
export const rememberEmoji = (e: { char: string; name: string }): void => pushRecent(RECENT, { char: e.char, name: e.name }, (x) => x.char, isRecent, 24);

/** Best matches (recently used first among near ties), or null while the data is still loading. */
export function findEmoji(query: string, limit: number): Emoji[] | null {
  return db && data ? db.searchEmoji(data, query, limit, new Set(recentEmoji().map((r) => r.char))) : null;
}

export const hasEmoji = (query: string): boolean | null => (db && data ? db.anyEmoji(data, query) : null);
