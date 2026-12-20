/**
 * Server-side writers (REST, MCP, import, restore): each write is one transaction of the page's live room, so open
 * editors see it at once; derived content refreshes before the response. Content is validated against schema v1.
 *
 * The pure rules (`parse`, `parseOnto`, `changes`, `invalidContent`, the diff bound) live in `blocking.ts`,
 * which the blocking pool's workers load, and are re-exported here under their Rust names.
 */

import type { Context } from "hono";
import type * as Y from "yjs";
import { z } from "zod";

import {
  type AppState,
  type OmzEnv,
  i64Exact,
  jsonBody,
  jsonText,
  logger,
  newId,
  query,
  serde,
  value,
} from "../../core/index.ts";
import {
  Applied,
  BLOCK_OP_SCHEMA,
  BlockOp,
  type Doc,
  FRAGMENT,
  type Json,
  MAX_TABLE_CELLS,
  OpError,
  applyOps as applyBlockOps,
  blockOpFromSerde,
  writeY,
} from "../../lib/docmodel/index.ts";

import { Format, WireDoc, opFailed, ruled, text } from "./blocking.ts";
import type { Caller } from "./caller.ts";
import { convert } from "./convert.ts";
import * as acl from "./db/acl.ts";
import * as derive from "./derive.ts";
import { pageNotFound } from "./error.ts";
import * as landed from "./landed.ts";
import * as live from "./live.ts";
import { author } from "./live.ts";
import * as revs from "./revs.ts";
import { Base, type StateVector } from "./revs.ts";
import { SERVER_ORIGIN, type Written } from "./room/index.ts";
import { type DocRoom, outsideRefreshLock } from "./room/store.ts";
import { sleep } from "./sync.ts";
import { beforeWrite } from "./versions/snapshot.ts";

export {
  Format,
  MAX_DIFF_WORK,
  changes,
  invalidContent,
  parse,
  parseOnto,
  withinDiffBound,
} from "./blocking.ts";
export { MAX_TABLE_CELLS };

const log = logger("omz_docs::content");

/** Largest content body (PUT content, ops). */
export const MAX_CONTENT_BYTES = 16 << 20;
/** How long an agent writer stays in a page's presence after a write. */
export const AGENT_PRESENCE = 5_000; // ms

/** 200 when stored, 202 when the store is still running. */
function statusOf(stored: boolean): 200 | 202 {
  return stored ? 200 : 202;
}

/** What a write did: the new `content_rev` (null until derived) and whether the update is stored. */
export class Wrote {
  constructor(
    public content_rev: number | null,
    public stored: boolean,
  ) {}

  /** 200 when stored, 202 when the store is still running. */
  status(): 200 | 202 {
    return statusOf(this.stored);
  }
}

/** What an ops batch did. */
export class OpsWrote {
  constructor(
    /** null while the write is not stored yet (202), or when its derive did not finish in time (it still lands) */
    public content_rev: number | null,
    public applied: number,
    /** Ids of the inserted top-level blocks, in order */
    public block_ids: string[],
    /** false: applied and live but not stored yet (202); it is stored shortly, do not resend */
    public stored: boolean,
  ) {}

  /** 200 when stored, 202 when the store is still running. */
  status(): 200 | 202 {
    return statusOf(this.stored);
  }
}

/** A whole-page write (`PUT content`), as serde reads it (`deny_unknown_fields`). */
export interface ContentIn {
  /** json (default), markdown or html */
  format: Format;
  /** `ProseMirror` doc JSON (format json) or a markdown or HTML string (a `serde_json::Value`) */
  content: Json;
  /**
   * The `content_rev` you read; required on a page with content unless `overwrite` (409 `docs_stale_rev` if moved).
   * An `i64`, exact over its whole range
   */
  base_rev: bigint | null;
  /** A deliberate blind replace in place of `base_rev` */
  overwrite: boolean;
  /** Label for the snapshot taken before the write */
  version_label: string | null;
}

