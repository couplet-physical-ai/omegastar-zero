// Plain text (search, excerpts), the heading outline and the references a page holds, and the storable check.
import { personId } from "./mentions.ts";
import { SchemaError, SchemaErrorCode, emptyRefs } from "./model.ts";
import type { Doc, Heading, Node, Refs } from "./model.ts";
import * as json from "./json.ts";
import { CUT, TEXT_CUT } from "./render/marker.ts";
import { charCount, trim, trimEnd } from "./rs.ts";
import { schema } from "./schema.ts";
import { MAX_TABLE_CELLS } from "./limits.ts";

/**
 * Refuses bodies PostgreSQL cannot store. Both `text` and `jsonb` reject U+0000.
 * The server checks raw Markdown and HTML before parsing. Validation refuses U+0000 in `Doc`; readers remove it.
 * Throws `SchemaError` (`invalid_character`).
 */
export function checkStorable(s: string): void {
  const at = s.indexOf("\0");
  if (at < 0) return;
  const ch = charCount(s.slice(0, at));
  const msg = `U+0000 (NUL) at character ${ch}, which cannot be stored: remove it`;
  throw new SchemaError(SchemaErrorCode.InvalidCharacter, "", msg);
}

/** The `table_too_large` message (docs-app shows it verbatim; count, limit and id are in the error's fields). */
export const TABLE_TOO_LARGE = "Tables can have up to 20,000 cells, so nothing was changed.";

/**
 * Refuses `next` (a REST/MCP/import write) when a table in it holds more than `MAX_TABLE_CELLS` cells and more than
 * the largest table with its block id in `stored`. A stored table over the cap kept the same size or smaller passes.
 * Throws `SchemaError` (`table_too_large`).
 */
export function checkTables(next: Doc, stored: Doc | undefined): void {
  const g = grownTable(next.root(), stored?.root());
  if (g !== undefined) throw g.error();
}

/** A table a write makes too large: where it is and its id. */
export class Grown {
  constructor(
    /** Child indices from the root down to the table. */
    readonly path: number[],
    public blockId: string | undefined,
  ) {}

  error(): SchemaError {
    const e = new SchemaError(SchemaErrorCode.TableTooLarge, pointer(this.path), TABLE_TOO_LARGE);
    e.limit = MAX_TABLE_CELLS;
    e.blockId = this.blockId;
    return e;
  }
}

function pointer(path: readonly number[]): string {
  return path.map((i) => `/content/${i}`).join("");
}

/** The first table of `next` over the cap and larger than the largest table with its id in `stored` (none: 0). */
export function grownTable(next: Node, stored: Node | undefined): Grown | undefined {
  let before: Map<string, number> | undefined;
  return findTable(next, (t, path) => {
    const cells = tableCells(t);
    if (cells <= MAX_TABLE_CELLS) return undefined;
    before ??= stored === undefined ? new Map() : largestById(stored);
    const id = t.blockId();
    const was = (id === undefined ? undefined : before.get(id)) ?? 0;
    return cells > was ? new Grown([...path], id) : undefined;
  });
}

/** Block id → cells of the largest table with that id. */
function largestById(root: Node): Map<string, number> {
  const out = new Map<string, number>();
  findTable(root, (t) => {
    const id = t.blockId();
    if (id !== undefined) {
      const cells = tableCells(t);
      const had = out.get(id);
      out.set(id, had === undefined ? cells : Math.max(had, cells));
    }
    return undefined;
  });
  return out;
}

/** Block ids of the tables over `MAX_TABLE_CELLS` cells, in document order. */
export function oversizedTables(root: Node): string[] {
  const out: string[] = [];
  findTable(root, (t) => {
    if (tableCells(t) > MAX_TABLE_CELLS) {
      const id = t.blockId();
      if (id !== undefined) out.push(id);
    }
    return undefined;
  });
  return out;
}

