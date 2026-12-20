// Finished textblocks and leaf blocks: paragraphs (split around images), math blocks, headings, code, quotes.
import type { Alignment, BlockQuoteKind } from "../../cmark/mod.ts";
import type { JsonObject } from "../../json.ts";
import * as json from "../../json.ts";
import { Node } from "../../model.ts";
import { isWhitespace, trim } from "../../rs.ts";
import { paragraph } from "./nodes.ts";

/** Whether a paragraph holding one no-break space reads as an empty paragraph. */
export type Nbsp = "Empty" | "Kept";
export const Nbsp = {
  Empty: "Empty",
  Kept: "Kept",
  from(b: boolean): Nbsp {
    return b ? "Empty" : "Kept";
  },
} as const;

/** A paragraph's inline nodes as blocks: a lone `$$…$$` is a math block, images split it into blocks. */
export function paraBlocks(nodes: Node[], nbsp: Nbsp): Node[] {
  const only = nodes.length === 1 ? nodes[0] : undefined;
  if (nbsp === "Empty" && only !== undefined && only.text === "\u00a0" && only.marks.length === 0) {
    return [paragraph([])];
  }
  const latex = loneDisplay(nodes);
  if (latex !== undefined) return [codeLike("mathBlock", {}, latex)];
  if (!nodes.some((n) => n.type === "image")) return [paragraph(inlineMath(nodes))];
  const out: Node[] = [];
  let run: Node[] = [];
  for (const n of nodes) {
    if (n.type !== "image") {
      run.push(n);
      continue;
    }
    pushRun(out, run);
    run = [];
    out.push(n);
  }
  pushRun(out, run);
  return out;
}

function pushRun(out: Node[], run: Node[]): void {
  const blank = run.every((n) => n.isText() && (n.text === undefined || trim(n.text) === ""));
  if (!blank) out.push(paragraph(inlineMath(run)));
}

function loneDisplay(nodes: Node[]): string | undefined {
  let found: string | undefined;
  for (const n of nodes) {
    if (n.type === "__display" && found === undefined) {
      found = n.attrStr("latex");
    } else if (n.type === "text" && n.text !== undefined && isBlank(n.text)) {
      // whitespace between: skipped
    } else {
      return undefined;
    }
  }
  if (found === undefined) return undefined;
  let l = found.startsWith("\n") ? found.slice(1) : found;
  l = l.endsWith("\n") ? l.slice(0, -1) : l;
  return l;
}

function isBlank(s: string): boolean {
  for (const c of s) if (!isWhitespace(c)) return false;
  return true;
}

/** Display math inside running text becomes inline math. */
export function inlineMath(nodes: Node[]): Node[] {
  for (const n of nodes) {
    if (n.type === "__display") n.type = "math";
  }
  return nodes;
}

export function heading(level: number, nodes: Node[]): Node {
  return Node.element("heading", { level }, inlineMath(nodes));
}

/** A code-content node (`codeBlock`, `mathBlock`, `diagram`) holding `text`. */
export function codeLike(kind: string, attrs: JsonObject, text: string): Node {
  const content = text === "" ? [] : [Node.text(text, [])];
  return Node.element(kind, attrs, content);
}

/** A fenced or indented code block: `mermaid` → diagram, `math` → math block. */
export function code(info: string | undefined, text: string): Node {
  const t = text.endsWith("\n") ? text.slice(0, -1) : text;
  const lang = info === undefined ? "" : (firstWord(info) ?? "");
  if (lang === "mermaid") return codeLike("diagram", {}, t);
  if (lang === "math") return codeLike("mathBlock", {}, t);
  const attrs: JsonObject = {};
  if (lang !== "") json.set(attrs, "language", lang);
  return codeLike("codeBlock", attrs, t);
}

/** `s.split_whitespace().next()` (Unicode `White_Space`). */
function firstWord(s: string): string | undefined {
  let start = -1;
  let i = 0;
  while (i < s.length) {
    const c = String.fromCodePoint(s.codePointAt(i) as number);
    const ws = isWhitespace(c);
    if (start < 0 && !ws) start = i;
    else if (start >= 0 && ws) return s.slice(start, i);
    i += c.length;
  }
  return start < 0 ? undefined : s.slice(start);
}

/** A blockquote; GitHub alerts (`> [!WARNING]`) become panels. */
export function quote(kind: BlockQuoteKind | undefined, blocks: Node[]): Node {
  if (kind === undefined) return Node.element("blockquote", {}, blocks);
  const panel = { Note: "note", Tip: "tip", Important: "info", Warning: "warning", Caution: "error" }[kind];
  return Node.element("panel", { kind: panel }, blocks);
}

/**
 * Raw HTML or a stray directive kept as text. Write one paragraph with hard breaks between lines.
 * After `room` nodes, append the remaining text to one node.
 */
export function literal(text: string, room: number): Node {
  const t = text.endsWith("\n") ? text.slice(0, -1) : text;
  const content: Node[] = [];
  let at = 0;
  // `t.split('\n')`, one line at a time (no array of every line)
  for (;;) {
    const nl = t.indexOf("\n", at);
    const lineEnd = nl < 0 ? t.length : nl;
    if (at > 0 && content.length + 2 > room) {
      append(content, t.slice(at - 1));
      break;
    }
    if (at > 0) content.push(Node.element("hardBreak", {}, []));
    if (lineEnd > at) content.push(Node.text(t.slice(at, lineEnd), []));
    if (nl < 0) break;
    at = lineEnd + 1;
  }
  return paragraph(content);
}

function append(content: Node[], s: string): void {
  const last = content[content.length - 1];
  if (last !== undefined && last.text !== undefined) last.text += s;
  else content.push(Node.text(s, []));
}

/** A table cell's kind. */
export type CellKind = "Header" | "Data";
export const CellKind = {
  Header: "Header",
  Data: "Data",
  from(b: boolean): CellKind {
    return b ? "Header" : "Data";
  },
} as const;

/** A GFM table cell: its paragraphs take the column alignment. */
export function cell(head: CellKind, align: Alignment, nodes: Node[]): Node {
  const blocks = paraBlocks(nodes, "Kept");
  const a = align === "Left" ? "left" : align === "Center" ? "center" : align === "Right" ? "right" : undefined;
  for (const b of blocks) {
    if (b.type === "paragraph" && a !== undefined) json.set(b.attrs, "textAlign", a);
  }
  return Node.element(head === "Header" ? "tableHeader" : "tableCell", {}, blocks);
}
