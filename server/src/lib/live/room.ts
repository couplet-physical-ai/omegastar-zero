/**
 * In-memory Yjs rooms, one per live document. A write applies, broadcasts and queues under the room lock,
 * with no database wait. One writer task per room stores the whole queue per round (stored = applied = broadcast
 * order).
 *
 * Port notes (single-threaded event loop):
 * - The room lock is an async `RwLock` (sync.ts). An apply, its broadcast and its queueing run under it, so they
 *   are atomic as in Rust. A large update the blocking pool produced is applied in small steps under the lock,
 *   with the event loop free between them ([`DocState.applyOwn`]); everything else in an apply is synchronous.
 * - `readGuard()` is Rust's `read()`: a guard writers wait on until `release()` (it keeps the room in use,
 *   as the caller's `Arc` did). `read()` is `drop(room.read().await?)`: the state, released at once; read
 *   it synchronously.
 * - A room loads its stored rows once for every open that wants them ([`SharedLoad`]). The load belongs to the room,
 *   not to the open that started it: an open that gives up leaves it running for the others.
 * - Room documents take 53-bit client ids ([`newDoc`]), as yrs's `Doc::new()`.
 * - Detached work (`tokio::spawn`) starts on a microtask outside any async-local context (task-locals
 *   are not inherited by spawned tasks in tokio).
 * - Waits that Rust bounds by dropping a future take an `AbortSignal` here; an aborted wait leaves its queue at once.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate as nextTurn, setTimeout as sleepMs } from "node:timers/promises";

import * as encoding from "lib0/encoding";
import * as Y from "yjs";

import { F64, OmzError, logger, parseJson, runBlocking } from "../../core/index.ts";
import {
  type BroadcastReceiver,
  type BroadcastSender,
  type Guard,
  type WriteGuard,
  Notify,
  RwLock,
  type WatchReceiver,
  type WatchSender,
  broadcast,
  sleep,
  watchSender,
} from "./sync.ts";
import { type FoldedReplica, POOL, foldReplica as foldHere, isDomainError } from "./work.ts";
import { nearFullMessage } from "./acks.ts";
import { Added, Depths, Refusal } from "./depth.ts";
import { Gauge, compactBytes } from "./gauge.ts";
import { Permits, ROOM_LOAD_PERMITS, ROOM_LOAD_WAIT, dbBusy } from "./permits.ts";
import { type DepthsWire, type Prescanned, WIRE_STEP, depthsFromWire, depthsWire, wirePieces } from "./prescan.ts";
import { close } from "./ws.ts";
import { type Replica, applyUpdateLocal, newDoc, randomClientId, replicaBytes } from "./ydoc.ts";

export { Permits, ROOM_LOAD_PERMITS, ROOM_LOAD_WAIT, dbBusy, roomLoads } from "./permits.ts";
export { type Replica, applyUpdateLocal, newDoc, randomClientId, replicaBytes } from "./ydoc.ts";
export { POOL, addDomainErrors, isDomainError } from "./work.ts";

/** Everything needed to rebuild a room's document, oldest first. */
export interface Stored {
  snapshot: [number, Uint8Array] | null;
  updates: [number, Uint8Array][];
}

export const Stored = {
  /** `Stored::default()`: no snapshot, no updates. */
  default(): Stored {
    return { snapshot: null, updates: [] };
  },
};

const log = logger("omz_docs::room");

/** Rooms idle (no peers, no REST use) this long are dropped from memory. */
export const IDLE_EVICT = 60_000; // ms
/** The update log is compacted into a snapshot after this many updates. */
export const COMPACT_EVERY = 200;
/** Frames buffered per room; a peer that falls further behind is disconnected (close 1013). */
export const BROADCAST_CAPACITY = 256;
/** `update` events go to members at most this often per room (leading edge plus one trailing). */
export const EVENT_THROTTLE = 2_000; // ms
/** Awareness client ids one connection may publish (y-websocket uses one per document). */
export const MAX_AWARENESS_CLIENTS_PER_PEER = 16;
/** Origin of server-side writes (REST ops, renames); never a peer id. */
export const SERVER_ORIGIN = 0;
/** How long a peer closed for shutdown is still read (what it sent before seeing the close is stored). */
export const SHUTDOWN_DRAIN = 2_000; // ms
/** How long an `?ack=1` peer's close at shutdown waits for what it sent to be stored (its last count ack). */
export const SHUTDOWN_ACK_WAIT = 1_000; // ms
/** Bytes of applied-but-unstored updates a room may queue; past it, writers wait (sockets stop being read). */
export const MAX_QUEUE_BYTES = 16 << 20;
/** The same bound across every room of the process (every room kind together). */
export const MAX_TOTAL_QUEUE_BYTES = 256 << 20;

let queuedBytes = 0;
const FREED = new Notify();
/** How long a server-side write or a durable read waits for the room's queue to be stored. */
export const FLUSH_WAIT = 10_000; // ms
/** Pauses between attempts to store a batch; after the last one every peer is closed (1011, they resync). */
const RETRY_BACKOFF_MS: readonly number[] = [100, 200, 400, 800, 1600, 3200];
/** Then storing is retried this often until it succeeds: nothing accepted is dropped while the process lives. */
const RETRY_EVERY = 5_000; // ms
/** y-protocol message tag of the durable acknowledgement (payload: the stored state vector, lib0 v1). */
export const DURABLE_TAG = 100;

let nextPeer = 1;

export function nextPeerId(): number {
  const id = nextPeer;
  nextPeer += 1;
  return id;
}

/** A Yjs state vector: client id to the clock after its last element (yrs `StateVector`). */
export type StateVector = Map<number, number>;
/** A Yjs client id (yrs `ClientID`). */
export type ClientID = number;

/** A server-side failure the client can only retry. */
export function internal(what: string): OmzError {
  return OmzError.domain(500, "docs_internal", `room: ${what}`, "Retry. If it keeps failing, check the server log.");
}

/** A message or update the room cannot read (a socket closes 1007). */
export function badUpdate(message: string): OmzError {
  return OmzError.badRequest("docs_bad_update", message);
}

// A server transaction (ops, rename, writers) the index refuses: too deep answers its typed 422, nothing stored;
// anything else is a server bug.
function producedRefusal(refusal: Refusal): OmzError {
  switch (refusal.kind) {
    case "TooDeep":
    case "Unsupported":
    case "TableTooLarge":
      return Refusal.error(refusal);
    case "Malformed":
    case "Missing":
      return internal("a transaction produced an unplaceable update");
  }
}

/** 423 for a room whose stored rows include one it cannot place: nothing new is accepted until an operator repairs it. */
export function roomHeld(reason: string): OmzError {
  return OmzError.domain(
    423,
    "room_held",
    `this room is read-only until it is repaired: ${reason}`,
    "Its stored rows are kept exactly as they are; edits made meanwhile stay on your device.",
  );
}

function recovering(): OmzError {
  return OmzError.domain(503, "room_recovering", "this document is reloading after a server error", "Retry in a moment.");
}

/** Who a write is attributed to in the update log (stores may keep it; canvases ignore it). */
export interface Author {
  person: string | null;
  /** The API key the write came with */
  api_key: string | null;
  /** Made through an agent (MCP) */
  via_agent: boolean;
}

export const Author = {
  /** `Author::default()`: nobody in particular. */
  default(): Author {
    return { person: null, api_key: null, via_agent: false };
  },
  /** `PartialEq`. */
  equals(a: Author, b: Author): boolean {
    return a.person === b.person && a.api_key === b.api_key && a.via_agent === b.via_agent;
  },
};

/** `Author::default()`. */
export function defaultAuthor(): Author {
  return Author.default();
}

/** Where a kind of room keeps its document and whom it tells about changes. */
export interface RoomStore {
  /** The entity in errors and logs (e.g. `canvas`). */
  readonly KIND: string;
  /** The close reason peers get when the document is deleted. */
  readonly DELETED: string;
  /** Largest compacted document an update that inserts may leave (`null`: unbounded); see `gauge.ts`. */
  readonly MAX_STATE_BYTES: number | null;
  /** Refuse new updates that set a table cell's `colspan`/`rowspan` out of range (stored rows always load). */
  readonly TABLE_SPANS: boolean;
  /**
   * `within` (ms) = what is left of the open's [`ROOM_LOAD_WAIT`]. A database store bounds its statements by it,
   * so a load the opener gave up on frees its connection too. `signal` aborts when the opener gives up.
   */
  load(id: string, within: number, signal?: AbortSignal): Promise<Stored>;
  /**
   * Stores `rows` (update, author) in one round trip; returns the highest seq written. Throws a 404
   * (`OmzError.notFound`) when the document is gone: the room then closes for good and drops what it queued.
   */
  appendBatch(id: string, rows: ReadonlyArray<readonly [Uint8Array, Author]>): Promise<number>;
  /** Replaces the log up to `upto` with `state`; returns the updates deleted. */
  compact(id: string, upto: number, state: Uint8Array): Promise<number>;
  /** Durable updates landed (at most once per [`EVENT_THROTTLE`] per room, plus one trailing call). */
  onUpdate(room: Room<this>): Promise<void>;
  /** A peer's message was refused and its socket closed (`kind`: why, `bytes`: its size); nothing when absent. */
  onRefused?(id: string, author: Author, kind: string, bytes: number): Promise<void>;
}

/**
 * One frame fanned out to every peer.
 * Awareness frames echo to their origin too.
 * So a lone client hears its own presence renewal and never trips the provider's 30 s silence timeout.
 * `Durable`: the durable acknowledgement, for sockets that asked for it (`?ack=1`).
 * `Near`: the near-full signal (message 103), for `?ack=1` sockets.
 * `Kick`: disconnect `person`'s peers (everybody when null) but peer `spare` (0 = none) with a close code.
 */
export type Frame =
  | { kind: "Data"; origin: number; bytes: Uint8Array; echo: boolean }
  | { kind: "Durable"; bytes: Uint8Array }
  | { kind: "Near"; bytes: Uint8Array }
  | { kind: "Kick"; person: string | null; spare: number; code: number; reason: string };

/** One client's entry of an awareness update (yrs `AwarenessUpdateEntry`). */
export interface AwarenessUpdateEntry {
  clock: number;
  json: string;
}

/** An awareness update (yrs `AwarenessUpdate`): client id to its entry. */
export interface AwarenessUpdate {
  clients: Map<ClientID, AwarenessUpdateEntry>;
}

/** An awareness update in lib0 v1 (yrs `AwarenessUpdate::encode_v1`). */
export function encodeAwarenessUpdate(update: AwarenessUpdate): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, update.clients.size);
  for (const [client, entry] of update.clients) {
    encoding.writeVarUint(e, client);
    encoding.writeVarUint(e, entry.clock);
    encoding.writeVarString(e, entry.json);
  }
  return encoding.toUint8Array(e);
}

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
const MSG_SYNC_STEP_1 = 0;
const MSG_SYNC_STEP_2 = 1;
const MSG_SYNC_UPDATE = 2;

// `Message::Sync(..).encode_v1()`. The payload is copied once, into a message of its exact size.
// lib0's encoder copies a large payload twice: about 15 ms of the event loop for a 4 MiB page's first write.
function syncMessage(kind: number, payload: Uint8Array): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, MSG_SYNC);
  encoding.writeVarUint(e, kind);
  encoding.writeVarUint(e, payload.length);
  const head = encoding.toUint8Array(e);
  const out = new Uint8Array(head.length + payload.length);
  out.set(head);
  out.set(payload, head.length);
  return out;
}

// `Message::Custom(tag, payload).encode_v1()`.
function customMessage(tag: number, payload: Uint8Array): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeUint8(e, tag);
  encoding.writeVarUint8Array(e, payload);
  return encoding.toUint8Array(e);
}

// `Message::Awareness(update).encode_v1()`.
function awarenessMessageOf(update: AwarenessUpdate): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, MSG_AWARENESS);
  encoding.writeVarUint8Array(e, encodeAwarenessUpdate(update));
  return encoding.toUint8Array(e);
}

/** The state vector of `doc` (yrs `ReadTxn::state_vector`). */
export function stateVectorOf(doc: Y.Doc): StateVector {
  const sv = new Map<number, number>();
  doc.store.clients.forEach((structs, client) => {
    const last = structs[structs.length - 1];
    if (last !== undefined) {
      sv.set(client, last.id.clock + last.length);
    }
  });
  return sv;
}

function svGet(sv: StateVector, client: number): number {
  return sv.get(client) ?? 0;
}

