// Plain-text URL detection: only explicit http(s) URLs are links, and the
// punctuation a sentence wraps around a link stays text ("see https://x.y/z." links `…/z`).
import { parseHttpUrl } from "./url";

export type TextSegment = { kind: "text"; text: string } | { kind: "url"; text: string; href: string };

const URL_RE = /https?:\/\/[^\s<>"'`\u00a0\u2018\u2019\u201c\u201d]+/gi;
const TRAILING_PUNCT = /[.,;:!?…]+$/;
const PAIRS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

function count(text: string, char: string): number {
  let total = 0;
  for (const c of text) if (c === char) total += 1;
  return total;
}

/** Strip sentence punctuation and unbalanced closing brackets off the end. */
export function trimUrl(candidate: string): string {
  let url = candidate;
  for (;;) {
    const before = url;
    url = url.replace(TRAILING_PUNCT, "");
    const last = url.charAt(url.length - 1);
    const open = PAIRS[last];
    if (open !== undefined && count(url, last) > count(url, open)) url = url.slice(0, -1);
    if (url === before) return url;
  }
}

function usable(raw: string): boolean {
  const url = parseHttpUrl(raw);
  return !!url && (url.hostname.includes(".") || url.hostname === "localhost");
}

/** The URL a match stands for, or null (a scheme glued to a word is not a link unless `glued`). */
function urlAt(text: string, start: number, found: string, glued: boolean): string | null {
  if (!glued && start > 0 && /[\p{L}\p{N}_]/u.test(text.charAt(start - 1))) return null;
  const raw = trimUrl(found);
  return usable(raw) ? raw : null;
}

/** Text and URL runs (`glued`: also split a scheme glued to a word); joining every `text` gives back the input. */
export function linkifySegments(text: string, options: { glued?: boolean } = {}): TextSegment[] {
  if (!text || !/https?:\/\//i.test(text)) return text ? [{ kind: "text", text }] : [];
  const out: TextSegment[] = [];
  let position = 0;
  for (const match of text.matchAll(URL_RE)) {
    const start = match.index ?? 0;
    const raw = urlAt(text, start, match[0], !!options.glued);
    if (!raw) continue;
    if (start > position) out.push({ kind: "text", text: text.slice(position, start) });
    out.push({ kind: "url", text: raw, href: raw });
    position = start + raw.length;
  }
  if (position < text.length) out.push({ kind: "text", text: text.slice(position) });
  return out;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
