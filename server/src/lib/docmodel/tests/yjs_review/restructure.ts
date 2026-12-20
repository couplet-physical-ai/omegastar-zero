// Structural edits near unread content (rule 1): reorder or remove list items and table rows, change column counts,
// or retype and move holders. Test whole-document writes in JSON, Markdown and HTML, plus block ops.
import { describe, test } from "bun:test";
import * as fc from "fast-check";
import {
  BlockOp,
  DeError,
  type Doc,
  HtmlOpts,
  Node,
  SchemaError,
  fromHtmlOnto,
  fromMarkdownOnto,
  nodeFromJson,
  repair,
  toHtml,
  validate,
} from "../../index.ts";
import * as json from "../../json.ts";
import type { Json, JsonObject } from "../../json.ts";
import { Rng } from "./generate.ts";
import { write } from "./harness.ts";
import { CaseError, cases, replaceFirst, tagged } from "./mod.ts";
import { afterWrite } from "./oracle.ts";
import { savingTheRead } from "./regress_holder.ts";
import { type Page, md, opsCase, page } from "./unread.ts";

export const EDITS = 4;

const U64 = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n });

export function registerTests(): void {
  describe("restructure", () => {
    test("holders_survive_structural_edits", async () => {
      await fc.assert(
        fc.property(U64, fc.integer({ min: 0, max: EDITS - 1 }), (seed, edit) => {
          run(seed, edit);
        }),
        { numRuns: cases(192) },
      );
    });

    test("saving_the_read_changes_nothing", async () => {
      await fc.assert(
        fc.property(U64, (seed) => {
          savingTheRead(seed);
        }),
        { numRuns: cases(192) },
      );
    });
  });
}

/** A node of the document: child indices from the root, type, id, and how many children it has. */
interface At {
  path: number[];
  kind: string;
  id: string | undefined;
  kids: number;
}

const RETYPE: readonly (readonly [string, string])[] = [
  ["blockquote", "panel"],
  ["panel", "blockquote"],
  ["expand", "blockquote"],
  ["bulletList", "orderedList"],
  ["orderedList", "bulletList"],
  ["paragraph", "heading"],
  ["heading", "paragraph"],
];
const INTO = ["blockquote", "panel", "expand", "column", "tableCell", "tableHeader", "doc"];

export function run(seed: bigint, edit: number): void {
  const pg = page(seed, 0x5eed_cafen);
  const rng = new Rng(seed ^ 0xfeedn);
  const tag = `seed ${seed} structural edit ${edit}`;
  if (edit === 0) {
    tagged(tag, () => byId(pg, rng));
    return;
  }
  const edited = reshape(pg.read.doc, pg.holders(), rng);
  let next: Doc;
  switch (edit) {
    case 1:
      next = edited;
      break;
    case 2:
      next = fromMarkdownOnto(pg.read.doc, md(edited));
      break;
    default:
      next = fromHtmlOnto(pg.read.doc, toHtml(edited, HtmlOpts.default()));
  }
  write(pg.f, next);
  tagged(tag, () => afterWrite(pg, next, new Set()));
}

/** One structural edit of the whole document (as a whole-document write would carry it). */
function reshape(doc: Doc, holders: ReadonlySet<string>, rng: Rng): Doc {
  const v: Json = doc.toJson();
  const all = nodes(v);
  switch (rng.below(6)) {
    case 0:
      reorder(v, pick(all, holders, rng, (a) => a.kids > 1));
      break;
    case 1:
      remove(v, pick(all, holders, rng, (a) => a.kids > 1), rng);
      break;
    case 2:
      columns(v, pick(all, holders, rng, (a) => a.kind === "table" || a.kind === "columns"), rng);
      break;
    case 3:
      retype(v, pick(all, holders, rng, (a) => retyped(a.kind) !== undefined));
      break;
    default:
      moveBlock(v, all, pick(all, holders, rng, movable), rng);
  }
  return finish(v);
}

function finish(v: Json): Doc {
  try {
    return validate(json.clone(v));
  } catch (err) {
    if (!(err instanceof SchemaError)) throw err;
    let n: Node;
    try {
      n = nodeFromJson(v);
    } catch (e) {
      if (!(e instanceof DeError)) throw e;
      n = Node.default();
    }
    return repair(n);
  }
}

