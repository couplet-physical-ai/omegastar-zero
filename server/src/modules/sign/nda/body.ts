// The NDA wording as HTML: what the API takes and answers, and the block tree the PDF is made from.
//
// KEEP (API contract and security): parse5 parses the HTML. It keeps only the elements the NDA editor knows
// and writes them back in one canonical form. Those are paragraphs, headings, lists, tables, bold, italic,
// underline, links, line breaks, fill-in fields, the signature block and page breaks. Everything else is dropped
// or unwrapped, so no script, style, image or attribute from a request reaches the app or the PDF. The canonical
// form also tells whether wording still equals its starter: equal HTML in any spelling writes the same text.

import { escapeAttribute, escapeText } from "entities";
import { type DefaultTreeAdapterMap, parseFragment } from "parse5";

import { invalid } from "../model.ts";

type ParentNode = DefaultTreeAdapterMap["parentNode"];
type ChildNode = DefaultTreeAdapterMap["childNode"];
type Element = DefaultTreeAdapterMap["element"];

/** The fill-in fields, in the order the editor offers them. */
export const FIELDS = [
  { key: "counterparty_name", label: "Counterparty name" },
  { key: "counterparty_company", label: "Counterparty company" },
  { key: "counterparty_email", label: "Counterparty email" },
  { key: "effective_date", label: "Effective date" },
  { key: "our_signer", label: "Our signer" },
  { key: "our_company", label: "Our company" },
] as const;

export type FieldKey = (typeof FIELDS)[number]["key"];

export const FIELD_KEYS: readonly FieldKey[] = FIELDS.map((f) => f.key);

export function isFieldKey(key: string): key is FieldKey {
  return (FIELD_KEYS as readonly string[]).includes(key);
}

export function fieldLabel(key: FieldKey): string {
  return FIELDS.find((f) => f.key === key)?.label ?? key;
}

/** Inline formatting. */
export interface Marks {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  href: string | null;
}

export type Inline =
  | { kind: "text"; text: string; marks: Marks }
  | { kind: "field"; key: FieldKey; marks: Marks }
  | { kind: "br" };

export interface Cell {
  header: boolean;
  colspan: number;
  content: Block[];
}

export type Block =
  | { kind: "p" | "h1" | "h2" | "h3"; content: Inline[] }
  | { kind: "ul" | "ol"; items: Block[][] }
  | { kind: "table"; rows: Cell[][] }
  | { kind: "signatures" }
  | { kind: "pagebreak" };

/** The longest wording the API takes, in characters of HTML. */
export const MAX_HTML = 512 * 1024;
/** How deep elements may nest. */
const MAX_DEPTH = 48;
/** The widest table, in columns. */
const MAX_COLUMNS = 12;

const PLAIN: Marks = { bold: false, italic: false, underline: false, href: null };

/** Elements dropped with everything inside them. */
const DROP = new Set([
  "script", "style", "template", "head", "title", "meta", "link", "base", "iframe", "frame", "frameset", "object",
  "embed", "svg", "math", "noscript", "img", "picture", "video", "audio", "canvas", "input", "button", "select",
  "textarea", "option", "colgroup", "col", "caption", "map", "area", "source", "track", "dialog", "hr",
]);

/** Elements that start a block of their own. */
const BLOCKS = new Set([
  "p", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "table", "thead", "tbody", "tfoot", "tr", "td", "th",
  "div", "section", "article", "header", "footer", "main", "aside", "nav", "blockquote", "pre", "figure",
  "figcaption", "address", "dl", "dt", "dd", "form", "fieldset", "details", "summary", "body", "html",
]);

const HEADINGS: Record<string, "h1" | "h2" | "h3"> = { h1: "h1", h2: "h2", h3: "h3", h4: "h3", h5: "h3", h6: "h3" };

function isElement(node: ChildNode | ParentNode): node is Element {
  return "tagName" in node;
}

function attr(element: Element, name: string): string | null {
  return element.attrs.find((a) => a.name === name)?.value ?? null;
}

