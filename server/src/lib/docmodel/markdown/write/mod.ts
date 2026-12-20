// Doc → markdown: every block renders to lines; containers prefix or fence their children's lines.
import * as json from "../../json.ts";
import type { Doc, Node } from "../../model.ts";
import type { MarkdownOpts, PageTitle } from "../mod.ts";
import { CONTAINERS, nameOf } from "../syntax.ts";
import * as atoms from "./atoms.ts";
import * as code from "./code.ts";
import * as inert from "./inert.ts";
import { Ctx, Fence, lines as inlineLines } from "./inline.ts";
import { writerDecision, writerList } from "./items.ts";
import * as marker from "./marker.ts";
import * as table from "./table.ts";

export function render(doc: Doc, opts: MarkdownOpts): string {
  return `${chunks(doc, opts).join("\n\n")}\n`;
}

/** Each top-level block's markdown: `render` joins them with blank lines. */
export function chunks(doc: Doc, opts: MarkdownOpts): string[] {
  const w = new Writer(opts.blockIds, opts.pageTitle, false);
  return w.each(doc.blocks()).map((lines) => lines.join("\n"));
}

/** Lists that would merge with an adjacent list of the same family get the other marker. */
export function family(n: Node): boolean | undefined {
  switch (n.type) {
    case "bulletList":
    case "taskList":
      return false;
    case "orderedList":
      return true;
    default:
      return undefined;
  }
}

/** Two adjacent blocks whose lists would merge (same list family). */
export function sameFamily(p: Node | undefined, n: Node): boolean {
  if (p === undefined) return false;
  const f = family(p);
  return f !== undefined && f === family(n);
}

export function indented(indent: string, lines: readonly string[]): string[] {
  return lines.map((l) => (l === "" ? l : `${indent}${l}`));
}

/** Which list markers a list uses: the alternates keep two adjacent lists apart. */
export type Markers = "Alt" | "Main";
export const Markers = {
  Alt: "Alt",
  Main: "Main",
  from(b: boolean): Markers {
    return b ? "Alt" : "Main";
  },
} as const;

export class Writer {
  constructor(
    readonly ids: boolean,
    readonly pageTitle: PageTitle | undefined,
    /** Inside a directive container (see `inline::lines`). */
    readonly fenced: boolean,
  ) {}

  blocks(nodes: readonly Node[]): string[] {
    const out: string[] = [];
    const each = this.each(nodes);
    for (let i = 0; i < each.length; i++) {
      if (i > 0) out.push("");
      for (const l of each[i] as string[]) out.push(l);
    }
    return out;
  }

  /** The lines of each block (adjacent lists of one family alternate their markers so they stay apart). */
  each(nodes: readonly Node[]): string[][] {
    let prev: Node | undefined;
    let alt = false;
    const out: string[][] = [];
    for (const n of nodes) {
      alt = sameFamily(prev, n) && !alt;
      out.push(this.block(n, Markers.from(alt)));
      prev = n;
    }
    return out;
  }

  block(n: Node, alt: Markers): string[] {
    const lines = marker.block(n.type);
    if (lines !== undefined) return lines;
    const id = this.ids ? n.blockId() : undefined;
    const pairs = n.type === "table" && !table.simple(n) ? [] : atoms.hiddenPairs(n);
    const comment = atoms.comment(id !== undefined ? [id] : [], pairs);
    const body = this.body(n, alt);
    if (n.type === "paragraph" && needsGuard(body)) {
      return guarded(comment, body, RawHtml.from(inert.rawUnsafe(n.content, this.pageTitle)));
    }
    return comment !== undefined ? [comment, ...body] : body;
  }

  body(n: Node, alt: Markers): string[] {
    switch (n.type) {
      case "paragraph":
        return this.paragraph(n);
      case "heading":
        return [this.heading(n)];
      case "bulletList":
      case "orderedList":
      case "taskList":
        return writerList(this, n, alt);
      case "blockquote":
        return this.blocks(n.content).map(quoted);
      default:
        return this.other(n);
    }
  }

  other(n: Node): string[] {
    switch (n.type) {
      case "codeBlock":
      case "mathBlock":
      case "diagram":
        return code.code(n);
      case "horizontalRule":
        return ["---"];
      case "image":
        return [Writer.image(n)];
      default:
        if (n.type === "table" && table.simple(n)) return table.gfm(n, this.pageTitle, Fence.from(this.fenced));
        return this.directive(n);
    }
  }

  paragraph(n: Node): string[] {
    const lines = inlineLines(n.content, Ctx.Para, this.pageTitle, Fence.from(this.fenced));
    return lines.length === 0 ? ["&nbsp;"] : lines;
  }