/** Block ops with a known verdict: retype, move, drop or reorder holders (refused), delete or same-type replace. */
function byId(pg: Page, rng: Rng): void {
  const holders = pg.holders();
  const v: Json = pg.read.doc.toJson();
  const all = nodes(v);
  const t = pick(all, holders, rng, (a) => a.id !== undefined && a.path.length > 0);
  if (t === undefined || t.id === undefined) return;
  const id = t.id;
  const held = holders.has(id);
  const up = t.path.slice(0, -1);
  const parent = all.find((a) => a.path.length === up.length && a.path.every((x, i) => x === up[i]) && a.id !== undefined);
  let ops: Json;
  let refuse: boolean;
  const which = rng.below(6);
  if (which === 0) {
    const retypedT = retypeJson(node(v, t.path));
    ops = [{ op: "replace", block_id: id, blocks: [retypedT] }];
    refuse = held && retyped(t.kind) !== undefined;
  } else if (which === 1 && parent !== undefined) {
    ops = moved(v, parent, t);
    refuse = held;
  } else if (which === 2 && parent !== undefined) {
    ops = [{ op: "replace", block_id: parent.id ?? null, blocks: [without(v, parent, t)] }];
    refuse = held;
  } else if (which === 3 && parent !== undefined) {
    ops = [{ op: "replace", block_id: parent.id ?? null, blocks: [reversed(v, parent)] }];
    refuse = heldKids(v, parent, holders) > 1;
  } else if (which === 4) {
    ops = [{ op: "delete", block_id: id }];
    refuse = false;
  } else {
    ops = [{ op: "replace", block_id: id, blocks: [touched(node(v, t.path))] }];
    refuse = false;
  }
  let parsed: BlockOp[];
  try {
    parsed = (ops as Json[]).map((o) => BlockOp.fromJson(o));
  } catch (e) {
    if (e instanceof DeError) throw new CaseError(e.message);
    throw e;
  }
  opsCase(pg, parsed, refuse);
}

/** The parent without `t`, then `t` inserted after the parent (it keeps its id: a move). */
function moved(v: Json, p: At, t: At): Json {
  const pid = p.id ?? "";
  return [
    { op: "replace", block_id: pid, blocks: [without(v, p, t)] },
    { op: "insert_after", block_id: pid, blocks: [node(v, t.path)] },
  ];
}

function without(v: Json, p: At, t: At): Json {
  const out = node(v, p.path);
  const at = t.path[t.path.length - 1] ?? 0;
  const kids = kidsMut(out);
  if (kids !== undefined && at < kids.length) kids.splice(at, 1);
  return out;
}

function reversed(v: Json, p: At): Json {
  const out = node(v, p.path);
  kidsMut(out)?.reverse();
  return out;
}

function heldKids(v: Json, p: At, holders: ReadonlySet<string>): number {
  const kids = kidsMut(node(v, p.path)) ?? [];
  return kids.filter((k) => {
    const id = blockIdOf(k);
    return id !== undefined && holders.has(id);
  }).length;
}

function blockIdOf(k: Json): string | undefined {
  if (!json.isObject(k)) return undefined;
  const a = json.get(k, "attrs");
  return json.isObject(a) ? json.asStr(json.get(a, "blockId")) : undefined;
}

function touched(n: Json): Json {
  const s = json.stringify(n);
  const w = ["alpha", "beta", "gamma", "omega"].find((x) => s.includes(x));
  if (w !== undefined) {
    try {
      return json.parse(replaceFirst(s, w, "edited"));
    } catch {
      return n;
    }
  }
  return n;
}

/** Every node under the root (the root's path is empty), in document order. */
function nodes(root: Json): At[] {
  const out: At[] = [];
  const walk = (v: Json, path: number[]): void => {
    const o = json.isObject(v) ? v : undefined;
    const c = o === undefined ? undefined : json.get(o, "content");
    const kids = Array.isArray(c) ? c : [];
    const ty = o === undefined ? undefined : json.asStr(json.get(o, "type"));
    out.push({ path, kind: ty ?? "", id: blockIdOf(v), kids: kids.length });
    kids.forEach((k, i) => {
      const kt = json.isObject(k) ? json.get(k, "type") : undefined;
      if (kt !== "text") walk(k, [...path, i]);
    });
  };
  walk(root, []);
  return out;
}

/** A node `ok` accepts, a holder six times in ten when one is. */
function pick(all: readonly At[], holders: ReadonlySet<string>, rng: Rng, ok: (a: At) => boolean): At | undefined {
  const pool = all.filter(ok);
  const held = pool.filter((a) => a.id !== undefined && holders.has(a.id));
  const from = held.length > 0 && rng.chance(60) ? held : pool;
  return from[rng.below(from.length)];
}

/** `v["content"][i]` along `path` (Null where missing), cloned. */
function node(v: Json, path: readonly number[]): Json {
  let n: Json = v;
  for (const i of path) {
    const c = json.isObject(n) ? json.get(n, "content") : undefined;
    n = Array.isArray(c) ? (c[i] ?? null) : null;
  }
  return json.clone(n);
}

/** The value at `path` in place (the path exists). */
function nodeMut(v: Json, path: readonly number[]): Json {
  let n: Json = v;
  for (const i of path) n = (kidsMut(n) as Json[])[i] as Json;
  return n;
}

