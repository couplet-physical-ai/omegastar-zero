/**
 * The docs module's tasks for core's blocking pool: `runBlocking("docs.<task>", args)`, the stand-in for tokio's
 * `spawn_blocking`. They are the content conversions Rust ran off the async runtime, with the pure rules they apply.
 * Those rules are the schema and table checks of `content.rs`, which `content.ts` re-exports.
 *
 * Every pool worker imports this file, so it imports only pure code. That is docmodel, `yjs`, core's worker barrel,
 * and the docs files that are pure themselves: `./diff.ts`, `./derived.ts`, `./doc_wire.ts`, the `./blocking_*.ts`
 * task lists and `./room/{ydoc,seed,prescan,depth}.ts`. Arguments and results cross threads as structured clones.
 * A structured clone of a big object tree costs as much as the work. So documents cross as bytes ([`docWire`] /
 * [`docFromWire`] in `./doc_wire.ts`, moved back from the pool), and a room's document as the updates that built
 * it (`Replica`).
 */

import * as Y from "yjs";

import {
  type Failure,
  OmzError,
  fromFailure,
  jsonText,
  parseJson,
  parseJsonBytes,
  toFailure,
  withTransfer,
} from "../../core/worker.ts";
import {
  Applied,
  type BlockChange,
  BlockConflict,
  BlockOp,
  Damage,
  Doc,
  FRAGMENT,
  type Json,
  MAX_TABLE_CELLS,
  OpError,
  type OpErrorVariant,
  PageRead,
  RebaseConflict,
  SchemaError,
  UnreadBlock,
  UnreadInline,
  applyOps as applyBlockOps,
  checkTables,
  diff,
  fromHtml,
  fromHtmlOnto,
  fromMarkdown,
  fromMarkdownOnto,
  mentions as docMentions,
  readFull,
  refs as docRefs,
  validate,
  writeY,
} from "../../lib/docmodel/index.ts";

import { tasks as copyTasks } from "./blocking_copy.ts";
import { type ReadPage, tasks as exportTasks } from "./blocking_export.ts";
import { tasks as pagesTasks } from "./blocking_pages.ts";
import { type TemplateBody, tasks as templatesTasks } from "./blocking_templates.ts";
import { tasks as upgradeTasks } from "./blocking_upgrade.ts";
import { tasks as unfurlTasks } from "./blocking_unfurl.ts";
import { type ReadArgs, tasks as versionsTasks } from "./blocking_versions.ts";
import { docFromWire, docWire } from "./doc_wire.ts";
import { Derived, type LinkRow, linkRows } from "./derived.ts";
import { storedDoc } from "./diff.ts";
import { Added, type Refusal } from "./room/depth.ts";
import { type DepthsWire, type Prescanned, depthsFromWire, depthsWire, prescan } from "./room/prescan.ts";
import { lenient, seeded } from "./room/seed.ts";
import { CHUNK_STRUCTS, CHUNK_UNITS, type Replica, chunked, deletionSteps, partsOf, replicaDoc, stateVectorPairs } from "./room/ydoc.ts";

/** Most insert work (blocks a whole-page write inserts or moves × blocks on the page) it diffs. */
export const MAX_DIFF_WORK = 100_000_000;

/** The format of a content body (serde snake_case; `json` by default). */
export type Format = "json" | "markdown" | "html";

export const Format = {
  Json: "json",
  Markdown: "markdown",
  Html: "html",
  /** `Format::default()`. */
  default(): Format {
    return "json";
  },
  /** Every variant, in declaration order (serde's `expected one of`). */
  VARIANTS: ["json", "markdown", "html"] as readonly Format[],
} as const;

// The content rules (content.rs)

export function invalidContent(e: SchemaError): OmzError {
  if (e.code === "table_too_large") {
    return tableTooLarge("", e.blockId ?? e.path, e.limit ?? null);
  }
  return OmzError.domain(
    400,
    "docs_invalid_content",
    `content does not fit the document schema at ${e.path}: ${e.message}`,
    "Fix the node at the path named (see the docs schema).",
  );
}

