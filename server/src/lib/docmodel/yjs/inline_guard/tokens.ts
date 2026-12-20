// Count real markers in markdown or HTML by block id using the parser. Place token `k` after occurrence `k`, then
// parse with and without the marker. Real markers are skipped, so token positions agree; typed lookalikes do not.
import type { Node } from "../../model.ts";
import { charCount } from "../../rs.ts";
import { Marks } from "../inline_guard.ts";

/** Token = `OPEN body SEP k CLOSE`; `OPEN` only starts one, so tokens never overlap (the prefix is unbordered). */
const OPEN = "\u{10FFF0}";
const SEP = "\u{10FFF1}";
const CLOSE = "\u{10FFF2}";
/** Body digits (U+10FFFD is the markdown scanner's own marker, so it is left out). */
const DIGITS: readonly string[] = [
  "\u{10FFF3}",
  "\u{10FFF4}",
  "\u{10FFF5}",
  "\u{10FFF6}",
  "\u{10FFF7}",
  "\u{10FFF8}",
  "\u{10FFF9}",
  "\u{10FFFA}",
  "\u{10FFFB}",
  "\u{10FFFC}",
];
const DIGIT_SET: ReadonlySet<string> = new Set(DIGITS);
/** Longest body tried: a body of 8 digits outnumbers the windows any input the reader takes can hold. */
const MAX_BODY = 8;
/** `usize::MAX`, as the token bound of a scan that only measures. */
const USIZE_MAX = 2n ** 64n - 1n;
/** `usize::MAX` as a length: no textblock is that long, so no hint ever fits it. */
const NO_LENGTH = Number(USIZE_MAX);

/**
 * Where token `k` reads: its block id and the character count since the previous token.
 * Also records its unit offset when the textblock owns the id.
 */
interface Spot {
  id: string;
  before: number;
  offset: number | undefined;
}
/** Spots by token number (`usize` in Rust: a bigint so that any written number keeps its exact value). */
type Spots = Map<bigint, Spot>;

/**
 * The real occurrences of `marker` in `md` (read by `parse`) per block id (`""`: outside any block), their unit
 * offsets, and every block id it writes. `failed` when no token could be placed or one was faked.
 */
export function count(md: string, marker: string, parse: (s: string) => Node): Marks {
  const plain = parse(md);
  const marks = new Marks();
  ids(plain, marks);
  const n = md.split(marker).length - 1;
  if (n === 0) return marks;
  const p = tokenPrefix(md, plain);
  if (p === undefined) {
    marks.failed = true;
    return marks;
  }
  const without = parse(tagged(md, marker, p, "Drop"));
  const a = spots(parse(tagged(md, marker, p, "Keep")), p, BigInt(n));
  const b = spots(without, p, BigInt(n));
  if (a === undefined || b === undefined) {
    marks.failed = true;
    return marks;
  }
  for (const [k, spot] of a) {
    const real = b.get(k);
    if (real === undefined || real.id !== spot.id || real.before !== spot.before) continue;
    marks.perId.set(spot.id, (marks.perId.get(spot.id) ?? 0) + 1);
    if (real.offset !== undefined) {
      let v = marks.at.get(real.id);
      if (v === undefined) {
        v = [];
        marks.at.set(real.id, v);
      }
      v.push(real.offset);
    }
  }
  for (const v of marks.at.values()) v.sort((x, y) => x - y);
  marks.len = lengths(without, p);
  return marks;
}

/** Units of each id'd textblock's content without the tokens (to tell whether a hint fits the written block). */
function lengths(root: Node, prefix: string): Map<string, number> {
  const out = new Map<string, number>();
  const stack: Node[] = [root];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    const id = n.blockId();
    if (id !== undefined && n.content.some((c) => c.isText())) {
      out.set(id, untokened(flat(n), prefix));
    }
    for (const c of n.content) stack.push(c);
  }
  return out;
}

function untokened(text: string, prefix: string): number {
  const found: Spots = new Map();
  const total = charCount(text);
  const tokens = scan(text, prefix, "", USIZE_MAX, found);
  return tokens === undefined ? NO_LENGTH : total - tokens;
}

/**
 * Choose the shortest absent body, with ties resolved by the lowest value.
 * The body must be absent from `md` and parsed text to prevent tokens from being faked or hidden.
 * Return `undefined` only beyond `MAX_BODY`.
 */
