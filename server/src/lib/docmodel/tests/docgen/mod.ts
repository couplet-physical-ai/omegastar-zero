// A small generator of valid documents, driven by the schema's node list (shared by the markdown and merge tests).
import * as json from "../../json.ts";
import type { Json, JsonObject } from "../../json.ts";
import { type Doc, Node, nodeFromJson } from "../../model.ts";
import { repair } from "../../repair.ts";

const MASK = (1n << 64n) - 1n;

/** xorshift64 over a `u64` (BigInt), bit for bit the Rust test generator. */
export class Rng {
  private state: bigint;

  constructor(seed: bigint) {
    this.state = BigInt.asUintN(64, seed) | 1n;
  }

  private next(): bigint {
    let s = this.state;
    s ^= (s << 13n) & MASK;
    s ^= s >> 7n;
    s ^= (s << 17n) & MASK;
    this.state = s;
    return s;
  }

  below(n: number): number {
    return Number(this.next() % BigInt(Math.max(n, 1)));
  }

  pick<T>(xs: readonly T[]): T {
    return xs[this.below(xs.length)] as T;
  }

  chance(percent: number): boolean {
    return this.below(100) < percent;
  }
}

const WORDS: readonly string[] = [
  "a",
  "word",
  " ",
  "  ",
  "2 * 3",
  "snake_case",
  "*",
  "_",
  "~",
  "`",
  "[",
  "]",
  "<",
  ">",
  "&",
  "&amp;",
  "$",
  ":",
  "::",
  ":rocket:",
  "#",
  "-",
  "1.",
  "|",
  "\\",
  "!",
  "é",
  "🚀",
  "\u{a0}",
  "{",
  "}",
  "(",
  ")",
  '"',
  "<u>",
  "<!--",
  ":::",
  ":date[x]",
  "**",
  "__",
  "~~",
  "x.",
  "=",
  "+",
  "\t",
];
const UUID = "019a8f2e-7c1d-7a3b-9c2e-0123456789ab";
const PERSON = "019a8f2e-7c1d-7a3b-9c2e-0123456789ac";
const COLORS: readonly string[] = ["gray", "red", "blue", "yellow", "pink"];
const HREFS: readonly string[] = ["https://x.io/a(b)", "mailto:a@x.io", "https://x.io/?a=1&b=2"];
/** Stored percent-encodings must come back as stored, never decoded or double-encoded. */
const ENCODED: readonly string[] = ["https://x.io/a%C2%A0b", "https://x.io/100%25", "https://x.io/%25C2%25A0?q=%C2%A0"];

/** One draw, as `pick(HREFS)` was (k % 3 is the same), so old seeds keep their hrefs three times in four. */
function href(r: Rng): string {
  const k = r.below(4 * HREFS.length);
  return k >= 3 * HREFS.length ? (ENCODED[k % ENCODED.length] as string) : (HREFS[k % HREFS.length] as string);
}

function text(r: Rng): string {
  const n = 1 + r.below(4);
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(r.pick(WORDS));
  return out.join("");
}

function opt(r: Rng, v: Json): Json {
  return r.chance(50) ? v : null;
}

function marks(r: Rng): Json[] {
  const link: Json = { type: "link", attrs: { href: href(r) } };
  if (r.chance(12)) {
    return r.chance(50) ? [{ type: "code" }] : [link, { type: "code" }];
  }
  const out: Json[] = [];
  for (const kind of ["bold", "italic", "strike", "underline"]) {
    if (r.chance(25)) out.push({ type: kind });
  }
  if (r.chance(15)) out.push(link);
  if (r.chance(10)) {
    const type = r.pick(["textColor", "highlight"]);
    out.push({ type, attrs: { color: r.pick(COLORS) } });
  }
  if (r.chance(10)) out.push({ type: r.pick(["subscript", "superscript"]) });
  return out;
}

/** A mention stores no address; one with neither id nor label is written as a bare `:mention` (read as text). */
function mention(r: Rng): JsonObject {
  const id = opt(r, PERSON);
  const label = opt(r, "Ana [R]");
  return { type: "mention", attrs: { id, label } };
}

