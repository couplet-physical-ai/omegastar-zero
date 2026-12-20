// Inline content becomes markdown, with nested spans whose delimiters really open and close.
// Edge whitespace moves outside `**`/`_`/`~~` spans because Markdown cannot express it.
import type { Mark, Node } from "../../model.ts";
import { schema } from "../../schema.ts";
import type { PageTitle } from "../mod.ts";
import * as atoms from "./atoms.ts";
import * as escape from "./escape.ts";
import { Esc, Place } from "./escape.ts";
import * as marker from "./marker.ts";
import * as marksMod from "./marks.ts";
import { Near, firstChar, lastChar } from "./marks.ts";
import { isBreak, normalize } from "./normalize.ts";

/** The textblock being written. */
export type Ctx = "Para" | "Heading" | "Cell";
export const Ctx = {
  Para: "Para",
  Heading: "Heading",
  Cell: "Cell",
} as const;

/** Marks written with delimiter runs (the rest are HTML tags or links). */
export const DELIMITED: readonly string[] = ["bold", "italic", "strike"];

type Tree =
  | { kind: "Leaf"; node: Node }
  | { kind: "Code"; text: string }
  | { kind: "Span"; mark: Mark; kids: Tree[] };

type Part = { kind: "Text"; text: string } | { kind: "Span"; mark: Mark; inner: string };

/** Whether a textblock sits inside a directive container's fence lines. */
export type Fence = "Inside" | "Outside";
export const Fence = {
  Inside: "Inside",
  Outside: "Outside",
  from(b: boolean): Fence {
    return b ? "Inside" : "Outside";
  },
} as const;

/**
 * Source lines of a textblock. Paragraph lines end in `\` when followed by a hard break.
 * When `fenced`, text sits inside a directive container. Its fence lines join blocks into one paragraph on first parse.
 * Escape every `$` in that context.
 */
export function lines(
  input: readonly Node[],
  ctx: Ctx,
  pageTitle: PageTitle | undefined,
  fenced: Fence,
): string[] {
  const nodes = normalize(input);
  let tail = 0;
  while (ctx === Ctx.Para && nodes.length > 0 && isBreak(nodes[nodes.length - 1] as Node)) {
    nodes.pop();
    tail += 1;
  }
  if (nodes.length === 0) return onlyBreaks(tail);
  const esc = new Esc(fenced === Fence.Inside || needsDollar(nodes));
  const w = new Writer(esc, ctx, pageTitle);
  const groups: Node[][] = [];
  if (ctx === Ctx.Para) {
    let cur: Node[] = [];
    for (const n of nodes) {
      if (isBreak(n)) {
        groups.push(cur);
        cur = [];
      } else {
        cur.push(n);
      }
    }
    groups.push(cur);
  } else {
    groups.push(nodes);
  }
  const last = Math.max(groups.length - 1, 0);
  const out: string[] = [];
  for (let k = 0; k < groups.length; k++) {
    const tree = build(groups[k] as Node[], []);
    let s = w.seq(tree, { start: true, end: k === last, link: false, parent: undefined });
    if (k < last) s += "\\";
    out.push(s);
  }
  if (out.length > 0) out[out.length - 1] += "<br>".repeat(tail);
  return marker.joinBreaks(out);
}

/**
 * A paragraph of `n` hard breaks: `\` lines then `<br>` (a lone `<br>` line would be an HTML block,
 * so a single break is written as an empty paragraph).
 */
function onlyBreaks(n: number): string[] {
  if (n <= 1) return [];
  const v: string[] = Array.from({ length: n - 1 }, () => "\\");
  v.push("<br>");
  return v;
}

/** Literal `$` needs escaping when another `$` (math, text, even inside code) could pair with it. */
function needsDollar(nodes: readonly Node[]): boolean {
  let dollars = 0;
  for (const n of nodes) {
    const t = n.text;
    if (t === undefined) continue;
    for (let p = t.indexOf("$"); p !== -1; p = t.indexOf("$", p + 1)) dollars++;
  }
  return dollars >= 2 || nodes.some((n) => n.type === "math");
}

const USIZE_MAX = Number.MAX_SAFE_INTEGER;

function rank(m: Mark): number {
  const hit = schema().mark(m.type);
  return hit === undefined ? USIZE_MAX : hit[0];
}

function contains(list: readonly Mark[], m: Mark): boolean {
  return list.some((x) => x.eq(m));
}