/**
 * A table's cells as prosemirror-tables' `TableMap` counts them: height (rows) × width (the most columns any row
 * is covered by, rowspans cut at the last row). One pass over the cells into a difference array over the rows.
 */
export function tableCells(table: Node): number {
  const height = table.content.length;
  const diff = Array.from({ length: height + 1 }, () => 0);
  table.content.forEach((row, r) => {
    for (const cell of row.content) {
      const cols = span(cell, "colspan", 1000);
      const rows = span(cell, "rowspan", 65_534);
      const end = Math.min(r + rows, height);
      diff[r] = (diff[r] ?? 0) + cols;
      diff[end] = (diff[end] ?? 0) - cols;
    }
  });
  let run = 0;
  let width = 0;
  diff.forEach((d, i) => {
    run += d;
    width = i === 0 ? run : Math.max(width, run);
  });
  return height * Math.max(width, 0);
}

function span(cell: Node, key: string, max: number): number {
  const v = json.asU64(json.get(cell.attrs, key)) ?? 1;
  return Math.min(Math.max(v, 1), max);
}

/**
 * The first defined result of `f` over tables under `root` in document order, given each child-index path.
 * A heap stack avoids recursion on input depth.
 */
function findTable<T>(root: Node, f: (t: Node, path: readonly number[]) => T | undefined): T | undefined {
  const path: number[] = [];
  const stack: [Node, number, number][] = [];
  for (let i = root.content.length - 1; i >= 0; i--) stack.push([root.content[i] as Node, 0, i]);
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const [n, depth, i] = top;
    path.length = depth;
    path.push(i);
    if (n.type === "table") {
      const out = f(n, path);
      if (out !== undefined) return out;
    }
    for (let j = n.content.length - 1; j >= 0; j--) stack.push([n.content[j] as Node, depth + 1, j]);
  }
  return undefined;
}

/** Plain text: one line per textblock, inline atoms as readable words (`@Name`, dates, status text). */
export function toText(doc: Doc): string {
  const out: string[] = [];
  writeText(doc.root(), out);
  return trimEnd(out.join(""));
}

function writeText(node: Node, out: string[]): void {
  if (node.type === CUT) {
    out.push(TEXT_CUT, "\n");
    return;
  }
  const s = schema();
  const found = s.node(node.type);
  const textblock = found !== undefined && (found[1].inlineContent(s) || found[1].code);
  if (textblock) {
    for (const c of node.content) out.push(inlineText(c));
    out.push("\n");
    return;
  }
  const line = atomBlockText(node);
  if (line !== undefined) out.push(line, "\n");
  for (const c of node.content) writeText(c, out);
}

function atomBlockText(node: Node): string | undefined {
  const attr = (k: string): string => node.attrStr(k) ?? "";
  let line: string;
  switch (node.type) {
    case "image":
      line = [attr("alt"), attr("caption")].filter((s) => s !== "").join(" ");
      break;
    case "file":
      line = attr("name");
      break;
    case "expand":
      line = attr("title");
      break;
    case "linkCard":
    case "embed":
      line = attr("url");
      break;
    default:
      line = "";
  }
  return line === "" ? undefined : line;
}

/** The text an inline node contributes. */
export function inlineText(n: Node): string {
  switch (n.type) {
    case "text":
      return n.text ?? "";
    case "hardBreak":
      return "\n";
    default:
      return atomText(n);
  }
}

function atomText(n: Node): string {
  const attr = (k: string): string => n.attrStr(k) ?? "";
  switch (n.type) {
    case "mention":
      return `@${mentionName(n)}`;
    case "date":
      return attr("date");
    case "status":
      return attr("text");
    case "emoji":
      return n.attrStr("char") ?? `:${attr("name")}:`;
    case "math":
      return attr("latex");
    case "entityLink":
      return n.attrStr("label") ?? `${attr("kind")}:${attr("id")}`;
    default:
      return "";
  }
}

/**
 * The label, else "someone" (a person id) or "unknown user"; never the address (`mention.email` is `stripOnWrite`,
 * and old content may still carry one).
 */
