// Block ops by blockId (REST `POST /pages/{id}/ops`, MCP `edit_doc_page`). Batches run on an in-memory copy.
// They are written with `writeY` only if every op succeeds, so each batch is all or nothing.
import type * as Y from "yjs";
import * as json from "../json.ts";
import type { Json, JsonObject } from "../json.ts";
import { z } from "zod";
import { DeError, Doc, Node, SchemaError, SchemaErrorCode, deParse } from "../model.ts";
import { repair } from "../repair.ts";
import { schema } from "../schema.ts";
import { grownTable } from "../text.ts";
import { utf8Len } from "../rs.ts";
import { MAX_DEPTH, MAX_NODES, MAX_TABLE_CELLS, MAX_TEXT, MAX_YJS_DELETE_DEPTH } from "../limits.ts";
import { heldIds, readFull, tooDeepToDelete, writeYReplacing } from "../yjs/mod.ts";
import * as guard from "./guard.ts";
import * as holders from "./holders.ts";
import * as tree from "./tree.ts";
import { blockOpFromSerde, blockOpValueSchema } from "./serde.ts";

/**
 * One targeted edit, e.g. `{"op": "insert_after", "block_id": "…", "blocks": [...]}`. This is the wire format, so
 * field names stay as serde writes them (`block_id`). Ops that add content take exactly one of `blocks`
 * (`ProseMirror` JSON, validated strictly) or `markdown`.
 */
export type BlockOp =
  | { op: "append"; blocks?: Json[]; markdown?: string }
  | { op: "insert_after"; block_id: string; blocks?: Json[]; markdown?: string }
  | { op: "insert_before"; block_id: string; blocks?: Json[]; markdown?: string }
  | { op: "replace"; block_id: string; blocks?: Json[]; markdown?: string }
  | { op: "delete"; block_id: string }
  | { op: "set_attrs"; block_id: string; attrs: JsonObject }
  /** Replaces the first occurrence of `find` in the block's text (a nested textblock's for containers). */
  | { op: "replace_text"; block_id: string; find: string; replace: string };

/**
 * The fields of each variant in declaration order (`op` first on the wire).
 * `true` marks an `Option` field with `#[serde(default)]`.
 */
const VARIANT_FIELDS: Readonly<Record<BlockOp["op"], readonly (readonly [string, boolean])[]>> = {
  append: [
    ["blocks", true],
    ["markdown", true],
  ],
  insert_after: [
    ["block_id", false],
    ["blocks", true],
    ["markdown", true],
  ],
  insert_before: [
    ["block_id", false],
    ["blocks", true],
    ["markdown", true],
  ],
  replace: [
    ["block_id", false],
    ["blocks", true],
    ["markdown", true],
  ],
  delete: [["block_id", false]],
  set_attrs: [
    ["block_id", false],
    ["attrs", false],
  ],
  replace_text: [
    ["block_id", false],
    ["find", false],
    ["replace", false],
  ],
};

function isVariant(tag: Json | undefined): tag is BlockOp["op"] {
  return typeof tag === "string" && Object.hasOwn(VARIANT_FIELDS, tag);
}

/**
 * serde's internally tagged `visit_seq`: the tag first, then the variant's fields by position.
 * A missing trailing `Option` field is `None`.
 * A missing required field is left out, so the object reader refuses it.
 * Extra elements are refused here.
 */
function mapFromSeq(v: readonly Json[]): JsonObject {
  const tag = v[0];
  if (tag === undefined) return {};
  const out: JsonObject = { op: tag };
  if (!isVariant(tag)) return out;
  const fields = VARIANT_FIELDS[tag];
  const given = v.length - 1;
  if (given > fields.length) {
    const want = fields.length === 1 ? "1 element" : `${fields.length} elements`;
    throw new DeError(`invalid length ${given}, expected ${want} in sequence`);
  }
  for (const [i, [name]] of fields.entries()) {
    const x = v[i + 1];
    if (x !== undefined) json.set(out, name, x);
  }
  return out;
}

