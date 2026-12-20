// The line rewriter: block directives and block-id comments become `<!--sentinel-->` lines, inline directives
// `'sentinel'`. Code and raw HTML spans (from a first parse) are left as they are.
//
// Port note: span offsets (`Ranges`), input offsets and the offset map are UTF-8 bytes, as pulldown-cmark reports
// them; positions inside one line are UTF-16 units, converted with `Utf8Index`.
import { Parser } from "../../cmark/mod.ts";
import { fromUtf8, isAlphanumeric, trim, utf8, utf8Len } from "../../rs.ts";
import * as syntax from "../syntax.ts";
import { Shortcodes } from "../syntax.ts";
import { Item, type Kind, options, unescape, unescapeKind } from "./mod.ts";

/** The rewritten text, its sentinel table and offset map. */
export interface Rewritten {
  text: string;
  items: Item[];
  /** (byte offset in the output, byte offset in the input) right after each sentinel, as flat pairs. */
  map: number[];
}

/** Rust `str::split_inclusive('\n')`. */
export function* splitInclusive(text: string): Generator<string> {
  let i = 0;
  while (i < text.length) {
    const j = text.indexOf("\n", i);
    if (j < 0) {
      yield text.slice(i);
      return;
    }
    yield text.slice(i, j + 1);
    i = j + 1;
  }
}

/** Every unit of `s` is ASCII. */
function isAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) return false;
  return true;
}

/** UTF-16 offset ↔ UTF-8 byte offset of one string, O(1) one way and O(log n) the other. */
export class Utf8Index {
  /** Byte offset of each unit offset (`undefined` for an ASCII string, where both are equal). */
  private readonly prefix: Uint32Array | undefined;
  /** The UTF-8 length. */
  readonly bytes: number;

  constructor(s: string) {
    const n = s.length;
    if (isAscii(s)) {
      this.prefix = undefined;
      this.bytes = n;
      return;
    }
    const prefix = new Uint32Array(n + 1);
    let b = 0;
    for (let i = 0; i < n; ) {
      prefix[i] = b;
      const c = s.charCodeAt(i);
      if (c < 0x80) {
        b += 1;
        i += 1;
      } else if (c < 0x800) {
        b += 2;
        i += 1;
      } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < n) {
        const d = s.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) {
          b += 4;
          prefix[i + 1] = b;
          i += 2;
        } else {
          b += 3;
          i += 1;
        }
      } else {
        b += 3;
        i += 1;
      }
    }
    prefix[n] = b;
    this.prefix = prefix;
    this.bytes = b;
  }

  /** The byte offset of unit offset `u` (a char boundary). */
  byteAt(u: number): number {
    return this.prefix === undefined ? u : (this.prefix[u] as number);
  }

  /** The unit offset of the char boundary at or before byte offset `b` (`floor_char_boundary`). */
  unitFloor(b: number): number {
    const p = this.prefix;
    if (p === undefined) return Math.min(b, this.bytes);
    let lo = 0;
    let hi = p.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if ((p[mid] as number) <= b) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
}

/** Rewrites `text` with `marker`; item 0 is `first` (the escaped marker). */
export function rewrite(text: string, marker: string, first: Item): Rewritten {
  const [ranges, textLines] = settled(text);
  const w = new Rewriter(text, marker, ranges, textLines, [first]);
  let at = 0;
  let u = 0;
  for (const line of splitInclusive(text)) {
    w.line(line, u, at);
    at += utf8Len(line);
    u += line.length;
  }
  return { text: w.finish(), items: w.items, map: w.map };
}

/**
 * The first parse runs at most this many rounds.
 * Each round reads directive lines outside code and raw HTML as blocks.
 * That can expose nested directives previously inside a span, one nesting level per round.
 */
const ROUNDS = 8;

/**
 * The first parse's spans as the second sees the text: a block-directive line outside a span is a one-line block
 * (`11. x` after `:::panel` starts a list), redone until settled; lines unsettled after the last round stay text.
 */
