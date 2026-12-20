// DOM → document nodes: one walk with an inherited context (marks, whitespace, depth) and a `Flow` per container.
// Handlers come from our vocabulary first (view class or `data-type`), then foreign classes, then the tag.
import { ROOT } from "../arena.ts";
import type { Dom, El } from "../arena.ts";
import { parse as parseStyle } from "../style.ts";
import type { Style } from "../style.ts";
import { refusal } from "../../attrs.ts";
import { Mark, Node } from "../../model.ts";
import type { JsonObject } from "../../json.ts";
import { schema } from "../../schema.ts";
import { asWrittenPasted } from "../../urls.ts";
import { MAX_DEPTH, MAX_NODES, MAX_TEXT } from "../../limits.ts";
import { Flow, Whitespace } from "./flow.ts";
import * as foreign from "./foreign.ts";
import * as own from "./own.ts";
import * as tags from "./tags.ts";
import * as views from "./views.ts";
import * as word from "./word.ts";

/** Who wrote the HTML: our writer, or something pasted. */
export type Origin = "Ours" | "Foreign";
export const Origin = {
  Ours: "Ours",
  Foreign: "Foreign",
  /** `From<bool>`: `true` is `Ours`. */
  from(b: boolean): Origin {
    return b ? "Ours" : "Foreign";
  },
} as const;

/** Deepest node this reader creates: `MAX_DEPTH`, as the writer emits (each container checks room for its leaves). */
export const LIMIT = MAX_DEPTH;
/** Nodes count double (repair may add a wrapper or filler per node), so the result stays under `MAX_NODES`. */
const NODE_BUDGET = Math.floor(MAX_NODES / 3);
const TEXT_BUDGET = Math.floor(MAX_TEXT / 2);

/** The style of an element (`el.attr("style").map_or_default(style::parse)`: an empty declaration is the default). */
export function styleOf(el: El): Style {
  return parseStyle(el.attr("style") ?? "");
}

/** The blocks of a parsed page (before repair) and the URLs the read refused. */
export function read(dom: Dom): [Node[], string[]] {
  const r = new Reader(dom);
  const ctx = new Ctx([], false, 2, false, false);
  const blocks = r.blocksOf(ROOT, ctx);
  return [blocks, r.refused];
}

/** `str::floor_char_boundary(max)` as a UTF-16 index, with the UTF-8 byte length of the prefix. */
function floorUtf8(t: string, max: number): [number, number] {
  let bytes = 0;
  let i = 0;
  while (i < t.length) {
    const c = t.codePointAt(i) as number;
    const n = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
    if (bytes + n > max) break;
    bytes += n;
    i += c >= 0x10000 ? 2 : 1;
  }
  return [i, bytes];
}

export class Reader {
  readonly dom: Dom;
  nodes: number;
  text: number;
  /** URLs refused by the schema's rule, as `ReadNotes` entries (never the URL's path, query or payload). */
  refused: string[];

  constructor(dom: Dom) {
    this.dom = dom;
    this.nodes = 0;
    this.text = 0;
    this.refused = [];
  }

  blocksOf(id: number, ctx: Ctx): Node[] {
    return this.blocksOfIds(this.dom.children(id), ctx);
  }

  blocksOfIds(ids: readonly number[], ctx: Ctx): Node[] {
    const flow = Flow.container();
    for (const id of ids) this.walk(id, ctx, flow);
    return word.group(flow.finish(), ctx.depth);
  }

  /** The blocks of a textblock-like element: inline runs become `template`s (at least one). */
  textblockOf(id: number, ctx: Ctx, template: Node): Node[] {
    this.nodes += 2;
    const inner = Flow.textblock(template);
    this.walkChildren(id, ctx.with({ inTextblock: true }), inner);
    return inner.finish();
  }

  walkChildren(id: number, ctx: Ctx, flow: Flow): void {
    for (const c of this.dom.children(id)) this.walk(c, ctx, flow);
  }

  /** True once the node budget is spent: everything after is dropped. */
  exhausted(): boolean {
    return this.nodes >= NODE_BUDGET;
  }