export const BlockOp = {
  /**
   * serde `Deserialize` (`tag = "op"`, `deny_unknown_fields`) for a parsed value.
   * A sequence such as `["delete", "id"]` is read by position, as serde does.
   */
  fromJson(v: Json): BlockOp {
    const input = Array.isArray(v) ? mapFromSeq(v) : v;
    return blockOpFromSerde(deParse(blockOpValueSchema(), input));
  },

  /**
   * serde `Serialize` skips absent `blocks` and `markdown`.
   * Keys use serde field order, and values use serde serialization.
   */
  toJson(op: BlockOp): JsonObject {
    const out: JsonObject = { op: op.op };
    const o = op as unknown as JsonObject;
    for (const [n, optional] of VARIANT_FIELDS[op.op]) {
      const v = json.get(o, n);
      if (v === undefined || (optional && v === null)) continue;
      json.set(out, n, json.sorted(v));
    }
    return out;
  },

  /** `BlockOp == BlockOp`. */
  eq(a: BlockOp, b: BlockOp): boolean {
    return json.eq(BlockOp.toJson(a), BlockOp.toJson(b));
  },
};

/** serde `usize` (64-bit): a non-negative integer, never a float (an exact big integer is read as a number). */
function isUsize(v: unknown): boolean {
  return json.asU64(v as Json) !== undefined;
}

function toUsize(v: unknown): number {
  return json.asU64(v as Json) as number;
}

// `Applied`: `applied: usize` and `block_ids: Vec<String>`, both required; unknown fields ignored.
let appliedSchema: z.ZodType<Applied> | undefined;

function appliedReader(): z.ZodType<Applied> {
  appliedSchema ??= z
    .object({ applied: z.custom<number>(isUsize).transform(toUsize), block_ids: z.array(z.string()) })
    .transform((a) => new Applied(a.applied, a.block_ids));
  return appliedSchema;
}

/** What a successful batch did. */
export class Applied {
  constructor(
    /** Number of ops applied (all of them). */
    public applied = 0,
    /** Ids of the inserted top-level blocks of every op, in order. */
    public blockIds: string[] = [],
  ) {}

  static default(): Applied {
    return new Applied();
  }

  /**
   * `serde_json::from_value::<Applied>(v)`: `applied` (usize) and `block_ids` are both required (`Applied` derives
   * `Default` but its fields have no `#[serde(default)]`); unknown keys are ignored; throws `DeError` (the array form
   * is refused).
   */
  static fromJson(v: Json): Applied {
    return deParse(appliedReader(), v);
  }

  eq(o: Applied): boolean {
    return (
      this.applied === o.applied &&
      this.blockIds.length === o.blockIds.length &&
      this.blockIds.every((b, i) => b === o.blockIds[i])
    );
  }

  toJSON(): JsonObject {
    return { applied: this.applied, block_ids: [...this.blockIds] };
  }
}

/** The variants of `OpError` (serde `tag = "code"`). Fields in camelCase; `toJSON` writes serde's names. */
export type OpErrorVariant =
  | { code: "block_not_found"; index: number; blockId: string; nearest: string[] }
  | { code: "invalid_content"; index: number; error: SchemaError }
  | { code: "not_allowed"; index: number; message: string }
  | { code: "text_not_found"; index: number; blockId: string; find: string }
  /** The block holds content this server cannot read (e.g. a newer node type, a link card without a URL). */
  | { code: "block_not_editable"; index: number; blockId: string; reason: string }
  /**
   * The batch would drop unreadable content without deleting its block, or it would retype or move the block.
   * Only deleting that block or an ancestor may remove the content.
   */
  | { code: "unread_content"; index: number; blockId: string; reason: string }
  /**
   * A `delete` of a block deeper than `limit` (`MAX_YJS_DELETE_DEPTH`), which the server cannot delete.
   */
  | { code: "too_deep"; index: number; blockId: string; limit: number }
  /**
   * The op makes a table exceed `limit` (`MAX_TABLE_CELLS`) and grow past its previous maximum size.
   * The maximum is measured by block id before the batch; a new table or fresh id starts at 0.
   * `Display` is the sentence shown in the docs app.
   */
  | { code: "table_too_large"; index: number; blockId: string; limit: number };

/** Why a batch was refused (nothing was written). `index` is the failing op. `toString()` is Rust's `Display`. */
export class OpError extends Error {
  constructor(public variant: OpErrorVariant) {
    super("");
    this.name = "OpError";
    this.message = this.toString();
  }

