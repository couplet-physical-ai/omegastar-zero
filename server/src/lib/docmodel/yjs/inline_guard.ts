// Whole-page writes must retain placeholders for unread inline elements.
// Examples are `@Ana` and `<!-- os-unknown -->`.
// Edited textblocks missing a placeholder are refused.
import * as Y from "yjs";
import { parseRaw as markdownParseRaw } from "../markdown/mod.ts";
import type { Doc, Node } from "../model.ts";
import { nodesEq } from "../model.ts";
import { MD_UNKNOWN } from "../render/marker.ts";
import type { NodeSpec } from "../schema.ts";
import { schema } from "../schema.ts";
import { MAX_DEPTH } from "../limits.ts";
import { charCount } from "../rs.ts";
import type { Budget } from "./budget.ts";
import { type Kids, readKids } from "./kids.ts";
import type { Owners } from "./read.ts";
import { unreadKids } from "./text.ts";
import { Pre, writeYTracked } from "./write.ts";
import { UnreadBlock, UnreadInline, dedup } from "./inline_guard/error.ts";
import { count as htmlCount } from "./inline_guard/html.ts";
import { count as tokensCount } from "./inline_guard/tokens.ts";
import { type Written, isInline, ofWrite } from "./inline_guard/written.ts";

export { UnreadBlock, UnreadInline } from "./inline_guard/error.ts";
export { type AttrReplaced, type Kept, KeptWhy, Written } from "./inline_guard/written.ts";
export { writeYCheckedByReading } from "./inline_guard/by_reading.ts";

/** The body of a whole-page write as the agent sent it: where its placeholders are. */
export type WriteSource =
  | { kind: "Json" }
  | { kind: "Markdown"; text: string }
  | { kind: "Html"; text: string };
export const WriteSource = {
  /** A JSON document: an unknown inline element has no placeholder (it stays in place); lossy atoms read as text. */
  Json: { kind: "Json" } as WriteSource,
  /** Markdown: `<!-- os-unknown -->` per unknown inline element (real comments outside code only). */
  Markdown(text: string): WriteSource {
    return { kind: "Markdown", text };
  },
  /** HTML: `span.os-unknown` per unknown inline element (outside `pre`/`code`). */
  Html(text: string): WriteSource {
    return { kind: "Html", text };
  },
};

/**
 * Compares the proposed page with stored content.
 * Refuses edits to retained textblocks that omit a placeholder for lossy text or a real marker.
 * Omitted and unchanged blocks pass. Throws `UnreadInline`.
 */
export function checkUnreadInline(frag: Y.XmlFragment, next: Doc, source: WriteSource): void {
  const marks = Marks.of(source);
  const hints = Hints.of(marks, index(next));
  checkWith(Pre.read(frag), next, marks, hints);
}

/**
 * Checks the page, then writes unknown inline elements at their markers using the same page read.
 * Refusals leave the page unchanged. Otherwise returns details of the write.
 */
export function writeYChecked(frag: Y.XmlFragment, next: Doc, source: WriteSource): Written {
  const marks = Marks.of(source);
  const hints = Hints.of(marks, index(next));
  return transact(frag, () => {
    const pre = Pre.read(frag);
    const left = checkWith(pre, next, marks, hints);
    const wrote = writeYTracked(frag, next, hints, pre);
    return ofWrite(pre, left, wrote, next);
  });
}

/** Runs `f` in a transaction on the fragment's document (joining one the caller has open). */
export function transact<T>(frag: Y.XmlFragment, f: () => T): T {
  const doc = frag.doc;
  if (doc === null) throw new Error("the fragment is not in a Yjs document");
  return doc.transact(() => f());
}

/**
 * An element omitted by the read because it is unknown, unreadable, too deep, over budget, or dropped by fitting.
 * Whole-page writes leave it untouched.
 */
export type Left = [el: Y.XmlElement, depth: number];

/**
 * The check over the page read `pre`; passed: the elements that read left out, in document order. Refused: throws
 * `UnreadInline`.
 */
export function checkWith(pre: Pre, next: Doc, marks: [Marks, string] | undefined, hints: Hints): Left[] {
  const walk = new Walk(pre.owners, index(next), hints);
  walk.kids(pre.kids, 2, true, []);
  const blocks = refused(walk.held, marks);
  if (blocks.length === 0) return walk.left;
  throw new UnreadInline(blocks);
}

