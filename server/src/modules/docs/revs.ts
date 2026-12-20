/**
 * The `content_rev` rules of server-side writes. A whole-page write names the rev it read (or `overwrite`), and block
 * ops may. Either is applied only while the room still holds the state that rev was derived from.
 */

import type * as Y from "yjs";

import { type AppState, OmzError, runBlocking } from "../../core/index.ts";
import { Doc, FRAGMENT, readFull } from "../../lib/docmodel/index.ts";

import { type DocRead, type Edit, type Transacted, docFromWire, docWire, errorFromWire, isBlank } from "./blocking.ts";
import * as content from "./content.ts";
import * as derive from "./derive.ts";
import {
  Author,
  type DocState,
  type Offload,
  type Offloaded,
  type Out,
  type Replica,
  SERVER_ORIGIN,
  type StateVector,
  type Written,
  stateVectorOf,
  wireTransfer,
} from "./room/index.ts";
import type { DepthsWire } from "./room/prescan.ts";
import type { DocRoom } from "./room/store.ts";

export type { StateVector };
export { isBlank };

/** How long a write waits for the page's earlier edits to be stored before it reads the rev. */
export const PRE_WRITE_STORE_WAIT = 4_000; // ms

/**
 * The live head a write is decided against: its derived rev, state vector and document. The document comes
 * from the blocking pool as wire bytes; `doc` reads it on first use and `wire()` hands it on to the next conversion.
 */
export class Settled {
  #doc: Doc | null;
  #wire: Uint8Array | null;

  constructor(
    readonly rev: number,
    readonly sv: StateVector,
    doc: Doc | null,
    wire: Uint8Array | null,
    /** Empty, or one empty paragraph ([`isBlank`]) */
    readonly blank: boolean,
  ) {
    this.#doc = doc;
    this.#wire = wire;
  }

  /** The head holding `doc`. */
  static of(rev: number, sv: StateVector, doc: Doc): Settled {
    return new Settled(rev, sv, doc, null, isBlank(doc));
  }

  get doc(): Doc {
    this.#doc ??= docFromWire(this.#wire ?? docWire(Doc.empty()));
    return this.#doc;
  }

  /** The document as `blocking.ts`'s wire bytes. */
  wire(): Uint8Array {
    this.#wire ??= docWire(this.doc);
    return this.#wire;
  }
}

/**
 * Stores the page's earlier edits and derives them, so `rev` names the state `sv` holds (or a later one).
 * `signal` (the request's) ends the waits when the caller is gone, as a dropped Rust future; the derive goes on.
 */
export async function settle(st: AppState, room: DocRoom, signal?: AbortSignal): Promise<Settled> {
  try {
    await room.waitFlushed(PRE_WRITE_STORE_WAIT, signal);
  } catch (e) {
    throw notApplied(e);
  }
  signal?.throwIfAborted();
  const [sv, read] = await snapshot(room, signal);
  signal?.throwIfAborted();
  let derived: number | null;
  try {
    derived = await derive.refresh(room, Author.default(), signal);
  } catch (e) {
    throw notApplied(e);
  }
  const rev = derived !== null ? derived : await content.storedRev(st, room.id);
  return read instanceof Doc ? Settled.of(rev, sv, read) : new Settled(rev, sv, null, read.doc, read.blank);
}

// The state vector and document under the room's read lock (Rust read them on the blocking pool). A large
// document's replica is taken there and read in the pool; a small one is read at once. A room without the page
// fragment is empty.
async function snapshot(room: DocRoom, signal?: AbortSignal): Promise<[StateVector, Doc | DocRead]> {
  const [sv, taken] = await room.readBlocking(
    (r, g): [StateVector, Doc | [DocState, number, Replica]] => {
      const ydoc = g.doc();
      const at = stateVectorOf(ydoc);
      if (!ydoc.share.has(FRAGMENT)) {
        return [at, Doc.empty()];
      }
      return [at, r.offloadsDoc() ? [g, g.changes(), g.replica()] : readFull(ydoc.getXmlFragment(FRAGMENT)).doc];
    },
    signal,
  );
  if (taken instanceof Doc) {
    return [sv, taken];
  }
  return [sv, await derive.readLarge(...taken)];
}

// `StateVector == StateVector`.
function sameStateVector(a: StateVector, b: StateVector): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const [client, clock] of a) {
    if (b.get(client) !== clock) {
      return false;
    }
  }
  return true;
}

// Before a write applies anything, a slow store is contention: nothing of it was applied.
function notApplied(e: unknown): unknown {
  if (!(e instanceof OmzError) || e.kind !== "domain" || e.code !== "room_store_slow") {
    return e;
  }
  return OmzError.domain(
    503,
    "db_busy",
    "the page's earlier edits are not stored yet; nothing of this write was applied",
    "Nothing was written. Retry in a moment.",
  );
}