function settled(text: string): [Ranges, number[]] {
  const lines = directiveLines(text);
  let ranges = Ranges.of(text);
  const n = lines.at.length;
  const block = new Uint8Array(n);
  let bytes: Uint8Array | undefined;
  for (let round = 0; round < ROUNDS; round++) {
    let grew = false;
    for (let i = 0; i < n; i++) {
      if (block[i] === 0 && ranges.at(lines.at[i] as number) === undefined) {
        block[i] = 1;
        grew = true;
      }
    }
    if (!grew) break;
    bytes ??= utf8(text);
    ranges = Ranges.of(asBreaks(bytes, lines, block));
  }
  const textLines: number[] = [];
  for (let i = 0; i < n; i++) {
    const at = lines.at[i] as number;
    if (block[i] === 0 && ranges.at(at) === undefined) textLines.push(at);
  }
  return [ranges, textLines];
}

/** The lines that are block directives (a fence or a leaf): byte offset and byte length of each one's content. */
interface DirectiveLines {
  at: number[];
  len: number[];
}

function directiveLines(text: string): DirectiveLines {
  const out: DirectiveLines = { at: [], len: [] };
  let at = 0;
  for (const line of splitInclusive(text)) {
    const body = line.endsWith("\n") ? line.slice(0, -1) : line;
    const plen = containerPrefix(body)[0];
    const content = body.slice(plen);
    if (syntax.fence(content) !== undefined || syntax.leaf(content) !== undefined) {
      out.at.push(at + plen);
      out.len.push(utf8Len(content));
    }
    at += utf8Len(line);
  }
  return out;
}

/**
 * `text` with the marked lines' content as `_`s: a thematic break of the same length (never a heading underline,
 * never a list item like `* ***`).
 */
function asBreaks(bytes: Uint8Array, lines: DirectiveLines, block: Uint8Array): string {
  const out = bytes.slice();
  for (let i = 0; i < lines.at.length; i++) {
    const at = lines.at[i] as number;
    const len = lines.len[i] as number;
    if (block[i] === 1 && at + len <= out.length) out.fill(0x5f, at, at + len);
  }
  return fromUtf8(out);
}

/** Byte spans of code (true) and raw HTML (false) from a first parse, sorted and disjoint. */
class Ranges {
  constructor(readonly v: [number, number, boolean][]) {}

  static of(text: string): Ranges {
    const v: [number, number, boolean][] = [];
    // `into_offset_iter()`, read through `next()` and the parser's last range (no tuple per event).
    const parser = Parser.newExt(text, options());
    // only kinds and ranges are read
    parser.stream(true);
    for (;;) {
      const ev = parser.next();
      if (ev === undefined) break;
      let code: boolean;
      switch (ev.kind) {
        case "Start":
          if (ev.tag.kind === "CodeBlock") code = true;
          else if (ev.tag.kind === "HtmlBlock") code = false;
          else continue;
          break;
        case "Code":
        case "InlineMath":
        case "DisplayMath":
          code = true;
          break;
        case "InlineHtml":
          code = false;
          break;
        default:
          continue;
      }
      v.push([parser.lastStart, parser.lastEnd, code]);
    }
    v.sort((a, b) => a[0] - b[0]);
    return new Ranges(v);
  }

  /**
   * Finds spans after a line's block-id comment that the first parse treated as HTML.
   * Parses the remainder alone after a letter, making it inline text.
   * Returns spans as input offsets; `seg` starts at `abs`.
   */
  static afterComment(seg: string, abs: number): Ranges {
    let lead = 0;
    while (lead < seg.length && (seg.charCodeAt(lead) === 0x20 || seg.charCodeAt(lead) === 0x09)) lead++;
    const shift = (x: number): number => Math.max(0, x + abs + lead - 1);
    const local = Ranges.of(`x${seg.slice(lead)}`);
    return new Ranges(local.v.map(([s, e, code]) => [shift(s), shift(e), code]));
  }