export class ContentOut {
  constructor(
    /** null while the write is not stored yet (202), or when its derive did not finish in time (it still lands) */
    public content_rev: number | null,
    /** The snapshot taken before the write, if any */
    public version: number | null,
    public changed_blocks: number,
    /** false: applied and live but not stored yet (202); it is stored shortly, do not resend */
    public stored: boolean,
  ) {}

  /** 200 when stored, 202 when the store is still running. */
  status(): 200 | 202 {
    return statusOf(this.stored);
  }
}

/** Block ops (`POST ops`), as serde reads them (`deny_unknown_fields`). */
export interface OpsIn {
  /** Block ops, applied all or none */
  ops: BlockOp[];
  /** Checked only when sent: 409 `docs_stale_rev` when the page moved past it (an `i64`, exact over its range) */
  base_rev: bigint | null;
}

// The request bodies (`Json<ContentIn>`, `Json<OpsIn>`), read by core's serde layer (serde_json's texts, paths,
// lines and columns). `base_rev` is an `Option<i64>`: `i64Exact()` reads every i64 exactly (core's `i64()` gives
// a number, exact only up to 2^53).

/** `ContentIn` (`deny_unknown_fields`; `format` and `overwrite` `#[serde(default)]`). */
export const ContentInSchema = serde(
  z.strictObject({
    format: serde(z.enum(Format.VARIANTS as ["json", "markdown", "html"]), { name: "Format" }).default(
      Format.default(),
    ),
    content: value(),
    base_rev: i64Exact().nullish(),
    overwrite: z.boolean().default(false),
    version_label: z.string().nullish(),
  }),
  { name: "ContentIn" },
).transform(
  (b): ContentIn => ({
    format: b.format,
    content: b.content as Json,
    base_rev: b.base_rev ?? null,
    overwrite: b.overwrite,
    version_label: b.version_label ?? null,
  }),
);

/** `OpsIn` (`deny_unknown_fields`), each op docmodel's `BlockOp` as its derived `Deserialize` reads it. */
export const OpsInSchema = serde(
  z.object({ ops: z.array(BLOCK_OP_SCHEMA), base_rev: i64Exact().nullish() }).strict(),
  { name: "OpsIn" },
).transform((b): OpsIn => ({ ops: b.ops.map(blockOpFromSerde), base_rev: b.base_rev ?? null }));

/** `Json<ContentIn>`. */
export function readContentIn(c: Context<OmzEnv>): Promise<ContentIn> {
  return jsonBody(c, ContentInSchema);
}

/** `Json<OpsIn>`. */
export function readOpsIn(c: Context<OmzEnv>): Promise<OpsIn> {
  return jsonBody(c, OpsInSchema);
}

// Errors

export { opFailed };

// The writers

/**
 * The caller must edit the page now; its sockets are re-checked first so a lapsed right never sees the write.
 * `signal` (the request's) ends the wait when the caller is gone, as a dropped Rust future.
 */
export async function editor(st: AppState, c: Caller, id: string, signal?: AbortSignal): Promise<void> {
  c.write();
  (await acl.page(st, c, id, signal)).require("edit");
  signal?.throwIfAborted();
  await live.recheck(st, [id], signal);
  signal?.throwIfAborted();
}

/**
 * Replaces the page's content with `doc` (untouched blocks keep their identity through `writeY`). `signal`
 * is a request's, when one calls it: it ends the waits when the caller is gone.
 */
export async function writeDoc(st: AppState, c: Caller, id: string, doc: Doc, signal?: AbortSignal): Promise<Wrote> {
  await editor(st, c, id, signal);
  const room = live.room(st, id);
  const current = await derive.readDoc(room, signal);
  ruled(current, doc);
  return replace(st, c, room, [doc, null], [], signal);
}