/** A link a PDF and the app may follow: http, https and mailto only. */
export function safeHref(value: string | null): string | null {
  if (value === null) return null;
  const href = value.trim();
  if (href === "" || href.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:" ? href : null;
}

class Reader {
  /** Where the reader is, for error messages. */
  depth = 0;

  blocks(parent: ParentNode, top: boolean): Block[] {
    const out: Block[] = [];
    let pending: Inline[] = [];
    const flush = () => {
      const content = tidy(pending);
      pending = [];
      if (content.length > 0) out.push({ kind: "p", content });
    };
    for (const node of parent.childNodes) {
      if (!isElement(node)) {
        if (node.nodeName === "#text") pending.push(...this.inline(node, PLAIN));
        continue;
      }
      const tag = node.tagName;
      if (DROP.has(tag)) continue;
      if (!BLOCKS.has(tag) && attr(node, "data-signatures") === null && attr(node, "data-page-break") === null) {
        pending.push(...this.inline(node, PLAIN));
        continue;
      }
      flush();
      out.push(...this.block(node, top));
    }
    flush();
    return out;
  }

  block(element: Element, top: boolean): Block[] {
    this.enter();
    try {
      const tag = element.tagName;
      if (attr(element, "data-signatures") !== null) {
        if (!top) throw invalid("html", "the signature block sits at the top level, outside lists and tables");
        return [{ kind: "signatures" }];
      }
      if (attr(element, "data-page-break") !== null) {
        if (!top) throw invalid("html", "a page break sits at the top level, outside lists and tables");
        return [{ kind: "pagebreak" }];
      }
      if (tag === "p" || tag === "pre" || tag === "dt" || tag === "dd" || tag === "summary" || tag === "figcaption") {
        return [{ kind: "p", content: tidy(this.inlines(element, PLAIN)) }];
      }
      const heading = HEADINGS[tag];
      if (heading !== undefined) return [{ kind: heading, content: tidy(this.inlines(element, PLAIN)) }];
      if (tag === "ul" || tag === "ol") return [{ kind: tag, items: this.items(element) }];
      if (tag === "li") return [{ kind: "ul", items: [this.cellBlocks(element)] }];
      if (tag === "table") return [this.table(element)];
      if (tag === "tr" || tag === "td" || tag === "th" || tag === "thead" || tag === "tbody" || tag === "tfoot") {
        return [this.table(element)];
      }
      return this.blocks(element, top);
    } finally {
      this.depth -= 1;
    }
  }

  enter(): void {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) throw invalid("html", `nests deeper than ${MAX_DEPTH} elements`);
  }

  /** The blocks inside a list item or a table cell: never empty, at least one paragraph. */
  cellBlocks(element: Element): Block[] {
    const content = this.blocks(element, false);
    return content.length > 0 ? content : [{ kind: "p", content: [] }];
  }

  items(list: Element): Block[][] {
    const items: Block[][] = [];
    for (const node of list.childNodes) {
      if (!isElement(node)) {
        if (node.nodeName === "#text" && "value" in node && node.value.trim() !== "") {
          items.push([{ kind: "p", content: tidy(this.inline(node, PLAIN)) }]);
        }
        continue;
      }
      if (DROP.has(node.tagName)) continue;
      this.enter();
      try {
        if (node.tagName === "li") items.push(this.cellBlocks(node));
        else items.push(this.block(node, false));
      } finally {
        this.depth -= 1;
      }
    }
    return items;
  }

  table(element: Element): Block {
    const rows: Cell[][] = [];
    const visit = (node: Element) => {
      for (const child of node.childNodes) {
        if (!isElement(child) || DROP.has(child.tagName)) continue;
        if (child.tagName === "tr") rows.push(this.row(child));
        else if (child.tagName === "thead" || child.tagName === "tbody" || child.tagName === "tfoot") visit(child);
      }
    };
    if (element.tagName === "tr") rows.push(this.row(element));
    else if (element.tagName === "td" || element.tagName === "th") rows.push([this.cell(element)]);
    else visit(element);
    for (const row of rows) {
      const width = row.reduce((n, cell) => n + cell.colspan, 0);
      if (width > MAX_COLUMNS) throw invalid("html", `a table is wider than ${MAX_COLUMNS} columns`);
    }
    return { kind: "table", rows: rows.filter((row) => row.length > 0) };
  }

  row(tr: Element): Cell[] {
    const cells: Cell[] = [];
    for (const child of tr.childNodes) {
      if (isElement(child) && (child.tagName === "td" || child.tagName === "th")) cells.push(this.cell(child));
    }
    return cells;
  }

  cell(element: Element): Cell {
    this.enter();
    try {
      const span = Number.parseInt(attr(element, "colspan") ?? "1", 10);
      const colspan = Number.isFinite(span) && span > 1 ? Math.min(span, MAX_COLUMNS) : 1;
      return { header: element.tagName === "th", colspan, content: this.cellBlocks(element) };
    } finally {
      this.depth -= 1;
    }
  }

  inlines(parent: ParentNode, marks: Marks): Inline[] {
    const out: Inline[] = [];
    for (const node of parent.childNodes) out.push(...this.inline(node, marks));
    return out;
  }

  inline(node: ChildNode, marks: Marks): Inline[] {
    if (!isElement(node)) {
      if (node.nodeName === "#text" && "value" in node) return [{ kind: "text", text: node.value, marks }];
      return [];
    }
    const tag = node.tagName;
    if (DROP.has(tag)) return [];
    this.enter();
    try {
      const field = attr(node, "data-field");
      if (field !== null) {
        if (!isFieldKey(field)) {
          throw invalid("html", `data-field "${field.slice(0, 40)}" is none of ${FIELD_KEYS.join(", ")}`);
        }
        return [{ kind: "field", key: field, marks }];
      }
      if (attr(node, "data-signatures") !== null || attr(node, "data-page-break") !== null) {
        throw invalid("html", "the signature block and page breaks sit at the top level, outside text");
      }
      switch (tag) {
        case "br":
          return [{ kind: "br" }];
        case "strong":
        case "b":
          return this.inlines(node, { ...marks, bold: true });
        case "em":
        case "i":
          return this.inlines(node, { ...marks, italic: true });
        case "u":
          return this.inlines(node, { ...marks, underline: true });
        case "a": {
          const href = safeHref(attr(node, "href"));
          return this.inlines(node, href === null ? marks : { ...marks, href });
        }
        default:
          return this.inlines(node, marks);
      }
    } finally {
      this.depth -= 1;
    }
  }
}