  walk(id: number, ctx: Ctx, flow: Flow): void {
    if (this.exhausted()) return;
    const t = this.dom.text(id);
    if (t !== undefined) {
      const kept = this.takeText(t);
      flow.text(kept, ctx.marks, Whitespace.from(ctx.preserve));
      return;
    }
    const el = this.dom.el(id);
    if (el !== undefined) this.element(el, ctx, flow);
  }

  element(el: El, ctx: Ctx, flow: Flow): void {
    const st = styleOf(el);
    if (skipped(el, st) || (marker(el) && !ctx.inCode)) return;
    this.noteLink(el);
    const inner = context(el, st, ctx);
    handler(el)(this, el, inner, flow);
  }

  /** A plain `<a href>` whose URL the link rule refuses: its text stays without the link, the URL is noted. */
  noteLink(el: El): void {
    const href = el.attr("href");
    if (href === undefined || el.name !== "a" || own.kind(el) !== undefined) return;
    if (own.link(href) === undefined) this.refuse("link", href);
  }

  /** Notes a URL the read refused for a `link`, `image`, `card` or `embed` (scheme, host and reason only). */
  refuse(what: string, url: string): void {
    const u = asWrittenPasted(url);
    if (u.length > 0) this.refused.push(refusal(what, u));
  }

  node(kind: string, attrs: JsonObject, content: Node[]): Node {
    this.nodes += 2;
    return Node.element(kind, attrs, content);
  }

  /** `t` cut to the remaining text budget. */
  takeText(t: string): string {
    const room = Math.max(0, TEXT_BUDGET - this.text);
    this.nodes += 1;
    const [cut, bytes] = floorUtf8(t, room);
    this.text += bytes;
    return cut === t.length ? t : t.slice(0, cut);
  }

  /** Descendant text as written (`<br>` = newline, `ProseMirror`'s trailing break = nothing), for code and atoms. */
  rawText(id: number): string {
    const dom = this.dom;
    const out: string[] = [];
    const stack: number[] = [...dom.children(id)].toReversed();
    for (;;) {
      const n = stack.pop();
      if (n === undefined) break;
      const t = dom.text(n);
      if (t !== undefined) {
        out.push(t);
        continue;
      }
      const e = dom.el(n);
      if (e !== undefined && e.name === "br") {
        out.push(trailingBreak(e) ? "" : "\n");
        continue;
      }
      const ch = dom.children(n);
      for (let i = ch.length - 1; i >= 0; i--) stack.push(ch[i] as number);
    }
    return this.takeText(out.join(""));
  }
}

/** What an element passes to its content. */
export class Ctx {
  constructor(
    readonly marks: readonly Mark[],
    /** Keep whitespace as typed (our own `os-doc` output, `white-space: pre*`). */
    readonly preserve: boolean,
    /** Depth of the blocks this context produces (doc = 1). */
    readonly depth: number,
    readonly inTextblock: boolean,
    /** Inside a `<code>` element: marker classes there are typed text, not markers. */
    readonly inCode: boolean,
  ) {}

  /** A copy with some fields replaced (Rust's `Ctx { field, ..ctx.clone() }`). */
  with(p: Partial<Pick<Ctx, "marks" | "preserve" | "depth" | "inTextblock" | "inCode">>): Ctx {
    return new Ctx(
      p.marks ?? this.marks,
      p.preserve ?? this.preserve,
      p.depth ?? this.depth,
      p.inTextblock ?? this.inTextblock,
      p.inCode ?? this.inCode,
    );
  }

  deeper(levels: number): Ctx {
    return this.with({ depth: this.depth + levels, inTextblock: false });
  }

  /** True when `levels` more nesting levels below this depth stay within the limit. */
  room(levels: number): boolean {
    return this.depth + levels <= LIMIT;
  }

  has(kind: string): boolean {
    return this.marks.some((m) => m.type === kind);
  }

