/**
 * Highlight ranges from `ts_headline` output (private-use sentinels become character offsets) and the query
 * rewrites the highlighter and the typo match need.
 *
 * Offsets count characters (Unicode scalar values, Rust `chars()`), never UTF-16 code units or UTF-8 bytes.
 */
import { In, type Snippet } from "./index.ts";

/** `ts_headline`'s `StartSel` and `StopSel`: private-use characters, stripped from the text before it is marked. */
export const START = "\u{E000}";
export const STOP = "\u{E001}";

/** Shortest query the title typo match runs for (shorter ones match nearly every title). */
export const FUZZY_MIN_CHARS = 3;

const U32_MAX = 0xffff_ffff;

/** Rust `chars().count()`. */
export function charCount(text: string): number {
  let n = 0;
  for (const _ of text) n += 1;
  return n;
}

/** The text without sentinels and the `[start, end)` character ranges they enclosed. */
export function unmark(marked: string): [string, [number, number][]] {
  const parts: string[] = [];
  const ranges: [number, number][] = [];
  let at = 0;
  let open: number | null = null;
  for (const ch of marked) {
    if (ch === START) {
      open = at;
    } else if (ch === STOP) {
      const start = open;
      open = null;
      if (start !== null && start < at) ranges.push([start, at]);
    } else {
      parts.push(ch);
      at = Math.min(at + 1, U32_MAX);
    }
  }
  return [parts.join(""), ranges];
}

/** Ranges into `title`; none when the marked text is not exactly the title. */
export function titleRanges(marked: string, title: string): [number, number][] {
  const [text, ranges] = unmark(marked);
  return text === title ? ranges : [];
}

/** A snippet only when something in it is highlighted. */
export function snippet(marked: string): Snippet | null {
  const [text, highlights] = unmark(marked);
  return highlights.length > 0 ? { text, highlights } : null;
}

/** `q` without negated terms (`-word`, `-"a phrase"`), so the highlighter marks only wanted words. */
export function positive(q: string): string {
  const chars = [...q];
  let out = "";
  let i = 0;
  let quoted = false;
  let atStart = true;
  while (i < chars.length) {
    const ch = chars[i] ?? "";
    i += 1;
    const next = chars[i];
    if (!quoted && atStart && ch === "-" && next !== undefined && !/\s/.test(next)) {
      i = skipTerm(chars, i);
      continue;
    }
    quoted = quoted !== (ch === '"');
    atStart = /\s/.test(ch);
    out += ch;
  }
  return out;
}

// Returns the index past the skipped term: a quoted phrase up to and with its closing quote, else a word.
function skipTerm(chars: string[], from: number): number {
  let i = from;
  if (chars[i] === '"') {
    i += 1;
    while (i < chars.length) {
      const c = chars[i];
      i += 1;
      if (c === '"') return i;
    }
    return i;
  }
  while (i < chars.length && !/\s/.test(chars[i] ?? "")) i += 1;
  return i;
}

/** The typo text: plain queries (no phrase, no negation) of 3+ characters outside `in=body`. */
export function fuzzy(q: string, scope: In): string | null {
  const plain = !q.includes('"') && !q.split(/\s+/).some((word) => word.startsWith("-"));
  const long = charCount(q) >= FUZZY_MIN_CHARS;
  return plain && long && scope !== In.Body ? q : null;
}