/** Nests marks into spans, opening first the mark that runs longest (code always innermost). */
function build(nodes: readonly Node[], open: Mark[]): Tree[] {
  const out: Tree[] = [];
  let i = 0;
  while (i < nodes.length) {
    const node = nodes[i] as Node;
    // `max_by`: the last of equally maximal candidates wins.
    let best: [Mark, number] | undefined;
    for (const m of node.marks) {
      if (contains(open, m)) continue;
      const cand: [Mark, number] = [m, runLen(nodes, i, m, open)];
      if (best === undefined) {
        best = cand;
        continue;
      }
      const byLen = cand[1] - best[1];
      const ord = byLen !== 0 ? Math.sign(byLen) : Math.sign(rank(best[0]) - rank(cand[0]));
      if (ord >= 0) best = cand;
    }
    if (best === undefined) {
      out.push({ kind: "Leaf", node });
      i += 1;
      continue;
    }
    const [m, run] = best;
    const slice = nodes.slice(i, i + run);
    if (m.type === "code") {
      const parts: string[] = [];
      for (const n of slice) if (n.text !== undefined) parts.push(n.text);
      out.push({ kind: "Code", text: parts.join("") });
    } else {
      open.push(m);
      out.push({ kind: "Span", mark: m, kids: build(slice, open) });
      open.pop();
    }
    i += Math.max(run, 1);
  }
  return out;
}

/** Consecutive nodes from `i` that have `m`; a code run also needs identical other marks. */
function runLen(nodes: readonly Node[], i: number, m: Mark, open: readonly Mark[]): number {
  const first = nodes[i];
  const others = (n: Node): number => n.marks.filter((x) => x.type !== "code" && !contains(open, x)).length;
  const same = (n: Node): boolean =>
    m.type !== "code" || (n.isText() && first !== undefined && others(first) === 0 && others(n) === 0);
  let count = 0;
  for (let k = i; k < nodes.length; k++) {
    const n = nodes[k] as Node;
    if (!(contains(n.marks, m) && same(n))) break;
    count++;
  }
  return count;
}

/** Where a sequence sits: at a line edge, inside link text, directly inside a delimited parent. */
interface Edge {
  start: boolean;
  end: boolean;
  link: boolean;
  parent: string | undefined;
}

/** Whether text sits inside a link. */
type Linked = "Inside" | "Outside";
const Linked = {
  Inside: "Inside",
  Outside: "Outside",
  from(b: boolean): Linked {
    return b ? "Inside" : "Outside";
  },
} as const;

/** Whether a part ends its line. */
type End = "Line" | "Mid";
const End = {
  Line: "Line",
  Mid: "Mid",
  from(b: boolean): End {
    return b ? "Line" : "Mid";
  },
} as const;

/** Whether a part starts its line. */
type Start = "Line" | "Mid";
const Start = {
  Line: "Line",
  Mid: "Mid",
  from(b: boolean): Start {
    return b ? "Line" : "Mid";
  },
} as const;

class Writer {
  constructor(
    readonly esc: Esc,
    readonly ctx: Ctx,
    readonly pageTitle: PageTitle | undefined,
  ) {}

  seq(items: readonly Tree[], edge: Edge): string {
    const last = Math.max(items.length - 1, 0);
    const parts: Part[] = [];
    for (let k = 0; k < items.length; k++) {
      parts.push(
        this.part(items[k] as Tree, Start.from(k === 0 && edge.start), End.from(k === last && edge.end), edge),
      );
    }
    return assemble(parts, edge);
  }

  part(t: Tree, start: Start, end: End, edge: Edge): Part {
    switch (t.kind) {
      case "Leaf":
        return { kind: "Text", text: this.leaf(t.node, start, end, Linked.from(edge.link)) };
      case "Code":
        return { kind: "Text", text: codeSpan(t.text) };
      case "Span": {
        const link = edge.link || t.mark.type === "link";
        const inner: Edge = { start: false, end: false, link, parent: t.mark.type };
        return { kind: "Span", mark: t.mark, inner: this.seq(t.kids, inner) };
      }
    }
  }