  /** Adds `mark`, replacing marks it excludes (the inner element wins, as in `ProseMirror`). */
  withMark(mark: Mark): Ctx {
    const marks = this.marks.filter((old) => !conflicts(old, mark));
    marks.push(mark);
    return this.with({ marks });
  }

  without(kind: string): Ctx {
    return this.with({ marks: this.marks.filter((m) => m.type !== kind) });
  }

  toggle(kind: string, on: boolean | undefined): Ctx {
    if (on === true) return this.withMark(Mark.new(kind));
    if (on === false) return this.without(kind);
    return this;
  }
}

export type Handler = (r: Reader, el: El, ctx: Ctx, flow: Flow) => void;

function conflicts(a: Mark, b: Mark): boolean {
  const s = schema();
  const am = s.mark(a.type);
  const bm = s.mark(b.type);
  if (am !== undefined && bm !== undefined) {
    const [ai, aspec] = am;
    const [bi, bspec] = bm;
    return aspec.excludes.includes(bi) || bspec.excludes.includes(ai);
  }
  return a.type === b.type;
}

/** Decorations of our own output (glyphs, view chrome), Word's typed list bullets and form inputs. */
function skipped(el: El, st: Style): boolean {
  return el.name === "input" || st.msoIgnore || el.classes().some(glyphClass) || views.isDecoration(el);
}

function glyphClass(c: string): boolean {
  return c.startsWith("os-") && c.endsWith("-glyph");
}

/** A render marker (`.os-unknown` placeholder, `.os-cut` line) stands for content that stays in Yjs: it reads as
 * nothing, so writing rendered HTML back never inserts its sentence. Code (`pre`, `code`) keeps it as text. */
function marker(el: El): boolean {
  return el.classes().some((c) => c === "os-unknown" || c === "os-cut");
}

/** `ProseMirror`'s `<br class="ProseMirror-trailingBreak">`: in a flow it stands in for a browser's last `<br>`. */
function trailingBreak(el: El): boolean {
  return el.hasClass("ProseMirror-trailingBreak");
}

function context(el: El, st: Style, ctx: Ctx): Ctx {
  const m = own.tagMark(el);
  let c = m !== undefined ? ctx.withMark(m) : ctx;
  c = c.toggle("bold", st.bold).toggle("italic", st.italic);
  if (st.underline && !c.has("link")) c = c.withMark(Mark.new("underline"));
  if (st.strike) c = c.withMark(Mark.new("strike"));
  if (st.script !== undefined) c = c.withMark(Mark.new(st.script));
  return c.with({
    preserve: (st.preserve ?? c.preserve) || el.hasClass("os-doc"),
    inCode: c.inCode || el.name === "code",
  });
}

function handler(el: El): Handler {
  return own.handler(el) ?? foreign.handler(el) ?? tags.byTag(el.name);
}

/** Unwraps an inline-level element: its content joins the current run. */
export function inline(r: Reader, el: El, ctx: Ctx, flow: Flow): void {
  r.walkChildren(el.id, ctx, flow);
}

/** Unwraps a block-level element: its content starts and ends a line. */
export function block(r: Reader, el: El, ctx: Ctx, flow: Flow): void {
  flow.flush();
  r.walkChildren(el.id, ctx, flow);
  flow.flush();
}

export function skip(_r: Reader, _el: El, _ctx: Ctx, _flow: Flow): void {}

export function hardBreak(r: Reader, _el: El, ctx: Ctx, flow: Flow): void {
  const br = r.node("hardBreak", {}, []);
  br.marks = ctx.marks.map((m) => m.clone());
  flow.inline(br);
}

/** A container node holding the blocks of `ids`, or the bare blocks when nesting is too deep. */
export function container(r: Reader, ids: readonly number[], ctx: Ctx, flow: Flow, node: Node): void {
  if (!ctx.room(2)) {
    flow.flush();
    for (const b of r.blocksOfIds(ids, ctx)) flow.block(b);
    return;
  }
  node.content = r.blocksOfIds(ids, ctx.deeper(1));
  r.nodes += 2;
  flow.block(node);
}