/** A write that creates a table past MAX_TABLE_CELLS, or grows one already past it (shrinking one always passes). */
export function tableTooLarge(prefix: string, block: string, limit: number | null): OmzError {
  const max = limit ?? MAX_TABLE_CELLS;
  return OmzError.domain(
    422,
    "docs_table_too_large",
    `${prefix}table ${block} would hold more than ${max} cells`,
    "Split the table into smaller tables.",
  );
}

// A docmodel `SchemaError` is Rust's `Err(SchemaError)`, mapped as `map_err(invalid_content)` maps it.
function schemaChecked<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof SchemaError) {
      throw invalidContent(e);
    }
    throw e;
  }
}

/** Parses content in any accepted format into a validated document. */
export function parse(format: Format, content: Json): Doc {
  switch (format) {
    case "json":
      return schemaChecked(() => validate(content));
    case "markdown":
      return fromMarkdown(text(content));
    case "html":
      // HTML that needs more elements than docmodel builds is refused as invalid content.
      return schemaChecked(() => fromHtml(text(content)));
  }
}

/** A markdown or HTML body: the content must be a string. */
export function text(v: Json): string {
  if (typeof v === "string") {
    return v;
  }
  throw OmzError.badRequest("docs_invalid_content", "content must be a string for markdown/html");
}

/** Empty, or one empty paragraph. */
export function isBlank(doc: Doc): boolean {
  const blocks = doc.blocks();
  return blocks.length <= 1 && blocks.every((b) => b.type === "paragraph" && b.content.length === 0);
}

/** Past MAX_DIFF_WORK the write is refused whole (413 docs_too_large, nothing written): content stays correct. */
export function withinDiffBound(found: readonly BlockChange[], oldBlocks: number): void {
  const placed = found.filter((c) => c.change === "added" || c.change === "moved").length;
  if (placed * oldBlocks <= MAX_DIFF_WORK) {
    return;
  }
  throw OmzError.domain(
    413,
    "docs_too_large",
    `this write places ${placed} blocks into a page of ${oldBlocks} blocks: more than one write may diff`,
    "Nothing was written. Write this content to a new page, or change this page in smaller writes.",
  );
}

/** The table rule, then the blocks `doc` changes from `current`. */
export function changes(current: Doc, doc: Doc): BlockChange[] {
  schemaChecked(() => checkTables(doc, current));
  return diff(current, doc);
}

/** The table rule, the diff and its bound: how many blocks `doc` changes. */
export function ruled(current: Doc, doc: Doc): number {
  const found = changes(current, doc);
  withinDiffBound(found, current.blocks().length);
  return found.length;
}

/** A refused op batch as the docs API answers it. */
export function opFailed(e: OpError): OmzError {
  const conflict = (code: string): OmzError =>
    OmzError.domain(409, code, e.toString(), "Read the page again and rebuild the ops against it.");
  const v = e.variant;
  switch (v.code) {
    case "invalid_content":
      return OmzError.domain(
        400,
        "docs_invalid_content",
        e.toString(),
        "Fix the node at the path named (see the docs schema).",
      );
    case "block_not_editable":
      return conflict("docs_block_not_editable");
    case "table_too_large":
      return tableTooLarge(`op ${v.index}: `, v.blockId, v.limit);
    default:
      return conflict("docs_op_failed");
  }
}

/**
 * Whether an error thrown inside a room transaction's work is what Rust returned as an `Err` inside
 * the transaction's result: an `OmzError` or a docmodel error. The update the work produced still lands
 * and is stored. The error is rethrown to the caller afterwards. Anything else thrown is a panic.
 */
export function isDomainError(e: unknown): boolean {
  return (
    e instanceof OmzError ||
    e instanceof SchemaError ||
    e instanceof OpError ||
    e instanceof RebaseConflict ||
    e instanceof UnreadInline
  );
}

/**
 * A whole-page write's target: markdown and HTML land onto the current document.
 * Blocks they leave alone stay as stored; JSON keeps such blocks through `writeY`.
 */
export function parseOnto(format: Format, content: Json, current: Doc): Doc {
  switch (format) {
    case "markdown":
      return fromMarkdownOnto(current, text(content));
    case "html":
      return schemaChecked(() => fromHtmlOnto(current, text(content)));
    case "json":
      return parse(format, content);
  }
}

// Documents between threads