function atom(r: Rng): Json {
  let a: JsonObject;
  switch (r.below(8)) {
    case 0:
      a = mention(r);
      break;
    case 1:
      a = { type: "pageLink", attrs: { pageId: UUID, targetBlockId: opt(r, "abcdefgh") } };
      break;
    case 2:
      a = { type: "entityLink", attrs: { kind: "part", id: "P-1|2", label: opt(r, 'Bolt "M8"') } };
      break;
    case 3:
      a = { type: "date", attrs: { date: "2026-11-13" } };
      break;
    case 4: {
      const t = r.pick(["", "In review", "a]b"]);
      const tone = r.pick(["neutral", "info"]);
      a = { type: "status", attrs: { text: t, tone } };
      break;
    }
    case 5:
      a = { type: "emoji", attrs: { char: "🚀", name: opt(r, "rocket") } };
      break;
    case 6:
      a = { type: "math", attrs: { latex: r.pick(["x^2", "a $ b", " x", "\\frac{a}{b}", "{", ""]) } };
      break;
    default:
      return { type: "hardBreak" };
  }
  if (r.chance(20)) a.marks = [{ type: "bold" }];
  return a;
}

export function inline(r: Rng): Json[] {
  const n = r.below(6);
  const out: Json[] = [];
  for (let i = 0; i < n; i++) {
    if (r.chance(70)) {
      const t = text(r);
      out.push({ type: "text", text: t, marks: marks(r) });
    } else {
      out.push(atom(r));
    }
  }
  return out;
}

function textblockAttrs(r: Rng): JsonObject {
  const align: Json = r.chance(20) ? r.pick(["left", "center", "justify"]) : null;
  const indent = r.chance(15) ? r.below(9) : 0;
  return { textAlign: align, indent };
}

function para(r: Rng, _depth: number): Json {
  const attrs = textblockAttrs(r);
  return { type: "paragraph", attrs, content: inline(r) };
}

function heading(r: Rng, _depth: number): Json {
  const attrs = textblockAttrs(r);
  attrs.level = 1 + r.below(6);
  return { type: "heading", attrs, content: inline(r) };
}

function item(r: Rng, depth: number, kind: string): Json {
  const content: Json[] = [para(r, depth)];
  const n = r.below(3);
  for (let i = 0; i < n; i++) content.push(block(r, depth + 1));
  return { type: kind, attrs: { checked: r.chance(50) }, content };
}

function list(r: Rng, depth: number): Json {
  const [kind, itemKind] = r.pick([
    ["bulletList", "listItem"],
    ["orderedList", "listItem"],
    ["taskList", "taskItem"],
  ] as const);
  const items: Json[] = [];
  const n = r.below(3);
  for (let i = 0; i <= n; i++) items.push(item(r, depth, itemKind));
  const ty: Json = r.chance(20) ? "a" : null;
  return { type: kind, attrs: { start: r.pick([0, 1, 1, 7, 10]), type: ty }, content: items };
}

function decisions(r: Rng, _depth: number): Json {
  const items: Json[] = [];
  const n = r.below(3);
  for (let i = 0; i <= n; i++) {
    const state = r.pick(["decided", "undecided"]);
    items.push({ type: "decisionItem", attrs: { state }, content: inline(r) });
  }
  return { type: "decisionList", content: items };
}

function container(r: Rng, depth: number): Json {
  const content: Json[] = [];
  const n = r.below(3);
  for (let i = 0; i <= n; i++) content.push(block(r, depth + 1));
  switch (r.below(3)) {
    case 0:
      return { type: "blockquote", content };
    case 1: {
      const kind = r.pick(["info", "error"]);
      return { type: "panel", attrs: { kind, emoji: opt(r, "⚠️") }, content };
    }
    default:
      return { type: "expand", attrs: { title: r.pick(["", "Details", 'a "b" -->']) }, content };
  }
}

function code(r: Rng, _depth: number): Json {
  const body = r.pick(["fn main() {}", "a\n\n  b\n", "```\nx", "", "x^2", "- y", "$$", "\\a\\\\", "graph TD"]);
  const content: Json = body === "" ? [] : [{ type: "text", text: body }];
  switch (r.below(3)) {
    case 0:
      return { type: "mathBlock", content };
    case 1:
      return { type: "diagram", content };
    default: {
      const language = opt(r, "c++");
      const title = opt(r, 'main.rs "x"');
      const wrap = r.chance(30);
      const lineNumbers = r.chance(30);
      return { type: "codeBlock", content, attrs: { language, title, wrap, lineNumbers } };
    }
  }
}