/** `409 docs_stale_rev`: the page moved past the rev the caller read. */
export function stale(current: number | null): OmzError {
  const at = current === null ? "it changed while writing" : `it is at content_rev ${current}`;
  return OmzError.domain(
    409,
    "docs_stale_rev",
    `the page changed since base_rev: ${at}`,
    "Re-read the page and retry with its content_rev. On a page people are editing, send block ops " +
      "(POST /api/v1/docs/pages/{id}/ops) for a local change instead.",
  );
}

function revRequired(): OmzError {
  return OmzError.domain(
    400,
    "docs_base_rev_required",
    'this page has content: send base_rev (its content_rev) or "overwrite": true',
    "Read the page first (GET /api/v1/docs/pages/{id} returns content_rev), or send block ops for a " +
      "local change.",
  );
}


/** What a whole-page write was based on. */
export type Base =
  /** The `content_rev` the caller read, if it sent one (an `i64`) */
  | { kind: "Read"; rev: bigint | null }
  /** A deliberate blind replace */
  | { kind: "Overwrite" };

export const Base = {
  Read(rev: bigint | null): Base {
    return { kind: "Read", rev };
  },
  Overwrite: { kind: "Overwrite" } as Base,
} as const;

/** The state a whole-page write must still find: null for a deliberate blind replace. */
export function expectPut(at: Settled, base: Base): StateVector | null {
  if (base.kind === "Overwrite") {
    return null;
  }
  if (base.rev !== null) {
    if (base.rev === BigInt(at.rev)) {
      return new Map(at.sv);
    }
    throw stale(at.rev);
  }
  if (at.blank) {
    return new Map(at.sv);
  }
  throw revRequired();
}

/** Block ops check `base_rev` only when one is sent. */
export function expectOps(at: Settled, base: bigint): StateVector {
  if (base === BigInt(at.rev)) {
    return new Map(at.sv);
  }
  throw stale(at.rev);
}

/**
 * `f`'s edit as data, so a large document's write runs in the blocking pool (`Room.transactStoredBlocking`'s
 * offload). `edit` is what `f` does to the page fragment. `size` is its input's bytes (0: unknown, the document's
 * size decides). `value` turns what the pool's edit returned into what `f` returns.
 */
export interface EditOf<R> {
  /** Made only when the edit goes to the pool */
  edit(): Edit;
  size: number;
  value(out: [number, string[]] | null): R;
}

/**
 * Runs `f` in the room only while the document is still at `expect` (else `docs_stale_rev`), decided under the room
 * lock. `signal` ends the waits for the lock and for the store when the caller is gone. With `edit` (`f` as data),
 * a large document is edited in the blocking pool instead, with the same checks, answers and errors.
 */
export async function transactIf<R>(
  room: DocRoom,
  author: Author,
  expect: StateVector | null,
  f: (txn: Y.Transaction) => R,
  signal?: AbortSignal,
  edit?: EditOf<R>,
): Promise<[R, Written]> {
  const check = (doc: Y.Doc): void => {
    if (expect !== null && !sameStateVector(stateVectorOf(doc), expect)) {
      throw stale(null);
    }
  };
  return room.transactStoredBlocking(
    SERVER_ORIGIN,
    author,
    (txn: Y.Transaction) => {
      check(txn.doc);
      return f(txn);
    },
    signal,
    edit === undefined ? undefined : offloaded(check, edit),
  );
}

// `transactIf`'s edit for the blocking pool: the same check under the lock, then `edit` on the room's replica.
function offloaded<R>(check: (doc: Y.Doc) => void, edit: EditOf<R>): Offload<R> {
  return {
    size: edit.size,
    check,
    run: async (replica: Replica, depths: DepthsWire): Promise<Offloaded<R>> => {
      // The index's arrays are a copy made for this task: they move to the worker.
      const t = await runBlocking<Transacted>(
        "docs.transact",
        { replica, edit: edit.edit(), depths },
        { transfer: wireTransfer(depths) },
      );
      return fromTransacted(t, edit);
    },
  };
}

function fromTransacted<R>(t: Transacted, edit: EditOf<R>): Offloaded<R> {
  const sv: StateVector = new Map(t.sv);
  const after: StateVector = new Map(t.after);
  if (t.panic !== null) {
    return { sv, after, update: null, chunks: null, out: { ok: false, error: null }, panic: t.panic, indexed: null };
  }
  const out: Out<R> =
    t.error !== null ? { ok: false, error: errorFromWire(t.error) } : { ok: true, value: edit.value(t.value) };
  return { sv, after, update: t.update, chunks: t.chunks, out, panic: null, indexed: t.indexed };
}
