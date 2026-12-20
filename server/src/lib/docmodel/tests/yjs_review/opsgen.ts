// Random block ops of every kind against a document, and the check that an applied batch did what each op said.
import { type Applied, BlockOp, DeError, type Doc, type Node } from "../../index.ts";
import * as json from "../../json.ts";
import type { Json, JsonObject } from "../../json.ts";
import { Gen, type Rng } from "./generate.ts";
import { CaseError } from "./mod.ts";

/** A block of the document: id, type, depth (doc = 1) and its first text, if any. */
interface Target {
  id: string;
  kind: string;
  depth: number;
  text: string | undefined;
}

function targets(n: Node, depth: number, out: Target[]): void {
  const id = n.blockId();
  if (id !== undefined) {
    let text: string | undefined;
    for (const c of n.content) {
      if (c.text !== undefined) {
        text = c.text;
        break;
      }
    }
    if (text === undefined) text = firstText(n);
    out.push({ id, kind: n.type, depth, text });
  }
  for (const c of n.content) targets(c, depth + 1, out);
}

function firstText(n: Node): string | undefined {
  for (const c of n.content) {
    const t = c.text ?? firstText(c);
    if (t !== undefined) return t;
  }
  return undefined;
}

/** One to three ops, each of a random kind, on random blocks at any depth. */
export function randomOps(doc: Doc, rng: Rng): BlockOp[] {
  const all: Target[] = [];
  for (const b of doc.blocks()) targets(b, 2, all);
  const n = 1 + rng.below(3);
  const ops: Json[] = [];
  for (let i = 0; i < n; i++) {
    const o = op(all, rng);
    if (o !== undefined) ops.push(o);
  }
  try {
    return ops.map((o) => BlockOp.fromJson(o));
  } catch (e) {
    if (e instanceof DeError) return [];
    throw e;
  }
}

function op(all: readonly Target[], rng: Rng): Json | undefined {
  const t = all[rng.below(all.length)];
  if (t === undefined) return undefined;
  const id = t.id;
  switch (rng.below(9)) {
    case 0:
    case 1:
      return replaceText(t, rng);
    case 2:
      return { op: "replace", block_id: id, blocks: newBlocks(t.depth, rng) };
    case 3:
      return { op: "replace", block_id: id, markdown: markdown(rng) };
    case 4:
      return { op: "delete", block_id: id };
    case 5:
      return { op: "insert_after", block_id: id, blocks: newBlocks(t.depth, rng) };
    case 6:
      return { op: "insert_before", block_id: id, markdown: markdown(rng) };
    case 7:
      return { op: "append", blocks: newBlocks(2, rng) };
    default:
      return { op: "set_attrs", block_id: id, attrs: attrsFor(t.kind) };
  }
}

/** `find` is a piece of the block's first text, so it occurs (maybe earlier, as the model also finds it). */
function replaceText(t: Target, rng: Rng): Json | undefined {
  if (t.text === undefined) return undefined;
  const chars = Array.from(t.text);
  const from = rng.below(chars.length);
  const len = 1 + rng.below(Math.min(chars.length - from, 6));
  if (from + len > chars.length) return undefined;
  const find = chars.slice(from, from + len).join("");
  const replace = ["", "X", "new words", "日本", "😀!"][rng.below(5)] as string;
  return { op: "replace_text", block_id: t.id, find, replace };
}

/** New JSON blocks fitting at `depth`; some without ids (filled on insert). */
function newBlocks(depth: number, rng: Rng): Json[] {
  const g = new Gen(rng.next(), "n");
  g.budget = 2;
  const n = 1 + rng.below(2);
  const out: JsonObject[] = [];
  for (let i = 0; i < n; i++) out.push(g.block(Math.min(depth, 40)));
  if (rng.chance(30)) {
    const first = out[0];
    const a = first === undefined ? undefined : json.get(first, "attrs");
    if (json.isObject(a)) json.remove(a, "blockId");
  }
  return out;
}

function markdown(rng: Rng): string {
  return ["new *para* text", "- item\n  - nested\n", "> quoted\n", "## Title", "a\n\nb"][rng.below(5)] as string;
}

const ATTRS: readonly (readonly [string, string])[] = [
  ["paragraph", `{"textAlign": "center", "indent": 2}`],
  ["heading", `{"level": 3}`],
  ["orderedList", `{"start": 5}`],
  ["taskItem", `{"checked": true}`],
  ["decisionItem", `{"state": "undecided"}`],
  ["codeBlock", `{"language": "rust"}`],
  ["panel", `{"kind": "warning"}`],
  ["expand", `{"title": "More"}`],
  ["table", `{"numbered": true}`],
  ["file", `{"size": 9007199254740991}`],
  ["toc", `{"maxLevel": 5}`],
];

function attrsFor(kind: string): Json {
  const src = ATTRS.find(([k]) => k === kind)?.[1] ?? "{}";
  return json.parse(src);
}

/** An applied batch did what each op said (ops whose block a later op touches are not checked). */
export function checkApplied(before: Doc, after: Doc, ops: readonly BlockOp[], applied: Applied): void {
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i] as BlockOp;
    const later = ops.slice(i + 1);
    if (later.some((l) => target(l) !== undefined || l.op === "append")) continue;
    const err = checkOne(before, after, o);
    if (err !== undefined) throw new CaseError(`op ${i} ${JSON.stringify(o)}: ${err}`);
  }
  const id = applied.blockIds.find((blockId) => after.findBlock(blockId) === undefined);
  if (id !== undefined) {
    const removed = ops.some((o) => o.op === "delete" || o.op === "replace");
    if (!removed) throw new CaseError(`Applied reports block \`${id}\` but the document has none`);
  }
}

function target(blockOp: BlockOp): string | undefined {
  return blockOp.op === "append" ? undefined : blockOp.block_id;
}

function checkOne(before: Doc, after: Doc, blockOp: BlockOp): string | undefined {
  switch (blockOp.op) {
    case "delete":
      return after.findBlock(blockOp.block_id) !== undefined ? "the block is still there" : undefined;
    case "set_attrs":
      return hasAttrs(after.findBlock(blockOp.block_id), blockOp.attrs);
    case "replace_text": {
      if (blockOp.find === blockOp.replace) return undefined;
      const b = before.findBlock(blockOp.block_id)?.plainText();
      const a = after.findBlock(blockOp.block_id)?.plainText();
      return b === a ? "the text did not change" : undefined;
    }
    default:
      return undefined;
  }
}

function hasAttrs(n: Node | undefined, want: JsonObject): string | undefined {
  if (n === undefined) return "the block is gone";
  for (const [k, v] of json.entries(want)) {
    if (!json.eq(json.get(n.attrs, k), v)) return `attr \`${k}\` was not set`;
  }
  return undefined;
}
