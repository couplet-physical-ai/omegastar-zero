// Pre-pass: hides directive syntax and block-id comments from pulldown-cmark behind `MARKER index MARKER`
// sentinels; the input's own `MARKER`s are escaped as item 0, so no character is reserved (PUA-safe).
//
// `Pre.map` and `Pre.original` use UTF-8 byte offsets for pulldown-cmark. Other string ranges use UTF-16 units.
import { Options } from "../../cmark/mod.ts";
import { parseU64, trim as trimRs, utf8, utf8Len } from "../../rs.ts";
import { MAX_TEXT } from "../../limits.ts";
import type { Carrier, Dir } from "../syntax.ts";
import * as guard from "./guard.ts";
import * as rewriteMod from "./rewrite.ts";

export { MAX_COLS } from "./guard.ts";

/** The sentinel delimiter (supplementary private use; any character would do, since occurrences are escaped). */
const MARKER = "\u{10FFFD}";
/** How a `MARKER` of the input is written: item 0, whose source is the character itself. */
const ESCAPED = "\u{10FFFD}0\u{10FFFD}";
/** Inputs are cut here (bytes): twice the text a document may hold leaves room for markup. */
const MAX_INPUT = 2 * MAX_TEXT;

/** The pulldown-cmark extensions of the dialect. */
export function options(): number {
  return (
    Options.ENABLE_TABLES |
    Options.ENABLE_TASKLISTS |
    Options.ENABLE_STRIKETHROUGH |
    Options.ENABLE_MATH |
    Options.ENABLE_GFM
  );
}

/** What a sentinel stands for. */
export type Kind =
  | { kind: "Open"; dir: Dir }
  | { kind: "Close" }
  | { kind: "Leaf"; dir: Dir }
  | { kind: "Inline"; dir: Dir }
  | { kind: "Carrier"; carrier: Carrier }
  /** A `MARKER` character of the input. */
  | { kind: "Literal" };

export class Item {
  constructor(
    public source: string,
    public kind: Kind,
    /** Written as `<!--sentinel-->` on its own line. */
    public block: boolean,
  ) {}

  /** Inline directives are written between quotes, so they never glue to a word for emphasis rules. */
  quoted(): boolean {
    return !this.block && this.kind.kind !== "Literal";
  }
}

/** A run of text or one sentinel. */
export type Piece = { kind: "Text"; text: string } | { kind: "Item"; index: number };

/** `floor_char_boundary(max)` of `s` as a unit offset (`s.length` when it fits). */
function floorUnits(s: string, max: number): number {
  let b = 0;
  for (let i = 0; i < s.length; ) {
    const c = s.charCodeAt(i);
    let w = 3;
    let u = 1;
    if (c < 0x80) w = 1;
    else if (c < 0x800) w = 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        w = 4;
        u = 2;
      }
    }
    if (b + w > max) return i;
    b += w;
    i += u;
  }
  return s.length;
}

export function prepare(md: string): Pre {
  const cut = md.length * 3 > MAX_INPUT ? md.slice(0, floorUnits(md, MAX_INPUT)) : md;
  let text = cut.includes("\r") ? cut.replaceAll("\r\n", "\n").replaceAll("\r", "\n") : cut;
  text = guard.tables(text) ?? text;
  if (text.includes(MARKER)) text = text.replaceAll(MARKER, ESCAPED);
  const exact = text === md;
  const literal = new Item(MARKER, { kind: "Literal" }, false);
  const r = rewriteMod.rewrite(text, MARKER, literal);
  return new Pre(r.text, r.items, r.map, exact);
}

/** `s` with escaped markers turned back into the character (directive labels, attributes, sources). */
export function unescape(s: string): string {
  return s.includes(MARKER) ? s.replaceAll(ESCAPED, MARKER) : s;
}

/** Restores markers in place in the pre-pass's pairs. */
function unescapePairs(pairs: [string, string][]): [string, string][] {
  for (const p of pairs) {
    p[0] = unescape(p[0]);
    p[1] = unescape(p[1]);
  }
  return pairs;
}

function unescapeDir(d: Dir): Dir {
  d.label = d.label === undefined ? undefined : unescape(d.label);
  d.attrs = unescapePairs(d.attrs);
  return d;
}

/**
 * A parsed sentinel with input markers restored in every label, attribute and id. The pre-pass owns its fresh `kind`
 * value; restore it in place and return it.
 */