  /** The failing op. */
  index(): number {
    return this.variant.index;
  }

  /** The serde `code`. */
  code(): OpErrorVariant["code"] {
    return this.variant.code;
  }

  /** A one-line way out, for REST/MCP error hints. */
  hint(): string {
    const v = this.variant;
    switch (v.code) {
      case "block_not_found":
        if (v.nearest.length > 0) {
          return `read the page with block ids and retry; existing ids that look close: ${v.nearest.join(", ")}`;
        }
        return "read the page with block ids (they appear as <!-- b:ID -->) and retry";
      case "invalid_content":
        return `fix the content at ${v.error.path}`;
      case "not_allowed":
        return v.message;
      case "text_not_found":
        return "read the block's current text and retry with an exact substring";
      case "block_not_editable":
        return "edit it in the editor, replace the whole block (what cannot be read stays) or delete it by id";
      case "unread_content":
        return "delete it by id or leave it in place";
      case "too_deep":
        return "delete it in the editor, or delete the blocks inside it first";
      case "table_too_large":
        return `split the table into tables of at most ${v.limit} cells`;
    }
  }

  /** Rust `Display`. */
  override toString(): string {
    const v = this.variant;
    switch (v.code) {
      case "block_not_found":
        return `op ${v.index}: no block with id \`${v.blockId}\``;
      case "invalid_content":
        return `op ${v.index}: invalid content: ${v.error.toString()}`;
      case "not_allowed":
        return `op ${v.index}: ${v.message}`;
      case "text_not_found":
        return `op ${v.index}: \`${v.find}\` does not occur in block \`${v.blockId}\``;
      case "block_not_editable":
        return `op ${v.index}: block \`${v.blockId}\` cannot be edited here: ${v.reason}`;
      case "unread_content":
        return `op ${v.index}: block \`${v.blockId}\` holds content this server cannot read; ${v.reason}`;
      case "too_deep":
        return `op ${v.index}: block \`${v.blockId}\` holds content nested more than ${v.limit} levels deep, which the server cannot delete`;
      case "table_too_large":
        return "Tables can have up to 20,000 cells, so nothing was changed.";
    }
  }

  /** `OpError == OpError`. */
  eq(o: OpError): boolean {
    const a = this.variant;
    const b = o.variant;
    if (a.code === "invalid_content" || b.code === "invalid_content") {
      return a.code === "invalid_content" && b.code === "invalid_content" && a.index === b.index && a.error.eq(b.error);
    }
    return json.eq(this.toJSON(), o.toJSON());
  }

  /** serde: `{"code": …, "index": …, …}` with snake_case field names. */
  toJSON(): JsonObject {
    const v = this.variant;
    switch (v.code) {
      case "block_not_found":
        return { code: v.code, index: v.index, block_id: v.blockId, nearest: [...v.nearest] };
      case "invalid_content":
        return { code: v.code, index: v.index, error: v.error.toJSON() };
      case "not_allowed":
        return { code: v.code, index: v.index, message: v.message };
      case "text_not_found":
        return { code: v.code, index: v.index, block_id: v.blockId, find: v.find };
      case "block_not_editable":
      case "unread_content":
        return { code: v.code, index: v.index, block_id: v.blockId, reason: v.reason };
      case "too_deep":
      case "table_too_large":
        return { code: v.code, index: v.index, block_id: v.blockId, limit: v.limit };
    }
  }
}

/** Applies `ops` in order to the page fragment, all or nothing; throws `OpError`. */
export function applyOps(frag: Y.XmlFragment, ops: readonly BlockOp[]): Applied {
  return frag.doc!.transact(() => {
    const read = readFull(frag);
    guard.check(read, ops);
    const held = heldIds(frag);
    const [next, applied] = applyHolding(read.doc, read.aliases, held, ops);
    if (next.eq(read.doc)) return applied;
    const deleted = deletedIds(ops, read.aliases);
    const id = tooDeepToDelete(frag, deleted);
    if (id !== undefined) throw tooDeep(ops, read.aliases, id);
    const keeps = (h: Set<string>): void => holders.keeps(read, next, h, ops);
    const veto: Veto | undefined = ops.some((op) => op.op === "replace") ? keeps : undefined;
    holders.inline(frag, [read, next], ops);
    writeYReplacing(frag, next, [deleted, held], veto);
    return applied;
  });
}