export { docFromWire, docWire } from "./doc_wire.ts";

/**
 * A document known as a `Doc`, as wire bytes ([`docWire`]) or both. Each form is made on first use. A document
 * that came from the pool as bytes goes back to it as bytes, without being read on the event loop.
 */
export class WireDoc {
  #doc: Doc | null;
  #wire: Uint8Array | null;

  private constructor(doc: Doc | null, wire: Uint8Array | null) {
    this.#doc = doc;
    this.#wire = wire;
  }

  static of(doc: Doc): WireDoc {
    return new WireDoc(doc, null);
  }

  static fromWire(wire: Uint8Array): WireDoc {
    return new WireDoc(null, wire);
  }

  get doc(): Doc {
    this.#doc ??= docFromWire(this.#wire ?? docWire(Doc.empty()));
    return this.#doc;
  }

  wire(): Uint8Array {
    this.#wire ??= docWire(this.doc);
    return this.#wire;
  }

  /** The wire's length in bytes when it is known (else 0: the document is the caller's own, in memory). */
  knownSize(): number {
    return this.#wire?.length ?? 0;
  }
}

// Domain errors between threads

/** A domain error ([`isDomainError`]) as it crosses threads; [`errorFromWire`] rebuilds the same error. */
export type WireError =
  | { kind: "omz"; failure: Failure }
  | { kind: "schema"; code: SchemaError["code"]; path: string; message: string; limit: number | null; blockId: string | null }
  | { kind: "op"; variant: OpErrorVariant; error: WireError | null }
  | { kind: "rebase"; conflicts: [string, string][] }
  | { kind: "unread"; blocks: [string, string[], boolean][] };

function schemaWire(e: SchemaError): WireError {
  return { kind: "schema", code: e.code, path: e.path, message: e.message, limit: e.limit ?? null, blockId: e.blockId ?? null };
}

function schemaFromWire(w: Extract<WireError, { kind: "schema" }>): SchemaError {
  const e = new SchemaError(w.code, w.path, w.message);
  e.limit = w.limit ?? undefined;
  e.blockId = w.blockId ?? undefined;
  return e;
}

/** `e` (a domain error) as plain data. */
export function errorToWire(e: unknown): WireError {
  if (e instanceof SchemaError) {
    return schemaWire(e);
  }
  if (e instanceof OpError) {
    const { error, ...rest } = e.variant as OpErrorVariant & { error?: SchemaError };
    const nested = error instanceof SchemaError ? schemaWire(error) : null;
    return { kind: "op", variant: rest as OpErrorVariant, error: nested };
  }
  if (e instanceof RebaseConflict) {
    return { kind: "rebase", conflicts: e.conflicts.map((c) => [c.blockId, c.kind]) };
  }
  if (e instanceof UnreadInline) {
    return { kind: "unread", blocks: e.blocks.map((b) => [b.blockId, [...b.placeholders], b.ambiguous]) };
  }
  return { kind: "omz", failure: toFailure(e) };
}

/** The error [`errorToWire`] took apart, as it was (an `OmzError` as `fromFailure` rebuilds it). */
export function errorFromWire(w: WireError): Error {
  switch (w.kind) {
    case "schema":
      return schemaFromWire(w);
    case "op": {
      const variant = (w.error === null ? w.variant : { ...w.variant, error: errorFromWire(w.error) }) as OpErrorVariant;
      return new OpError(variant);
    }
    case "rebase":
      return new RebaseConflict(
        w.conflicts.map(([id, kind]) => new BlockConflict(id, kind as BlockConflict["kind"])),
      );
    case "unread":
      return new UnreadInline(w.blocks.map(([id, placeholders, ambiguous]) => new UnreadBlock(id, placeholders, ambiguous)));
    case "omz": {
      const f = w.failure;
      if (f.omz === undefined) {
        return fromFailure("docs.transact", f);
      }
      // The same error as thrown (no blocking-task cause: it was returned, not raised by the pool).
      const init: Record<string, unknown> = {};
      for (const [key, v] of Object.entries(f.omz)) {
        if (key !== "kind" && v !== undefined) {
          init[key] = v;
        }
      }
      return new OmzError(f.omz.kind, f.message, init);
    }
  }
}