  /** `Some(is_code)` when `pos` lies in a span. */
  at(pos: number): boolean | undefined {
    // partition_point(|r| r.0 <= pos)
    let lo = 0;
    let hi = this.v.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((this.v[mid] as [number, number, boolean])[0] <= pos) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) return undefined;
    const r = this.v[lo - 1] as [number, number, boolean];
    return pos < r[1] ? r[2] : undefined;
  }

  codeOverlaps(start: number, end: number): boolean {
    // partition_point(|r| r.1 <= start)
    let lo = 0;
    let hi = this.v.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((this.v[mid] as [number, number, boolean])[1] <= start) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < this.v.length; i++) {
      const r = this.v[i] as [number, number, boolean];
      if (!(r[0] < end)) break;
      if (r[2]) return true;
    }
    return false;
  }
}

/** Which sentinel stands in for a source span. */
type Sentinel = "Block" | "Inline";

/** What comes before a line's content. */
type Lead = "Marker" | "Plain";

const CLOSE: Kind = { kind: "Close" };

/** Shared kinds of directives without a label or attributes, by sentinel kind and directive name. */
const PLAIN: Record<"Open" | "Leaf" | "Inline", Map<string, Kind>> = {
  Open: new Map(),
  Leaf: new Map(),
  Inline: new Map(),
};

/**
 * `kind`, or an equal shared one when it carries nothing of its own (a close, or a directive with no label and no
 * attributes). Port addition: the sentinel table is read only, so equal kinds need not be copies.
 */
function shared(kind: Kind): Kind {
  if (kind.kind === "Close") return CLOSE;
  if (kind.kind !== "Open" && kind.kind !== "Leaf" && kind.kind !== "Inline") return kind;
  const d = kind.dir;
  if (d.label !== undefined || d.attrs.length > 0) return kind;
  const byName = PLAIN[kind.kind];
  const found = byName.get(d.kind);
  if (found !== undefined) return found;
  // the names come from the directive tables; the cap only guards the cache
  if (byName.size < 256) byName.set(d.kind, kind);
  return kind;
}

/** The unit offset of the first `:`, `@` or `[` at or after `from` in `s`, -1 when there is none. */
function directiveStart(s: string, from: number): number {
  for (let i = from; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x3a || c === 0x40 || c === 0x5b) return i;
  }
  return -1;
}

/**
 * Port note: the output is the input with the sentinels' sources replaced, so the rewriter copies the unchanged text
 * between replacements in one slice each instead of line by line.
 */
class Rewriter {
  private readonly out: string[] = [];
  /** Unit and byte offsets in the input up to which the output is written. */
  private doneU = 0;
  private doneB = 0;
  /** The output's length in bytes. */
  private outB = 0;
  map: number[] = [];

  constructor(
    private readonly text: string,
    private readonly marker: string,
    private ranges: Ranges,
    /** Directive lines (content offsets, sorted) the first parse never settled: they stay text. */
    private readonly textLines: number[],
    readonly items: Item[],
  ) {}

  /** The rewritten text. */
  finish(): string {
    if (this.doneU === 0) return this.text;
    if (this.doneU < this.text.length) this.out.push(this.text.slice(this.doneU));
    return this.out.join("");
  }

  /** One line (with its `\n`) starting at unit offset `u` and byte offset `at` of the input. */
  line(line: string, u: number, at: number): void {
    const body = line.endsWith("\n") ? line.slice(0, -1) : line;
    const [plen, afterMarker] = containerPrefix(body);
    const content = body.slice(plen);
    if (!this.block(content, u + plen, at + plen)) {
      this.content(content, u + plen, at + plen, afterMarker ? "Marker" : "Plain");
    }
  }