/** Refuses the write once the holders of the page (read ids) are known (throws `OpError`). */
type Veto = (holders: Set<string>) => void;

/** The blocks `delete` ops target: removed with everything inside, content the server cannot read included. */
export function deletedIds(ops: readonly BlockOp[], aliases: ReadonlyMap<string, string>): Set<string> {
  const out = new Set<string>();
  for (const op of ops) {
    if (op.op === "delete") out.add(aliases.get(op.block_id) ?? op.block_id);
  }
  return out;
}

/** The `delete` of the read id `blockId`, refused: the block holds more levels than the server can delete. */
function tooDeep(ops: readonly BlockOp[], aliases: ReadonlyMap<string, string>, blockId: string): OpError {
  const hits = (op: BlockOp): boolean => op.op === "delete" && (aliases.get(op.block_id) ?? op.block_id) === blockId;
  const at = ops.findIndex(hits);
  return new OpError({ code: "too_deep", index: at < 0 ? 0 : at, blockId, limit: MAX_YJS_DELETE_DEPTH });
}

/** The pure part of `applyOps`: the document after `ops` (aliases map derived ids to the ids blocks read). */
export function applyToDoc(doc: Doc, aliases: ReadonlyMap<string, string>, ops: readonly BlockOp[]): [Doc, Applied] {
  return applyHolding(doc, aliases, new Set(), ops);
}

/** `applyToDoc` where inserted blocks also avoid `held`, the ids unread elements of the page store. */
function applyHolding(
  doc: Doc,
  aliases: ReadonlyMap<string, string>,
  held: ReadonlySet<string>,
  ops: readonly BlockOp[],
): [Doc, Applied] {
  const root = doc.root().clone();
  const applied = Applied.default();
  for (const [index, op] of ops.entries()) {
    const ids = tree.apply(root, [aliases, held], op, index);
    withinLimits(root, index);
    withinTableCap(root, doc.root(), index);
    applied.blockIds.push(...ids);
    applied.applied += 1;
  }
  return [repair(root), applied];
}

/**
 * Enforce the validation limits and the Yjs reader's depth rules before repair.
 * Markdown inserts can contain nested content that strict validation does not catch.
 * The depth check accounts for filler content accepted at the last level.
 */
function withinLimits(root: Node, index: number): void {
  let nodes = 0;
  let text = 0;
  let deep = 0;
  const stack: [Node, number][] = [[root, 1]];
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const [n, depth] = top;
    nodes += 1;
    text += n.text === undefined ? 0 : utf8Len(n.text);
    deep = Math.max(deep, depth === MAX_DEPTH && !fitsLastLevel(n) ? depth + 1 : depth);
    for (const c of n.content) stack.push([c, depth + 1]);
  }
  if (deep > MAX_DEPTH) {
    const message = `the page would nest blocks ${deep} levels deep (at most ${MAX_DEPTH}): insert it higher up`;
    const error = new SchemaError(SchemaErrorCode.TooDeep, `/ops/${index}`, message);
    throw new OpError({ code: "invalid_content", index, error });
  }
  if (nodes <= MAX_NODES && text <= MAX_TEXT) return;
  const message = `the page would hold ${nodes} nodes and ${text} bytes of text (at most ${MAX_NODES} and ${MAX_TEXT})`;
  const error = new SchemaError(SchemaErrorCode.TooLarge, `/ops/${index}`, message);
  throw new OpError({ code: "invalid_content", index, error });
}

/** No op makes a table hold more than `MAX_TABLE_CELLS` and more than the largest table with its id before the ops. */
function withinTableCap(root: Node, before: Node, index: number): void {
  const g = grownTable(root, before);
  if (g === undefined) return;
  throw new OpError({ code: "table_too_large", index, blockId: g.blockId ?? "", limit: MAX_TABLE_CELLS });
}

/**
 * At `MAX_DEPTH`, the reader accepts text, inline nodes, or the empty paragraph inserted by repair.
 * Other blocks return as unread content.
 */
function fitsLastLevel(n: Node): boolean {
  const inline = schema().node(n.type)?.[1].inline === true;
  return n.isText() || inline || (n.type === "paragraph" && n.content.length === 0);
}