function svEquals(a: StateVector, b: StateVector): boolean {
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

function svSetMax(sv: StateVector, client: number, clock: number): void {
  sv.set(client, Math.max(sv.get(client) ?? 0, clock));
}

// Awareness (yrs `sync::Awareness` with no observers, as the room uses it: no timers, no local state)

const NULL_STR = "null";

interface ClientState {
  clock: number;
  data: string | null;
}

interface AwarenessSummary {
  added: ClientID[];
  updated: ClientID[];
  removed: ClientID[];
}

class Awareness {
  private readonly states = new Map<ClientID, ClientState>();
  /** The client id of the awareness document (`Doc::new()`: 53 bits; never set locally; a remote may not remove it) */
  private readonly clientId = randomClientId();

  /** Every present state (`Awareness::update`). */
  update(): AwarenessUpdate | null {
    const clients: ClientID[] = [];
    for (const [client, state] of this.states) {
      if (state.data !== null) {
        clients.push(client);
      }
    }
    return this.updateWithClients(clients);
  }

  /** The entries of `clients` (null when one is unknown, yrs `ClientNotFound`). */
  updateWithClients(clients: Iterable<ClientID>): AwarenessUpdate | null {
    const res = new Map<ClientID, AwarenessUpdateEntry>();
    for (const client of clients) {
      const meta = this.states.get(client);
      if (meta === undefined) {
        return null;
      }
      res.set(client, { clock: meta.clock, json: meta.data ?? NULL_STR });
    }
    return { clients: res };
  }

  removeState(client: ClientID): void {
    const state = this.states.get(client);
    if (state !== undefined) {
      state.data = null;
      state.clock += 1;
    } else {
      this.states.set(client, { clock: 1, data: null });
    }
  }

  /** Whether `client` has a state that reads as JSON (`state::<Value>(client).is_some()`). */
  hasState(client: ClientID): boolean {
    const data = this.states.get(client)?.data;
    if (data === undefined || data === null) {
      return false;
    }
    return readsAsSerdeValue(data);
  }

  /** `apply_update_summary`: what the update added, updated and removed (null when nothing). */
  applyUpdateSummary(update: AwarenessUpdate): AwarenessSummary | null {
    const added: ClientID[] = [];
    const updated: ClientID[] = [];
    const removed: ClientID[] = [];
    for (const [clientId, entry] of update.clients) {
      let clock = entry.clock;
      const next = entry.json === NULL_STR ? null : entry.json;
      const state = this.states.get(clientId);
      if (state !== undefined) {
        const isRemoved = state.clock === clock && next === null && state.data !== null;
        if (state.clock < clock || isRemoved) {
          if (next === null) {
            // never let a remote client remove this local state
            if (clientId === this.clientId && state.data !== null) {
              clock += 1;
            } else {
              state.data = null;
              removed.push(clientId);
            }
          } else {
            updated.push(clientId);
            state.data = next;
          }
          state.clock = clock;
        }
      } else {
        this.states.set(clientId, { clock, data: next });
        if (next !== null) {
          added.push(clientId);
        }
      }
    }
    if (added.length > 0 || updated.length > 0 || removed.length > 0) {
      return { added, updated, removed };
    }
    return null;
  }
}

/** serde_json's recursion limit: a container nested this deep does not parse. */
const SERDE_RECURSION_LIMIT = 128;

/**
 * Whether `text` parses as a `serde_json::Value` (`serde_json::from_str`). Besides JSON it must have no lone
 * surrogate escape (serde reads strings as UTF-8), no number past f64 (core `parseJson` refuses those) and fewer
 * than 128 nested arrays and objects.
 */
export function readsAsSerdeValue(text: string): boolean {
  let value: unknown;
  try {
    value = parseJson(text);
  } catch {
    return false;
  }
  return serdeShaped(value, 1);
}

function serdeShaped(value: unknown, depth: number): boolean {
  if (typeof value === "string") {
    return value.isWellFormed();
  }
  if (Array.isArray(value)) {
    return depth < SERDE_RECURSION_LIMIT && value.every((item: unknown) => serdeShaped(item, depth + 1));
  }
  if (value === null || typeof value !== "object" || value instanceof F64 || JSON.isRawJSON(value)) {
    return true;
  }
  if (depth >= SERDE_RECURSION_LIMIT) {
    return false;
  }
  for (const [key, item] of Object.entries(value)) {
    if (!key.isWellFormed() || !serdeShaped(item, depth + 1)) {
      return false;
    }
  }
  return true;
}

// Detached work

// `tokio::spawn`: starts on a microtask, outside any async-local context (task-locals do not follow spawned tasks).
const detached = AsyncLocalStorage.snapshot();

function spawn(what: string, f: () => Promise<void>): void {
  detached(() => {
    queueMicrotask(() => {
      f().catch((e: unknown) => {
        log.error(`${what} failed`, { error: errorText(e) });
      });
    });
  });
}

// An unref'd pause for housekeeping timers (eviction checks never keep the process alive).
function idleSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, Math.max(0, ms));
    (t as { unref?: () => unknown }).unref?.();
  });
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}


// Adds the index `w` holds to `depths`, a piece ([`WIRE_STEP`] entries) per turn of the event loop. Timers, sockets
// and other requests run between the pieces.
async function commitSteps(depths: Depths, w: DepthsWire): Promise<void> {
  const pace = new Pace();
  for (const [i, piece] of wirePieces(w, WIRE_STEP).entries()) {
    if (i > 0) {
      await pace.next();
    }
    depths.commit(new Added(depthsFromWire(piece)));
  }
}

// What `update` adds to the index `wire` holds, or why the index refuses it (`Depths.record` in two steps),
// in the blocking pool. The wire's arrays move to the worker.
async function recordInPool(wire: DepthsWire, update: Uint8Array): Promise<Indexed> {
  const out = await runBlocking<Indexed | null>(`${POOL}.record`, { depths: wire, update }, { transfer: wireTransfer(wire) });
  if (out === null) {
    throw new Error("no depth check came back");
  }
  return out;
}

/** The arrays of `w`, made for one task: they move to the worker. */
export function wireTransfer(w: DepthsWire): ArrayBuffer[] {
  const arrays = w.spans === null ? [w.heads, w.starts, w.depths] : [w.heads, w.starts, w.depths, w.spans];
  return arrays.map((a) => a.buffer as ArrayBuffer);
}

/** A peer lacks much of a document when it misses more than this share of its items. */
const LACKS_SHARE = 8;

/**
 * Whether a peer at `peer` lacks much of a document at `doc`: more than one item in [`LACKS_SHARE`] (by clock).
 * A peer with a fresh disk copy lacks little, and its reply is quick to make on the event loop.
 */
function lacksMuch(doc: StateVector, peer: StateVector): boolean {
  let total = 0;
  let missing = 0;
  for (const [client, clock] of doc) {
    total += clock;
    missing += Math.max(0, clock - (peer.get(client) ?? 0));
  }
  return missing * LACKS_SHARE > total;
}

/** Steps run back to back for at most this long before the event loop idles ([`STEP_REST`]) (ms). */
export const STEP_SLICE = 8;
/** How long the event loop idles after a [`STEP_SLICE`] of steps (ms). */
export const STEP_REST = 2;

/**
 * The turns between the steps of a large piece of work. Each step gets a turn of the event loop of its own.
 * After each STEP_SLICE of steps the loop idles for STEP_REST.
 * A large document's steps allocate faster than the collector marks alone.
 * Without the rest the collector stopped this thread for 90 to 140 ms to catch up (`BUN_JSC_logGC=1`: mu=0.01).
 * With it, 48 loads of a 4 MiB page under load stalled 26 ms at most (was 138), in 4 % more time.
 */
export class Pace {
  private slice = performance.now();

  /** Waits for the next step's turn. */
  async next(): Promise<void> {
    if (performance.now() - this.slice >= STEP_SLICE) {
      await sleepMs(STEP_REST);
      this.slice = performance.now();
    } else {
      await nextTurn();
    }
  }
}