// The tasks

/** What a whole-page conversion found: the new document ([`docWire`]) and how many blocks it changes. */
export interface Converted {
  doc: Uint8Array;
  changed: number;
}

/** `put_content`'s conversion. */
export interface PutTarget {
  format: Format;
  /**
   * The markdown or HTML string, or the JSON content's text (serde's, `F64`s as `50.0`), or the request body
   * that holds it as its `content` field (UTF-8, a JSON object)
   */
  content: string | Uint8Array;
  /** The current document ([`docWire`]) */
  current: Uint8Array;
}

/** A restore's conversion. */
export interface RestoreTarget {
  /** The version's stored `content_json`: JSON text, or its UTF-8 bytes as the database sent them */
  target: string | Uint8Array;
  /** The current document ([`docWire`]) */
  current: Uint8Array;
}

/** A room's document as a write reads it (`settle`). */
export interface ReadDoc {
  /** The room's document */
  replica: Replica;
}

/** The document a room held ([`docWire`]) and whether it is blank. */
export interface DocRead {
  doc: Uint8Array;
  blank: boolean;
}

/** A server transaction's edit, as data (see [`tasks.transact`]). */
export type Edit =
  /** `writeY` of the page fragment to this document ([`docWire`]) */
  | { kind: "write"; target: Uint8Array }
  /** Block ops (`applyOps`), as JSON text of `BlockOp.toJson`s (`F64`s and big integers as serde wrote them) */
  | { kind: "ops"; ops: string };

/** What [`tasks.transact`] did (see `Offloaded` in `room/index.ts`). */
export interface Transacted {
  /** What the update adds to the room's depth index, or why the index refuses it (null: nothing produced) */
  indexed: { added: DepthsWire; refusal: null } | { added: null; refusal: Refusal } | null;
  /** The replica's state vector before the edit */
  sv: [number, number][];
  /** ...and after it */
  after: [number, number][];
  /** What the edit produced (lib0 v1) */
  update: Uint8Array | null;
  /**
   * A large update as small ones that build the same (`room/ydoc.ts`'s `chunked`, then its deletions): the room
   * applies them one at a time (null: the update is applied whole)
   */
  chunks: Uint8Array[] | null;
  /** What the edit returned: nothing for a write, `[applied, blockIds]` for ops */
  value: [number, string[]] | null;
  /** The domain error the edit returned (its update lands all the same) */
  error: WireError | null;
  /** The edit panicked: its message */
  panic: string | null;
}

/** A replica folded into one update and its state vector. */
export interface FoldedReplica {
  state: Uint8Array;
  sv: [number, number][];
}

/** What a derive stores for one read of the page (`derive.rs`'s `Derived`, as plain data). */
export interface DerivedWire {
  /** `doc.to_json()` as serde_json's text */
  json: string;
  text: string;
  /** The outline's headings as JSON text */
  outline: string;
  /** The damage as JSON text */
  damage: string;
  /** The link rows of `refs(doc)` */
  links: LinkRow[];
  /** The people the body names (`mentions(doc)`), for the notices that follow the derive */
  mentions: string[];
}

/** The read a derive starts from: the room's document, and whether it has the page fragment. */
export interface DeriveArgs {
  replica: Replica;
  fragment: boolean;
}

// The content of a `PutTarget`: a request body's `content` field, the JSON content's text, or the string itself.
function putContent(format: Format, content: string | Uint8Array): Json {
  if (typeof content !== "string") {
    return (parseJsonBytes(content) as Record<string, Json>)["content"] as Json;
  }
  return format === "json" ? (parseJson(content) as Json) : content;
}

