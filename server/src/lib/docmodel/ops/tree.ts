// Block ops on the in-memory tree: locate by stored id or derived alias; check parent content.
// Assign fresh ids to inserted blocks.
import { checkGiven } from "../attrs.ts";
import { IdFiller } from "../ids.ts";
import * as json from "../json.ts";
import { type Json, type JsonObject, cmpStr } from "../json.ts";
import { fromMarkdown } from "../markdown/mod.ts";
import { Node, SchemaError, SchemaErrorCode } from "../model.ts";
import { type NodeSpec, attrNeeded, schema } from "../schema.ts";
import { utf8, utf8Len } from "../rs.ts";
import { validateBlocks } from "../validate.ts";
import { type BlockOp, OpError } from "./mod.ts";
import { replaceFirst } from "./replace_text.ts";

type Path = number[];
/** Derived-id aliases, and the ids unread elements hold (new blocks never take them). */
type Ids = [ReadonlyMap<string, string>, ReadonlySet<string>];

/** Applies one op; returns the ids of the top-level blocks it inserted. */
export function apply(root: Node, ids: Ids, op: BlockOp, index: number): string[] {
  const [aliases, held] = ids;
  switch (op.op) {
    case "append": {
      const at = root.content.length;
      return insert(root, [], at, content(root, held, [op.blocks, op.markdown], index, undefined), index);
    }
    case "insert_after":
      return insertNear(root, ids, op.block_id, [op.blocks, op.markdown], 1, index);
    case "insert_before":
      return insertNear(root, ids, op.block_id, [op.blocks, op.markdown], 0, index);
    case "replace":
      return replace(root, ids, op.block_id, [op.blocks, op.markdown], index);
    case "delete":
      del(root, aliases, op.block_id, index);
      return [];
    case "set_attrs":
      setAttrs(root, aliases, op.block_id, op.attrs, index);
      return [];
    case "replace_text":
      return replaceText(root, aliases, op.block_id, [op.find, op.replace], index);
  }
}

function replaceText(
  root: Node,
  aliases: ReadonlyMap<string, string>,
  id: string,
  fr: [string, string],
  index: number,
): string[] {
  const path = locate(root, aliases, id, index);
  const node = nodeMut(root, path);
  if (node === undefined) throw vanished(id, index);
  replaceFirst(node, fr[0], fr[1], [id, index]);
  return [];
}

/** The new content of an op: `blocks` and `markdown` (`undefined` when absent; `null` reads as absent too). */
type Source = [Json[] | undefined | null, string | undefined | null];

function insertNear(root: Node, [aliases, held]: Ids, id: string, src: Source, after: number, index: number): string[] {
  const path = locate(root, aliases, id, index);
  const [parent, at] = split(path);
  const blocks = content(root, held, src, index, undefined);
  return insert(root, parent, at + after, blocks, index);
}

function replace(root: Node, [aliases, held]: Ids, id: string, src: Source, index: number): string[] {
  const path = locate(root, aliases, id, index);
  const [parent, at] = split(path);
  const p = nodeMut(root, parent);
  const old = p?.content.splice(at, 1)[0];
  if (old === undefined) throw notFound(root, id, index);
  try {
    const blocks = content(root, held, src, index, old);
    return insert(root, parent, at, blocks, index);
  } catch (e) {
    const q = nodeMut(root, parent);
    if (q !== undefined) q.content.splice(Math.min(at, q.content.length), 0, old);
    throw e;
  }
}

/** What the op's new blocks came as (Rust `flag!` enum). */
type Given = "Markdown" | "Json";
const Given = {
  Markdown: "Markdown",
  Json: "Json",
  /** `From<bool>`: `true` is `Markdown`. */
  from(b: boolean): Given {
    return b ? "Markdown" : "Json";
  },
} as const;

/** A replacement of the same kind keeps the old block's id (deep links, comments) unless JSON gave its own. */
function inheritId(blocks: Node[], old: Node, given: Given): void {
  const first = blocks[0];
  if (first === undefined) return;
  const id = old.blockId();
  if (
    first.type === old.type &&
    (given === Given.Markdown || first.blockId() === undefined) &&
    id !== undefined
  ) {
    json.set(first.attrs, "blockId", id);
  }
}

