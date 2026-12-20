// Schema nodes from directives, block-id comments, list items and table rows.
import { urlOkFor } from "../../attrs.ts";
import type { Json, JsonObject } from "../../json.ts";
import * as json from "../../json.ts";
import { Node } from "../../model.ts";
import { cleanAttrs } from "../../repair.ts";
import { parseBool, parseF64, parseI64, trim } from "../../rs.ts";
import { type AttrSpec, AttrType, schema } from "../../schema.ts";
import { asWritten, removedImage, removedLink, safeTitle } from "../../urls.ts";
import { Carrier, type Dir } from "../syntax.ts";
import type { Budget } from "./budget.ts";

/** Attrs markdown cannot show, carried by the block-id comment (`align` is `textAlign`). */
const HIDDEN: readonly (readonly [string, readonly string[]])[] = [
  ["paragraph", ["textAlign", "indent"]],
  ["heading", ["textAlign", "indent"]],
  ["codeBlock", ["title", "wrap", "lineNumbers"]],
  ["table", ["numbered", "layout"]],
  ["orderedList", ["type"]],
];

/** Directive attribute names that differ from the schema attr. */
const ALIASES: readonly (readonly [string, string, string])[] = [
  ["pageLink", "id", "pageId"],
  ["pageLink", "block", "targetBlockId"],
];

/** The attr a directive's `[label]` fills. */
const LABELS: readonly (readonly [string, string])[] = [
  ["mention", "label"],
  ["entityLink", "label"],
  ["status", "text"],
  ["emoji", "char"],
  ["date", "date"],
  ["math", "latex"],
];

export function hidden(kind: string): readonly string[] {
  return HIDDEN.find(([k]) => k === kind)?.[1] ?? [];
}

export function labelAttr(kind: string): string | undefined {
  return LABELS.find(([k]) => k === kind)?.[1];
}

/** The directive attribute name for schema attr `attr` of `kind`. */
export function aliasOut(kind: string, attr: string): string {
  return ALIASES.find(([k, , a]) => k === kind && a === attr)?.[1] ?? "";
}

function aliasIn(kind: string, name: string): string {
  return ALIASES.find(([k, d]) => k === kind && d === name)?.[2] ?? name;
}

/** A directive value as the attr's JSON type (`undefined` when it does not parse). */
export function typed(spec: AttrSpec, v: string): Json | undefined {
  switch (spec.kind) {
    case AttrType.Integer: {
      const n = parseI64(v);
      return n === undefined ? undefined : json.fromInt(n);
    }
    case AttrType.Number: {
      const n = parseI64(v);
      if (n !== undefined) return json.fromInt(n);
      const f = parseF64(v);
      return f === undefined ? undefined : json.fromF64(f);
    }
    case AttrType.Boolean:
      return parseBool(v);
    case AttrType.IntegerArray: {
      const out: Json[] = [];
      for (const x of v.split(",")) {
        const n = parseI64(trim(x));
        if (n === undefined) return undefined;
        out.push(json.fromInt(n));
      }
      return out;
    }
    case AttrType.Url:
      return asWritten(v);
    default:
      return v;
  }
}

/**
 * A `::card`, `::embed` or `::image` with a refused URL is noted.
 * It leaves a paragraph of label or alt text, or a placeholder naming at most the host.
 * The URL never becomes text.
 */
export function refusedLeaf(dir: Dir, budget: Budget): Node | undefined {
  const found = schema().node(dir.kind);
  if (found === undefined) return undefined;
  const spec = found[1];
  const isUrl = (k: string): boolean => spec.attr(aliasIn(dir.kind, k))?.kind === AttrType.Url;
  const pair = dir.attrs.find(([k]) => isUrl(k));
  if (pair === undefined) return undefined;
  const url = asWritten(pair[1]);
  const what = dir.kind === "image" ? "image" : dir.kind === "embed" ? "embed" : "card";
  const [owner, attr] = what === "image" ? ["image", "src"] : ["linkCard", "url"];
  const fits = (o: string, a: string): boolean => urlOkFor(o, a, url);
  if (url === "" || fits(owner, attr) || fits(dir.kind, "url")) return undefined;
  budget.refuse(what, url);
  return paragraph([Node.text(leafText(dir, what, url), [])]);
}

/** The label (or `alt`) a refused leaf leaves, else its placeholder. */
function leafText(dir: Dir, what: string, url: string): string {
  const alt = dir.attrs.find(([k]) => k === "alt")?.[1];
  const t = dir.label ?? alt;
  const own = t === undefined ? undefined : safeTitle(t, url);
  if (own !== undefined) return own;
  return what === "image" ? removedImage(url) : removedLink(url);
}

/** The node a directive builds, with attrs cleaned; `undefined` when a required attr is missing or invalid. */
export function directive(dir: Dir, content: Node[]): Node | undefined {
  const found = schema().node(dir.kind);
  if (found === undefined) return undefined;
  const spec = found[1];
  const given: JsonObject = {};
  for (const [k, v] of dir.attrs) {
    const name = aliasIn(dir.kind, k);
    const a = spec.attr(name);
    if (a === undefined || a.name === "blockId") continue;
    const val = typed(a, v);
    if (val !== undefined) json.set(given, a.name, val);
  }
  const target = labelAttr(dir.kind);
  if (dir.label !== undefined && target !== undefined) {
    const emptyNull = dir.label === "" && spec.attr(target)?.nullable === true;
    json.set(given, target, emptyNull ? null : dir.label);
  }
  const attrs = cleanAttrs(spec.attrs, given);
  const node = new Node(dir.kind, attrs, content);
  return complete(node) ? node : undefined;
}