// Applies `chunks` to `doc` in order, one per turn of the event loop ([`Pace`]).
async function applySteps(doc: Y.Doc, chunks: readonly Uint8Array[]): Promise<void> {
  const pace = new Pace();
  for (const [i, chunk] of chunks.entries()) {
    if (i > 0) {
      await pace.next();
    }
    applyUpdateLocal(doc, chunk);
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

// A signal that aborts after `ms` or with `signal`.
function within(ms: number, signal: AbortSignal | undefined): AbortSignal {
  const expires = AbortSignal.timeout(Math.max(0, Math.ceil(ms)));
  return signal === undefined ? expires : AbortSignal.any([expires, signal]);
}

// `p` unless `signal` aborts first (`{ ok: false }`); a later rejection of `p` is swallowed.
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<{ ok: true; value: T } | { ok: false }> {
  if (signal.aborted) {
    p.catch(() => undefined);
    return Promise.resolve({ ok: false });
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      p.catch(() => undefined);
      resolve({ ok: false });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve({ ok: true, value });
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

// The loaded document

/**
 * A room's log grows by what each transaction produces; past this many entries a worker folds it into one update.
 * A room compaction folds it too.
 */
export const LOG_FOLD_ENTRIES = 1024;
/** ...and once what was logged after its folded part passes this many bytes and that part's size. */
export const LOG_FOLD_BYTES = 1 << 20;

/** A replica folded into one update, and its state vector. */
interface Folded {
  state: Uint8Array;
  sv: StateVector;
}

// The update a replica folds into: in the blocking pool (`pool`), else here.
async function foldReplica(replica: Replica, pool: boolean): Promise<Folded> {
  const out = pool ? await runBlocking<FoldedReplica>(`${POOL}.fold`, { replica }) : foldHere(replica);
  return { state: out.state, sv: new Map(out.sv) };
}

/** The loaded document of a room. */
export class DocState {
  /** The Yjs document */
  private readonly ydoc: Y.Doc;
  /** Container depth of every element (checked before Yjs applies anything) */
  readonly depths: Depths;
  private produced: Uint8Array[] = [];
  /**
   * The updates that built the document ([`Replica`]): the stored rows it loaded, then every update a transaction
   * produced. A held room keeps none (its rows did not all apply): its replica is its encoded state.
   */
  private log: Uint8Array[] | null;
  /** The first `grouped` log entries were applied in one transaction */
  private grouped: number;
  /** Bumped whenever the log is replaced or folded, so a fold of an older log is dropped */
  private logGen = 0;
  private folding = false;
  private version = 0;
  private readonly memo = new Map<string, [number, unknown]>();
  /** Bytes of the log's first (folded) part, and of what was logged after it */
  private logBase = 0;
  private logGrowth = 0;
  private readonly tuning: Tuning;
  /** Every update the document takes is a change, produced and logged */
  private readonly onUpdate = (update: Uint8Array): void => {
    this.version += 1;
    this.produced.push(update);
    this.logged(update);
  };
  readonly loadedUpdates: number;
  /** Bytes loaded: (snapshot plus rows, rows after the snapshot) */
  readonly loadedBytes: [number, number];
  readonly lastSeq: number;
  /** A stored row the room cannot place (kept as stored; the room is read-only) */
  readonly held: string | null;

  private constructor(
    ydoc: Y.Doc,
    depths: Depths,
    loadedUpdates: number,
    loadedBytes: [number, number],
    lastSeq: number,
    held: string | null,
    built: Uint8Array[] | null,
    tuning: Tuning,
  ) {
    this.tuning = tuning;
    this.ydoc = ydoc;
    this.depths = depths;
    this.loadedUpdates = loadedUpdates;
    this.loadedBytes = loadedBytes;
    this.lastSeq = lastSeq;
    this.held = held;
    this.log = built;
    this.grouped = built === null ? 0 : built.length;
    this.logBase = built === null ? 0 : built.reduce((n, u) => n + u.byteLength, 0);
  }

  static async load<S extends RoomStore>(
    ctx: RoomCtx<S>,
    id: string,
    deadline: Deadline,
    signal?: AbortSignal,
  ): Promise<DocState> {
    const stored = ownedRows(await storedRows(ctx, id, deadline, signal));
    let doc = newDoc();
    const spans = ctx.store.TABLE_SPANS === true;
    const pre = await prescanned(ctx, doc, stored, spans);
    const depths = spans ? Depths.withSpans() : new Depths();
    if (pre !== null) {
      await commitSteps(depths, pre.depths);
    }
    let replayed: [number, string | null, Uint8Array[]] | null = null;
    if (pre?.chunks != null) {
      replayed = await stepped(doc, pre.chunks, stored, ctx.store.KIND, id);
      if (replayed === null) {
        const client = doc.clientID;
        doc = newDoc();
        doc.clientID = client;
      }
    }
    const [lastSeq, held, applied] = replayed ?? replay(doc, depths, ctx.store.KIND, id, stored, pre);
    const rows = stored.updates.reduce((n, u) => n + u[1].length, 0);
    const loadedBytes: [number, number] = [(stored.snapshot === null ? 0 : stored.snapshot[1].length) + rows, rows];
    const built = held === null ? applied : null;
    const st = new DocState(doc, depths, stored.updates.length, loadedBytes, lastSeq, held, built, ctx.tuning);
    doc.on("update", st.onUpdate);
    return st;
  }

  /**
   * Applies `update` as this document's own. A transaction of the blocking pool made it on a replica
   * of this document. `chunks` holds the same content in small updates, applied one per turn of the event loop
   * (null: whole). The caller holds the room's write lock throughout. The update is what the document produced,
   * as one transaction.
   */
  async applyOwn(update: Uint8Array, chunks: Uint8Array[] | null): Promise<void> {
    const doc = this.ydoc;
    doc.off("update", this.onUpdate);
    try {
      await applySteps(doc, chunks ?? [update]);
    } finally {
      doc.on("update", this.onUpdate);
    }
    this.onUpdate(update);
  }

  /** Bumped by every update the document takes (a state vector does not move on deletions). */
  changes(): number {
    return this.version;
  }

  /**
   * What `key` computed from the document at version `version` ([`DocState.changes`]). A large document's reads,
   * its derived columns and its read for a write, are not made twice while the document stays as it was.
   */
  remember(key: string, version: number, value: unknown): void {
    if (version === this.version) {
      this.memo.set(key, [version, value]);
    }
  }

  /** What [`DocState.remember`] kept for `key` at the document's current version. */
  recall<T>(key: string): T | undefined {
    const kept = this.memo.get(key);
    if (kept === undefined || kept[0] !== this.version) {
      this.memo.delete(key);
      return undefined;
    }
    return kept[1] as T;
  }

  doc(): Y.Doc {
    return this.ydoc;
  }

  private logged(update: Uint8Array): void {
    const entries = this.log;
    if (entries === null) {
      return;
    }
    entries.push(update);
    this.logGrowth += update.byteLength;
    const due = entries.length > LOG_FOLD_ENTRIES || this.logGrowth > Math.max(LOG_FOLD_BYTES, this.logBase);
    if (!due || this.folding) {
      return;
    }
    const [replica, gen] = this.replicaAt();
    if (replicaBytes(replica) < this.tuning.offloadBytes) {
      this.relog();
      return;
    }
    this.folding = true;
    spawn("room log fold", async () => {
      try {
        const folded = await foldReplica(replica, true);
        this.fold(gen, replica.updates.length, folded.state);
      } catch (e) {
        log.warn("folding a room's log failed", { error: errorText(e) });
      } finally {
        this.folding = false;
      }
    });
  }

  /** The document as the updates that built it (taken under the room guard; a worker rebuilds it from them). */
  replica(): Replica {
    return this.replicaAt()[0];
  }

  private replicaAt(): [Replica, number] {
    const client = this.ydoc.clientID;
    if (this.log === null) {
      return [{ updates: [Y.encodeStateAsUpdate(this.ydoc)], grouped: 1, client }, this.logGen];
    }
    return [{ updates: this.log.slice(), grouped: this.grouped, client }, this.logGen];
  }

  /** Replaces the first `entries` of the log (as of generation `gen`) by `state`, the update they fold into. */
  fold(gen: number, entries: number, state: Uint8Array): void {
    const current = this.log;
    if (current === null || gen !== this.logGen || entries < this.grouped || entries > current.length) {
      return;
    }
    const rest = current.slice(entries);
    this.log = [state, ...rest];
    this.grouped = 1;
    this.logGen += 1;
    this.logBase = state.byteLength;
    this.logGrowth = rest.reduce((n, u) => n + u.byteLength, 0);
  }

  /** Starts the log again from the document's encoded state (also when a replica was found out of step). */
  relog(): void {
    if (this.log === null) {
      return;
    }
    const state = Y.encodeStateAsUpdate(this.ydoc);
    this.log = [state];
    this.grouped = 1;
    this.logGen += 1;
    this.logBase = state.byteLength;
    this.logGrowth = 0;
  }

  /** The log's generation (see [`DocState.fold`]). */
  generation(): number {
    return this.logGen;
  }

  takeProduced(): Uint8Array | null {
    const produced = this.produced;
    this.produced = [];
    if (produced.length <= 1) {
      return produced.pop() ?? null;
    }
    try {
      return Y.mergeUpdates(produced);
    } catch (e) {
      log.error("merging room updates failed", { error: errorText(e) });
      return null;
    }
  }
}

// Applies the snapshot then every later update, each measured first. A row nested too deep (or holding what rooms
// refuse) keeps the room from opening; a row it cannot place is never dropped: the room is held (read-only).
// Returns the last seq, why the room is held, and the rows applied (in order).
// With `pre` (the rows' depth check made in the blocking pool, `depths` its index) only the Yjs apply runs here.
function replay(
  doc: Y.Doc,
  depths: Depths,
  kind: string,
  id: string,
  stored: Stored,
  pre: Prescanned | null = null,
): [number, string | null, Uint8Array[]] {
  let lastSeq = stored.snapshot === null ? 0 : stored.snapshot[0];
  let held: string | null = null;
  const applied: Uint8Array[] = [];
  const rows = storedList(stored);
  const outcomes: boolean[] = [];
  doc.transact(() => {
    for (const [i, [seq, blob]] of rows.entries()) {
      lastSeq = Math.max(lastSeq, seq);
      const why = pre === null ? replayRow(doc, depths, blob) : replayChecked(doc, pre.refusals[i] ?? null, blob);
      outcomes.push(why === null);
      if (why !== null) {
        const reason = storedRefusal(kind, id, seq, why);
        held ??= reason;
      } else {
        applied.push(blob);
      }
    }
    if (held === null && hasMissingUpdates(doc)) {
      log.error("stored rows wait on content the room lacks: the room is held", { kind, id });
      held = "stored rows wait on content the room lacks";
    }
  });
  if (pre !== null && !sameOutcomes(outcomes, pre.applied)) {
    log.error("the pool's depth check of the stored rows disagrees with their apply: indexing them here", { kind, id });
    rebuildDepths(depths, rows, outcomes);
  }
  return [lastSeq, held, applied];
}

// `replay` once the pool replayed every row and sent the document they build in `chunks` (see `Prescanned.chunks`):
// the chunks are applied one per turn of the event loop. Null when they leave updates waiting on missing content
// (never seen): the load replays the rows on a new document.
async function stepped(
  doc: Y.Doc,
  chunks: Uint8Array[],
  stored: Stored,
  kind: string,
  id: string,
): Promise<[number, string | null, Uint8Array[]] | null> {
  try {
    await applySteps(doc, chunks);
  } catch (e) {
    log.error("the pool's replay of the stored rows does not apply: replaying them here", { kind, id, error: errorText(e) });
    return null;
  }
  if (hasMissingUpdates(doc)) {
    log.error("the pool's replay of the stored rows waits on content: replaying them here", { kind, id });
    return null;
  }
  const rows = storedList(stored);
  const lastSeq = rows.reduce((n, [seq]) => Math.max(n, seq), stored.snapshot === null ? 0 : stored.snapshot[0]);
  return [lastSeq, null, rows.map(([, blob]) => blob)];
}

// The rows with buffers of their own. A driver's buffer may be a view of a larger one. The room's log would keep
// it alive, and a pool task would copy it whole.
function ownedRows(stored: Stored): Stored {
  return {
    snapshot: stored.snapshot === null ? null : [stored.snapshot[0], own(stored.snapshot[1])],
    updates: stored.updates.map(([seq, u]): [number, Uint8Array] => [seq, own(u)]),
  };
}

function own(b: Uint8Array): Uint8Array {
  return b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b : b.slice();
}

// The stored rows in replay order: the snapshot first.
function storedList(stored: Stored): [number, Uint8Array][] {
  return stored.snapshot === null ? stored.updates : [stored.snapshot, ...stored.updates];
}

/** Stored bytes from which a load's depth check runs in the blocking pool. */
function storedBytes(stored: Stored): number {
  let n = stored.snapshot === null ? 0 : stored.snapshot[1].byteLength;
  for (const [, u] of stored.updates) {
    n += u.byteLength;
  }
  return n;
}

// The rows' depth check in the blocking pool when they are large (null: the load checks them itself).
async function prescanned<S extends RoomStore>(
  ctx: RoomCtx<S>,
  doc: Y.Doc,
  stored: Stored,
  spans: boolean,
): Promise<Prescanned | null> {
  if (storedBytes(stored) < ctx.tuning.offloadBytes) {
    return null;
  }
  const rows = storedList(stored).map(([, blob]) => blob);
  return runBlocking<Prescanned>(`${POOL}.prescan`, { rows, client: doc.clientID, spans });
}

// `replayRow` once the pool checked the row (`refusal`): only the apply runs here.
function replayChecked(doc: Y.Doc, refusal: Refusal | null, blob: Uint8Array): RowError | null {
  if (refusal !== null) {
    return { kind: "Refused", refusal };
  }
  return applyRow(doc, blob);
}

function sameOutcomes(a: boolean[], b: boolean[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

// The index of the rows that applied, built here (the slow path; see `prescanned`).
function rebuildDepths(depths: Depths, rows: [number, Uint8Array][], outcomes: boolean[]): void {
  const fresh = depths.spans === null ? Depths.default() : Depths.withSpans();
  for (const [i, [, blob]] of rows.entries()) {
    if (outcomes[i] !== true) {
      continue;
    }
    const added = fresh.check(blob);
    if (added instanceof Added) {
      fresh.commit(added);
    }
  }
  depths.clients = fresh.clients;
  depths.spans = fresh.spans;
}

/**
 * What the room load does with these stored rows: the depth index it builds and why the room would be held.
 * Throws when the room would not open at all. The report runs exactly this.
 */
export function replayStored(kind: string, id: string, stored: Stored): [Depths, string | null] {
  const doc = newDoc();
  const depths = new Depths();
  const [, held] = replay(doc, depths, kind, id, stored);
  return [depths, held];
}

// Why one stored row was not applied.
type RowError =
  | { kind: "Refused"; refusal: Refusal }
  | { kind: "Undecodable"; why: string }
  | { kind: "Unappliable"; why: string }
  | { kind: "Panicked" };

function rowErrorText(e: RowError): string {
  switch (e.kind) {
    case "Refused":
      return "refused by the depth check";
    case "Undecodable":
      return `the update does not decode: ${e.why}`;
    case "Unappliable":
      return `the update does not apply: ${e.why}`;
    case "Panicked":
      return "the decoder panicked";
  }
}

function replayRow(doc: Y.Doc, depths: Depths, blob: Uint8Array): RowError | null {
  const added = depths.check(blob);
  if (!(added instanceof Added)) {
    return { kind: "Refused", refusal: added };
  }
  const failed = applyRow(doc, blob);
  if (failed !== null) {
    return failed;
  }
  depths.commit(added);
  return null;
}

// Applies one stored row.
function applyRow(doc: Y.Doc, blob: Uint8Array): RowError | null {
  try {
    applyUpdateLocal(doc, blob);
  } catch (e) {
    // Yjs decodes while it applies: a read error is the decode failure, an engine error the panic.
    if (e instanceof TypeError || e instanceof RangeError) {
      return { kind: "Panicked" };
    }
    return { kind: "Undecodable", why: errorText(e) };
  }
  return null;
}

// Too deep or unsupported closes the room (422); anything else holds it, with the reason readers are shown.
function storedRefusal(kind: string, id: string, seq: number, why: RowError): string {
  let reason: string;
  if (why.kind === "Refused") {
    const r = why.refusal;
    switch (r.kind) {
      case "TooDeep":
      case "Unsupported":
        log.error("stored document refused by the depth check: the room stays closed", {
          kind,
          id,
          seq,
          refusal: Refusal.debug(r),
        });
        throw Refusal.error(r);
      case "Missing":
        reason = `stored row ${seq} depends on content the room lacks`;
        break;
      case "Malformed":
        reason = `stored row ${seq} is inconsistent (${r.what})`;
        break;
      case "TableTooLarge":
        reason = `stored row ${seq} sets ${r.what} out of range`;
        break;
    }
  } else {
    reason = `stored row ${seq} cannot be read (${rowErrorText(why)})`;
  }
  log.error("a stored row the room cannot place: the room is held read-only", { kind, id, seq, reason });
  return reason;
}

/** `newSv` covers every clock of `oldSv` and is not equal to it: an acknowledgement never announces less than before. */
export function advanced(newSv: StateVector, oldSv: StateVector): boolean {
  if (svEquals(newSv, oldSv)) {
    return false;
  }
  for (const [client, clock] of oldSv) {
    if (svGet(newSv, client) < clock) {
      return false;
    }
  }
  return true;
}

// Consecutive updates of one author merged into one row (attribution stays per run).
function runs(batch: readonly Queued[]): [Uint8Array, Author][] {
  const out: [Uint8Array[], Author][] = [];
  for (const q of batch) {
    const last = out[out.length - 1];
    if (last !== undefined && Author.equals(last[1], q.author)) {
      last[0].push(q.update);
    } else {
      out.push([[q.update], q.author]);
    }
  }
  return out.flatMap(([ups, a]) => merged(ups).map((u): [Uint8Array, Author] => [u, a]));
}

function merged(ups: Uint8Array[]): Uint8Array[] {
  if (ups.length < 2) {
    return ups;
  }
  try {
    return [Y.mergeUpdates(ups)];
  } catch (e) {
    log.warn("merging queued updates failed; storing them one by one", { error: errorText(e) });
    return ups;
  }
}

/** Whether the document holds updates waiting for ones it never got (yrs `has_missing_updates`). */
function hasMissingUpdates(doc: Y.Doc): boolean {
  return doc.store.pendingStructs !== null || doc.store.pendingDs !== null;
}

// Every update in order, measured first, then `sized`.
// One that needs what the document lacks is not applied; its sender re-syncs.
// Notes whether they left or added to updates waiting on ones the document lacks.
// `admitted` is what the blocking pool found checking them against `depths` (undefined: checked here).
function applyAll(
  doc: Y.Doc,
  depths: Depths,
  updates: Uint8Array[],
  sized: () => void,
  admitted?: Refusal | null,
): Applied {
  const refusal = admitted === undefined ? depths.admit(updates) : admitted;
  if (refusal !== null) {
    if (refusal.kind === "Missing") {
      return { missing: true, added: true };
    }
    throw Refusal.error(refusal);
  }
  sized();
  const before = waiting(doc);
  for (const update of updates) {
    try {
      applyUpdateLocal(doc, update);
    } catch (e) {
      throw badUpdate(`invalid update: ${errorText(e)}`);
    }
  }
  const after = waiting(doc);
  return {
    missing: hasMissingUpdates(doc),
    added: after !== null && (before === null || !waitingEquals(after, before)),
  };
}

// What a socket sent (this batch, plus `owed` from earlier ones) that the document does not hold yet.
function lacking(doc: Y.Doc, owedBefore: StateVector, updates: Uint8Array[], applied: Applied): StateVector {
  const owed = new Map(owedBefore);
  if (applied.missing) {
    for (const u of updates) {
      reach(u, owed);
    }
  }
  const sv = stateVectorOf(doc);
  for (const [client, clock] of owed) {
    if (svGet(sv, client) < clock) {
      return owed;
    }
  }
  return new Map();
}

// Raises `into` to the end of every element `update` inserts or deletes (unreadable: to a clock never held).
function reach(update: Uint8Array, into: StateVector): void {
  let decoded: ReturnType<typeof Y.decodeUpdate>;
  try {
    decoded = Y.decodeUpdate(update);
  } catch {
    svSetMax(into, 0, 0xffff_ffff);
    return;
  }
  for (const s of decoded.structs) {
    if (!(s instanceof Y.Skip)) {
      svSetMax(into, s.id.client, s.id.clock + s.length);
    }
  }
  decoded.ds.clients.forEach((items, client) => {
    const last = items[items.length - 1];
    if (last !== undefined) {
      svSetMax(into, client, last.clock + last.len);
    }
  });
}

interface Waiting {
  missing: StateVector;
  bytes: number;
}

// The updates waiting on missing ones: what they miss and their size (lib0 v1, structs plus deletes).
function waiting(doc: Y.Doc): Waiting | null {
  const pending = doc.store.pendingStructs;
  if (pending === null) {
    return null;
  }
  const blocks = Y.convertUpdateFormatV2ToV1(pending.update).length;
  const pendingDs = doc.store.pendingDs;
  const ds = pendingDs === null ? 0 : Y.convertUpdateFormatV2ToV1(pendingDs).length;
  return { missing: new Map(pending.missing), bytes: blocks + ds };
}

function waitingEquals(a: Waiting, b: Waiting): boolean {
  return a.bytes === b.bytes && svEquals(a.missing, b.missing);
}

interface Throttle {
  last: number | null;
  trailing: boolean;
}

/** What a room needs from its hub: the store, its registry (for eviction), the room-load permits and its tuning. */
export interface RoomCtx<S extends RoomStore> {
  store: S;
  registry: WeakRef<Rooms<S>>;
  loads: Loads;
  tuning: Tuning;
}

/** Where a registry's rooms move work to the blocking pool. */
export interface Tuning {
  /** See [`OFFLOAD_BYTES`] */
  offloadBytes: number;
}

// `RoomCtx::stored`: only the database read holds a room-load permit (replay is CPU work); permit wait + read end
// by `deadline`.
async function storedRows<S extends RoomStore>(
  ctx: RoomCtx<S>,
  id: string,
  deadline: Deadline,
  signal?: AbortSignal,
): Promise<Stored> {
  const permit = await ctx.loads.permits.acquire(left(deadline), signal);
  if (permit === null) {
    if (signal?.aborted === true) {
      throw abortReason(signal);
    }
    throw openExpired(ctx.store.KIND, id, "room-load permit");
  }
  try {
    const cancel = within(left(deadline), signal);
    const read = await raceAbort(ctx.store.load(id, left(deadline), cancel), cancel);
    if (!read.ok) {
      if (signal?.aborted === true) {
        throw abortReason(signal);
      }
      throw openExpired(ctx.store.KIND, id, "stored rows");
    }
    return read.value;
  } finally {
    permit.release();
  }
}

/** When an open of a room must have answered: its start plus [`ROOM_LOAD_WAIT`], whatever other opens do (ms). */
type Deadline = number;

function left(deadline: Deadline): number {
  return Math.max(0, deadline - performance.now());
}

function openExpired(kind: string, id: string, waitingOn: string): OmzError {
  log.warn("room open passed its deadline (db_busy)", { kind, id, waiting_on: waitingOn });
  return dbBusy("opening this document");
}

/** How long a failed load answers new opens with its error before the next open loads again. */
export const LOAD_FAILURE_HOLD = 1_000; // ms

/** The room-load permits (one set per process, shared by every room kind) and how long an open may take. */
class Loads {
  /** See [`LOAD_FAILURE_HOLD`] */
  failHold = LOAD_FAILURE_HOLD;

  constructor(
    readonly permits: Permits,
    public waitMs: number,
  ) {}

  deadline(): Deadline {
    return performance.now() + this.waitMs;
  }
}

/** An applied update waiting to be stored. */
interface Queued {
  update: Uint8Array;
  author: Author;
  sv: StateVector;
  ticket: number;
}

interface Queue {
  items: Queued[];
  bytes: number;
  /** Last ticket handed out (tickets count queued updates) */
  issued: number;
  writing: boolean;
}

/** Tickets stored so far, and tickets given up because the room closed before they were stored. */
export interface Durable {
  stored: number;
  abandoned: number;
}

/** What a server write did: its update's ticket (null: it changed nothing) and whether it is stored yet. */
export interface Written {
  ticket: number | null;
  stored: boolean;
}

/** How an applied update ended: stored, or dropped because its room closed before the store. */
export type Settled = "Stored" | "Abandoned";

export const Settled = {
  Stored: "Stored",
  Abandoned: "Abandoned",
} as const;

/** What a transaction's work returned, or the error it returned (a domain error, Rust's `Err` inside `R`). */
export type Out<R> = { ok: true; value: R } | { ok: false; error: unknown };

/** A server transaction's edit made in the blocking pool (see [`Room.transactStoredBlocking`]). */
export interface Offload<R> {
  /** The bytes of the edit's input (a large input is edited in the pool even on a small document) */
  size: number;
  /** The checks the transaction makes before it edits (under the write lock); throws as the transaction would. */
  check(doc: Y.Doc): void;
  /**
   * Makes the edit in the blocking pool, on a document rebuilt from `replica` with its client id. Then checks what
   * it produced against a copy of the room's depth index (`depths`).
   */
  run(replica: Replica, depths: DepthsWire): Promise<Offloaded<R>>;
}

/** What an offloaded edit's update adds to the room's depth index, or why the index refuses it. */
export type Indexed = { added: DepthsWire; refusal: null } | { added: null; refusal: Refusal };

// Why the depth index refuses what an offloaded edit produced, if it does. `Depths.record` is made in two steps:
// the pool checked the update, and what it adds was committed in steps before the transaction ends.
function refusalOf(indexed: Indexed): Refusal | null {
  return indexed.refusal;
}

/** What an offloaded edit did. */
export interface Offloaded<R> {
  /** The replica's state vector before the edit (it must be the room document's) */
  sv: StateVector;
  /** ...and after the edit */
  after: StateVector;
  /** The update the edit produced (null: it changed nothing) */
  update: Uint8Array | null;
  /** The update as small updates the room applies one per turn of the event loop (null: whole) */
  chunks: Uint8Array[] | null;
  /** What the edit returned, or the domain error it returned (its update lands all the same) */
  out: Out<R>;
  /** The edit panicked (with this message): nothing is applied and the room reloads */
  panic: string | null;
  /** What the update adds to the depth index (null when the edit produced nothing) */
  indexed: Indexed | null;
}

/**
 * Work over a document of at least this many bytes runs in the blocking pool when it can. The size is the gauge's,
 * plus a write's input. The work is a write's edit, reads of the whole document, compaction snapshots and a peer's
 * depth checks. Below it the work takes a few milliseconds, less than a pool round trip (as `INLINE_BYTES`).
 */
export const OFFLOAD_BYTES = 64 * 1024;

function unwrap<R>(out: Out<R>): R {
  if (out.ok) {
    return out.value;
  }
  throw out.error;
}

/** What a transaction did: its result, its own ticket (it changed the document) and the latest ticket issued. */
interface Done<R> {
  out: Out<R>;
  own: number | null;
  latest: number;
}

/** Who wrote a transaction: the server (its size is checked after it ran) or a peer (checked before). */
type Source = "Server" | "Peer";

/** What applying a peer's updates did. */
export interface Applied {
  /** The document holds updates waiting for ones it never got */
  missing: boolean;
  /** ...and these updates added to that wait (their sender must re-sync) */
  added: boolean;
}

export const Applied = {
  default(): Applied {
    return { missing: false, added: false };
  },
};

/** What a room took of one socket batch (for count acknowledgements, see `acks.ts`). */
export interface Taken {
  applied: Applied;
  /** The ticket that stores it (null: nothing applied, the socket may not write) */
  ticket: number | null;
  /** What the socket sent that the document still lacks (a later batch settles it) */
  owed: StateVector;
}

export const Taken = {
  default(): Taken {
    return { applied: Applied.default(), ticket: null, owed: new Map() };
  },
};

/** A gate read when the room lock is held (Rust `&AtomicBool`). */
export interface Gate {
  value: boolean;
}

/** Peer updates whose dependencies stayed missing after a re-sync request (closed 1011). */
export const RESYNC_CLOSES = { value: 0 };

// A room-lock guard over a loaded document.
function docGuard(g: Guard<DocState | null>): Guard<DocState> {
  const value = g.value;
  if (value === null) {
    g.release();
    throw internal("not loaded");
  }
  const release = (): void => g.release();
  return { value, release, [Symbol.dispose]: release };
}

function loaded(st: DocState | null): DocState {
  if (st === null) {
    throw internal("not loaded");
  }
  return st;
}

/**
 * The one load of a room's stored rows that every open of the room waits on.
 * It runs until its own deadline: its start plus the open wait.
 * It ends early only when every open waiting on it gave up, or when the room closed.
 */
class SharedLoad {
  /** Aborted when the last waiting open gave up, or when the room closed. */
  readonly ctrl = new AbortController();
  /** Opens waiting on it now. */
  waiters = 0;
  settled = false;
  /** Settles once the loaded document is in the room (or the load failed). */
  done: Promise<void> = Promise.resolve();

  constructor(readonly deadline: Deadline) {}
}

// One open document

/** One open document. */
export class Room<S extends RoomStore = RoomStore> {
  readonly id: string;
  private readonly ctx: RoomCtx<S>;
  private readonly doc: RwLock<DocState | null>;
  private readonly awareness = new Awareness();
  private readonly tx: BroadcastSender<Frame>;
  private peers = 0;
  private lastActive = performance.now();
  private evictScheduled = false;
  private throttle: Throttle = { last: null, trailing: false };
  /** Deleted: removed from its registry for good (set by [`Rooms.close`]). */
  closed = false;
  /** Dropped from its registry by eviction (set by [`Rooms`]). */
  evicted = false;
  private readonly queue: Queue = { items: [], bytes: 0, issued: 0, writing: false };
  private readonly durable: WatchSender<Durable>;
  /** Waits on the durable counts (checked on every change) */
  private readonly durableWaiters = new Set<() => void>();
  /** The state vector of what is stored (sent as the durable acknowledgement) */
  private durableSv: StateVector = new Map();
  /** A transaction panicked: unusable until its queue is stored and the document reloads */
  private poisoned = false;
  private durableSeqValue = 0;
  private sinceSnapshot = 0;
  /** Bytes of rows stored since the last snapshot */
  private sinceBytes = 0;
  /** Why the room is read-only (set when it loads; see [`roomHeld`]) */
  private heldReason: string | null = null;
  /** The document's compacted size against the store's bound */
  private readonly gauge: Gauge;
  /** Calls in flight on this room (Rust: references held beyond the registry's; a room in use is never evicted) */
  private users = 0;
  /** The load in flight, shared by every open (null: none) */
  private loading: SharedLoad | null = null;
  /** The last load's error and when it failed: opens within [`LOAD_FAILURE_HOLD`] get it without loading again */
  private failed: { error: unknown; at: number } | null = null;

  /** Rooms are made by [`Rooms.get`]. */
  constructor(id: string, ctx: RoomCtx<S>) {
    const [tx, unused] = broadcast<Frame>(BROADCAST_CAPACITY);
    unused.close();
    this.id = id;
    this.ctx = ctx;
    this.doc = new RwLock<DocState | null>(null);
    this.tx = tx;
    this.durable = watchSender<Durable>({ stored: 0, abandoned: 0 });
    this.gauge = new Gauge(ctx.store.MAX_STATE_BYTES ?? null);
  }

  private kind(): string {
    return this.ctx.store.KIND;
  }

  // Counts a call as a user of the room for its whole run (eviction skips rooms in use).
  private async busy<T>(f: () => Promise<T>): Promise<T> {
    this.users += 1;
    try {
      return await f();
    } finally {
      this.users -= 1;
    }
  }

  // A guard handed out of the room: the room stays in use until it is released (Rust: the caller's `Arc<Room>`).
  private lent(g: Guard<DocState | null>): Guard<DocState> {
    const out = docGuard(g);
    this.users += 1;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.users -= 1;
      out.release();
    };
    return { value: out.value, release, [Symbol.dispose]: release };
  }

  /** Whether anything but the registry uses the room now (calls in flight, its writer, its peers). */
  inUse(): boolean {
    return this.users > 0 || this.queue.writing || this.peers > 0;
  }

  private send(frame: Frame): void {
    try {
      this.tx.send(frame);
    } catch {
      // no receiver: nobody to tell
    }
  }

  private checkOpen(): void {
    if (this.closed) {
      throw OmzError.notFound(this.kind());
    }
    if (this.evicted) {
      throw internal("evicted room used (one room per document)");
    }
    if (this.poisoned) {
      throw recovering();
    }
  }

  // The write lock over the loaded document (see `whenLoaded`).
  private async loadedWrite(deadline: Deadline, signal?: AbortSignal): Promise<WriteGuard<DocState | null>> {
    return this.whenLoaded({ now: () => this.doc.tryWrite(), wait: (s) => this.doc.write(s) }, deadline, signal);
  }

  // A guard of `lock` over the loaded document.
  // An open that finds the room unloaded starts the room's load, or joins the one in flight.
  // It waits for the load without holding the lock, until its own `deadline` or `signal`.
  // The load itself goes on for the opens still waiting.
  private async whenLoaded<G extends Guard<DocState | null>>(
    lock: { now(): G | null; wait(signal: AbortSignal): Promise<G> },
    deadline: Deadline,
    signal?: AbortSignal,
  ): Promise<G> {
    for (;;) {
      let g = lock.now();
      if (g === null) {
        try {
          g = await lock.wait(within(left(deadline), signal));
        } catch (e) {
          if (signal?.aborted === true) {
            throw e;
          }
          throw openExpired(this.kind(), this.id, "the room lock (deadline has elapsed)");
        }
      }
      let load: SharedLoad;
      try {
        this.checkOpen();
        if (g.value !== null) {
          return g;
        }
        load = this.startLoad();
      } catch (e) {
        g.release();
        throw e;
      }
      g.release();
      await this.awaitLoad(load, deadline, signal);
    }
  }

  // Under the room lock (no writer can load or unload meanwhile), the room unloaded: the load in flight, or a new
  // one. A load that failed within LOAD_FAILURE_HOLD answers with its error instead.
  private startLoad(): SharedLoad {
    const running = this.loading;
    if (running !== null && !running.ctrl.signal.aborted) {
      return running;
    }
    const failed = this.failed;
    if (failed !== null && performance.now() - failed.at < this.ctx.loads.failHold) {
      throw failed.error;
    }
    this.failed = null;
    const load = new SharedLoad(this.ctx.loads.deadline());
    this.loading = load;
    load.done = this.runLoad(load);
    load.done.catch(() => undefined);
    return load;
  }

  // Reads and replays the stored rows, then puts the document in the room under the write lock.
  // The load counts as a use of the room, so the room is not evicted while it loads.
  private async runLoad(load: SharedLoad): Promise<void> {
    this.users += 1;
    try {
      const st = await DocState.load(this.ctx, this.id, load.deadline, load.ctrl.signal);
      const g = await this.doc.write();
      try {
        if (this.loading === load && g.value === null && !this.closed && !this.evicted) {
          this.durableSv = stateVectorOf(st.doc());
          this.heldReason = st.held;
          this.durableSeqValue = st.lastSeq;
          this.sinceSnapshot = st.loadedUpdates;
          this.sinceBytes = st.loadedBytes[1];
          this.gauge.loaded(st.loadedBytes[0]);
          g.value = st;
        }
      } finally {
        g.release();
      }
    } catch (e) {
      if (this.loading === load && !load.ctrl.signal.aborted) {
        this.failed = { error: e, at: performance.now() };
      }
      throw e;
    } finally {
      load.settled = true;
      if (this.loading === load) {
        this.loading = null;
      }
      this.users -= 1;
    }
  }

  // Waits for `load` until this open's `deadline` or `signal`. The last waiting open to give up ends the load, so
  // an open nobody waits for frees its permit and its database statement at once.
  private async awaitLoad(load: SharedLoad, deadline: Deadline, signal?: AbortSignal): Promise<void> {
    load.waiters += 1;
    try {
      let out: { ok: boolean };
      try {
        out = await raceAbort(load.done, within(left(deadline), signal));
      } catch (e) {
        throw this.closed ? OmzError.notFound(this.kind()) : e;
      }
      if (!out.ok) {
        if (signal?.aborted === true) {
          throw abortReason(signal);
        }
        throw openExpired(this.kind(), this.id, "the room's load (deadline has elapsed)");
      }
    } finally {
      load.waiters -= 1;
      if (load.waiters === 0 && !load.settled) {
        load.ctrl.abort(new DOMException("every open of the room gave up", "AbortError"));
      }
    }
  }

  /** Marks the room deleted ([`Rooms.close`]): a load in flight stops and its waiting opens get a 404. */
  markClosed(): void {
    this.closed = true;
    this.loading?.ctrl.abort(new DOMException("the room closed", "AbortError"));
  }

  /**
   * Runs `f` under the room's write lock, ordered against every apply.
   * A permission flip lands between two applies, never during one.
   * Returns the ticket of the last update accepted before it.
   */
  async fence(f: () => void, signal?: AbortSignal): Promise<number> {
    return this.busy(async () => {
      const ordered = await this.doc.write(signal);
      try {
        f();
        return this.issued();
      } finally {
        ordered.release();
      }
    });
  }

  /** Seq of the last stored update (what derived content read at a flushed state reflects). */
  durableSeq(): number {
    return this.durableSeqValue;
  }

  /**
   * Read guard over the loaded document (loads it on first use, answering `db_busy` past [`ROOM_LOAD_WAIT`]).
   * Writers wait until `release()`. Opens that waited on a load take read guards together.
   */
  async readGuard(signal?: AbortSignal): Promise<Guard<DocState>> {
    return this.busy(async () => {
      this.touch();
      const deadline = this.ctx.loads.deadline();
      const g = await this.whenLoaded({ now: () => this.doc.tryRead(), wait: (s) => this.doc.read(s) }, deadline, signal);
      return this.lent(g);
    });
  }

  /**
   * The loaded document (loads it on first use, answering `db_busy` past [`ROOM_LOAD_WAIT`]): [`Room.readGuard`]
   * released at once, as `drop(room.read().await?)`. Read it synchronously, as Rust callers read under their guard.
   */
  async read(signal?: AbortSignal): Promise<DocState> {
    const g = await this.readGuard(signal);
    const st = g.value;
    g.release();
    return st;
  }

  /** Read guard over the document if it is loaded; never loads (safe while the caller holds a transaction). */
  async readLoadedGuard(signal?: AbortSignal): Promise<Guard<DocState> | null> {
    return this.busy(async () => {
      const g = await this.doc.read(signal);
      try {
        this.checkOpen();
      } catch (e) {
        g.release();
        throw e;
      }
      if (g.value === null) {
        g.release();
        return null;
      }
      return this.lent(g);
    });
  }

  /** The document if it is loaded ([`Room.readLoadedGuard`] released at once); never loads. */
  async readLoaded(signal?: AbortSignal): Promise<DocState | null> {
    const g = await this.readLoadedGuard(signal);
    if (g === null) {
      return null;
    }
    const st = g.value;
    g.release();
    return st;
  }

  /**
   * Runs `f` in one write transaction, then persists and broadcasts what it produced (not to `origin`); returns once
   * the update is stored. `transact(origin, author, f)` is [`Room.transactAs`].
   */
  async transact<R>(origin: number, f: (txn: Y.Transaction) => R, signal?: AbortSignal): Promise<R>;
  async transact<R>(origin: number, author: Author, f: (txn: Y.Transaction) => R, signal?: AbortSignal): Promise<R>;
  async transact<R>(
    origin: number,
    authorOrF: Author | ((txn: Y.Transaction) => R),
    fOrSignal?: ((txn: Y.Transaction) => R) | AbortSignal,
    maybeSignal?: AbortSignal,
  ): Promise<R> {
    if (typeof authorOrF === "function") {
      return this.transactAs(origin, Author.default(), authorOrF, fOrSignal as AbortSignal | undefined);
    }
    return this.transactAs(origin, authorOrF, fOrSignal as (txn: Y.Transaction) => R, maybeSignal);
  }

  /** [`Room.transact`] with the update log row attributed to `author`; returns once the update is stored. */
  async transactAs<R>(
    origin: number,
    author: Author,
    f: (txn: Y.Transaction) => R,
    signal?: AbortSignal,
  ): Promise<R> {
    return this.busy(async () => {
      const done = await this.applyLocal(origin, author, "Server", (txn) => f(txn), signal);
      if (done.own !== null) {
        await this.waitDurable(done.own, FLUSH_WAIT, signal);
      }
      return unwrap(done.out);
    });
  }

  /**
   * [`Room.transactAs`] answering `stored: false` when the update is not stored within [`FLUSH_WAIT`].
   * It never answers `room_store_slow`; it adds the ticket for [`Room.settled`].
   * A room closed before the store is a 404.
   */
  async transactStored<R>(
    origin: number,
    author: Author,
    f: (txn: Y.Transaction) => R,
    signal?: AbortSignal,
  ): Promise<[R, Written]> {
    return this.busy(async () => {
      const done = await this.applyLocal(origin, author, "Server", (txn) => f(txn), signal);
      return this.written(done, signal);
    });
  }

  /**
   * [`Room.transactStored`] that keeps the room locked until `f` ends once it started, even when the caller is gone.
   * Rust runs it on the blocking pool; `signal` ends only the waits before and after it.
   *
   * With `offload`, a document of [`Rooms.setOffloadBytes`] bytes or more (the gauge's size) is not edited
   * on the event loop. Under the write lock, `offload.check` makes `f`'s checks. Then `offload.run` makes `f`'s edit
   * on a replica of the document in the blocking pool, with the same client id. The update it produced is applied
   * here as `f`'s own: relayed, queued and stored exactly as `f`'s. The lock is held across the round trip. Once
   * the pool has the edit, the write lands even when the caller is gone.
   */
  async transactStoredBlocking<R>(
    origin: number,
    author: Author,
    f: (txn: Y.Transaction) => R,
    signal?: AbortSignal,
    offload?: Offload<R>,
  ): Promise<[R, Written]> {
    return this.busy(async () => {
      this.touch();
      await this.waitSpace(signal);
      // The guard the load handed over: a reload cannot slip in between (it would answer 500, not 503).
      const g = await this.loadedWrite(this.ctx.loads.deadline(), signal);
      const done =
        offload === undefined
          ? this.applyLocked(g, origin, author, "Server", (txn) => f(txn))
          : await this.applyOffloaded(g, origin, author, (txn) => f(txn), offload);
      return this.written(done, signal);
    });
  }

  /**
   * Runs `f` over the loaded document (loading it first, as [`Room.read`] does), under the room's read lock.
   * `f` runs on this thread (Rust: the blocking pool); `signal` ends the lock and load waits, as `f` only reads.
   */
  async readBlocking<R>(f: (room: this, st: DocState) => R, signal?: AbortSignal): Promise<R> {
    return this.busy(async () => {
      const g = await this.readGuard(signal);
      try {
        return f(this, g.value);
      } catch (e) {
        if (isDomainError(e)) {
          throw e;
        }
        throw internal(`blocking read: ${errorText(e)}`);
      } finally {
        g.release();
      }
    });
  }

  // Waits for a server transaction's update to be stored, at most FLUSH_WAIT (`stored: false` past it); `signal`
  // aborting ends the wait with its reason.
  private async written<R>(done: Done<R>, signal?: AbortSignal): Promise<[R, Written]> {
    const t = done.own;
    if (t === null) {
      return [unwrap(done.out), { ticket: null, stored: true }];
    }
    const d = await this.durableWait((v) => v.stored >= t || v.abandoned >= t, within(FLUSH_WAIT, signal));
    if (d === null && signal?.aborted === true) {
      throw abortReason(signal);
    }
    let stored: boolean;
    if (d !== null) {
      if (d.stored < t) {
        throw OmzError.notFound(this.kind());
      }
      stored = true;
    } else {
      stored = false;
    }
    return [unwrap(done.out), { ticket: t, stored }];
  }

  /**
   * Waits, with no time limit, until update `ticket` is stored, or until the writer gives it up because the room
   * closed first. A store already running when it closes still counts as stored. When the caller is gone, `signal`
   * aborts and ends the wait with its reason.
   */
  async settled(ticket: number, signal?: AbortSignal): Promise<Settled> {
    return this.busy(async () => {
      const d = await this.durableWait((v) => v.stored >= ticket || v.abandoned >= ticket, signal);
      if (d === null && signal?.aborted === true) {
        throw abortReason(signal);
      }
      return d !== null && d.stored >= ticket ? "Stored" : "Abandoned";
    });
  }

  // The first durable count (the current one included) `pred` holds for; null once `signal` aborts first.
  // A wait that gives up leaves nothing registered (as a dropped `watch::Receiver::wait_for`).
  private durableWait(pred: (d: Durable) => boolean, signal?: AbortSignal): Promise<Durable | null> {
    const now = this.durable.borrow();
    if (pred(now)) {
      return Promise.resolve(now);
    }
    if (signal?.aborted === true) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const check = (): void => {
        const d = this.durable.borrow();
        if (pred(d)) {
          done(d);
        }
      };
      const onAbort = (): void => done(null);
      const done = (d: Durable | null): void => {
        this.durableWaiters.delete(check);
        signal?.removeEventListener("abort", onAbort);
        resolve(d);
      };
      this.durableWaiters.add(check);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  // Changes the durable counts and wakes whoever waits on them.
  private durableModify(f: (d: Durable) => Durable): void {
    this.durable.sendModify(f);
    // A check that fires removes only itself, which a Set iteration allows.
    for (const check of this.durableWaiters) {
      check();
    }
  }

  // Applies, broadcasts and queues under the room lock with nothing awaited in between.
  private async applyLocal<R>(
    origin: number,
    author: Author,
    source: Source,
    f: (txn: Y.Transaction, depths: Depths) => R,
    signal?: AbortSignal,
  ): Promise<Done<R>> {
    this.touch();
    await this.waitSpace(signal);
    const g = await this.loadedWrite(this.ctx.loads.deadline(), signal);
    return this.applyLocked(g, origin, author, source, f);
  }

  // `applyLocal` once its write guard `g` is held: synchronous from here to the end; releases `g`.
  private applyLocked<R>(
    g: Guard<DocState | null>,
    origin: number,
    author: Author,
    source: Source,
    f: (txn: Y.Transaction, depths: Depths) => R,
  ): Done<R> {
    const st = this.writable(g);
    const before = source === "Server" ? this.gauge.beforeServer(st.doc()) : null;
    const out = this.attempt(g, origin, () => st.doc().transact((txn) => f(txn, st.depths)));
    return this.finish(g, st, origin, author, out, before);
  }

  // The loaded, writable document under `g` (released when it is neither).
  private writable(g: Guard<DocState | null>): DocState {
    try {
      const st = loaded(g.value);
      if (st.held !== null) {
        throw roomHeld(st.held);
      }
      return st;
    } catch (e) {
      g.release();
      throw e;
    }
  }

  // A transaction's work: what it returned or the error it returned (a domain error); anything else is a panic.
  private attempt<R>(g: Guard<DocState | null>, origin: number, work: () => R): Out<R> {
    try {
      return { ok: true, value: work() };
    } catch (e) {
      if (!isDomainError(e)) {
        this.panicked(g, origin, errorText(e));
      }
      return { ok: false, error: e };
    }
  }

  // A transaction panicked: the room reloads (`never` returns).
  private panicked(g: Guard<DocState | null>, origin: number, error: string): never {
    log.error("room transaction panicked", { kind: this.kind(), id: this.id, error });
    g.release();
    this.poison(origin);
    throw internal("transaction panicked");
  }

  // `applyLocked` for a server transaction with an offload (see [`Room.transactStoredBlocking`]); releases `g`.
  private async applyOffloaded<R>(
    g: Guard<DocState | null>,
    origin: number,
    author: Author,
    f: (txn: Y.Transaction) => R,
    offload: Offload<R>,
  ): Promise<Done<R>> {
    const st = this.writable(g);
    const before = this.gauge.beforeServer(st.doc());
    const inline = (): Done<R> => {
      const out = this.attempt(g, origin, () => st.doc().transact((txn) => f(txn)));
      return this.finish(g, st, origin, author, out, before);
    };
    if (!this.offloads(this.gauge.bytes() + offload.size)) {
      return inline();
    }
    const checked = this.attempt(g, origin, () => offload.check(st.doc()));
    if (!checked.ok) {
      return this.finish(g, st, origin, author, checked, before);
    }
    const replica = st.replica();
    let done: Offloaded<R>;
    try {
      done = await offload.run(replica, depthsWire(st.depths));
    } catch (e) {
      g.release();
      throw internal(`blocking transaction: ${errorText(e)}`);
    }
    if (done.panic !== null) {
      this.panicked(g, origin, done.panic);
    }
    const doc = st.doc();
    if (!svEquals(done.sv, stateVectorOf(doc))) {
      log.error("a room replica is out of step with its document: this write runs on the event loop", {
        kind: this.kind(),
        id: this.id,
      });
      st.relog();
      return inline();
    }
    const update = done.update;
    if (update !== null) {
      try {
        await st.applyOwn(update, done.chunks);
      } catch (e) {
        this.panicked(g, origin, `the replica's update does not apply: ${errorText(e)}`);
      }
      if (!svEquals(done.after, stateVectorOf(doc))) {
        this.panicked(g, origin, "the replica's update left the document out of step with the replica");
      }
      if (done.indexed !== null && done.indexed.refusal === null) {
        try {
          await commitSteps(st.depths, done.indexed.added);
        } catch (e) {
          this.panicked(g, origin, `the depth index cannot take the replica's update: ${errorText(e)}`);
        }
      }
    }
    return this.finish(g, st, origin, author, done.out, before, done.indexed);
  }

  // The end of a transaction under `g`: what it produced is checked, relayed and queued; releases `g`.
  private finish<R>(
    g: Guard<DocState | null>,
    st: DocState,
    origin: number,
    author: Author,
    out: Out<R>,
    before: number | null,
    indexed: Indexed | null = null,
    taken?: Uint8Array | null,
  ): Done<R> {
    const update = taken === undefined ? st.takeProduced() : taken;
    if (update === null) {
      const latest = this.issued();
      g.release();
      return { out, own: null, latest };
    }
    try {
      this.admitProduced(st, update, before, indexed);
    } catch (e) {
      g.release();
      this.poison(origin);
      throw e;
    }
    const ticket = this.publish(st, origin, author, update);
    g.release();
    return { out, own: ticket, latest: ticket };
  }

  // The depth index records what a transaction produced; a server write must not grow the page past its bound
  // (`before`: its size before the write). Refused, the room reloads: nothing was relayed or queued.
  // With `indexed`, the blocking pool already recorded the update into a copy of the index (an offloaded edit).
  private admitProduced(st: DocState, update: Uint8Array, before: number | null, indexed: Indexed | null): void {
    const refusal = indexed === null ? st.depths.record(update) : refusalOf(indexed);
    if (refusal !== null) {
      log.error("a transaction produced what the depth index refuses", {
        kind: this.kind(),
        id: this.id,
        refusal: Refusal.debug(refusal),
      });
      throw producedRefusal(refusal);
    }
    if (before === null) {
      this.gauge.grew(update.length);
      return;
    }
    this.gauge.admitProduced(st.doc(), update, before);
  }

  // Relays and queues what a transaction produced (under the room lock); returns its ticket.
  private publish(st: DocState, origin: number, author: Author, update: Uint8Array): number {
    const sv = stateVectorOf(st.doc());
    // With nobody listening, the message is never made.
    if (this.tx.receiverCount() > 0) {
      this.send({ kind: "Data", origin, bytes: syncMessage(MSG_SYNC_UPDATE, update), echo: false });
    }
    this.announceNear();
    return this.enqueue({ update, author, sv, ticket: 0 });
  }

  // Tells `?ack=1` sockets when the document just reached the near-full mark (message 103).
  private announceNear(): void {
    const signal = this.gauge.takeSignal();
    if (signal !== null) {
      this.send({ kind: "Near", bytes: nearFullMessage(signal[0], signal[1]) });
    }
  }

  private enqueue(item: Queued): number {
    const q = this.queue;
    q.issued += 1;
    item.ticket = q.issued;
    q.bytes += item.update.length;
    queuedBytes += item.update.length;
    q.items.push(item);
    const start = !q.writing;
    q.writing = true;
    if (start) {
      spawn("room writer", () => this.writeQueue());
    }
    return q.issued;
  }

  // The room's writer: rounds until the queue is empty (the next enqueue starts a new one).
  private async writeQueue(): Promise<void> {
    for (;;) {
      const q = this.queue;
      if (q.items.length === 0) {
        q.writing = false;
        return;
      }
      const batch = q.items;
      q.items = [];
      await this.storeRound(batch);
    }
  }

  // Waits while this room's or the process's queue is over its byte bound (a flooding socket is not read).
  private async waitSpace(signal?: AbortSignal): Promise<void> {
    for (;;) {
      const full = queuedBytes >= MAX_TOTAL_QUEUE_BYTES;
      if (!full && this.queue.bytes < MAX_QUEUE_BYTES) {
        return;
      }
      await FREED.notified(signal);
    }
  }

  /**
   * Waits until update `ticket` is stored (error when `wait` ms pass first; the update is still stored later).
   * `signal` aborting (the caller is gone) ends the wait with its reason.
   */
  async waitDurable(ticket: number, wait: number, signal?: AbortSignal): Promise<void> {
    return this.busy(async () => {
      const d = await this.durableWait((v) => v.stored >= ticket, within(wait, signal));
      if (d !== null) {
        return;
      }
      if (signal?.aborted === true) {
        throw abortReason(signal);
      }
      throw OmzError.domain(
        503,
        "room_store_slow",
        "the document store is slow; the change is applied but not yet stored",
        "The change is applied and live; do not send it again. Re-read the canvas in a moment.",
      );
    });
  }

  /** Waits until everything applied so far is stored. */
  async waitFlushed(wait: number, signal?: AbortSignal): Promise<void> {
    const issued = this.queue.issued;
    await this.waitDurable(issued, wait, signal);
  }

  /** The ticket of the latest applied update (read under the room guard: it matches what that guard shows). */
  issued(): number {
    return this.queue.issued;
  }

  // One round of the writer: the whole queue, stored in one round trip (retried), then acks and compaction.
  private async storeRound(batch: Queued[]): Promise<void> {
    const bytes = batch.reduce((n, q) => n + q.update.length, 0);
    const rows = runs(batch);
    const seq = await this.appendUntilStored(rows);
    if (seq !== null) {
      await this.landed(batch, seq, rows);
    } else {
      this.abandon(batch);
    }
    this.queue.bytes = Math.max(0, this.queue.bytes - bytes);
    queuedBytes = Math.max(0, queuedBytes - bytes);
    FREED.notifyWaiters();
  }

  // Retries until stored (null: the document was deleted meanwhile); a lasting failure closes every peer once.
  private async appendUntilStored(rows: [Uint8Array, Author][]): Promise<number | null> {
    for (let n = 0; ; n += 1) {
      // The first try goes at once: a timer of 0 ms still waits about 1 ms, on every stored keystroke.
      if (n > 0) {
        await sleep(RETRY_BACKOFF_MS[n - 1] ?? RETRY_EVERY);
      }
      if (this.closed) {
        return null;
      }
      try {
        return await this.ctx.store.appendBatch(this.id, rows);
      } catch (thrown) {
        const e = OmzError.from(thrown);
        if (e.kind === "not_found") {
          this.gone();
          return null;
        }
        if (n === RETRY_BACKOFF_MS.length) {
          this.storeFailing(e);
        } else {
          log.warn("storing room updates failed", { kind: this.kind(), id: this.id, error: errorText(thrown) });
        }
      }
    }
  }

  // The document was deleted under the room: the room closes for good (peers 4404) and what it queued is dropped.
  private gone(): void {
    log.info("the document is gone: its room closes and drops what it queued", { kind: this.kind(), id: this.id });
    const rooms = this.ctx.registry.deref();
    if (rooms !== undefined && rooms.peek(this.id) === this) {
      rooms.close(this.id);
      return;
    }
    this.markClosed();
    this.kick(null, close.DELETED, this.ctx.store.DELETED);
  }

  // Memory is ahead of the log for longer than the backoff: say so (peers resync and resend) and keep retrying.
  private storeFailing(e: OmzError): void {
    log.error("room updates not stored yet: closing peers", { kind: this.kind(), id: this.id, error: e.message });
    this.kick(null, close.SERVER_ERROR, "server error");
  }

  // The room closed before `batch` was stored: whoever waits on its tickets hears they never will be.
  private abandon(batch: Queued[]): void {
    const last = batch[batch.length - 1];
    if (last === undefined) {
      return;
    }
    this.durableModify((d) => ({ stored: d.stored, abandoned: Math.max(d.abandoned, last.ticket) }));
  }

  private async landed(batch: Queued[], seq: number, rows: [Uint8Array, Author][]): Promise<void> {
    this.durableSeqValue = Math.max(this.durableSeqValue, seq);
    this.sinceSnapshot += rows.length;
    this.sinceBytes += rows.reduce((n, r) => n + r[0].length, 0);
    const last = batch[batch.length - 1];
    if (last === undefined) {
      return;
    }
    this.durableModify((d) => ({ stored: Math.max(d.stored, last.ticket), abandoned: d.abandoned }));
    this.acknowledge(last.sv);
    if (this.compactionWanted()) {
      await this.maybeCompact();
    }
    this.notifyUpdate();
  }

  // Every ?ack=1 socket hears the stored vector once per flush that advanced it.
  // That includes a sender that reconnected and resent a no-op.
  private acknowledge(sv: StateVector): void {
    if (!advanced(sv, this.durableSv)) {
      return;
    }
    this.durableSv = new Map(sv);
    this.send({ kind: "Durable", bytes: this.durableMessage() });
  }

  /** The durable acknowledgement: y-protocol message [`DURABLE_TAG`] with the stored state vector. */
  durableMessage(): Uint8Array {
    return customMessage(DURABLE_TAG, Y.encodeStateVector(this.durableSv));
  }

  /** The count of stored tickets as it moves (count acknowledgements wait on it; `close()` it when done). */
  storedRx(): WatchReceiver<Durable> {
    return this.durable.subscribe();
  }

  /** The near-full signal (message 103) while the document is at or past the mark. */
  nearMessage(): Uint8Array | null {
    const near = this.gauge.nearNow();
    return near === null ? null : nearFullMessage(near[0], near[1]);
  }

  /** The document's compacted size as the room estimates it (exact after a compaction). */
  stateBytes(): number {
    return this.gauge.bytes();
  }

  // A transaction panicked or produced what the index cannot place.
  // Every peer but `spare` leaves.
  // Nobody uses the room until what was queued before is stored.
  // Then the document reloads from the store.
  private poison(spare: number): void {
    this.poisoned = true;
    log.warn("room document out of step: reloading", { kind: this.kind(), id: this.id });
    this.send({ kind: "Kick", person: null, spare, code: close.SERVER_ERROR, reason: "server error" });
    this.users += 1;
    spawn("room reload", async () => {
      try {
        for (;;) {
          try {
            await this.waitFlushed(FLUSH_WAIT);
            break;
          } catch {
            if (this.closed) {
              break;
            }
          }
        }
        const g = await this.doc.write();
        g.value = null;
        g.release();
        this.poisoned = false;
      } finally {
        this.users -= 1;
      }
    });
  }

  // Whether `maybeCompact` has anything to do (checked first so a round that does not compact never yields).
  private compactionWanted(): boolean {
    const skip = this.poisoned || this.held() !== null;
    return this.compactionDue() && !skip;
  }

  // The snapshot is taken after the rows up to `upto` were applied, so it holds them and maybe more.
  private async maybeCompact(): Promise<void> {
    if (!this.compactionWanted()) {
      return;
    }
    const upto = this.durableSeq();
    const snapshot = await this.snapshotState();
    // A transaction that panicked while the pool folded leaves the room to its reload.
    if (snapshot === null || !this.compactionWanted()) {
      return;
    }
    this.announceNear();
    try {
      const deleted = await this.ctx.store.compact(this.id, upto, snapshot);
      log.debug("room compacted", { kind: this.kind(), id: this.id, deleted });
      this.sinceSnapshot = 0;
      this.sinceBytes = 0;
    } catch (e) {
      log.warn("room compaction failed", { kind: this.kind(), id: this.id, error: errorText(e) });
    }
  }

  // The document's state for a compaction, null when not loaded. The gauge takes its size. A large document's state
  // is folded from its replica in the blocking pool, and its log is folded with it. A small one's is encoded
  // under the guard.
  // Null as well once the room is poisoned: its document may hold a half-applied transaction the reload drops.
  private async snapshotState(): Promise<Uint8Array | null> {
    let taken: { st: DocState; replica: Replica; gen: number; sv: StateVector; size: number } | null = null;
    {
      const g = await this.doc.read();
      try {
        const st = g.value;
        if (st === null || this.poisoned) {
          return null;
        }
        if (!this.offloadsDoc()) {
          const state = Y.encodeStateAsUpdate(st.doc());
          this.gauge.rebase(state.length);
          return state;
        }
        const replica = st.replica();
        const sv = stateVectorOf(st.doc());
        taken = { st, replica, gen: st.generation(), sv, size: this.gauge.bytes() };
      } finally {
        g.release();
      }
    }
    if (taken === null) {
      return null;
    }
    const folded = await foldReplica(taken.replica, true);
    if (!svEquals(folded.sv, taken.sv)) {
      log.error("a room replica is out of step with its document: compacting from the document", {
        kind: this.kind(),
        id: this.id,
      });
      const g = await this.doc.read();
      try {
        const st = g.value;
        if (st === null || this.poisoned) {
          return null;
        }
        st.relog();
        const state = Y.encodeStateAsUpdate(st.doc());
        this.gauge.rebase(state.length);
        return state;
      } finally {
        g.release();
      }
    }
    // What was applied while the pool folded stays counted.
    this.gauge.rebase(folded.state.length + Math.max(0, this.gauge.bytes() - taken.size));
    taken.st.fold(taken.gen, taken.replica.updates.length, folded.state);
    return folded.state;
  }

  /** Whether work over `bytes` of this room's document goes to the blocking pool ([`Rooms.setOffloadBytes`]). */
  offloads(bytes: number): boolean {
    return bytes >= this.ctx.tuning.offloadBytes;
  }

  /**
   * Whether a read of the whole loaded document goes to the blocking pool, on its [`DocState.replica`]. Its size
   * is the gauge's. Otherwise the read runs on the document under the guard.
   */
  offloadsDoc(): boolean {
    return this.offloads(this.gauge.bytes());
  }

  // Every COMPACT_EVERY rows, and for a bounded document every half bound of stored bytes.
  private compactionDue(): boolean {
    const at = compactBytes(this.ctx.store.MAX_STATE_BYTES ?? null);
    const byBytes = at !== null && this.sinceBytes >= at;
    return byBytes || this.sinceSnapshot >= COMPACT_EVERY;
  }

  /** Applies a client's lib0-v1 update; a malformed one is a 400 (close 1007 on a socket). */
  async applyRemote(origin: number, update: Uint8Array, signal?: AbortSignal): Promise<Applied> {
    return this.applyRemoteAs(origin, Author.default(), update, signal);
  }

  /** [`Room.applyRemote`] attributed to `author`. */
  async applyRemoteAs(origin: number, author: Author, update: Uint8Array, signal?: AbortSignal): Promise<Applied> {
    return this.applyRemoteBatch(origin, author, [update], signal);
  }

  /** [`Room.applyRemoteBatch`] that applies nothing unless `gate` is set when the room lock is held. */
  async applyRemoteGated(
    origin: number,
    author: Author,
    updates: Uint8Array[],
    gate: Gate,
    signal?: AbortSignal,
  ): Promise<Applied> {
    return this.busy(async () => {
      const done = await this.applyPeerLocal(
        origin,
        author,
        updates,
        (txn, depths, admitted) =>
          gate.value ? this.applyPeer(txn.doc, depths, updates, admitted) : Applied.default(),
        signal,
      );
      return unwrap(done.out);
    });
  }

  /**
   * [`Room.applyRemoteGated`] for a socket that counts its messages.
   * It also returns the ticket that stores the batch and what the socket sent that the document still lacks.
   * `owed` is what earlier batches still lacked.
   */
  async takeRemote(
    origin: number,
    author: Author,
    updates: Uint8Array[],
    gate: Gate,
    owed: StateVector,
    signal?: AbortSignal,
  ): Promise<Taken> {
    return this.busy(async () => {
      const done = await this.applyPeerLocal(
        origin,
        author,
        updates,
        (txn, depths, admitted): { applied: Applied; owed: StateVector } | null => {
          if (!gate.value) {
            return null;
          }
          const applied = this.applyPeer(txn.doc, depths, updates, admitted);
          return { applied, owed: lacking(txn.doc, owed, updates, applied) };
        },
        signal,
      );
      const out = unwrap(done.out);
      if (out === null) {
        return Taken.default();
      }
      return { applied: out.applied, ticket: done.latest, owed: out.owed };
    });
  }

  // A peer's updates: nesting and size admitted before anything is applied. `admitted`: see `applyAll`.
  private applyPeer(doc: Y.Doc, depths: Depths, updates: Uint8Array[], admitted?: Refusal | null): Applied {
    return applyAll(doc, depths, updates, () => this.gauge.admit(doc, updates), admitted);
  }

  /**
   * `applyLocal` for a peer's batch. The depth checks of a large batch run in the blocking pool, under the write
   * lock: the batch's before the transaction, and what the transaction produced before it ends. `f` gets the first
   * check's finding (undefined: `f` checks the batch itself). The batch is applied here, on the room's document.
   */
  private async applyPeerLocal<R>(
    origin: number,
    author: Author,
    updates: Uint8Array[],
    f: (txn: Y.Transaction, depths: Depths, admitted: Refusal | null | undefined) => R,
    signal?: AbortSignal,
  ): Promise<Done<R>> {
    this.touch();
    await this.waitSpace(signal);
    const g = await this.loadedWrite(this.ctx.loads.deadline(), signal);
    if (!this.offloads(updates.reduce((n, u) => n + u.byteLength, 0))) {
      return this.applyLocked(g, origin, author, "Peer", (txn, depths) => f(txn, depths, undefined));
    }
    const st = this.writable(g);
    // The index stays as it is until the transaction ends (the lock is held): one copy serves both checks.
    const wire = depthsWire(st.depths);
    let admitted: Refusal | null;
    try {
      admitted = await runBlocking<Refusal | null>(`${POOL}.admit`, { depths: wire, updates });
    } catch (e) {
      g.release();
      throw internal(`blocking depth check: ${errorText(e)}`);
    }
    const out = this.attempt(g, origin, () => st.doc().transact((txn) => f(txn, st.depths, admitted)));
    const update = st.takeProduced();
    if (update === null) {
      return this.finish(g, st, origin, author, out, null, null, update);
    }
    let indexed: Indexed;
    try {
      // A turn of the event loop between the apply and the second check's send.
      await nextTurn();
      indexed = await recordInPool(wire, update);
    } catch (e) {
      this.panicked(g, origin, `blocking depth check: ${errorText(e)}`);
    }
    if (indexed.refusal === null) {
      try {
        await commitSteps(st.depths, indexed.added);
      } catch (e) {
        this.panicked(g, origin, `the depth index cannot take the update: ${errorText(e)}`);
      }
    }
    return this.finish(g, st, origin, author, out, null, indexed, update);
  }

  /**
   * Applies a peer's queued updates in one transaction: one log row, one broadcast.
   * A backlog drains at the speed of the store, not one round trip per keystroke.
   */
  async applyRemoteBatch(
    origin: number,
    author: Author,
    updates: Uint8Array[],
    signal?: AbortSignal,
  ): Promise<Applied> {
    return this.busy(async () => {
      const done = await this.applyPeerLocal(
        origin,
        author,
        updates,
        (txn, depths, admitted) => this.applyPeer(txn.doc, depths, updates, admitted),
        signal,
      );
      return unwrap(done.out);
    });
  }

  /**
   * The `SyncStep2` reply to a client's `SyncStep1`.
   * A peer that lacks much of a large document gets it made in the blocking pool, from the document's replica.
   * A full encode of a 4 MiB page took 120 ms of event loop, once for every joining socket without a disk copy.
   * Updates applied meanwhile reach the peer as usual; Yjs keeps any that arrive first until the reply does.
   */
  async syncStep2(sv: StateVector, signal?: AbortSignal): Promise<Uint8Array> {
    return this.busy(async () => {
      const st = await this.read(signal);
      const doc = st.doc();
      const wanted = Y.encodeStateVector(sv);
      if (!this.offloadsDoc() || !lacksMuch(stateVectorOf(doc), sv)) {
        return syncMessage(MSG_SYNC_STEP_2, Y.encodeStateAsUpdate(doc, wanted));
      }
      const update = await runBlocking<Uint8Array>(`${POOL}.update`, { replica: st.replica(), sv: wanted }, { signal });
      return syncMessage(MSG_SYNC_STEP_2, update);
    });
  }

  /** Our `SyncStep1` (state vector): the peer answers with what we lack. */
  async syncStep1(signal?: AbortSignal): Promise<Uint8Array> {
    return this.busy(async () => {
      const sv = Y.encodeStateVector((await this.read(signal)).doc());
      return syncMessage(MSG_SYNC_STEP_1, sv);
    });
  }

  /**
   * What a new peer is sent before anything it says is read.
   * First our `SyncStep1`, then the durable acknowledgement when it asked (`ack`), then the awareness states.
   * The acknowledgement always precedes our `SyncStep2`; the awareness states go only if anyone is present.
   */
  async greeting(ack: boolean, signal?: AbortSignal): Promise<Uint8Array[]> {
    return this.busy(async () => {
      const sv = Y.encodeStateVector((await this.read(signal)).doc());
      const out = [syncMessage(MSG_SYNC_STEP_1, sv)];
      if (ack) {
        out.push(this.durableMessage());
      }
      const near = this.nearMessage();
      if (near !== null && ack) {
        out.push(near);
      }
      const awareness = this.awarenessMessage();
      if (awareness !== null) {
        out.push(awareness);
      }
      return out;
    });
  }

  /** The current awareness states as one message (null when empty). */
  awarenessMessage(): Uint8Array | null {
    const update = this.awareness.update();
    if (update === null || update.clients.size === 0) {
      return null;
    }
    return awarenessMessageOf(update);
  }

  /** Applies peer `origin`'s awareness update and relays the changed states to everyone. */
  applyAwareness(origin: number, update: AwarenessUpdate, controlled: Set<ClientID>): void {
    let newIds = 0;
    for (const id of update.clients.keys()) {
      if (!controlled.has(id)) {
        newIds += 1;
      }
    }
    if (controlled.size + newIds > MAX_AWARENESS_CLIENTS_PER_PEER) {
      throw badUpdate("too many awareness clients on one connection");
    }
    const msg = this.mergeAwareness(update, controlled);
    if (msg !== null) {
      this.send({ kind: "Data", origin, bytes: msg, echo: true });
    }
  }

  private mergeAwareness(update: AwarenessUpdate, controlled: Set<ClientID>): Uint8Array | null {
    const summary = this.awareness.applyUpdateSummary(update);
    if (summary === null) {
      return null;
    }
    for (const id of [...summary.added, ...summary.updated]) {
      controlled.add(id);
    }
    for (const id of summary.removed) {
      controlled.delete(id);
    }
    const changed = this.awareness.updateWithClients([...summary.added, ...summary.updated, ...summary.removed]);
    return changed === null ? null : awarenessMessageOf(changed);
  }

  /** Whether a client's awareness state is present (it belongs to the peer that set it). */
  hasPresence(client: ClientID): boolean {
    return this.awareness.hasState(client);
  }

  /**
   * Registers a peer and returns its broadcast receiver (`close()` it when the peer is gone). A deleted room answers
   * 404 and an evicted one 500: the peer must not stay in a room nobody else reaches.
   */
  join(): BroadcastReceiver<Frame> {
    if (this.closed) {
      throw OmzError.notFound(this.kind());
    }
    if (this.evicted) {
      throw internal("evicted room joined (one room per document)");
    }
    this.peers += 1;
    this.touch();
    return this.tx.subscribe();
  }

  /** Unregisters a peer: clears the awareness states it controlled (telling the others). */
  leave(origin: number, controlled: Set<ClientID>): void {
    const msg = this.forgetAwareness(controlled);
    if (msg !== null) {
      this.send({ kind: "Data", origin, bytes: msg, echo: false });
    }
    this.peers = Math.max(0, this.peers - 1);
    this.touch();
  }

  private forgetAwareness(controlled: Set<ClientID>): Uint8Array | null {
    if (controlled.size === 0) {
      return null;
    }
    for (const id of controlled) {
      this.awareness.removeState(id);
    }
    const update = this.awareness.updateWithClients(controlled);
    return update === null ? null : awarenessMessageOf(update);
  }

  /** Asks every peer of `person` (or every peer) to disconnect. */
  kick(person: string | null, code: number, reason: string): void {
    this.send({ kind: "Kick", person, spare: 0, code, reason });
  }

  /** Why the room is read-only, once loaded (held rooms stay loaded, so this is a cheap check). */
  held(): string | null {
    return this.heldReason;
  }

  peerCount(): number {
    return this.peers;
  }

  // Records activity and makes sure an eviction check is pending.
  private touch(): void {
    this.lastActive = performance.now();
    if (this.evictScheduled) {
      return;
    }
    this.evictScheduled = true;
    const registry = this.ctx.registry;
    const id = this.id;
    spawn("room eviction", () => evictLoop(registry, id));
  }

  /**
   * Marks the room used now: a caller just took it from the registry.
   * It also makes sure an eviction check is pending, so a room nobody reads or joins leaves the registry once idle.
   */
  markUsed(): void {
    this.touch();
  }

  idleFor(): number {
    return performance.now() - this.lastActive;
  }

  // `undefined` = skip (a trailing publish is pending); null = publish now; a number = the trailing publish's delay.
  private throttleDelay(): number | null | undefined {
    const now = performance.now();
    const t = this.throttle;
    const last = t.last;
    if (last === null || now - last >= EVENT_THROTTLE) {
      t.last = now;
      return null;
    }
    if (t.trailing) {
      return undefined;
    }
    t.trailing = true;
    return Math.max(0, EVENT_THROTTLE - (now - last));
  }

  private notifyUpdate(): void {
    const delay = this.throttleDelay();
    if (delay === undefined) {
      return;
    }
    const store = this.ctx.store;
    const id = this.id;
    spawn("room update event", async () => {
      if (delay !== null) {
        await sleep(delay);
        if (!this.evicted) {
          this.throttle = { last: performance.now(), trailing: false };
        }
      }
      if (this.evicted) {
        return;
      }
      try {
        // Rust's upgraded `Arc` keeps the room in memory while `on_update` runs.
        await this.busy(() => store.onUpdate(this));
      } catch (e) {
        log.warn("publishing a room update failed", { kind: store.KIND, id, error: errorText(e) });
      }
    });
  }

  /** The store behind this room. */
  store(): S {
    return this.ctx.store;
  }
}

async function evictLoop<S extends RoomStore>(registry: WeakRef<Rooms<S>>, id: string): Promise<void> {
  let wait = IDLE_EVICT;
  for (;;) {
    await idleSleep(wait);
    const rooms = registry.deref();
    if (rooms === undefined) {
      return;
    }
    const r = rooms.tryEvict(id, false);
    if (r.kind === "Done") {
      return;
    }
    wait = Math.max(r.remaining, 1_000);
  }
}

type Evict = { kind: "Done" } | { kind: "Busy"; remaining: number };

/** Live room counters. */
export interface RoomsMetrics {
  rooms: number;
  peers: number;
}

/** One hub's room registry. */
export class Rooms<S extends RoomStore = RoomStore> {
  private readonly map = new Map<string, Room<S>>();
  private readonly roomStore: S;
  private readonly loads: Loads;
  private readonly tuning: Tuning = { offloadBytes: OFFLOAD_BYTES };

  /** A registry whose rooms read their stored rows under `permits` (default: room-load permits of its own). */
  constructor(store: S, permits?: Permits) {
    this.roomStore = store;
    this.loads = new Loads(permits ?? new Permits("room_load", ROOM_LOAD_PERMITS), ROOM_LOAD_WAIT);
  }

  /** A registry with room-load permits of its own (tests; the server shares one set, see [`Rooms.withLoads`]). */
  static new<S extends RoomStore>(store: S): Rooms<S> {
    return new Rooms(store);
  }

  /** A registry whose rooms read their stored rows under `permits` (the process's `budget.room_load`). */
  static withLoads<S extends RoomStore>(store: S, permits: Permits): Rooms<S> {
    return new Rooms(store, permits);
  }

  /** The permits room loads take (shared with the other room kinds of the process). */
  loadPermits(): Permits {
    return this.loads.permits;
  }

  /** How long (ms) one open may take before it answers `db_busy` (default [`ROOM_LOAD_WAIT`]; tests shorten it). */
  setLoadWait(wait: number): void {
    this.loads.waitMs = wait;
  }

  /** How long (ms) a failed load answers new opens with its error (default [`LOAD_FAILURE_HOLD`]; tests set 0). */
  setLoadFailureHold(hold: number): void {
    this.loads.failHold = hold;
  }

  /**
   * From how many bytes (the gauge's size of a document) its offloadable writes and reads go to the blocking pool
   * (default [`OFFLOAD_BYTES`]; tests force either path with 0 or `Infinity`).
   */
  setOffloadBytes(bytes: number): void {
    this.tuning.offloadBytes = bytes;
  }

  /** See [`Rooms.setOffloadBytes`]. */
  offloadBytes(): number {
    return this.tuning.offloadBytes;
  }

  /** The room for `id`, created (unloaded) when needed. */
  get(id: string): Room<S> {
    let room = this.map.get(id);
    if (room === undefined) {
      room = new Room(id, { store: this.roomStore, registry: new WeakRef(this), loads: this.loads, tuning: this.tuning });
      this.map.set(id, room);
    }
    room.markUsed();
    return room;
  }

  /** The store behind every room of this registry. */
  store(): S {
    return this.roomStore;
  }

  /** The room for `id` if it is in memory. */
  peek(id: string): Room<S> | null {
    return this.map.get(id) ?? null;
  }

  // Only a room nobody uses (no call in flight, no writer, no peer) is evicted.
  tryEvict(id: string, force: boolean): Evict {
    const room = this.map.get(id);
    if (room === undefined) {
      return { kind: "Done" };
    }
    const idle = room.idleFor();
    const unused = !room.inUse() && room.peerCount() === 0;
    if (!unused || (!force && room.held() !== null)) {
      return { kind: "Busy", remaining: IDLE_EVICT };
    }
    if (force || idle >= IDLE_EVICT) {
      room.evicted = true;
      this.map.delete(id);
      return { kind: "Done" };
    }
    return { kind: "Busy", remaining: Math.max(0, IDLE_EVICT - idle) };
  }

  /** Removes a room for good (document deleted) and disconnects its peers (close 4404). */
  close(id: string): void {
    const room = this.map.get(id);
    if (room !== undefined) {
      this.map.delete(id);
      room.markClosed();
      room.kick(null, close.DELETED, this.roomStore.DELETED);
    }
  }

  /** Every room in memory (for access re-checks). */
  all(): Room<S>[] {
    return [...this.map.values()];
  }

  /** Disconnects `person`'s peers from room `id` (membership revoked, close 4403). */
  kickPerson(id: string, person: string): void {
    const room = this.peek(id);
    if (room !== null) {
      room.kick(person, close.REVOKED, "access revoked");
    }
  }

  /**
   * Waits (at most `wait` ms in all) until every room's queue is stored: shutdown must not lose typing. Peers
   * still reading what was sent before the shutdown close ([`SHUTDOWN_DRAIN`]) are waited for first.
   */
  async flushAll(wait: number): Promise<void> {
    const all = [...this.map.values()];
    const leaveBy = performance.now() + SHUTDOWN_ACK_WAIT + SHUTDOWN_DRAIN + 1_000;
    while (all.some((r) => r.peerCount() > 0) && performance.now() < leaveBy) {
      await sleep(20);
    }
    await Promise.all(
      all.map(async (room) => {
        try {
          await room.waitFlushed(wait);
        } catch (e) {
          log.error("room not flushed at shutdown", {
            kind: this.roomStore.KIND,
            id: room.id,
            error: errorText(e),
          });
        }
      }),
    );
  }

  /** Graceful shutdown: every peer is told the server is going away (1001); then [`Rooms.flushAll`]. */
  closeAll(): void {
    for (const room of this.map.values()) {
      room.kick(null, close.GOING_AWAY, "server shutting down");
    }
  }

  metrics(): RoomsMetrics {
    let peers = 0;
    for (const r of this.map.values()) {
      peers += r.peerCount();
    }
    return { rooms: this.map.size, peers };
  }

  /** Evicts `id` now if no peer or request uses it; true when it is out of memory afterwards. */
  evictNow(id: string): boolean {
    return this.tryEvict(id, true).kind === "Done";
  }
}