  leaf(n: Node, start: Start, end: End, link: Linked): string {
    if (n.text !== undefined) {
      const place = new Place({
        blockStart: start === Start.Line && this.ctx === Ctx.Para,
        wsStart: start === Start.Line,
        wsEnd: end === End.Line,
        headingEnd: end === End.Line && this.ctx === Ctx.Heading,
        link: link === Linked.Inside,
      });
      return escape.text(n.text, place, this.esc);
    }
    if (isBreak(n)) return "<br>";
    const md = marker.inline(n.type);
    if (md !== undefined) return md;
    return atoms.inline(n, this.pageTitle);
  }
}

/**
 * The output buffer for `assemble`: appended pieces plus a short flat tail keep end checks cheap.
 * A string grown by `+=` would be flattened and copied on every end read.
 */
class Buf {
  private head: string[] = [];
  private tail = "";

  push(s: string): void {
    this.tail += s;
    if (this.tail.length > 512) {
      let cut = this.tail.length - 128;
      const u = this.tail.charCodeAt(cut);
      if (u >= 0xdc00 && u <= 0xdfff) cut -= 1;
      this.head.push(this.tail.slice(0, cut));
      this.tail = this.tail.slice(cut);
    }
  }

  endsWith(c: string): boolean {
    return this.tail.endsWith(c);
  }

  lastChar(): string | undefined {
    return lastChar(this.tail);
  }

  /** Backslashes right before index `p` of the tail, across the whole buffer. */
  slashesBefore(p: number): number {
    let n = 0;
    for (let k = p - 1; k >= 0; k--) {
      if (this.tail.charCodeAt(k) !== 0x5c) return n;
      n++;
    }
    for (let h = this.head.length - 1; h >= 0; h--) {
      const piece = this.head[h] as string;
      for (let k = piece.length - 1; k >= 0; k--) {
        if (piece.charCodeAt(k) !== 0x5c) return n;
        n++;
      }
    }
    return n;
  }

  /** `escape::unglue` on the buffer. */
  unglue(next: string): void {
    const p = escape.ungluePoint(this.tail, next, (q) => this.slashesBefore(q));
    if (p !== undefined) this.tail = `${this.tail.slice(0, p)}\\${this.tail.slice(p)}`;
  }

  /** A literal `!` right before a link would make it an image. */
  unbang(): void {
    if (!this.tail.endsWith("!")) return;
    if (this.slashesBefore(this.tail.length - 1) % 2 === 0) this.tail = `${this.tail.slice(0, -1)}\\!`;
  }

  toString(): string {
    return this.head.length === 0 ? this.tail : this.head.join("") + this.tail;
  }
}

/** Joins parts; a span's neighbours outside the sequence count as punctuation (`!`) unless at a line edge. */
function assemble(parts: readonly Part[], edge: Edge): string {
  const out = new Buf();
  for (let k = 0; k < parts.length; k++) {
    const p = parts[k] as Part;
    if (p.kind === "Text") {
      const s = p.text;
      if (s.startsWith("(") && out.endsWith("]")) out.push("\\");
      const c = firstChar(s);
      if (c !== undefined) out.unglue(c);
      out.push(s);
    } else {
      const m = p.mark;
      if (m.type === "link") {
        out.unbang();
        out.unglue("[");
      }
      const prev = out.lastChar() ?? (edge.start ? undefined : "!");
      const after = parts[k + 1];
      const boldNear =
        edge.parent === "bold" || (after !== undefined && after.kind === "Span" && after.mark.type === "bold");
      out.push(marksMod.span(m, p.inner, prev, nextChar(after, End.from(edge.end)), Near.from(boldNear)));
    }
  }
  return out.toString();
}

function nextChar(after: Part | undefined, lineEnd: End): string | undefined {
  if (after !== undefined && after.kind === "Text") return firstChar(after.text);
  if (after === undefined && lineEnd === End.Line) return undefined;
  return "!";
}

/**
 * `codeSpan` chooses a fence longer than any backtick run inside. It pads only when CommonMark would trim the content.
 * The reader strips one edge space unless all characters are U+0020, so tabs and no-break spaces count as content.
 */
function codeSpan(text: string): string {
  let longest = 0;
  let cur = 0;
  for (let i = 0; i < text.length; i++) {
    cur = text.charCodeAt(i) === 0x60 ? cur + 1 : 0;
    if (cur > longest) longest = cur;
  }
  const fence = "`".repeat(longest + 1);
  const spaced = text.startsWith(" ") && text.endsWith(" ") && /[^ ]/.test(text);
  const pad = text.startsWith("`") || text.endsWith("`") || spaced;
  return pad ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}