function mentionName(n: Node): string {
  const l = n.attrStr("label");
  const label = l !== undefined && trim(l) !== "" ? l : undefined;
  const none = personId(n) !== undefined ? "someone" : "unknown user";
  return label ?? none;
}

/** Every heading in document order; `id` is the heading's blockId (anchor `#h-<blockId>`). */
export function outline(doc: Doc): Heading[] {
  const out: Heading[] = [];
  collectHeadings(doc.root(), out);
  return out;
}

function collectHeadings(node: Node, out: Heading[]): void {
  if (node.type === "heading") {
    const raw = json.asU64(json.get(node.attrs, "level")) ?? 1;
    const level = Math.min(Math.max(raw, 1), 6);
    const text = node.content.map(inlineText).join("");
    const id = node.blockId() ?? null;
    out.push({ level, text: trim(text), id, blockId: id });
    return;
  }
  for (const c of node.content) collectHeadings(c, out);
}

/** Links, page ids, mentions, blob/attachment ids and entity links, deduplicated in document order. */
export function refs(doc: Doc): Refs {
  const c = new Collector();
  c.node(doc.root());
  const r = emptyRefs();
  const [links, pageIds, mentions, blobIds, attachmentIds, entities, mentionEmails] = c.lists;
  r.links = links;
  r.pageIds = pageIds;
  r.mentions = mentions;
  r.mentionEmails = mentionEmails;
  r.blobIds = blobIds;
  r.attachmentIds = attachmentIds;
  r.entities = entities;
  return r;
}

const LINKS = 0;
const PAGE_IDS = 1;
const MENTIONS = 2;
const BLOB_IDS = 3;
const ATTACHMENT_IDS = 4;
const ENTITIES = 5;
const MENTION_EMAILS = 6;

/** What a file node is (Rust `flag!` enum). */
type FileKind = "Image" | "Attachment";

/** The `Refs` lists in field order, each with the set of values already in it (deduplication stays linear). */
class Collector {
  lists: [string[], string[], string[], string[], string[], string[], string[]] = [[], [], [], [], [], [], []];
  seen: Set<string>[] = [new Set(), new Set(), new Set(), new Set(), new Set(), new Set(), new Set()];

  /** Adds `v` once; empty values are not references. */
  push(list: number, v: string | undefined): void {
    if (v === undefined || v === "") return;
    const out = this.lists[list];
    const seen = this.seen[list];
    if (out === undefined || seen === undefined) return;
    if (!seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }

  node(n: Node): void {
    for (const m of n.marks) {
      if (m.type === "link") this.push(LINKS, json.asStr(json.get(m.attrs, "href")));
    }
    switch (n.type) {
      case "linkCard":
      case "embed":
        this.push(LINKS, n.attrStr("url"));
        break;
      case "image":
        this.files(n, "Image");
        break;
      case "file":
        this.files(n, "Attachment");
        break;
      case "pageLink":
      case "include":
      case "childPages":
        this.push(PAGE_IDS, n.attrStr("pageId"));
        break;
      case "mention":
        this.mention(n);
        break;
      case "entityLink": {
        const k = n.attrStr("kind");
        const i = n.attrStr("id");
        this.push(ENTITIES, k !== undefined && i !== undefined ? `${k}:${i}` : undefined);
        break;
      }
      default:
        break;
    }
    for (const c of n.content) this.node(c);
  }

  /** Its person id; the address only when it has none (an address beside an id is inert). */
  mention(n: Node): void {
    const id = personId(n);
    if (id !== undefined) this.push(MENTIONS, id);
    else this.push(MENTION_EMAILS, n.attrStr("email"));
  }

  files(n: Node, image: FileKind): void {
    this.push(BLOB_IDS, n.attrStr("blobId"));
    this.push(ATTACHMENT_IDS, n.attrStr("attachmentId"));
    if (image === "Image") this.push(LINKS, n.attrStr("src"));
  }
}