/**
 * Markers per block id as written (`""`: outside any block) and every id the source writes. `failed`: markers
 * could not be counted, so none counts as present (every edited block that needs one is refused).
 */
export class Marks {
  perId = new Map<string, number>();
  ids = new Set<string>();
  failed = false;
  /** Unit offsets of the real markers in each textblock that carries its id, and that textblock's length. */
  at = new Map<string, number[]>();
  len = new Map<string, number>();

  static default(): Marks {
    return new Marks();
  }

  /** The markers of a source, with the placeholder text a refusal names; `undefined` for JSON (it has none). */
  static of(source: WriteSource): [Marks, string] | undefined {
    switch (source.kind) {
      case "Json":
        return undefined;
      case "Markdown":
        return [markdown(source.text), MD_UNKNOWN];
      case "Html":
        return [htmlCount(source.text), "span.os-unknown"];
    }
  }
}

function markdown(md: string): Marks {
  return tokensCount(md, MD_UNKNOWN, markdownParseRaw);
}

/** Per block id, the unit offsets in `next` where the source put its markers: they place unknown inline elements. */
export class Hints {
  constructor(
    /** The offsets by block id (the Rust tuple field). */
    readonly byId: Map<string, number[]> = new Map(),
  ) {}

  static default(): Hints {
    return new Hints();
  }

  /** Offsets for the blocks whose written length matches `next` (so the offsets point into the same text). */
  static of(marks: [Marks, string] | undefined, next: Map<string, Node>): Hints {
    if (marks === undefined) return Hints.default();
    const [m] = marks;
    const fits = (id: string): boolean => {
      const n = next.get(id);
      return n !== undefined && m.len.get(id) === units(n);
    };
    const out = new Map<string, number[]>();
    for (const [id, v] of m.at) {
      if (fits(id)) out.set(id, [...v]);
    }
    return new Hints(out);
  }

  get(id: string): number[] | undefined {
    return this.byId.get(id);
  }
}

/** Inline units of a textblock (a character, or one inline atom), as the writer counts them. */
function units(n: Node): number {
  let sum = 0;
  for (const c of n.content) {
    sum += c.isText() ? charCount(c.text ?? "") : 1;
  }
  return sum;
}

/**
 * A read textblock holding unread inline elements.
 * Records its id and ancestor ids (outermost first), marker count, edit status, and lost text.
 */
interface Held {
  chain: string[];
  unknown: number;
  /** `next` holds the block (same id and type); `edited`: with other content. */
  present: boolean;
  edited: boolean;
  /** The edit touches an element that reads as nothing and that no marker placed. */
  ambiguous: boolean;
  lost: string[];
}

/** One walk of the page read: the textblocks to check, and the elements the read left out. */
export class Walk {
  held: Held[] = [];
  left: Left[] = [];

  constructor(
    readonly owners: Owners,
    readonly next: Map<string, Node>,
    readonly hints: Hints,
  ) {}

  /**
   * Reads the children of a container, noting omitted ones and walking retained ones.
   * `checked` means the container and its path to the page are in place, so in-place children are checked.
   */
  kids(kids: Kids, depth: number, checked: boolean, chain: string[]): void {
    kids.kids.forEach((kid, k) => {
      const y: unknown = kid.y;
      if (kid.old.kind === "Keep") {
        if (y instanceof Y.XmlElement) this.left.push([y, depth]);
      } else if (y instanceof Y.XmlElement) {
        const old = checked && kids.inPlace(k) ? kids.node(k) : undefined;
        this.element(y, kid.inner, old, depth, chain);
      }
    });
  }

  /**
   * A read element: a textblock is checked when in place (`old`, its read node); a container below the limits
   * is walked, as the page holds it.
   */
  element(el: Y.XmlElement, inner: Budget, old: Node | undefined, depth: number, chain: string[]): void {
    const tag = el.nodeName;
    const id = old?.blockId();
    if (id !== undefined) chain.push(id);
    if (old !== undefined && textlike(tag)) {
      this.textblock(el, inner, old, depth, chain);
    } else if (textlike(tag) || depth >= MAX_DEPTH || isInline(tag)) {
      // Not walked.
    } else {
      const kids = readKids(this.owners, [el, tag], depth + 1, inner.clone());
      this.kids(kids, depth + 1, old !== undefined, chain);
    }
    if (id !== undefined) chain.pop();
  }