function cell(r: Rng, depth: number, head: boolean, simple: boolean): Json {
  const kind = head ? "tableHeader" : "tableCell";
  if (simple) return { type: kind, content: [{ type: "paragraph", content: inline(r) }] };
  const content: Json[] = [];
  const n = r.below(2);
  for (let i = 0; i <= n; i++) content.push(block(r, depth + 2));
  const colwidth: Json = r.chance(30) ? [100, 200] : null;
  const colspan = 1 + r.below(2);
  return { type: kind, attrs: { colspan, colwidth, background: opt(r, "green") }, content };
}

function table(r: Rng, depth: number): Json {
  const simple = r.chance(50);
  const rowCount = 1 + r.below(3);
  const cols = 1 + r.below(3);
  const row = (i: number): Json => {
    const cells: Json[] = [];
    for (let c = 0; c < cols; c++) {
      const head = i === 0 || (!simple && r.chance(20));
      cells.push(cell(r, depth, head, simple));
    }
    return { type: "tableRow", content: cells };
  };
  const rows: Json[] = [];
  for (let i = 0; i < rowCount; i++) rows.push(row(i));
  const numbered = r.chance(20);
  return { type: "table", attrs: { numbered, layout: r.pick(["default", "wide"]) }, content: rows };
}

function leaf(r: Rng, _depth: number): Json {
  switch (r.below(8)) {
    case 0:
      return { type: "horizontalRule" };
    case 1: {
      const alt = text(r);
      return { type: "image", attrs: { src: "https://x.io/a(1).png", alt, caption: opt(r, 'Fig "1"') } };
    }
    case 2:
      return {
        type: "image",
        attrs: { attachmentId: UUID, blobId: UUID, alt: "", width: opt(r, 640), align: "wide" },
      };
    case 3: {
      const size = opt(r, 12);
      const mime = opt(r, "application/pdf");
      return { type: "file", attrs: { blobId: UUID, name: "spec v2.pdf", size, mime } };
    }
    case 4:
      return { type: "embed", attrs: { url: "https://www.youtube.com/watch?v=x", height: opt(r, 300) } };
    case 5:
      return { type: "linkCard", attrs: { url: r.pick(["https://example.com/", "omegastar://page/1"]) } };
    case 6:
      return { type: "toc", attrs: { minLevel: 2, maxLevel: 4 } };
    default: {
      const type = r.pick(["childPages", "include"]);
      return { type, attrs: { pageId: UUID, depth: 2, targetBlockId: opt(r, "abcdefgh") } };
    }
  }
}

type Gen = (r: Rng, depth: number) => Json;
const NESTING: readonly Gen[] = [list, container, table];
const FLAT: readonly Gen[] = [para, para, heading, decisions, code, leaf];

export function block(r: Rng, depth: number): Json {
  const nest = depth < 3 && r.chance(35);
  const g = nest ? r.pick(NESTING) : r.pick(FLAT);
  return g(r, depth);
}

function columns(r: Rng): Json {
  const cols: Json[] = [];
  const n = 2 + r.below(2);
  for (let i = 0; i < n; i++) {
    const width = opt(r, json.fromF64(33.3) as Json);
    cols.push({ type: "column", attrs: { width }, content: [block(r, 2)] });
  }
  return { type: "columns", content: cols };
}

/** The generator's JSON for `seed`, before repair. */
export function rawDoc(seed: bigint): Json {
  const r = new Rng(seed);
  const blocks: Json[] = [];
  const n = r.below(6);
  for (let i = 0; i <= n; i++) blocks.push(block(r, 1));
  if (r.chance(20)) blocks.push(columns(r));
  return { type: "doc", content: blocks };
}

/** A valid document from `seed` (repair fills ids and normalizes what the generator got loosely right). */
export function doc(seed: bigint): Doc {
  let node: Node;
  try {
    node = nodeFromJson(rawDoc(seed));
  } catch {
    node = Node.default();
  }
  return repair(node);
}
