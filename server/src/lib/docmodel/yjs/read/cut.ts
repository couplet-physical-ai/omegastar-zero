// The reader tracks the first child left out by the page budget and blocks dropped whole.
// It also records child context and render stand-ins for markers.
import * as Y from "yjs";
import type { Node } from "../../model.ts";
import { ReadKind } from "../../render/standin.ts";
import { schema } from "../../schema.ts";
import { MAX_DEPTH } from "../../limits.ts";
import { Budget } from "../budget.ts";
import type { RawKid, Reader } from "../read.ts";
import type { XmlOut } from "../values.ts";

/**
 * A child the budget left out, at its path from the fragment, with its enclosing block's id; a block outranks
 * inline content and text.
 */
export class Left {
  constructor(
    public y: XmlOut,
    public path: number[],
    public block: boolean,
    public holder: string | undefined,
  ) {}
}

/**
 * The cut so far: the child `finish` reports, whether the cut's stand-in is placed, and the blocks the cut ran
 * through and left out whole (id → enclosing block id).
 */
export class Cut {
  left: Left | undefined = undefined;
  marked = false;
  gone = new Map<string, string | undefined>();

  static default(): Cut {
    return new Cut();
  }
}

/** What the children being read sit in: code, inline content, and whether a block stand-in fits there. */
export class Ctx {
  constructor(
    readonly code: boolean,
    readonly inline: boolean,
    readonly blocks: boolean,
  ) {}

  /** The page fragment's children. */
  static readonly PAGE = new Ctx(false, false, true);

  /** The children of a `kind` element. */
  static of(kind: string): Ctx {
    const s = schema();
    const found = s.node(kind);
    if (found === undefined) return new Ctx(false, false, false);
    const [t, spec] = found;
    return new Ctx(spec.code, spec.code || spec.inlineContent(s), takesParagraph(t));
  }
}

let TABLE: boolean[] | undefined;

/** True when a paragraph fits in node type `t` as itself or wrapped once (a list item, a table cell, a column). */
function takesParagraph(t: number): boolean {
  TABLE ??= paragraphTable();
  return TABLE[t] ?? false;
}

function paragraphTable(): boolean[] {
  const s = schema();
  const found = s.node("paragraph");
  if (found === undefined) return [];
  const p = found[0];
  const starts = (x: number): boolean => {
    const c = s.nodes[x]?.content;
    return c !== undefined && c.step(c.start(), p) !== undefined;
  };
  const takes = (x: number): boolean => x === p || starts(x);
  return s.nodes.map((n) => n.content !== undefined && n.content.allowed.some((x) => takes(x)));
}

/** Where the budget cut came: before this child, or in it (Rust `flag!` enum). */
export type CutAt = "Earlier" | "Here";
export const CutAt = {
  Earlier: "Earlier",
  Here: "Here",
  /** `From<bool>`: `true` is `Earlier`. */
  from(b: boolean): CutAt {
    return b ? "Earlier" : "Here";
  },
} as const;

/** `readerLeave`: records Yjs child `i` as left out when the cut came in it or no better child is noted. */
export function readerLeave(r: Reader, child: XmlOut, i: number, was: CutAt): void {
  const block = leftKind(child);
  if (block === undefined) return;
  const l = r.cut.left;
  const weaker = l === undefined || (block && !l.block);
  if (was === CutAt.Here || weaker) {
    r.cut.left = new Left(child, [...r.path, i], block, r.stack[r.stack.length - 1]);
  }
}

/** `Reader::cut_short_out`: a block the cut ran through and left out whole; a stand-in inside goes with it. */
export function readerCutShortOut(r: Reader, id: string | undefined): void {
  r.cut.marked = false;
  if (id !== undefined) r.cut.gone.set(id, r.stack[r.stack.length - 1]);
}

/**
 * `Reader::unknown_standin`. Render reads use a stand-in for each reported unknown element.
 * Use an inline stand-in in textblocks, or a block stand-in where blocks fit.
 * Code, tables and decision lists have no block stand-in.
 */
export function readerUnknownStandin(r: Reader, depth: number): RawKid {
  const s = r.render;
  if (s === undefined) return { kind: "Skip" };
  let node: Node;
  if (r.ctx.inline && !r.ctx.code) node = s.inline();
  else if (r.ctx.blocks && depth < MAX_DEPTH) node = s.block(ReadKind.Whole);
  else return { kind: "Skip" };
  return { kind: "Element", node, inner: Budget.spent() };
}

/**
 * `Reader::cut_standin`. Render reads place the cut stand-in once where reading stops, if a block fits.
 * A container left out whole takes it along. The level above puts it back.
 */
export function readerCutStandin(r: Reader, depth: number): RawKid | undefined {
  const s = r.render;
  if (s === undefined || r.cut.marked || !r.ctx.blocks || depth >= MAX_DEPTH) return undefined;
  r.cut.marked = true;
  return { kind: "Element", node: s.block(ReadKind.Cut), inner: Budget.spent() };
}

/** `Reader::is_read`: false for a stand-in. */
export function readerIsRead(r: Reader, n: Node): boolean {
  return r.render === undefined || !r.render.isStandin(n);
}

/** `true`/`false` (is a block) for a child the budget can leave out: an element of a known type or a text run. */
function leftKind(child: XmlOut): boolean | undefined {
  if (child instanceof Y.XmlElement) {
    const found = schema().node(child.nodeName);
    return found === undefined ? undefined : !found[1].inline;
  }
  if (child instanceof Y.XmlText) return false;
  return undefined;
}