  private block(content: string, u: number, abs: number): boolean {
    if (this.ranges.at(abs) !== undefined || binarySearch(this.textLines, abs)) return false;
    let kind: Kind;
    const f = syntax.fence(content);
    if (f !== undefined) {
      kind = f === null ? { kind: "Close" } : { kind: "Open", dir: f };
    } else {
      const l = syntax.leaf(content);
      if (l === undefined) return false;
      kind = { kind: "Leaf", dir: l };
    }
    this.sentinel(content, kind, "Block", u, abs, abs + utf8Len(content));
    return true;
  }

  private content(content: string, u: number, abs: number, afterMarker: Lead): void {
    const found = this.ranges.at(abs) === true ? undefined : syntax.carrier(content);
    if (found === undefined) {
      this.inline(content, u, abs);
      return;
    }
    const [carrier, len] = found;
    const comment = content.slice(0, len);
    const rest = content.slice(len);
    if (trim(rest) === "" && afterMarker === "Plain") {
      this.sentinel(content, { kind: "Carrier", carrier }, "Block", u, abs, abs + utf8Len(content));
      return;
    }
    const lenB = utf8Len(comment);
    this.sentinel(comment, { kind: "Carrier", carrier }, "Inline", u, abs, abs + lenB);
    const line = this.ranges;
    this.ranges = Ranges.afterComment(rest, abs + lenB);
    this.inline(rest, u + len, abs + lenB);
    this.ranges = line;
  }

  /** Inline directives in one line; a work budget keeps adversarial lines linear (the rest stays text). */
  private inline(seg: string, u: number, abs: number): void {
    const idx = new Utf8Index(seg);
    let from = 0;
    let budget = 16 * idx.bytes + 65_536;
    for (;;) {
      if (budget <= 0) break;
      const p = directiveStart(seg, from);
      if (p < 0) break;
      from = p + 1;
      const window = windowEnd(idx, p);
      const found = this.directiveAt(seg, window, p, abs, idx);
      if (found === undefined) {
        budget = Math.max(0, budget - attemptCost(seg, p, window, idx));
        continue;
      }
      const [dir, len] = found;
      const source = seg.slice(p, p + len);
      this.sentinel(source, { kind: "Inline", dir }, "Inline", u + p, abs + idx.byteAt(p), abs + idx.byteAt(p + len));
      from = p + len;
    }
  }

  /** A directive at `p` within `seg[..window]`. */
  private directiveAt(
    seg: string,
    window: number,
    p: number,
    abs: number,
    idx: Utf8Index,
  ): [syntax.Dir, number] | undefined {
    let backslashes = 0;
    while (p - backslashes - 1 >= 0 && seg.charCodeAt(p - backslashes - 1) === 0x5c) backslashes++;
    const escaped = backslashes % 2 === 1;
    const glued = p > 0 && gluedChar(lastChar(seg, p));
    const pB = idx.byteAt(p);
    const inSpan = this.ranges.at(abs + pB) !== undefined;
    if (escaped || inSpan) return undefined;
    const c = seg.charCodeAt(p);
    // `mention_link` needs `@[` or `[@`: skip the slice for every other bracket or at sign
    if (c !== 0x3a && (p + 1 >= window || seg.charCodeAt(p + 1) !== (c === 0x40 ? 0x5b : 0x40))) return undefined;
    const at = seg.slice(p, window);
    const found = c === 0x3a ? syntax.inline(at, Shortcodes.from(!glued)) : syntax.mentionLink(at);
    if (found === undefined) return undefined;
    const [, len] = found;
    return this.ranges.codeOverlaps(abs + pB, abs + idx.byteAt(p + len)) ? undefined : found;
  }

  /**
   * `source` starts at unit offset `u` and byte offset `start`, and ends at byte offset `end`.
   * Writes the text since the last sentinel, then the sentinel.
   */
  private sentinel(source: string, kind: Kind, block: Sentinel, u: number, start: number, end: number): void {
    const idx = this.items.length;
    const m = this.marker;
    if (u > this.doneU) this.out.push(this.text.slice(this.doneU, u));
    this.outB += start - this.doneB;
    const s = block === "Block" ? `<!--${m}${idx}${m}-->` : `'${m}${idx}${m}'`;
    this.out.push(s);
    this.outB += utf8Len(s);
    this.doneU = u + source.length;
    this.doneB = end;
    this.map.push(this.outB, end);
    this.items.push(new Item(unescape(source), shared(unescapeKind(kind)), block === "Block"));
  }
}