function sameMarks(a: Marks, b: Marks): boolean {
  return a.bold === b.bold && a.italic === b.italic && a.underline === b.underline && a.href === b.href;
}

/** HTML's white space rules for one line of text: runs collapse to one space, none at either end or by a break. */
export function tidy(content: readonly Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const item of content) {
    if (item.kind !== "text") {
      out.push(item);
      continue;
    }
    const text = item.text.replace(/[\t\n\f\r ]+/gu, " ");
    const last = out.at(-1);
    const spaced = last === undefined || last.kind === "br" || (last.kind === "text" && last.text.endsWith(" "));
    const trimmed = spaced ? text.replace(/^ /u, "") : text;
    if (trimmed === "") continue;
    if (last !== undefined && last.kind === "text" && sameMarks(last.marks, item.marks)) {
      out[out.length - 1] = { ...last, text: last.text + trimmed };
    } else {
      out.push({ kind: "text", text: trimmed, marks: item.marks });
    }
  }
  // No space before a break or at the end.
  for (let index = out.length - 1; index >= 0; index -= 1) {
    const item = out[index];
    const next = out[index + 1];
    if (item?.kind !== "text" || !(next === undefined || next.kind === "br")) continue;
    const text = item.text.replace(/ $/u, "");
    if (text === "") out.splice(index, 1);
    else out[index] = { ...item, text };
  }
  return out;
}

/** Reads wording as HTML into blocks, refusing what the editor cannot hold. */
export function readHtml(html: string): Block[] {
  if (html.length > MAX_HTML) throw invalid("html", `is longer than ${MAX_HTML} characters`);
  const fragment = parseFragment(html);
  const blocks = new Reader().blocks(fragment, true);
  if (blocks.filter((b) => b.kind === "signatures").length > 1) {
    throw invalid("html", "holds more than one signature block");
  }
  return blocks;
}