// What `put_content` converts in the blocking pool: the markdown / HTML string (`content must be a string`
// otherwise), or the JSON content. JSON content goes as the request body that holds it (`body`, its `content` field
// read in the pool) or, without one, as serde's text of it.
function putInput(format: Format, content: Json, body: Uint8Array | undefined): string | Uint8Array {
  if (format !== "json") {
    return text(content);
  }
  // `jsonText` writes `F64`s and big integers as serde did. The worker reads the text back with `parseJson`.
  return body ?? jsonText(content);
}

/**
 * The seam behind `PUT /api/v1/docs/pages/{id}/content`: a minimal-diff full replace, the head snapshotted first.
 * Nothing changed (`changed_blocks` 0) writes, snapshots and audits nothing. `signal` (the request's) stops
 * it at its next step before the write, as a dropped Rust future. The conversion, like `spawn_blocking`'s, runs
 * to its end. `body` is the request body `b` was read from: JSON content is read from it in the blocking pool.
 */
export async function putContent(
  st: AppState,
  c: Caller,
  id: string,
  b: ContentIn,
  signal?: AbortSignal,
  body?: Uint8Array,
): Promise<ContentOut> {
  await editor(st, c, id, signal);
  landed.admit(id);
  const room = live.room(st, id);
  const at = await revs.settle(st, room, signal);
  signal?.throwIfAborted();
  const input = putInput(b.format, b.content, body);
  const current = at.wire();
  const size = (typeof input === "string" ? input.length : input.byteLength) + current.length;
  const out = await convert("putTarget", size, { format: b.format, content: input, current });
  const changedBlocks = out.changed;
  signal?.throwIfAborted();
  const base = b.overwrite ? Base.Overwrite : Base.Read(b.base_rev);
  const expect = revs.expectPut(at, base);
  if (changedBlocks === 0) {
    return new ContentOut(at.rev, null, changedBlocks, true);
  }
  const doc = WireDoc.fromWire(out.doc);
  const label = b.version_label;
  const version = at.blank && label === null ? null : await beforeWrite(st, c, id, label);
  signal?.throwIfAborted();
  const counts = { blocks: changedBlocks, overwrite: b.overwrite };
  const audits: [string, unknown][] = [[REPLACED, counts]];
  const wrote = await replace(st, c, room, [doc, expect], audits, signal);
  return new ContentOut(wrote.content_rev, version, changedBlocks, wrote.stored);
}

/** The audit action of a whole-page write. */
export const REPLACED = "docs.page_content_replaced";

/**
 * Writes `doc` while the room is still at `expect` (null: a blind replace), then derives; each audit row is written
 * once the write is stored. `signal` ends the waits for the room lock and the derive (never the write once applied).
 * A large page is written in the blocking pool (`revs.transactIf`'s edit), from the document's wire text.
 */
export async function replace(
  st: AppState,
  c: Caller,
  room: DocRoom,
  [target, expect]: [Doc | WireDoc, StateVector | null],
  audits: [string, unknown][],
  signal?: AbortSignal,
): Promise<Wrote> {
  announce(room, c);
  const doc = target instanceof WireDoc ? target : WireDoc.of(target);
  const [, written] = await revs.transactIf(
    room,
    author(c),
    expect,
    (txn: Y.Transaction) => {
      const frag = txn.doc.getXmlFragment(FRAGMENT);
      writeY(frag, doc.doc);
    },
    signal,
    { edit: () => ({ kind: "write", target: doc.wire() }), size: doc.knownSize(), value: () => undefined },
  );
  await record(st, c, room, written, audits);
  return landedWrote(st, room, c, written, signal);
}

/**
 * The seam behind `POST /api/v1/docs/pages/{id}/ops`: block ops in one room transaction, all or none.
 * `signal` (the request's) stops it at its next step before the write, as a dropped Rust future.
 */