// `Y.Doc::transact` of `edit` on the page fragment of `doc`: the closures `content.rs` hands the room.
function runEdit(doc: Y.Doc, edit: Edit): [number, string[]] | null {
  const frag = doc.getXmlFragment(FRAGMENT);
  if (edit.kind === "write") {
    writeY(frag, docFromWire(edit.target));
    return null;
  }
  const ops = (parseJson(edit.ops) as Json[]).map((op) => BlockOp.fromJson(op));
  let applied: Applied;
  try {
    applied = applyBlockOps(frag, ops);
  } catch (e) {
    if (e instanceof OpError) {
      throw opFailed(e);
    }
    throw e;
  }
  return [applied.applied, applied.blockIds];
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * A `bytea` column as the database sends it (`\x` and hex digits, as `.raw()` hands it over), decoded as postgres.js
 * decodes it (`Buffer.from(text.slice(2), "hex")`).
 */
export function byteaFromText(raw: Uint8Array): Uint8Array {
  return new Uint8Array(Buffer.from(Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("latin1").slice(2), "hex"));
}

/** `yrs::merge_updates_v1`: every part decoded, then merged into one v1 update. */
export function mergeUpdatesV1(parts: Uint8Array[]): Uint8Array {
  for (const part of parts) {
    Y.decodeUpdate(part);
  }
  // Yjs hands a single update back as it is; yrs always re-encodes, which merging with an empty update does.
  return parts.length === 1 ? Y.mergeUpdates([parts[0] as Uint8Array, new Uint8Array([0, 0])]) : Y.mergeUpdates(parts);
}

// `parts` as one array (the part itself when there is one).
function joined(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) {
    return parts[0] as Uint8Array;
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

/** A page's stored Yjs rows (snapshot first) merged into one update ([`mergeUpdatesV1`]). */
export interface MergeArgs {
  /** Each row's `bytea` value as the database sent it (see [`byteaFromText`]), in pieces (`db/pieces.ts`) */
  rows: Uint8Array[][];
}

/**
 * What [`tasks.mergeV1`] found: the merged update as `bytea` input text ([`byteaText`]), or why the rows cannot
 * be read (the decoder's message).
 */
export type Merged = { ok: true; bytea: string } | { ok: false; error: string };

/**
 * `bytes` as PostgreSQL's `bytea` input text: `\x` and hex digits, as postgres.js sends a `Uint8Array`. Bound
 * as an untyped parameter, it is read into the column's `bytea`. A pool task makes the hex.
 */
export function byteaText(bytes: Uint8Array): string {
  return `\\x${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex")}`;
}

/** `rows` as a `bytea[]` literal, as core binds `Uint8Array`s: each element quoted, its backslash doubled. */
export function byteaArrayText(rows: readonly Uint8Array[]): string {
  return `{${rows.map((r) => `"\\${byteaText(r)}"`).join(",")}}`;
}

/** [`tasks.fold`] without moving its buffer (the inline call). */
export function foldReplica(replica: Replica): FoldedReplica {
  const doc = replicaDoc(replica);
  return { state: Y.encodeStateAsUpdate(doc), sv: stateVectorPairs(doc) };
}

/** The derived columns of `read` as a derive stores them (`Derived::of`, as text, the link rows). */
export function derivedWire(read: PageRead): DerivedWire {
  const d = Derived.of(read);
  return {
    json: jsonText(d.json),
    text: d.text,
    outline: jsonText(d.outline),
    damage: jsonText(d.damage),
    links: linkRows(docRefs(d.doc)),
    mentions: docMentions(d.doc),
  };
}

/** [`tasks.derive`]'s work. */
export function deriveRead(args: DeriveArgs): DerivedWire {
  const ydoc = replicaDoc(args.replica);
  const read = args.fragment
    ? readFull(ydoc.getXmlFragment(FRAGMENT))
    : new PageRead(Doc.empty(), new Map(), Damage.default());
  return derivedWire(read);
}

/** What a server transaction's edit takes to the pool. */
export interface TransactArgs {
  replica: Replica;
  edit: Edit;
  /** The room's depth index, to record the produced update into (null: the room records it) */
  depths: DepthsWire | null;
}

function panicked(sv: [number, number][], panic: string): Transacted {
  return { sv, after: sv, update: null, chunks: null, value: null, error: null, panic, indexed: null };
}

/** An update of at least this many bytes is applied by the room in steps ([`Transacted.chunks`]). */
export const CHUNKED_UPDATE_BYTES = 256 * 1024;

// `update` (the edit's, on `doc` from state vector `sv`) in steps, when it is large or touches many places.
// A large update is cut by content; a small one that touches many places, by its parts ([`CHUNK_STRUCTS`]).
function stepsOf(doc: Y.Doc, sv: [number, number][], update: Uint8Array | null): Uint8Array[] | null {
  if (update === null) {
    return null;
  }
  const large = update.byteLength >= CHUNKED_UPDATE_BYTES;
  if (!large && partsOf(update) <= CHUNK_STRUCTS) {
    return null;
  }
  const deletions = deletionSteps(Y.diffUpdate(update, Y.encodeStateVector(doc)), CHUNK_STRUCTS);
  const most = large ? Number.POSITIVE_INFINITY : CHUNK_STRUCTS;
  return [...chunked(doc, new Map(sv), CHUNK_UNITS, most), ...deletions];
}

// `Depths::record` of `update` against the room's index, as what it adds to the index (`admit` makes `record`'s
// refusing check, `check` then gives the elements it adds; the room commits them).
function indexed(depths: DepthsWire | null, update: Uint8Array | null): Transacted["indexed"] {
  if (depths === null || update === null) {
    return null;
  }
  const index = depthsFromWire(depths);
  const refusal = index.admit([update]);
  if (refusal !== null) {
    return { added: null, refusal };
  }
  const added = index.check(update);
  if (!(added instanceof Added)) {
    return { added: null, refusal: added };
  }
  return { added: depthsWire(added.depths), refusal: null };
}

/** [`tasks.transact`]'s work (the inline call). */
export function transactReplica(args: TransactArgs): Transacted {
  let ydoc: Y.Doc;
  try {
    ydoc = replicaDoc(args.replica);
  } catch (e) {
    return panicked([], `the replica does not build: ${errorText(e)}`);
  }
  const sv = stateVectorPairs(ydoc);
  const produced: Uint8Array[] = [];
  ydoc.on("update", (u: Uint8Array) => {
    produced.push(u);
  });
  let value: [number, string[]] | null = null;
  let error: WireError | null = null;
  try {
    value = ydoc.transact(() => runEdit(ydoc, args.edit));
  } catch (e) {
    if (!isDomainError(e)) {
      return panicked(sv, errorText(e));
    }
    error = errorToWire(e);
  }
  let update: Uint8Array | null;
  try {
    update = produced.length <= 1 ? (produced[0] ?? null) : Y.mergeUpdates(produced);
  } catch (e) {
    return panicked(sv, `merging the edit's updates failed: ${errorText(e)}`);
  }
  if (ydoc.clientID !== args.replica.client) {
    return panicked(sv, "the edit changed the document's client id");
  }
  let chunks: Uint8Array[] | null;
  try {
    chunks = stepsOf(ydoc, sv, update);
  } catch (e) {
    return panicked(sv, `cutting the edit's update failed: ${errorText(e)}`);
  }
  const after = stateVectorPairs(ydoc);
  return { sv, after, update, chunks, value, error, panic: null, indexed: indexed(args.depths, update) };
}

/**
 * The tasks' work, by task name, as [`convert.ts`] runs it on the event loop when the input is small: the same
 * values the pool hands back.
 */
export const work = {
  ...versionsTasks,
  ...unfurlTasks,
  ...exportTasks,
  ...upgradeTasks,
  ...pagesTasks,
  ...copyTasks,
  ...templatesTasks,
  /** `settle`'s read of the room: the page fragment of the room's document, read in full. */
  readDoc(args: ReadDoc): DocRead {
    const ydoc = replicaDoc(args.replica);
    const doc = readFull(ydoc.getXmlFragment(FRAGMENT)).doc;
    return { doc: docWire(doc), blank: isBlank(doc) };
  },
  /**
   * `put_content`'s `off_runtime` work: the content parsed onto the current document (markdown and HTML keep
   * the blocks they leave alone), then the table rule, the diff and its bound.
   */
  putTarget(args: PutTarget): Converted {
    const current = docFromWire(args.current);
    const content = putContent(args.format, args.content);
    const doc = parseOnto(args.format, content, current);
    const changed = ruled(current, doc);
    return { doc: docWire(doc), changed };
  },
  /** A restore's `off_runtime` work: the stored version as a document and how many blocks it changes. */
  restoreTarget(args: RestoreTarget): Converted {
    const current = docFromWire(args.current);
    const json = typeof args.target === "string" ? parseJson(args.target) : parseJsonBytes(args.target);
    const doc = storedDoc(json as Json);
    const changed = changes(current, doc).length;
    return { doc: docWire(doc), changed };
  },
  /**
   * A server transaction's edit on a replica of the room's document, with the room's client id.
   * This is `Room::transact_stored_blocking`'s work on the blocking pool. The update it produced comes back,
   * and the room applies it to its document as its own. Domain errors come back as data and the update still lands,
   * as with Rust's `Err` inside the transaction's result.
   */
  transact: transactReplica,
  /** A replica folded into one update (a room's compaction snapshot and its log's fold). */
  fold(args: { replica: Replica }): FoldedReplica {
    return foldReplica(args.replica);
  },
  /** A derive's read and its derived columns (`read_floor`'s `read_full` and `Derived::of`). */
  derive: deriveRead,
  /** What a holder of state vector `sv` (lib0 v1) lacks of the room's document: a joining socket's `SyncStep2`. */
  update(args: { replica: Replica; sv: Uint8Array }): Uint8Array {
    return Y.encodeStateAsUpdate(replicaDoc(args.replica), args.sv);
  },
  /** What a holder of state vector `sv` (lib0 v1) lacks of the room's document (`GET state`), as base64. */
  state(args: { replica: Replica; sv: Uint8Array }): string {
    return Buffer.from(Y.encodeStateAsUpdate(replicaDoc(args.replica), args.sv)).toString("base64");
  },
  /** [`state`]'s answer as the UTF-8 JSON text `GET state` sends (base64 needs no escaping). */
  stateBody(args: { replica: Replica; sv: Uint8Array }): Uint8Array {
    // Its own buffer (never a pooled Buffer's slab): the pool moves it back.
    return new TextEncoder().encode(`{"update":"${work.state(args)}"}`);
  },
  /** A new page's first Yjs state from its stored `content_json` (JSON text, or its UTF-8 bytes), as `bytea` text. */
  seed(args: { json: string | Uint8Array }): string {
    const json = typeof args.json === "string" ? parseJson(args.json) : parseJsonBytes(args.json);
    return byteaText(seeded(lenient(json))[0]);
  },
  /** A room load's depth check of its stored rows (`room/prescan.ts`). */
  prescan(args: { rows: Uint8Array[]; client: number; spans: boolean }): Prescanned {
    return prescan(args.rows, args.client, args.spans);
  },
  /** `bytea` values as the database sent them, decoded ([`byteaFromText`]). */
  unhex(args: { rows: Uint8Array[] }): Uint8Array[] {
    return args.rows.map(byteaFromText);
  },
  /** `bytea` values read in pieces (`db/pieces.ts`), each decoded and joined. */
  unhexJoined(args: { rows: Uint8Array[][] }): Uint8Array[] {
    return args.rows.map((pieces) => joined(pieces.map(byteaFromText)));
  },
  /** A snapshot's Yjs state: the page's stored rows decoded and merged (`versions/snapshot.rs`'s `take_in`). */
  mergeV1(args: MergeArgs): Merged {
    const parts = args.rows.map((pieces) => joined(pieces.map(byteaFromText)));
    let merged: Uint8Array;
    try {
      merged = mergeUpdatesV1(parts);
    } catch (e) {
      return { ok: false, error: errorText(e) };
    }
    return { ok: true, bytea: byteaText(merged) };
  },
  /** `bytes` as `bytea` input text ([`byteaText`]). */
  bytea(args: { bytes: Uint8Array }): string {
    return byteaText(args.bytes);
  },
  /** `rows` as a `bytea[]` literal ([`byteaArrayText`]). */
  byteaArray(args: { rows: Uint8Array[] }): string {
    return byteaArrayText(args.rows);
  },
  /** A room's depth check of a peer's batch (`Depths.admit`), on a copy of its index. */
  admit(args: { depths: DepthsWire; updates: Uint8Array[] }): Refusal | null {
    return depthsFromWire(args.depths).admit(args.updates);
  },
  /** What `update` adds to a copy of a room's index, or why the index refuses it (`Depths.record` in two steps). */
  record(args: { depths: DepthsWire; update: Uint8Array }): Transacted["indexed"] {
    return indexed(args.depths, args.update);
  },
};

// A result whose buffers move back to the caller instead of being copied.
function moved<T>(value: T, buffers: (ArrayBufferView | null)[]): T {
  const transfer: ArrayBuffer[] = [];
  for (const b of buffers) {
    if (b !== null && !transfer.includes(b.buffer as ArrayBuffer)) {
      transfer.push(b.buffer as ArrayBuffer);
    }
  }
  return transfer.length === 0 ? value : withTransfer(value, transfer);
}

/** Tasks by name, run as `runBlocking("docs.<name>", args)` ([`work`], their buffers and documents moved back). */
export const tasks = {
  ...versionsTasks,
  ...unfurlTasks,
  ...exportTasks,
  ...upgradeTasks,
  ...pagesTasks,
  ...copyTasks,
  ...templatesTasks,
  versionRead(args: ReadArgs): ReturnType<typeof versionsTasks.versionRead> {
    const out = versionsTasks.versionRead(args);
    return moved(out, ["doc" in out ? out.doc : null]);
  },
  exportRead(args: ReadPage): ReturnType<typeof exportTasks.exportRead> {
    const out = exportTasks.exportRead(args);
    return moved(out, ["linked" in out ? out.linked.doc : null]);
  },
  templateParse(args: TemplateBody): Uint8Array {
    const out = templatesTasks.templateParse(args);
    return moved(out, [out]);
  },
  // A page's document goes on to the next task, a conversion or the room's edit.
  // Shared, it crosses there without a copy on the event loop. A 4 MiB page's document is tens of MB.
  readDoc(args: ReadDoc): DocRead {
    const out = work.readDoc(args);
    return { ...out, doc: shared(out.doc) };
  },
  putTarget(args: PutTarget): Converted {
    const out = work.putTarget(args);
    return { ...out, doc: shared(out.doc) };
  },
  restoreTarget(args: RestoreTarget): Converted {
    const out = work.restoreTarget(args);
    return { ...out, doc: shared(out.doc) };
  },
  transact(args: TransactArgs): Transacted {
    const out = work.transact(args);
    const update = out.update === null ? null : shared(out.update);
    return moved({ ...out, update }, [...(out.chunks ?? []), ...wireBuffers(out.indexed?.added ?? null)]);
  },
  fold(args: { replica: Replica }): FoldedReplica {
    const out = work.fold(args);
    return { ...out, state: shared(out.state) };
  },
  derive: work.derive,
  update(args: { replica: Replica; sv: Uint8Array }): Uint8Array {
    const out = work.update(args);
    return moved(out, [out]);
  },
  state: work.state,
  stateBody(args: { replica: Replica; sv: Uint8Array }): Uint8Array {
    const out = work.stateBody(args);
    return moved(out, [out]);
  },
  seed: work.seed,
  prescan(args: { rows: Uint8Array[]; client: number; spans: boolean }): Prescanned {
    const out = work.prescan(args);
    return moved(out, [...(out.chunks ?? []), ...wireBuffers(out.depths)]);
  },
  unhex(args: { rows: Uint8Array[] }): Uint8Array[] {
    return work.unhex(args).map(shared);
  },
  unhexJoined(args: { rows: Uint8Array[][] }): Uint8Array[] {
    return work.unhexJoined(args).map(shared);
  },
  mergeV1: work.mergeV1,
  bytea: work.bytea,
  byteaArray: work.byteaArray,
  admit: work.admit,
  record(args: { depths: DepthsWire; update: Uint8Array }): Transacted["indexed"] {
    const out = work.record(args);
    return moved(out, wireBuffers(out?.added ?? null));
  },
};

/**
 * `bytes` in a `SharedArrayBuffer`. A room keeps the updates that built its document (its log) and sends them
 * to this pool with every whole-document task. Shared, they cross without being copied on the event loop.
 */
function shared(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(new SharedArrayBuffer(bytes.byteLength));
  out.set(bytes);
  return out;
}

// The arrays of a depth index wire.
function wireBuffers(w: DepthsWire | null): Float64Array[] {
  if (w === null) {
    return [];
  }
  return w.spans === null ? [w.heads, w.starts, w.depths] : [w.heads, w.starts, w.depths, w.spans];
}