  heading(n: Node): string {
    const level = Math.min(Math.max(json.asU64(json.get(n.attrs, "level")) ?? 1, 1), 6);
    const hashes = "#".repeat(level);
    const text = inlineLines(n.content, Ctx.Heading, this.pageTitle, Fence.from(this.fenced)).join("");
    return text === "" ? hashes : `${hashes} ${text}`;
  }

  static image(n: Node): string {
    const a = (k: string): boolean => {
      const v = json.get(n.attrs, k);
      return v === undefined || v === null;
    };
    const oneLine = (k: string): boolean => {
      const v = n.attrStr(k);
      return v === undefined || (v !== "" && !/[\n\r]/.test(v));
    };
    const align = n.attrStr("align");
    const alt = n.attrStr("alt");
    const plain =
      ["attachmentId", "blobId", "width", "naturalWidth", "naturalHeight"].every((k) => a(k)) &&
      (align === undefined || align === "center") &&
      oneLine("caption") &&
      (alt === undefined || !/[\n\r]/.test(alt));
    const src = n.attrStr("src");
    if (src !== undefined && plain) return code.imageMd(alt ?? "", src, n.attrStr("caption"));
    return atoms.leaf(n) ?? "";
  }

  directive(n: Node): string[] {
    const line = atoms.leaf(n);
    if (line !== undefined) return [line];
    if (nameOf(CONTAINERS, n.type) === undefined) return this.blocks(n.content);
    const colons = 3 + height(n);
    const out = [atoms.fence(n, colons)];
    const inner = new Writer(this.ids, this.pageTitle, true);
    switch (n.type) {
      case "decisionList":
        for (const d of n.content) out.push(...writerDecision(inner, d));
        break;
      case "table":
        for (const r of n.content) out.push(...inner.row(r));
        break;
      default:
        out.push(...inner.blocks(n.content));
    }
    out.push(":".repeat(colons));
    return out;
  }

  row(r: Node): string[] {
    const out = ["::tr"];
    for (const c of r.content) out.push(...this.directive(c));
    return out;
  }
}

/** Whether a paragraph's text could read as raw HTML. */
type RawHtml = "Unsafe" | "Safe";
const RawHtml = {
  Unsafe: "Unsafe",
  Safe: "Safe",
  from(b: boolean): RawHtml {
    return b ? "Unsafe" : "Safe";
  },
} as const;

/**
 * A paragraph whose first line must not open a line gets its comment (or a no-op) in front.
 * If the text could hold a tag and become raw HTML, the comment keeps its own line.
 * The guard leads the text.
 */
function guarded(comment: string | undefined, body: string[], rawUnsafe: RawHtml): string[] {
  if (rawUnsafe === RawHtml.Unsafe) {
    if (body.length > 0) body[0] = `${inert.GUARD}${body[0] as string}`;
    return comment !== undefined ? [comment, ...body] : body;
  }
  const c = comment ?? atoms.NOOP;
  if (body.length > 0) body[0] = `${c} ${body[0] as string}`;
  return body;
}

function quoted(l: string): string {
  return l === "" ? ">" : `> ${l}`;
}

/** Paragraph text that would read as a link reference definition (`[label]:`), e.g. a link whose code ends `]:`. */
function refdefLike(lines: readonly string[]): boolean {
  if (!(lines[0] ?? "").startsWith("[")) return false;
  const text = lines.join("\n");
  let taken = 0;
  const it = text[Symbol.iterator]();
  const next = (): string | undefined => {
    if (taken >= 1000) return undefined;
    const r = it.next();
    if (r.done === true) return undefined;
    taken++;
    return r.value;
  };
  if (next() !== "[") return false;
  for (let c = next(); c !== undefined; c = next()) {
    switch (c) {
      case "\\":
        next();
        break;
      case "[":
        return false;
      case "]":
        return next() === ":";
      default:
    }
  }
  return false;
}

/** Text that needs a comment on its first line: a link reference definition lookalike, or a leading marker. */
export function needsGuard(lines: readonly string[]): boolean {
  return refdefLike(lines) || marker.opensComment(lines);
}

/** Directive-container levels nested inside `n` (fences get one more colon per level). */
function height(n: Node): number {
  if (n.type === "table" && table.simple(n)) return 0;
  let max = 0;
  for (const c of n.content) {
    const h = height(c) + (isContainer(c) ? 1 : 0);
    if (h > max) max = h;
  }
  return max;
}

function isContainer(c: Node): boolean {
  if (c.type === "table") return !table.simple(c);
  return nameOf(CONTAINERS, c.type) !== undefined;
}