function tokenPrefix(md: string, plain: Node): string | undefined {
  const text = allText(plain);
  for (let m = 1; m <= MAX_BODY; m++) {
    const taken = new Set<string>(bodies(md, m));
    for (const b of bodies(text, m)) taken.add(b);
    const end = 10 ** m;
    for (let i = 0; i < end; i++) {
      const b = body(i, m);
      if (!taken.has(b)) return `${OPEN}${b}${SEP}`;
    }
  }
  return undefined;
}

function body(i: number, m: number): string {
  const out: string[] = [];
  let rest = i;
  for (let d = 0; d < m; d++) {
    out.push(DIGITS[rest % 10] as string);
    rest = Math.floor(rest / 10);
  }
  return out.toReversed().join("");
}

/** The bodies of length `m` written in `s` as `OPEN body SEP`. */
function bodies(s: string, m: number): string[] {
  const out: string[] = [];
  for (let at = s.indexOf(OPEN); at >= 0; at = s.indexOf(OPEN, at + OPEN.length)) {
    const start = at + OPEN.length;
    let end = start;
    let taken = 0;
    let ok = true;
    while (taken < m && end < s.length) {
      const cp = s.codePointAt(end) as number;
      const c = String.fromCodePoint(cp);
      if (!DIGIT_SET.has(c)) ok = false;
      end += c.length;
      taken++;
    }
    if (ok && taken === m && s.startsWith(SEP, end)) out.push(s.slice(start, end));
  }
  return out;
}

function allText(root: Node): string {
  const out: string[] = [];
  const stack: Node[] = [root];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    if (n.text !== undefined) out.push(n.text);
    out.push("\n");
    for (const c of n.content) stack.push(c);
  }
  return out.join("");
}

/** Whether the marker stays in the tagged text. */
type Marker = "Keep" | "Drop";

/** Adds token `k` after occurrence `k` of the marker. Includes the marker itself only when `keep` is `Keep`. */
function tagged(md: string, marker: string, prefix: string, keep: Marker): string {
  const out: string[] = [];
  md.split(marker).forEach((part, k) => {
    if (k > 0) {
      if (keep === "Keep") out.push(marker);
      out.push(`${prefix}${k - 1}${CLOSE}`);
    }
    out.push(part);
  });
  return out.join("");
}

function ids(root: Node, marks: Marks): void {
  const stack: Node[] = [root];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    const id = n.blockId();
    if (id !== undefined) marks.ids.add(id);
    for (const c of n.content) stack.push(c);
  }
}

/**
 * Every token in the text of `root`'s textblocks with its spot; `undefined` when one is malformed, repeated or out
 * of range (faked), so nothing is counted from it.
 */
function spots(root: Node, prefix: string, n: bigint): Spots | undefined {
  const out: Spots = new Map();
  const stack: [Node, string][] = [[root, ""]];
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const [node, outer] = top;
    const own = node.blockId();
    const id = own ?? outer;
    if (node.content.some((c) => c.isText())) {
      const found: Spots = new Map();
      if (scan(flat(node), prefix, id, n, found) === undefined) return undefined;
      for (const [k, spot] of found) {
        if (own === undefined) spot.offset = undefined;
        if (out.has(k)) return undefined;
        out.set(k, spot);
      }
    }
    for (const c of node.content) stack.push([c, id]);
  }
  return out;
}

/** A node's inline content as one string (an atom as U+FFFC), where tokens are found. */
function flat(n: Node): string {
  return n.content.map((c) => (c.isText() ? (c.text ?? "") : "\u{FFFC}")).join("");
}

/** `str::parse::<usize>()`: ASCII digits after an optional `+`, at most `usize::MAX`. */
function parseUsize(s: string): bigint | undefined {
  if (!/^\+?[0-9]+$/.test(s)) return undefined;
  const k = BigInt(s.startsWith("+") ? s.slice(1) : s);
  return k <= USIZE_MAX ? k : undefined;
}

/** Records each token of one textblock's `text`; returns how many characters the tokens take. */
function scan(text: string, prefix: string, id: string, n: bigint, out: Spots): number | undefined {
  let from = 0;
  let units = 0;
  let taken = 0;
  for (let at = text.indexOf(prefix, from); at >= 0; at = text.indexOf(prefix, from)) {
    const start = at + prefix.length;
    const end = text.indexOf(CLOSE, start);
    if (end < 0) return undefined;
    const k = parseUsize(text.slice(start, end));
    if (k === undefined || !(k < n)) return undefined;
    const before = charCount(text.slice(from, at));
    units += before;
    if (out.has(k)) return undefined;
    out.set(k, { id, before, offset: units });
    from = end + CLOSE.length;
    taken += charCount(text.slice(at, from));
  }
  return taken;
}