export async function applyOps(
  st: AppState,
  c: Caller,
  id: string,
  b: OpsIn,
  signal?: AbortSignal,
): Promise<OpsWrote> {
  await editor(st, c, id, signal);
  landed.admit(id);
  const room = live.room(st, id);
  const expect = b.base_rev === null ? null : revs.expectOps(await revs.settle(st, room, signal), b.base_rev);
  signal?.throwIfAborted();
  const ops = b.ops;
  // The ops as the blocking pool reads them (`BlockOp`'s serde JSON; values keep their `F64`s and big integers).
  const opsText = jsonText(ops.map((op) => BlockOp.toJson(op)));
  const [applied, written] = await revs.transactIf(
    room,
    author(c),
    expect,
    (txn: Y.Transaction) => {
      const frag = txn.doc.getXmlFragment(FRAGMENT);
      try {
        return applyBlockOps(frag, ops);
      } catch (e) {
        if (e instanceof OpError) {
          throw opFailed(e);
        }
        throw e;
      }
    },
    signal,
    {
      edit: () => ({ kind: "ops", ops: opsText }),
      size: opsText.length,
      value: (out) => new Applied(out?.[0] ?? 0, out?.[1] ?? []),
    },
  );
  announce(room, c);
  const counts = { ops: applied.applied, inserted: applied.blockIds.length };
  await record(st, c, room, written, [["docs.page_ops_applied", counts]]);
  const wrote = await landedWrote(st, room, c, written, signal);
  return new OpsWrote(wrote.content_rev, applied.applied, applied.blockIds, wrote.stored);
}

// Audit rows of a write stored now are written now; a 202 write's once its store lands (a spawned task).
async function record(
  st: AppState,
  c: Caller,
  room: DocRoom,
  w: Written,
  audits: [string, unknown][],
): Promise<void> {
  if (audits.length === 0) {
    return;
  }
  if (w.stored) {
    for (const [action, counts] of audits) {
      await landed.audit(st, c, room.id, action, counts);
    }
    return;
  }
  const ticket = w.ticket;
  if (ticket === null) {
    return;
  }
  outsideRefreshLock(() => {
    void (async () => {
      if ((await room.settled(ticket)) !== "Stored") {
        return;
      }
      for (const [action, counts] of audits) {
        await landed.audit(st, c, room.id, action, counts);
      }
    })().catch((e: unknown) => {
      log.debug("the audit after a store failed", { page: room.id, error: e instanceof Error ? e.message : String(e) });
    });
  });
}

async function landedWrote(st: AppState, room: DocRoom, c: Caller, w: Written, signal?: AbortSignal): Promise<Wrote> {
  const contentRev = await landed.derived(st, room, author(c), w, signal);
  return new Wrote(contentRev, w.stored);
}

/** The page's `content_rev` as stored now. */
export async function storedRev(st: AppState, page: string): Promise<number> {
  const sql = st.db().sql;
  const rows = await query(() => sql.unsafe("SELECT content_rev FROM omz.docs_pages WHERE id = $1", [page]));
  const row = rows[0] as { content_rev: number } | undefined;
  if (row === undefined) {
    throw pageNotFound();
  }
  return Number(row.content_rev);
}

// An agent writer shows in the page's presence for the write plus AGENT_PRESENCE.
function announce(room: DocRoom, c: Caller): void {
  if (!c.viaAgent()) {
    return;
  }
  // The low 32 bits of a fresh v7 id (its random tail), as `Uuid::now_v7().as_u128() & u32::MAX`.
  const client = Number.parseInt(newId().slice(-8), 16);
  const person = JSON.stringify(c.personId());
  // serde_json's `json!` objects keep their keys sorted.
  const state = `{"agent":{"id":${person},"name":"Agent"},"user":{"color":"#7c8a9e","id":${person},"name":"Agent"}}`;
  publish(room, client, 1, state);
  outsideRefreshLock(() => {
    void sleep(AGENT_PRESENCE).then(() => {
      publish(room, client, 2, "null");
    });
  });
}

function publish(room: DocRoom, client: number, clock: number, json: string): void {
  const update = { clients: new Map([[client, { clock, json }]]) };
  try {
    room.applyAwareness(SERVER_ORIGIN, update, new Set<number>());
  } catch (e) {
    log.debug("agent presence update refused", { error: e instanceof Error ? e.message : String(e) });
  }
}