function del(root: Node, aliases: ReadonlyMap<string, string>, id: string, index: number): void {
  const path = locate(root, aliases, id, index);
  const [parentPath, at] = split(path);
  const parent = nodeMut(root, parentPath);
  if (parent === undefined) throw notFound(root, id, index);
  const [removed] = parent.content.splice(at, 1);
  if (fits(parent)) return;
  if (parentPath.length === 0 && parent.content.length === 0) {
    parent.content.push(Node.element("paragraph", {}, []));
    return;
  }
  if (removed !== undefined) parent.content.splice(at, 0, removed);
  const b = parent.blockId();
  const owner = b === undefined ? `its \`${parent.type}\`` : `its \`${parent.type}\` (block \`${b}\`)`;
  throw new OpError({
    code: "not_allowed",
    index,
    message: `deleting \`${id}\` would leave ${owner} invalid: delete or replace the parent instead`,
  });
}

function setAttrs(
  root: Node,
  aliases: ReadonlyMap<string, string>,
  id: string,
  attrs: JsonObject,
  index: number,
): void {
  const path = locate(root, aliases, id, index);
  const node = nodeMut(root, path);
  if (node === undefined) throw vanished(id, index);
  const spec = schema().node(node.type)?.[1];
  if (spec === undefined) throw notFound(root, id, index);
  for (const [k, v] of json.entries(attrs)) {
    const value = givenValue(spec, k, v, index);
    json.set(node.attrs, k, value);
  }
  const a = spec.missingRequired(node.attrs);
  if (a !== undefined) throw invalid(index, SchemaErrorCode.MissingAttr, `${attrNeeded(a)} is required`);
}

/** One value an op sets: an attr of the node other than `blockId`, in its stored form, passing its rule. */
function givenValue(spec: NodeSpec, k: string, v: Json, index: number): Json {
  if (k === "blockId") {
    throw new OpError({ code: "not_allowed", index, message: "blockId cannot be changed" });
  }
  const aspec = spec.attr(k);
  if (aspec === undefined) {
    throw invalid(index, SchemaErrorCode.UnknownAttr, `\`${spec.name}\` has no attr \`${k}\``);
  }
  const c = checkGiven(aspec, json.clone(v));
  switch (c.kind) {
    case "Ok":
    case "Sanitized":
      return c.value;
    case "Bad":
      throw invalid(index, SchemaErrorCode.BadAttr, c.why);
  }
}

/** The new blocks of an op, validated strictly, with ids unique against the whole document. */
function content(
  root: Node,
  held: ReadonlySet<string>,
  src: Source,
  index: number,
  inherit: Node | undefined,
): Node[] {
  const [blocks, md] = src;
  const hasBlocks = blocks !== undefined && blocks !== null;
  const hasMd = md !== undefined && md !== null;
  let nodes: Node[];
  if (hasBlocks && !hasMd) {
    try {
      nodes = validateBlocks(json.clone(blocks), `/ops/${index}/blocks`);
    } catch (e) {
      if (e instanceof SchemaError) throw new OpError({ code: "invalid_content", index, error: e });
      throw e;
    }
  } else if (!hasBlocks && hasMd) {
    nodes = fromMarkdown(md).intoNode().content;
  } else {
    throw new OpError({ code: "not_allowed", index, message: "give exactly one of `blocks` or `markdown`" });
  }
  if (inherit !== undefined) inheritId(nodes, inherit, Given.from(hasMd));
  const existing = allIds(root);
  for (const h of held) existing.push(h);
  const filler = IdFiller.withExisting(existing);
  for (const n of nodes) filler.fill(schema(), n);
  return nodes;
}