export function unescapeKind(kind: Kind): Kind {
  switch (kind.kind) {
    case "Open":
    case "Leaf":
    case "Inline":
      unescapeDir(kind.dir);
      return kind;
    case "Carrier": {
      const ids = kind.carrier.ids;
      for (let i = 0; i < ids.length; i++) ids[i] = unescape(ids[i] as string);
      unescapePairs(kind.carrier.attrs);
      return kind;
    }
    default:
      return kind;
  }
}

/** The rewritten markdown and the sentinel table. */
export class Pre {
  private bytes: Uint8Array | undefined = undefined;

  constructor(
    public text: string,
    public items: Item[],
    /**
     * (byte offset in `text`, byte offset in the input) after each sentinel, as flat pairs; empty when the input
     * itself was changed.
     */
    private readonly map: number[],
    private readonly exact: boolean,
  ) {}

  /** `text` as UTF-8 (pulldown-cmark's offsets index it). */
  textBytes(): Uint8Array {
    this.bytes ??= utf8(this.text);
    return this.bytes;
  }

  /** `text.len()` in bytes. */
  textLen(): number {
    return this.bytes === undefined ? utf8Len(this.text) : this.bytes.length;
  }

  /** `text.get(start..end) == Some(s)` for an ASCII `s`. */
  sliceIs(start: number, end: number, s: string): boolean {
    if (end - start !== s.length || start < 0) return false;
    const b = this.textBytes();
    if (end > b.length) return false;
    for (let i = 0; i < s.length; i++) if (b[start + i] !== s.charCodeAt(i)) return false;
    return true;
  }

  /** The input offset of `off` in `text` (outside sentinels); `undefined` when the pre-pass changed the input. */
  original(off: number): number | undefined {
    if (!this.exact) return undefined;
    let lo = 0;
    let hi = this.map.length / 2;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((this.map[2 * mid] as number) <= off) lo = mid + 1;
      else hi = mid;
    }
    const out = lo > 0 ? (this.map[2 * lo - 2] as number) : 0;
    const input = lo > 0 ? (this.map[2 * lo - 1] as number) : 0;
    if (off < out) return undefined;
    return input + (off - out);
  }

  /** Splits `s` into text and sentinels. */
  /** Whether `s` may hold a sentinel (it holds the marker); `pieces` of any other `s` is `s` alone. */
  mayHoldSentinel(s: string): boolean {
    return s.includes(MARKER);
  }

  pieces(s: string): Piece[] {
    const out: Piece[] = [];
    let rest = 0;
    for (;;) {
      const found = this.nextSentinel(s, rest);
      if (found === undefined) break;
      const [beforeEnd, index, after] = found;
      if (beforeEnd > rest) out.push({ kind: "Text", text: s.slice(rest, beforeEnd) });
      out.push({ kind: "Item", index });
      rest = after;
    }
    if (rest < s.length) out.push({ kind: "Text", text: s.slice(rest) });
    return out;
  }

  /** The sentinel `s` starts with and the text after it. */
  leading(s: string): [number, string] | undefined {
    const found = this.nextSentinel(s, 0);
    if (found === undefined || found[0] !== 0) return undefined;
    return [found[1], s.slice(found[2])];
  }

  /**
   * The next sentinel in `s[start..]`: the text boundary before it, its index, and the boundary after it as unit
   * offsets. For inline sentinels, the after offset includes the quotes.
   */
  private nextSentinel(s: string, start: number): [number, number, number] | undefined {
    const m = MARKER;
    let from = start;
    for (;;) {
      const at = s.indexOf(m, from);
      if (at < 0) return undefined;
      const digitsAt = at + m.length;
      let n = 0;
      while (digitsAt + n < s.length) {
        const c = s.charCodeAt(digitsAt + n);
        if (c < 0x30 || c > 0x39) break;
        n++;
      }
      const tail = digitsAt + n;
      const idx = n > 0 ? digitIndex(s.slice(digitsAt, tail), this.items.length) : undefined;
      if (idx !== undefined && s.startsWith(m, tail)) {
        let after = tail + m.length;
        const quoted = this.items[idx]?.quoted() ?? false;
        let before = at;
        if (quoted && before > start && s.charCodeAt(before - 1) === 0x27) before--;
        if (quoted && s.charCodeAt(after) === 0x27) after++;
        return [before, idx, after];
      }
      from = at + m.length;
    }
  }

  /** Replaces each sentinel in `s` with its original source and removes block-sentinel comment wrappers. */
  restore(s: string): string {
    if (!s.includes(MARKER)) return s;
    const out = new Parts();
    let wrapped = false;
    for (const p of this.pieces(s)) {
      if (p.kind === "Text") {
        out.push(wrapped && p.text.startsWith("-->") ? p.text.slice(3) : p.text);
      } else {
        wrapped = this.restoreItem(p.index, out);
      }
    }
    return out.join();
  }

  /** Appends item `i`'s source, dropping the `<!--` of a block sentinel; true when that happened. */
  private restoreItem(i: number, out: Parts): boolean {
    const item = this.items[i];
    if (item === undefined) return false;
    const wrapped = item.block && out.endsWith("<!--");
    if (wrapped) out.truncateEnd(4);
    out.push(item.source);
    return wrapped;
  }

  /** The block sentinel an HTML block consists of. */
  blockItem(html: string): Item | undefined {
    const plain = plainBlockSentinel(html, this.items.length);
    if (plain !== undefined) {
      const it = plain < 0 ? undefined : this.items[plain];
      return it?.block ? it : undefined;
    }
    const t = trimRs(html);
    if (!t.startsWith("<!--")) return undefined;
    const rest = t.slice(4);
    if (!rest.endsWith("-->")) return undefined;
    const inner = rest.slice(0, -3);
    const pieces = this.pieces(inner);
    const only = pieces[0];
    if (pieces.length !== 1 || only === undefined || only.kind !== "Item") return undefined;
    const it = this.items[only.index];
    return it?.block ? it : undefined;
  }
}