function binarySearch(v: number[], x: number): boolean {
  let lo = 0;
  let hi = v.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const y = v[mid] as number;
    if (y === x) return true;
    if (y < x) lo = mid + 1;
    else hi = mid;
  }
  return false;
}

/** The char that ends `s[..p]`. */
function lastChar(s: string, p: number): string {
  const c = s.charCodeAt(p - 1);
  if (c >= 0xdc00 && c <= 0xdfff && p >= 2) {
    const h = s.charCodeAt(p - 2);
    if (h >= 0xd800 && h <= 0xdbff) return s.slice(p - 2, p);
  }
  return s.charAt(p - 1);
}

function gluedChar(c: string): boolean {
  return isAlphanumeric(c) || c === ":";
}

/** How far a directive starting at `p` may reach (a char boundary, as a unit offset). */
function windowEnd(idx: Utf8Index, p: number): number {
  return idx.unitFloor(Math.min(idx.byteAt(p) + syntax.MAX_SPAN, idx.bytes));
}

/** What a failed attempt may have scanned (bytes): the name, plus the window when a label or attributes followed. */
function attemptCost(seg: string, p: number, window: number, idx: Utf8Index): number {
  let name = 0;
  while (p + 1 + name < window) {
    const c = seg.charCodeAt(p + 1 + name);
    const ok = (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x2d;
    if (!ok) break;
    name++;
  }
  const next = p + 1 + name < window ? seg.charCodeAt(p + 1 + name) : -1;
  if (next === 0x5b || next === 0x7b) return idx.byteAt(window) - idx.byteAt(p);
  return name + 1;
}

/** Length of the blockquote/list-marker prefix of a line, and whether it ended with a list (or task) marker. */
export function containerPrefix(line: string): [number, boolean] {
  let i = 0;
  let after = false;
  for (;;) {
    i += spacesAt(line, i);
    if (line.charCodeAt(i) === 0x3e) {
      i += 1;
      after = false;
      continue;
    }
    const n = listMarker(line, i);
    if (n === undefined) break;
    i += n;
    after = true;
  }
  if (after) {
    const n = taskMarker(line, i);
    if (n !== undefined) {
      i += n;
      i += spacesAt(line, i);
    }
  }
  return [i, after];
}

function spacesAt(s: string, i: number): number {
  let n = 0;
  while (i + n < s.length) {
    const c = s.charCodeAt(i + n);
    if (c !== 0x20 && c !== 0x09) break;
    n++;
  }
  return n;
}

function isDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

/** `-`, `+`, `*` or `1.`/`1)` followed by a space or tab. */
function listMarker(s: string, i: number): number | undefined {
  let digits = 0;
  while (digits < 9 && i + digits < s.length && isDigit(s.charCodeAt(i + digits))) digits++;
  const c = i + digits < s.length ? s.charCodeAt(i + digits) : -1;
  let n: number;
  if ((c === 0x2e || c === 0x29) && digits > 0) n = digits + 1;
  else if ((c === 0x2d || c === 0x2b || c === 0x2a) && digits === 0) n = 1;
  else return undefined;
  const after = i + n < s.length ? s.charCodeAt(i + n) : -1;
  return after === 0x20 || after === 0x09 ? n : undefined;
}

function taskMarker(s: string, i: number): number | undefined {
  const three = s.slice(i, i + 3);
  const ok = (three === "[ ]" || three === "[x]" || three === "[X]") && (s.charCodeAt(i + 3) === 0x20 || s.charCodeAt(i + 3) === 0x09);
  return ok ? 3 : undefined;
}