/** Inserts `blocks` into the node at `parent` at position `at`; unwraps one container level if that fits instead. */
function insert(root: Node, parent: readonly number[], at: number, blocks: readonly Node[], index: number): string[] {
  const p = nodeMut(root, parent);
  if (p === undefined) throw new OpError({ code: "not_allowed", index, message: "parent vanished" });
  const pos = Math.min(at, p.content.length);
  const candidates: Node[][] = [[...blocks], blocks.flatMap((b) => b.content)];
  for (const candidate of candidates) {
    const trial = [...p.content.slice(0, pos), ...candidate, ...p.content.slice(pos)];
    if (candidate.length > 0 && fitsChildren(p.type, trial)) {
      const ids: string[] = [];
      for (const b of candidate) {
        const id = b.blockId();
        if (id !== undefined) ids.push(id);
      }
      p.content = trial;
      return ids;
    }
  }
  const kinds = blocks.map((b) => b.type);
  throw new OpError({
    code: "not_allowed",
    index,
    message: `[${kinds.join(", ")}] cannot go inside \`${p.type}\` there`,
  });
}

function fits(node: Node): boolean {
  return fitsChildren(node.type, node.content);
}

function fitsChildren(type: string, children: readonly Node[]): boolean {
  const s = schema();
  const spec = s.node(type)?.[1];
  if (spec === undefined) return false;
  const expr = spec.content;
  if (expr === undefined) return children.length === 0;
  const types: number[] = [];
  for (const c of children) {
    const hit = s.node(c.type);
    if (hit === undefined) return false;
    types.push(hit[0]);
  }
  return expr.matches(types);
}

/** Path to the block with `id`: its own id first, then a derived-id alias. */
function locate(root: Node, aliases: ReadonlyMap<string, string>, id: string, index: number): Path {
  let found = find(root, id);
  if (found === undefined) {
    const real = aliases.get(id);
    if (real !== undefined) found = find(root, real);
  }
  if (found === undefined || found.length === 0) throw notFound(root, id, index);
  return found;
}

function find(node: Node, id: string): Path | undefined {
  if (node.blockId() === id) return [];
  for (const [i, c] of node.content.entries()) {
    const p = find(c, id);
    if (p !== undefined) {
      p.unshift(i);
      return p;
    }
  }
  return undefined;
}

function split(path: readonly number[]): [readonly number[], number] {
  if (path.length === 0) return [[], 0];
  return [path.slice(0, -1), path[path.length - 1] as number];
}

function nodeMut(root: Node, path: readonly number[]): Node | undefined {
  let n: Node | undefined = root;
  for (const i of path) {
    n = n.content[i];
    if (n === undefined) return undefined;
  }
  return n;
}

function allIds(node: Node, out: string[] = []): string[] {
  const id = node.blockId();
  if (id !== undefined) out.push(id);
  for (const c of node.content) allIds(c, out);
  return out;
}

/** At most this many ids are compared for the "nearest ids" hint (a failing op stays cheap on huge pages). */
const NEAREST_SCAN = 50_000;

function notFound(root: Node, id: string, index: number): OpError {
  const idLen = utf8Len(id);
  const ids: [number, string][] = [];
  for (const x of allIds(root)) {
    if (ids.length >= NEAREST_SCAN) break;
    if (Math.abs(utf8Len(x) - idLen) > 3) continue;
    ids.push([distance(x, id), x]);
  }
  const close = ids.filter(([d]) => d <= 3);
  close.sort((a, b) => a[0] - b[0] || cmpStr(a[1], b[1]));
  const nearest = close.slice(0, 5).map(([, x]) => x);
  return new OpError({ code: "block_not_found", index, blockId: id, nearest });
}

function vanished(id: string, index: number): OpError {
  return new OpError({ code: "block_not_found", index, blockId: id, nearest: [] });
}

function invalid(index: number, code: SchemaErrorCode, message: string): OpError {
  const error = new SchemaError(code, `/ops/${index}/attrs`, message);
  return new OpError({ code: "invalid_content", index, error });
}

/** Levenshtein distance on bytes (ids are ASCII), capped for long inputs. */
function distance(x: string, y: string): number {
  const a = utf8(x).subarray(0, 64);
  const b = utf8(y).subarray(0, 64);
  let prev: number[] = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (const [i, ca] of a.entries()) {
    const cur = [i + 1];
    let left = i + 1;
    for (let j = 0; j < b.length; j++) {
      const diag = prev[j] as number;
      const up = prev[j + 1] as number;
      left = Math.min(diag + (ca !== b[j] ? 1 : 0), up + 1, left + 1);
      cur.push(left);
    }
    prev = cur;
  }
  return prev[prev.length - 1] ?? 0;
}