  textblock(el: Y.XmlElement, inner: Budget, old: Node, depth: number, chain: readonly string[]): void {
    const oldId = old.blockId();
    const found = oldId === undefined ? undefined : this.next.get(oldId);
    const next = found !== undefined && found.type === old.type ? found : undefined;
    const edited = next !== undefined && !nodesEq(next.content, old.content);
    const content = next !== undefined && edited ? next.content : old.content;
    const hint = oldId === undefined ? undefined : this.hints.get(oldId);
    const kids = unreadKids(this.owners, [el, inner.clone()], [old.type, depth], [content, hint]);
    if (kids.length === 0) return;
    const code = schema().node(old.type)?.[1].code === true;
    const unknown = code ? 0 : kids.filter((k) => k.unknown).length;
    const ambiguous = edited && kids.some((k) => k.ambiguous);
    const lost = kids.filter((k) => !k.kept && k.text !== "").map((k) => k.text);
    this.held.push({ chain: [...chain], unknown, present: next !== undefined, edited, ambiguous, lost });
  }
}

/** A node type whose children are inline content (or code text), as `writeY` edits it. */
export function textlike(kind: string): boolean {
  const s = schema().node(kind)?.[1];
  return s !== undefined && (inlineContent(s) || s.code);
}

/** `NodeSpec::inline_content`: its content allows an inline node type. */
function inlineContent(s: NodeSpec): boolean {
  const sch = schema();
  return s.content !== undefined && s.content.allowed.some((t) => sch.nodes[t]?.inline === true);
}

/** Every node of `doc` with a block id, by id (the first holder; `Doc` ids are unique). */
export function index(doc: Doc): Map<string, Node> {
  const out = new Map<string, Node>();
  const stack: Node[] = [doc.root()];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    const id = n.blockId();
    if (id !== undefined && !out.has(id)) out.set(id, n);
    for (const c of n.content) stack.push(c);
  }
  return out;
}

/**
 * Blocks are refused when an edit loses lossy text or touches an unmarked element.
 * With markers, a block also needs enough real markers for unknown elements in its written scope.
 */
function refused(held: readonly Held[], marks: [Marks, string] | undefined): UnreadBlock[] {
  const scope = (h: Held): string => (marks === undefined ? own(h) : visible(h, marks[0].ids));
  const need = new Map<string, number>();
  for (const h of held) {
    if (!(h.present && h.unknown > 0)) continue;
    const s = scope(h);
    need.set(s, (need.get(s) ?? 0) + h.unknown);
  }
  const out: UnreadBlock[] = [];
  for (const h of held) {
    if (!h.edited) continue;
    const s = scope(h);
    const placeholders = [...h.lost];
    if (marks !== undefined && h.unknown > 0) {
      const [m, marker] = marks;
      const short = m.failed || (m.perId.get(s) ?? 0) < (need.get(s) ?? 0);
      if (short) placeholders.push(marker);
    }
    const blockId = s === "" ? own(h) : s;
    add(out, new UnreadBlock(blockId, placeholders, h.ambiguous));
  }
  return out;
}

function own(h: Held): string {
  return h.chain[h.chain.length - 1] ?? "";
}

/** The innermost id of the block or an ancestor that the source writes (`""` when none is written). */
function visible(h: Held, ids: ReadonlySet<string>): string {
  for (let i = h.chain.length - 1; i >= 0; i--) {
    const id = h.chain[i] as string;
    if (ids.has(id)) return id;
  }
  return "";
}

function add(out: UnreadBlock[], next: UnreadBlock): void {
  if (next.placeholders.length === 0 && !next.ambiguous) return;
  const b = out.find((x) => x.blockId === next.blockId);
  if (b !== undefined) {
    b.placeholders = dedup([...b.placeholders, ...next.placeholders]);
    b.ambiguous ||= next.ambiguous;
  } else {
    next.placeholders = dedup(next.placeholders);
    out.push(next);
  }
}
