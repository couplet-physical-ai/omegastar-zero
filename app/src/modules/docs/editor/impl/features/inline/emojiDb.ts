// Lazy chunk: emojibase data (en compact + GitHub shortcodes + group names), its index and the search.
import type { Emoji, EmojiData } from "./emoji";

interface RawEmoji {
  hexcode: string;
  label: string;
  unicode: string;
  group?: number;
  order?: number;
  tags?: string[];
}

const SKIN_TONES = 2;
const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function entry(e: RawEmoji, codes: Record<string, string | string[]>): Emoji {
  const raw = codes[e.hexcode];
  const names = (Array.isArray(raw) ? raw : [raw]).map((n) => n!.slice(0, 64));
  return { char: e.unicode, name: names[0]!, label: e.label, group: e.group ?? 0, order: e.order ?? 0, codes: names, tags: e.tags ?? [] };
}

/** Emoji without a GitHub shortcode are the newest Unicode release, which most system fonts still draw as boxes. */
const usable = (e: RawEmoji, codes: Record<string, unknown>) => e.group !== undefined && e.group !== SKIN_TONES && e.hexcode in codes;

export function buildEmojiData(list: RawEmoji[], codes: Record<string, string | string[]>, groups: { message: string; order: number }[]): EmojiData {
  const out = list.filter((e) => usable(e, codes)).map((e) => entry(e, codes));
  out.sort((a, b) => a.order - b.order);
  const byName = new Map<string, Emoji>();
  for (const e of out) for (const c of e.codes) if (!byName.has(c)) byName.set(c, e);
  const used = new Set(out.map((e) => e.group));
  return { list: out, byName, groups: groups.filter((g) => used.has(g.order)).map((g) => ({ id: g.order, label: sentence(g.message) })) };
}

export async function loadData(): Promise<EmojiData> {
  const [c, s, m] = await Promise.all([
    import("emojibase-data/en/compact.json"),
    import("emojibase-data/en/shortcodes/github.json"),
    import("emojibase-data/en/messages.json"),
  ]);
  return buildEmojiData(c.default as RawEmoji[], s.default as Record<string, string | string[]>, m.default.groups);
}

function scoreCodes(codes: string[], q: string): number {
  let best = 0;
  for (const c of codes) {
    if (c === q) return 100;
    if (c.startsWith(q)) best = Math.max(best, 90 - Math.min(c.length - q.length, 30) / 3);
    else if (c.includes(`_${q}`)) best = Math.max(best, 70);
  }
  return best;
}

/** Shortcode prefix > shortcode word > name > keyword; 0 = no match. */
export function scoreEmoji(e: Emoji, q: string): number {
  const code = scoreCodes(e.codes, q);
  if (code) return code;
  const label = e.label.toLowerCase();
  if (label.startsWith(q)) return 65;
  if (label.includes(` ${q}`)) return 60;
  return e.tags.some((t) => t.startsWith(q)) ? 45 : 0;
}

const clean = (query: string) => query.toLowerCase().replace(/^:+|:+$/g, "").trim();

export const anyEmoji = (d: EmojiData, query: string): boolean => d.list.some((e) => scoreEmoji(e, clean(query)) > 0);

/** Best matches for `query`; `recent` characters win near ties. */
export function searchEmoji(d: EmojiData, query: string, limit: number, recent: Set<string> = new Set()): Emoji[] {
  const q = clean(query);
  if (!q) return [];
  const hits: [number, Emoji][] = [];
  for (const e of d.list) {
    const s = scoreEmoji(e, q);
    if (s) hits.push([s + (recent.has(e.char) ? 12 : 0), e]);
  }
  hits.sort((a, b) => b[0] - a[0] || a[1].order - b[1].order);
  return hits.slice(0, limit).map(([, e]) => e);
}