function reorder(v: Json, at: At | undefined): void {
  if (at === undefined) return;
  kidsMut(nodeMut(v, at.path))?.reverse();
}

function remove(v: Json, at: At | undefined, rng: Rng): void {
  if (at === undefined) return;
  const i = rng.below(at.kids);
  const kids = kidsMut(nodeMut(v, at.path));
  if (kids !== undefined && i < kids.length) kids.splice(i, 1);
}

/** A column more or fewer: a cell added to or the first cell taken from every row; a column for `columns`. */
function columns(v: Json, at: At | undefined, rng: Rng): void {
  if (at === undefined) return;
  const grow = rng.chance(50);
  const kids = kidsMut(nodeMut(v, at.path));
  if (kids === undefined) return;
  if (at.kind === "columns") {
    const col: Json = { type: "column", content: [{ type: "paragraph" }] };
    resize(kids, grow, col, 2);
    return;
  }
  const text: Json = [{ type: "text", text: "new cell" }];
  const cell: Json = { type: "tableCell", content: [{ type: "paragraph", content: text }] };
  for (const row of kids) {
    const cells = kidsMut(row);
    if (cells !== undefined) resize(cells, grow, json.clone(cell), 1);
  }
}

/** One more `item` (at most three for columns), or the first one less when more than `min` remain. */
function resize(kids: Json[], grow: boolean, item: Json, min: number): void {
  if (grow && (min === 1 || kids.length < 3)) kids.push(item);
  else if (kids.length > min) kids.splice(0, 1);
}

function retyped(kind: string): string | undefined {
  return RETYPE.find(([a]) => a === kind)?.[1];
}

function retypeJson(n: Json): Json {
  if (!json.isObject(n)) return n;
  const ty = json.asStr(json.get(n, "type"));
  const to = ty === undefined ? undefined : retyped(ty);
  if (to === undefined) return n;
  json.set(n, "type", to);
  const a = json.get(n, "attrs");
  const id: Json = json.isObject(a) ? (json.get(a, "blockId") ?? null) : null;
  let attrs: JsonObject;
  switch (to) {
    case "panel":
      attrs = { blockId: id, kind: "info" };
      break;
    case "heading":
      attrs = { blockId: id, level: 2 };
      break;
    default:
      attrs = { blockId: id };
  }
  json.set(n, "attrs", attrs);
  return n;
}

function retype(v: Json, at: At | undefined): void {
  if (at === undefined) return;
  const n = nodeMut(v, at.path);
  const r = retypeJson(json.clone(n));
  replaceAt(v, at.path, r);
}

/** `*node_mut(v, path) = value`. */
function replaceAt(v: Json, path: readonly number[], value: Json): void {
  if (path.length === 0) {
    // The root itself: rewrite the object in place.
    if (json.isObject(v) && json.isObject(value)) {
      for (const k of Object.keys(v)) delete v[k];
      for (const [k, x] of Object.entries(value)) json.set(v, k, x);
    }
    return;
  }
  const parent = kidsMut(nodeMut(v, path.slice(0, -1))) as Json[];
  parent[path[path.length - 1] as number] = value;
}

function movable(a: At): boolean {
  return (
    a.path.length > 0 &&
    !["listItem", "taskItem", "decisionItem", "tableRow", "tableCell", "tableHeader", "column", "columns"].includes(
      a.kind,
    )
  );
}

/** Takes a block out of its parent and puts it into another container (or the page), never into itself. */
function moveBlock(v: Json, all: readonly At[], at: At | undefined, rng: Rng): void {
  if (at === undefined) return;
  const to = all.filter((a) => INTO.includes(a.kind) && !startsWith(a.path, at.path));
  const dest = to[rng.below(to.length)];
  if (dest === undefined) return;
  const block = nodeMut(v, at.path);
  replaceAt(v, at.path, null);
  const kids = kidsMut(nodeMut(v, dest.path));
  if (kids !== undefined) {
    const k = rng.below(kids.length + 1);
    kids.splice(k, 0, block);
  }
  dropNulls(v);
}

function startsWith(path: readonly number[], prefix: readonly number[]): boolean {
  return prefix.length <= path.length && prefix.every((x, i) => path[i] === x);
}

function dropNulls(v: Json): void {
  const kids = kidsMut(v);
  if (kids === undefined) return;
  const kept = kids.filter((k) => k !== null);
  kids.splice(0, kids.length, ...kept);
  for (const k of kids) dropNulls(k);
}

function kidsMut(v: Json): Json[] | undefined {
  if (!json.isObject(v)) return undefined;
  const c = json.get(v, "content");
  return Array.isArray(c) ? c : undefined;
}