/** Required attrs are set (embeds are left to repair, which turns foreign URLs into link cards). */
function complete(node: Node): boolean {
  const found = schema().node(node.type);
  if (found === undefined) return false;
  const spec = found[1];
  const missing = (name: string): boolean => {
    const v = json.get(node.attrs, name);
    return v === undefined || v === null;
  };
  const requiredOk = node.type === "embed" || spec.missingRequired(node.attrs) === undefined;
  return requiredOk && (node.type !== "emoji" || !missing("char") || !missing("name"));
}

/** Puts a block-id comment's first id and its hidden attrs on `node`. */
export function apply(node: Node, c: Carrier): void {
  const id = c.ids[0];
  if (id !== undefined) json.set(node.attrs, "blockId", id);
  const found = schema().node(node.type);
  if (found === undefined) return;
  const spec = found[1];
  for (const [k, v] of c.attrs) {
    const name = k === "align" ? "textAlign" : k;
    const a = spec.attr(name);
    if (a === undefined || !hidden(node.type).includes(a.name)) continue;
    const val = typed(a, v);
    if (val !== undefined) json.set(node.attrs, a.name, val);
  }
}

/** The comment for a list item's first paragraph: ids after the item's own, all attrs. */
export function rest(c: Carrier): Carrier {
  return new Carrier(
    c.ids.slice(1),
    c.attrs.map(([k, v]) => [k, v]),
  );
}

export function paragraph(content: Node[]): Node {
  return Node.element("paragraph", {}, content);
}

/** A list item (task item when `task` is set) whose first child is a paragraph. */
export function item(blocks: Node[], task: boolean | undefined, id: string | undefined): Node {
  if (blocks[0]?.type !== "paragraph") blocks.unshift(paragraph([]));
  const attrs: JsonObject = {};
  if (id !== undefined) json.set(attrs, "blockId", id);
  let kind = "listItem";
  if (task !== undefined) {
    json.set(attrs, "checked", task);
    kind = "taskItem";
  }
  return Node.element(kind, attrs, blocks);
}

/** Splits items into lists: runs of task items become task lists, the rest keep the list's kind. */
export function lists(start: number | undefined, items: Node[]): Node[] {
  const out: Node[] = [];
  let seen = 0;
  for (const raw of items) {
    const it = isItem(raw) ? raw : item([raw], undefined, undefined);
    const kind = it.type === "taskItem" ? "taskList" : start !== undefined ? "orderedList" : "bulletList";
    if (out[out.length - 1]?.type !== kind) {
      const attrs: JsonObject = {};
      if (start !== undefined && kind === "orderedList") json.set(attrs, "start", json.fromInt(start + seen));
      out.push(Node.element(kind, attrs, []));
    }
    out[out.length - 1]?.content.push(it);
    seen++;
  }
  return out;
}

function isItem(n: Node): boolean {
  return n.type === "listItem" || n.type === "taskItem";
}

/** The items of a `:::decisions` container: list items keep their state (`[ ]` = undecided), paragraphs are decided. */
export function decisions(blocks: Node[]): Node[] {
  const out: Node[] = [];
  for (const b of blocks) {
    if (b.content.some(isItem)) {
      for (const c of b.content) if (isItem(c)) out.push(decision(c));
    } else if (!isItem(b)) {
      out.push(decisionOf(undefined, "Decided", b));
    }
  }
  return out;
}

function decision(entry: Node): Node {
  const decided = !json.eq(json.get(entry.attrs, "checked"), false);
  const id = entry.blockId();
  const first = entry.content[0] ?? Node.default();
  return decisionOf(id, decided ? "Decided" : "Undecided", first);
}

/** A decision item's state. */
type Decision = "Decided" | "Undecided";

function decisionOf(id: string | undefined, decided: Decision, block: Node): Node {
  const attrs: JsonObject = {};
  if (id !== undefined) json.set(attrs, "blockId", id);
  json.set(attrs, "state", decided === "Decided" ? "decided" : "undecided");
  const content = block.type === "paragraph" ? block.content : textOf(block);
  return Node.element("decisionItem", attrs, content);
}

function textOf(n: Node): Node[] {
  const t = n.plainText();
  return t === "" ? [] : [Node.text(t, [])];
}

/** The rows of a `:::table` container: `::tr` starts a row, cells join the current row, other blocks get a cell. */
export function tableRows(blocks: Node[]): Node[] {
  const rows: Node[] = [];
  for (const b of blocks) {
    if (b.type === "tableRow") {
      rows.push(Node.element("tableRow", {}, []));
      continue;
    }
    const cell = b.type === "tableCell" || b.type === "tableHeader" ? b : Node.element("tableCell", {}, [b]);
    if (rows.length === 0) rows.push(Node.element("tableRow", {}, []));
    rows[rows.length - 1]?.content.push(cell);
  }
  return rows;
}