/**
 * `html` is exactly `<!--`, a sentinel and `-->`, optionally followed by one newline. Return the item index, or `-1`
 * when it is out of range. Other shapes return `undefined` and use the general parser.
 * This path avoids slice allocations.
 */
function plainBlockSentinel(html: string, len: number): number | undefined {
  let end = html.length;
  if (end > 0 && html.charCodeAt(end - 1) === 0x0a) end--;
  const m = MARKER;
  if (!html.startsWith("<!--") || !html.startsWith(m, 4)) return undefined;
  const digitsAt = 4 + m.length;
  let i = digitsAt;
  while (i < end && html.charCodeAt(i) >= 0x30 && html.charCodeAt(i) <= 0x39) i++;
  if (i === digitsAt || i + m.length + 3 !== end || !html.startsWith(m, i) || !html.startsWith("-->", i + m.length)) {
    return undefined;
  }
  // `digit_index`: zeros aside, more than 15 digits never names an item
  let z = digitsAt;
  while (z < i - 1 && html.charCodeAt(z) === 0x30) z++;
  if (i - z > 15) return -1;
  let v = 0;
  for (let k = z; k < i; k++) v = v * 10 + (html.charCodeAt(k) - 0x30);
  return v < len ? v : -1;
}

/** `digits.parse::<usize>().ok().filter(|&i| i < len)` for a non-empty run of ASCII digits. */
function digitIndex(digits: string, len: number): number | undefined {
  let i = 0;
  while (i < digits.length - 1 && digits.charCodeAt(i) === 0x30) i++;
  const significant = digits.slice(i);
  // A long run of digits (zeros aside) overflows `usize` or exceeds every table: skip the big parse.
  if (significant.length > 15) return undefined;
  const v = parseU64(significant);
  return v !== undefined && v < len ? v : undefined;
}

/** A string built from parts, with the end-of-string checks `restore` needs (no quadratic flattening). */
class Parts {
  private readonly parts: string[] = [];

  push(s: string): void {
    if (s !== "") this.parts.push(s);
  }

  endsWith(suffix: string): boolean {
    let need = suffix;
    for (let i = this.parts.length - 1; i >= 0 && need !== ""; i--) {
      const p = this.parts[i] as string;
      if (p.length >= need.length) return p.endsWith(need);
      if (!need.endsWith(p)) return false;
      need = need.slice(0, need.length - p.length);
    }
    return need === "";
  }

  truncateEnd(n: number): void {
    let left = n;
    while (left > 0 && this.parts.length > 0) {
      const p = this.parts.pop() as string;
      if (p.length > left) {
        this.parts.push(p.slice(0, p.length - left));
        left = 0;
      } else {
        left -= p.length;
      }
    }
  }

  join(): string {
    return this.parts.join("");
  }
}