function wrapMarks(inner: string, marks: Marks): string {
  let out = inner;
  if (marks.underline) out = `<u>${out}</u>`;
  if (marks.italic) out = `<em>${out}</em>`;
  if (marks.bold) out = `<strong>${out}</strong>`;
  if (marks.href !== null) out = `<a href="${escapeAttribute(marks.href)}">${out}</a>`;
  return out;
}

function writeInline(item: Inline): string {
  switch (item.kind) {
    case "br":
      return "<br>";
    case "text":
      return wrapMarks(escapeText(item.text), item.marks);
    case "field":
      return wrapMarks(`<span data-field="${item.key}">${escapeText(fieldLabel(item.key))}</span>`, item.marks);
  }
}

function writeBlocks(blocks: readonly Block[]): string {
  return blocks.map(writeBlock).join("");
}

function writeBlock(block: Block): string {
  switch (block.kind) {
    case "p":
    case "h1":
    case "h2":
    case "h3":
      return `<${block.kind}>${block.content.map(writeInline).join("")}</${block.kind}>`;
    case "ul":
    case "ol":
      return `<${block.kind}>${block.items.map((item) => `<li>${writeBlocks(item)}</li>`).join("")}</${block.kind}>`;
    case "table": {
      const rows = block.rows.map((row) => {
        const cells = row.map((cell) => {
          const tag = cell.header ? "th" : "td";
          const span = cell.colspan > 1 ? ` colspan="${cell.colspan}"` : "";
          return `<${tag}${span}>${writeBlocks(cell.content)}</${tag}>`;
        });
        return `<tr>${cells.join("")}</tr>`;
      });
      return `<table><tbody>${rows.join("")}</tbody></table>`;
    }
    case "signatures":
      return `<div data-signatures=""></div>`;
    case "pagebreak":
      return `<div data-page-break=""></div>`;
  }
}

/** Blocks as canonical HTML. */
export function writeHtml(blocks: readonly Block[]): string {
  return writeBlocks(blocks);
}

/** Any HTML the API takes, in its canonical form. */
export function canonical(html: string): string {
  return writeHtml(readHtml(html));
}

/** Every inline item of `blocks`, in reading order, with the blocks it sits in. */
export function* inlinesOf(blocks: readonly Block[]): Generator<Inline> {
  for (const block of blocks) {
    switch (block.kind) {
      case "p":
      case "h1":
      case "h2":
      case "h3":
        yield* block.content;
        break;
      case "ul":
      case "ol":
        for (const item of block.items) yield* inlinesOf(item);
        break;
      case "table":
        for (const row of block.rows) for (const cell of row) yield* inlinesOf(cell.content);
        break;
      case "signatures":
      case "pagebreak":
        break;
    }
  }
}

/** The fill-in fields `blocks` use. */
export function fieldsUsed(blocks: readonly Block[]): FieldKey[] {
  const keys = new Set<FieldKey>();
  for (const item of inlinesOf(blocks)) if (item.kind === "field") keys.add(item.key);
  return FIELD_KEYS.filter((key) => keys.has(key));
}

/** `blocks` with each fill-in field replaced by its value as text. */
export function fill(blocks: readonly Block[], values: Readonly<Record<FieldKey, string>>): Block[] {
  const inline = (content: readonly Inline[]): Inline[] =>
    tidy(
      content.map((item): Inline => (item.kind === "field" ? { kind: "text", text: values[item.key], marks: item.marks } : item)),
    );
  const each = (list: readonly Block[]): Block[] =>
    list.map((block): Block => {
      switch (block.kind) {
        case "p":
        case "h1":
        case "h2":
        case "h3":
          return { kind: block.kind, content: inline(block.content) };
        case "ul":
        case "ol":
          return { kind: block.kind, items: block.items.map(each) };
        case "table":
          return { kind: "table", rows: block.rows.map((row) => row.map((cell) => ({ ...cell, content: each(cell.content) }))) };
        case "signatures":
        case "pagebreak":
          return block;
      }
    });
  return each(blocks);
}
