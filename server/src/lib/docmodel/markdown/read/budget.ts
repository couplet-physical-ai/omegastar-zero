// Bound what a read may create so every input yields a document accepted by `validate`.
// The budget covers nodes, link and image attribute bytes, and text. Excess nodes degrade to plain text.
import { refusal } from "../../attrs.ts";
import type { Doc, Node } from "../../model.ts";
import { NewIds, repairWith } from "../../repair.ts";
import { utf8Len } from "../../rs.ts";
import { schema } from "../../schema.ts";
import { inlineText } from "../../text.ts";
import { MAX_NODES, MAX_TEXT } from "../../limits.ts";

/** Nodes the reader creates; repair's fillers and the final `fit` keep the document under `MAX_NODES`. */
const NODE_BUDGET = MAX_NODES - 2048;
/** Bytes of link and image URLs and captions one page may hold. */
const ATTR_BUDGET = MAX_TEXT;

export class Budget {
  private nodes = 0;
  private attrs = 0;
  /** `ReadNotes` entries for URLs the rule refused (their text stays). */
  private refused: string[] = [];

  static default(): Budget {
    return new Budget();
  }

  over(): boolean {
    return this.nodes >= NODE_BUDGET;
  }

  /** Nodes left before content degrades to text. */
  room(): number {
    return Math.max(0, NODE_BUDGET - this.nodes);
  }

  spend(nodes: number): void {
    this.nodes += nodes;
  }

  /** Notes a URL refused for a `link`, `image`, `card` or `embed` (scheme, host and reason only). */
  refuse(what: string, url: string): void {
    this.refused.push(refusal(what, url));
  }

  takeRefused(): string[] {
    const all = this.refused;
    this.refused = [];
    return all;
  }

  /** Spends `bytes` of attribute room; false (nothing spent) when they do not fit. */
  attr(bytes: number): boolean {
    const used = this.attrs + bytes;
    const ok = used <= ATTR_BUDGET;
    if (ok) this.attrs = used;
    return ok;
  }
}

/** A growing `String` whose UTF-8 length is tracked (the overflow paragraph's text). */
export class Spill {
  private readonly parts: string[] = [];
  /** `len()` in bytes. */
  bytes = 0;
  private last = "";

  push(s: string): void {
    if (s === "") return;
    this.parts.push(s);
    this.bytes += utf8Len(s);
    this.last = s;
  }

  isEmpty(): boolean {
    return this.bytes === 0;
  }

  endsWithNewline(): boolean {
    return this.last.endsWith("\n");
  }

  toString(): string {
    return this.parts.join("");
  }
}

/** Appends the text of `n` (a block or inline node): inline atoms as words, a line per textblock. */
export function spill(n: Node, out: Spill): void {
  if (out.bytes >= MAX_TEXT) return;
  if (schema().node(n.type)?.[1].inline === true) {
    out.push(inlineText(n));
    return;
  }
  for (const c of n.content) spill(c, out);
  if (!out.isEmpty() && !out.endsWithNewline()) out.push("\n");
}

/** Cuts the text of `n`'s subtree to `left` bytes in document order (empty text nodes are dropped by repair). */
export function capText(n: Node, left: { value: number }): void {
  if (n.text !== undefined) {
    const t = n.text;
    const len = utf8Len(t);
    if (len <= left.value) {
      left.value -= len;
    } else {
      const [keep, bytes] = floorPrefix(t, left.value);
      n.text = t.slice(0, keep);
      left.value -= bytes;
    }
  }
  for (const c of n.content) capText(c, left);
}

/** The longest prefix of `s` within `max` UTF-8 bytes: (units, bytes). */
function floorPrefix(s: string, max: number): [number, number] {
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
    if (b + w > max) return [i, b];
    b += w;
    i += u;
  }
  return [s.length, b];
}

/** The whole read's text budget. */
export function textBudget(): number {
  return MAX_TEXT;
}

/** `doc` cut to `MAX_NODES` in document order when repair's fillers pushed it past (rare, hostile input). */
export function fit(doc: Doc): Doc {
  if (count(doc.root()) <= MAX_NODES) return doc;
  const root = doc.intoNode();
  const left = { value: NODE_BUDGET };
  cut(root, left);
  return repairWith(root, NewIds.Deterministic);
}

function count(n: Node): number {
  let total = 1;
  for (const c of n.content) total += count(c);
  return total;
}

function cut(n: Node, left: { value: number }): void {
  left.value = Math.max(0, left.value - 1);
  let keep = 0;
  for (const c of n.content) {
    if (left.value === 0) break;
    cut(c, left);
    keep += 1;
  }
  n.content.length = keep;
}
