/**
 * Live editing of Drive files on the room engine Docs pages use (server/src/lib/live). Each file has one
 * y-websocket room, its document stored in PostgreSQL and written back into the file as new versions.
 *
 * - `GET /api/v1/drive/items/{id}/live` upgrades to the file's room. Access is the person's Drive permission
 *   on the file, read through the engine as them. View joins read-only (their document updates are dropped,
 *   their presence goes through), edit may write, and none is refused before the WebSocket upgrade (404, as Docs).
 *   Every socket is re-checked on a sweep: credential gone 4401, access gone 4403, another level 4409.
 *   `?ack=1` sockets get the room's epoch first (message 101, the 16 bytes of a uuid), then Docs' acknowledgements.
 * - `GET /api/v1/drive/items/{id}/live/base` answers the file content the room is built on (its seed),
 *   which every editor opens, with the room's epoch in `X-Live-Epoch`. The epoch is also its `ETag`:
 *   `If-None-Match` with it answers 304. It reads what is committed.
 *   It waits in the file's queue only while the file is seeded there.
 * - `POST /api/v1/drive/items/{id}/live/save` writes the room into the file as a new version now (no body).
 *   Answers `{ saved, item, copy }`.
 *
 * Sockets, caps and the sweep are the shared live layer's. The file side (seeding, snapshots, the `omz` map,
 * the editor elected to fill a slide or PDF room, keeping both versions) is `file.ts`. What each kind's library
 * does on the server is `export.ts`.
 */

import { Semaphore } from "async-mutex";
import { fresh as unchanged } from "fresh";
import { type Context, Hono } from "hono";
import { LRUCache } from "lru-cache";
import * as Y from "yjs";

import { type Actor, type AppState, OmzError, type OmzEnv, logger, pathParam, queryParams } from "../../../core/index.ts";
import { Rooms, SHUTDOWN_ACK_WAIT, SHUTDOWN_DRAIN, roomLoads } from "../../../lib/live/room.ts";
import * as shared from "../../../lib/live/server.ts";
import type { LivePeer, Verdict } from "../../../lib/live/server.ts";
import { sleep, timeout } from "../../../lib/live/sync.ts";
import { SocketQuery, close, heldOff } from "../../../lib/live/ws.ts";
import { PUBLIC_URL_SETTING } from "../../identity/index.ts";
import { asPerson, type Backend } from "../backend.ts";
import { backendOf, callerOf } from "../context.ts";
import { type DriveItem, READ, WRITE, errors } from "../model.ts";
import { itemUrl, tell } from "../notices.ts";
import { type Base, type LiveKind, baseOf, exportFile, kindOf } from "./export.ts";
import { type FileHost, FileRoom, type Kept, keepCopy, refusal } from "./file.ts";
import { DriveStore, type FileMeta, type LiveFile, MAX_SEED_BYTES } from "./store.ts";

const log = logger("omz_drive::live");

/** Sockets one person may hold on one file, and sockets on one file. */
export const MAX_SOCKETS_PER_PERSON_FILE = 16;
export const MAX_SOCKETS_PER_FILE = 100;
/** An access change waits this long at most for what the old right accepted to be stored. */
export const ACCESS_FLUSH_WAIT = 5_000; // ms
/** How long a re-seed waits for the room's sockets to go and its queue to be stored. */
const RESEED_WAIT = 10_000; // ms
/** The close code peers get when the room re-seeds (they reconnect and find the new epoch). */
export const RESEEDED = 1012;
/** Rooms that hold nothing unsaved are forgotten after this many days without use (their files have it all). */
export const FORGET_IDLE_DAYS = 30;
/**
 * How long a file's room stays open once its last socket went (the room engine keeps an unused room as long).
 * A reopen within it finds the room as it was: no seed read, no parse.
 */
export const ROOM_GRACE = 60_000; // ms
/** The seeds kept in memory, in bytes: `live/base` and room openings take them from here (least recently used go). */
export const SEED_CACHE_BYTES = 64 << 20;
/** The Word room bases kept in memory, in bytes as estimated (`BASE_PER_SEED_BYTE` per byte of seed). */
export const BASE_CACHE_BYTES = 64 << 20;
/** A parsed Word document takes about this many bytes in memory per byte of its file (an estimate, on the high side). */
export const BASE_PER_SEED_BYTE = 8;
/** How many rooms save at once as the server stops. */
export const STOP_SAVES = 3;
/** How long, in all, the saves as the server stops may take. */
export const STOP_SAVE_WAIT = 5_000; // ms
/** How long the server waits at most for each room's queue to be stored as it stops. */
export const STOP_FLUSH_WAIT = 5_000; // ms

/** A socket's access: view only, or edit. */
export type Level = "view" | "edit";

type FilePeer = LivePeer<Level, null>;

const KIND: shared.LiveKind<Level, null, DriveStore> = {
  log,
  maxPerPerson: MAX_SOCKETS_PER_PERSON_FILE,
  maxPerDocument: MAX_SOCKETS_PER_FILE,
  rooms: (st) => rooms(st),
  writes: (level) => level === "edit",
  recheck: (st, now, p, id) => levelNow(st, now, p, id),
  tooMany: () =>
    OmzError.domain(429, "drive_too_many_sockets", "too many live connections to this file", "Close other tabs on this file, then retry."),
};

/** The live files of one server: sockets, the open file rooms, and the order of work on each file. */
export class DriveLive extends shared.LiveSockets<Level, null, DriveStore> {
  readonly files = new Map<string, FileRoom>();
  /** Opening, re-seeding and closing a file's room, one at a time. */
  readonly chains = new Map<string, Promise<void>>();
  /** Snapshots of a file, the export of a room's stored changes into a copy among them, one at a time. */
  readonly snapshots = new Map<string, Promise<void>>();
  /** The copy a re-seeded room's unsaved content went to, for the room's openings until the next save (its `kept`). */
  readonly kept = new Map<string, Kept>();
  /** How long a room nobody is in stays open, in ms (tests change it). */
  grace = ROOM_GRACE;
  /** The grace under way of each open room nobody is in, as the call that cancels it. */
  readonly graces = new Map<string, () => void>();
  /** Runs `f` once `ms` passed, unless the call it answers cancels it first (tests run `f` themselves). */
  later: (ms: number, f: () => Promise<void>) => () => void = timer;
  /** How long the saves as the server stops may take, in ms (tests shorten it). */
  stopSaveWait = STOP_SAVE_WAIT;
  /** What a room's seed parses into (tests count it, or hold it). */
  parse: typeof baseOf = baseOf;
  /** Recent seeds by file, each with its epoch (a seed never changes within its epoch). */
  readonly seeds = new LRUCache<string, Seed>({ maxSize: SEED_CACHE_BYTES, sizeCalculation: (s) => Math.max(1, s.seed.byteLength) });
  /** Recent Word room bases by file, each with its epoch: a Word room's authority needs one at every opening. */
  readonly bases = new LRUCache<string, ParsedBase>({ maxSize: BASE_CACHE_BYTES, sizeCalculation: (b) => Math.max(1, b.size) });

  constructor() {
    super(KIND);
  }
}

/** A Word room's parsed base kept in memory, the epoch it belongs to, and its estimated size. */
interface ParsedBase {
  epoch: string;
  base: Base;
  size: number;
}

/** A seed kept in memory, and the epoch it belongs to. */
interface Seed {
  epoch: string;
  seed: Uint8Array;
}

const LIVE_KEY = Symbol("drive.live");

/** The live state of `state`, made on first use. */
export function live(state: AppState): DriveLive {
  return state.extension(LIVE_KEY, () => new DriveLive());
}

/** The file rooms of `state` (they need the database). */
export function rooms(state: AppState): Rooms<DriveStore> {
  const l = live(state);
  const made = l.roomsIfMade();
  if (made !== null) {
    return made;
  }
  const db = state.db();
  return l.roomsOr(() => Rooms.withLoads(new DriveStore(db), roomLoads(state)));
}

/** The open room of a file, if any. */
export function fileRoom(state: AppState, id: string): FileRoom | null {
  return live(state).files.get(id) ?? null;
}

// Runs `f` after the work queued on `id` in `chains`, and before the work queued after it.
function queued<T>(chains: Map<string, Promise<void>>, id: string, f: () => Promise<T>): Promise<T> {
  const prev = chains.get(id) ?? Promise.resolve();
  const next = prev.then(f, f);
  const tail = next.then(
    () => {},
    () => {},
  );
  chains.set(id, tail);
  void tail.then(() => {
    if (chains.get(id) === tail) {
      chains.delete(id);
    }
  });
  return next;
}

// Work on one file runs one at a time: opening, re-seeding and closing its room.
function serial<T>(l: DriveLive, id: string, f: () => Promise<T>): Promise<T> {
  return queued(l.chains, id, f);
}

// A file's snapshots run one at a time, whichever room instance (or re-seed) runs them.
function exclusive<T>(l: DriveLive, id: string, f: () => Promise<T>): Promise<T> {
  return queued(l.snapshots, id, f);
}

/** Runs `f` under the snapshot lock of file `id`: no snapshot of the file runs meanwhile. */
export function snapshotLock<T>(st: AppState, id: string, f: () => Promise<T>): Promise<T> {
  return exclusive(live(st), id, f);
}

/** What a person may do with a file, read through the engine as them. */
interface Access {
  level: Level;
  item: DriveItem;
  person: string;
  backend: Backend;
}

async function access(st: AppState, actor: Actor, id: string, signal?: AbortSignal): Promise<Access> {
  actor.require(READ);
  const { person, who } = callerOf(actor);
  const backend = await backendOf(st, signal);
  const item = await backend.item(who, id, signal);
  if (item.kind !== "file") {
    throw errors.notFound("file");
  }
  return { level: item.can_edit && actor.can(WRITE) ? "edit" : "view", item, person, backend };
}

function notWebSocket(): OmzError {
  return OmzError.badRequest("drive_not_websocket", "expected a WebSocket upgrade");
}

function badOrigin(): OmzError {
  return OmzError.domain(
    403,
    "drive_bad_origin",
    "a session WebSocket must come from this server's own pages",
    "Send Authorization: Bearer <session or key> from apps; cookies only work same-origin.",
  );
}

function notLive(): OmzError {
  return OmzError.domain(415, "drive_not_live", "this kind of file has no editor", "Download it, or open a .docx, .xlsx, .csv, .pptx or .pdf file.");
}

function tooLargeToEdit(): OmzError {
  return OmzError.domain(
    413,
    "drive_too_large_to_edit",
    `files over ${MAX_SEED_BYTES} bytes open read-only`,
    "Download it, or split it into smaller files.",
  );
}

function itemId(c: Context<OmzEnv>): string {
  const value = pathParam(c, "id");
  if (value === "" || value.length > 512) {
    throw errors.notFound("item");
  }
  return value;
}

/**
 * The routes of live Drive files. Mounted by the Drive module
 * with `app.route("/", liveRoutes(state))`.
 */
export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/drive/items/:id/live", (c) => upgrade(c, state));
  app.get("/api/v1/drive/items/:id/live/base", (c) => baseContent(c, state));
  app.post("/api/v1/drive/items/:id/live/save", (c) => save(c, state));
  return app;
}

/** `GET /api/v1/drive/items/{id}/live`. */
export async function upgrade(c: Context<OmzEnv>, st: AppState): Promise<Response> {
  const actor = shared.actorOrAnonymous(c);
  const id = itemId(c);
  const headers = c.req.raw.headers;
  const q = queryParams(c, SocketQuery.schema);
  const handshake = shared.isHandshake(c);
  const gone = c.req.raw.signal;
  await shared.checkOrigin(headers, () => shared.ownOrigins(st, PUBLIC_URL_SETTING, log), badOrigin);
  gone.throwIfAborted();
  const acc = await access(st, actor, id, gone);
  gone.throwIfAborted();
  if (!handshake) {
    throw notWebSocket();
  }
  const l = live(st);
  const take = (): Promise<FileRoom> =>
    serial(l, id, async () => {
      const opened = await open(st, id, acc);
      opened.claims += 1;
      endGrace(l, id);
      return opened;
    });
  let fr = await take();
  let claimed = true;
  const unclaim = (): void => {
    if (claimed) {
      claimed = false;
      fr.claims -= 1;
      if (acc.level === "edit") {
        fr.lastEditor = acc.person;
      }
      fr.electLeader();
      afterLeave(st, id, fr);
    }
  };
  try {
    let r = rooms(st).get(id);
    await r.read(gone);
    // A re-seed that ran since the room was opened (it waits for the room's sockets, and this one is not in it yet)
    // ended that room. The socket joins the room built after it, never the old one (one room per file).
    for (let tries = 1; fr.closed || r.evicted || rooms(st).peek(id) !== r; tries += 1) {
      unclaim();
      if (tries > 3) {
        throw OmzError.domain(503, "drive_live_busy", "this file's room is still closing", "Try again in a few seconds.");
      }
      gone.throwIfAborted();
      fr = await take();
      claimed = true;
      r = rooms(st).get(id);
      await r.read(gone);
    }
    gone.throwIfAborted();
    const held = r.held();
    if (held !== null) {
      unclaim();
      return heldOff(held);
    }
    const peer: FilePeer = {
      conn: shared.connId(),
      who: acc.person,
      actor,
      cred: shared.credential(headers),
      level: acc.level,
      writable: { value: acc.level === "edit" },
      extra: null,
    };
    const res = await shared.accept(c, st, l, {
      id,
      room: r,
      peer,
      author: { person: acc.person, api_key: actor.data.kind === "api_key" ? actor.data.key_id : null, via_agent: false },
      identity: { id: acc.person, agent: null },
      ack: SocketQuery.wantsAck(q),
      epoch: uuidBytes(fr.file.epoch),
      notWebSocket,
      ended: unclaim,
    });
    fr.electLeader();
    return res;
  } catch (e) {
    unclaim();
    throw e;
  }
}

/** `GET /api/v1/drive/items/{id}/live/base`: the content the room is built on. */
async function baseContent(c: Context<OmzEnv>, st: AppState): Promise<Response> {
  const actor = shared.actorOrAnonymous(c);
  const id = itemId(c);
  const acc = await access(st, actor, id, c.req.raw.signal);
  const l = live(st);
  // What is committed answers at once, never queued behind a room's opening. A file whose row is missing, or not
  // built on the file as it is now, is seeded in the file's queue first.
  const file =
    (await committed(st, id, acc)) ??
    (await serial(l, id, async () => {
      const opened = l.files.get(id);
      if (opened !== undefined && !opened.closed) {
        return opened.file;
      }
      return await prepare(st, id, acc);
    }));
  const tag = `"${file.epoch}"`;
  const headers: Record<string, string> = {
    "cache-control": "no-store",
    etag: tag,
    "x-live-epoch": file.epoch,
    "x-live-etag": file.seed_etag,
    "x-live-kind": file.kind,
  };
  // The seed of an epoch never changes: a client that holds it is told so.
  if (unchanged({ "if-none-match": c.req.header("if-none-match") }, { getHeader: (name) => (name === "etag" ? tag : undefined) })) {
    return new Response(null, { status: 304, headers });
  }
  const body = file.seed;
  return new Response(body, {
    headers: { "content-type": acc.item.mime_type ?? "application/octet-stream", "content-length": String(body.byteLength), ...headers },
  });
}

/**
 * The row a file's room is built on, from what is committed: the open room's, or the stored one.
 * The stored one counts only when it is built on the file as it is now. Null when the file's queue has to make it.
 */
async function committed(st: AppState, id: string, acc: Access): Promise<LiveFile | null> {
  const opened = live(st).files.get(id);
  if (opened !== undefined && !opened.closed) {
    return opened.file;
  }
  if (kindOf(acc.item.name, acc.item.mime_type) === null) {
    throw notLive();
  }
  const meta = await rooms(st).store().fileMeta(id);
  return meta !== null && builtOn(meta, acc.item) ? await withSeed(st, meta) : null;
}

// Whether a room's row is built on `item` as it is now (an engine that gives no etag cannot tell otherwise).
function builtOn(file: FileMeta, item: DriveItem): boolean {
  return item.etag === null || sameTag(file.base_etag, item.etag);
}

// The row `meta` with its seed, from memory when its epoch's is there, else read and kept in memory.
// Null when the row changed meanwhile.
async function withSeed(st: AppState, meta: FileMeta): Promise<LiveFile | null> {
  const l = live(st);
  const known = l.seeds.get(meta.item_id);
  if (known?.epoch === meta.epoch) {
    return { ...meta, seed: known.seed };
  }
  const file = await rooms(st).store().file(meta.item_id);
  if (file === null || file.epoch !== meta.epoch) {
    return null;
  }
  return cacheSeed(l, file);
}

// Keeps the seed of `file` in memory (it replaces an older epoch's), and answers `file`.
function cacheSeed(l: DriveLive, file: LiveFile): LiveFile {
  l.seeds.set(file.item_id, { epoch: file.epoch, seed: file.seed });
  return file;
}

/** `POST /api/v1/drive/items/{id}/live/save`: a snapshot now. */
async function save(c: Context<OmzEnv>, st: AppState): Promise<Response> {
  const actor = shared.actorOrAnonymous(c);
  const id = itemId(c);
  actor.require(WRITE);
  const acc = await access(st, actor, id, c.req.raw.signal);
  if (acc.level !== "edit") {
    throw errors.denied("you can only view this file");
  }
  const fr = live(st).files.get(id);
  // A room in its grace has nobody in it: it is not open in an editor (its close saves it).
  if (fr === undefined || fr.closed || fr.claims === 0) {
    throw OmzError.domain(409, "drive_live_closed", "this file is not open in an editor", "Open it, then save.");
  }
  const out = await fr.snapshot(acc.person);
  if (!out.saved && fr.reseeding !== null) {
    // The file changed outside the room: the answer names the copy the room's content went to.
    return c.json({ ...out, copy: await fr.reseeding }, 200);
  }
  return c.json(out, 200);
}

/** The file's bytes now, as `person`. */
async function readContent(backend: Backend, person: string, item: DriveItem): Promise<Uint8Array> {
  if (item.size > MAX_SEED_BYTES) {
    throw tooLargeToEdit();
  }
  const res = await backend.content(asPerson(person), item.id, null, {});
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > MAX_SEED_BYTES) {
    throw tooLargeToEdit();
  }
  return bytes;
}

/**
 * The row a file's room is built on, ready: made from the file when there is none. When the file changed outside
 * the room, the room's unsaved changes are kept as a copy file and the room re-seeds. Runs inside the file's
 * `serial` with no room open.
 */
async function prepare(st: AppState, id: string, acc: Access): Promise<LiveFile> {
  const store = rooms(st).store();
  const kind = kindOf(acc.item.name, acc.item.mime_type);
  if (kind === null) {
    throw notLive();
  }
  const meta = await store.fileMeta(id);
  const known = meta !== null && builtOn(meta, acc.item) ? await withSeed(st, meta) : null;
  if (known !== null) {
    return known;
  }
  // The opener read the file before it queued, and a save of the room since may have moved its etag.
  // The file as it is now decides whether it changed outside the room.
  const item = meta === null ? acc.item : await acc.backend.item(asPerson(acc.person), id);
  const file = meta === null ? null : await store.file(id);
  if (file !== null && builtOn(file, item)) {
    return cacheSeed(live(st), file);
  }
  const copy = file !== null && file.dirty ? await keepStored(st, file, acc.backend, acc.person) : null;
  evict(st, id);
  const seed = await readContent(acc.backend, acc.person, item);
  const made = cacheSeed(live(st), await store.seed(id, kind, item.name, seed, item.etag ?? ""));
  if (copy !== null) {
    live(st).kept.set(id, { id: copy.id, name: copy.name });
  }
  return made;
}

/**
 * A room's content as stored (every update the room accepted, once its queue is stored). It is exported
 * under the file's snapshot lock and kept as a copy file for `person`, before the room re-seeds.
 * `doc`: that content, read already.
 */
async function keepStored(st: AppState, file: LiveFile, backend: Backend, person: string, doc?: Y.Doc): Promise<DriveItem> {
  return exclusive(live(st), file.item_id, async () => {
    const content = doc ?? (await storedDoc(st, file.item_id));
    const bytes = await exportFile(file.kind, file.seed, Y.encodeStateAsUpdate(content), file.name);
    return await keepCopy(st, backend, file.item_id, bytes, person);
  });
}

// A room's document as stored, once the room's queue is stored.
async function storedDoc(st: AppState, id: string): Promise<Y.Doc> {
  await rooms(st)
    .peek(id)
    ?.waitFlushed(RESEED_WAIT)
    .catch(() => {});
  const stored = await rooms(st).store().load(id, RESEED_WAIT);
  const doc = new Y.Doc();
  if (stored.snapshot !== null) {
    Y.applyUpdate(doc, stored.snapshot[1]);
  }
  for (const [, u] of stored.updates) {
    Y.applyUpdate(doc, u);
  }
  return doc;
}

function sameTag(a: string, b: string): boolean {
  return a.replace(/^W\//u, "").replaceAll('"', "") === b.replace(/^W\//u, "").replaceAll('"', "");
}

// Drops a room nobody holds from memory (its stored rows are about to change).
function evict(st: AppState, id: string): void {
  const rs = rooms(st);
  if (rs.peek(id) !== null && !rs.evictNow(id)) {
    throw OmzError.domain(503, "drive_live_busy", "this file's room is still closing", "Try again in a few seconds.");
  }
}

/** Opens a file's room (inside its `serial`). */
async function open(st: AppState, id: string, acc: Access): Promise<FileRoom> {
  const l = live(st);
  const existing = l.files.get(id);
  if (existing !== undefined && !existing.closed) {
    // The opener only read the file: a change it shows was someone else's.
    existing.noteEtag(acc.item.etag, acc.person, null);
    return existing;
  }
  let file = await prepare(st, id, acc);
  // Parsed only when the room needs it (`FileRoom.start`): never for a spreadsheet room that is filled already.
  const base = (): Promise<Base> => parsed(l, file);
  // Every opening until the next save names the copy (a save clears it: `keptDone`).
  const kept = l.kept.get(id) ?? null;
  let fr = await FileRoom.open(host(st, id), file, base, rooms(st).get(id), kept);
  if (fr.partlyFilled()) {
    // Its leader left halfway through filling it, and nobody is here: the room starts over from the file.
    await fr.stop();
    evict(st, id);
    file = cacheSeed(l, await rooms(st).store().seed(id, file.kind, file.name, file.seed, file.base_etag));
    fr = await FileRoom.open(host(st, id), file, base, rooms(st).get(id), kept);
  }
  l.files.set(id, fr);
  return fr;
}

// What a file room needs from the module.
function host(st: AppState, id: string): FileHost {
  return {
    state: st,
    store: rooms(st).store(),
    backend: () => backendOf(st),
    editors: () => new Set(live(st).peersWhere((d, p) => d === id && p.writable.value).map(([, p]) => p.who)),
    reseed: (fr, person) => reseed(st, fr, person),
    exclusive: (f) => exclusive(live(st), id, f),
    keptDone: () => {
      live(st).kept.delete(id);
    },
    lost: (fr, why) => lost(st, fr, why),
  };
}

/**
 * The server's copy of `fr` stopped following its room, so the room leaves memory and stops.
 * Its row stays marked as holding changes, since the copy may have missed some.
 * Its sockets are sent away: they reconnect to a fresh copy built from what was stored, which saves those changes.
 */
async function lost(st: AppState, fr: FileRoom, why: string): Promise<void> {
  const l = live(st);
  await serial(l, fr.id, async () => {
    // As the server stops, the room's row keeps its mark and nothing reconnects.
    if (fr.closed || l.closing.signal.aborted) {
      return;
    }
    log.warn("the server's copy of a live file stopped; its room is handed back", { item: fr.id, why });
    if (l.files.get(fr.id) === fr) {
      endGrace(l, fr.id);
      l.files.delete(fr.id);
    }
    await fr.stop();
    // The store may be what failed: the sockets go all the same.
    await rooms(st)
      .store()
      .setDirty(fr.id, true)
      .catch((e: unknown) => log.warn("marking a live file failed", { item: fr.id, error: e instanceof Error ? e.message : String(e) }));
    rooms(st).peek(fr.id)?.kick(null, close.SERVER_ERROR, "server error");
  });
}

// What the room of `file` starts from. A Word room's base is kept for its epoch: a later opening parses nothing.
// Each opening takes its own copy, since the authority builds on it.
async function parsed(l: DriveLive, file: LiveFile): Promise<Base> {
  const known = l.bases.get(file.item_id);
  if (known?.epoch === file.epoch) {
    return structuredClone(known.base);
  }
  const base = await l.parse(file.kind, file.seed, file.name);
  if (base.kind === "docx") {
    l.bases.set(file.item_id, { epoch: file.epoch, base: structuredClone(base), size: file.seed.byteLength * BASE_PER_SEED_BYTE });
  }
  return base;
}

// Whether `fr` is the open room of file `id` and nobody is in it.
function unused(l: DriveLive, id: string, fr: FileRoom): boolean {
  return !fr.closed && fr.claims === 0 && l.files.get(id) === fr;
}

// The grace of file `id`'s room ends without closing it (someone came back, or the room went another way).
function endGrace(l: DriveLive, id: string): void {
  l.graces.get(id)?.();
  l.graces.delete(id);
}

// The last claim on a room went: its unsaved changes go into the file now, and the room stays open for the grace,
// then closes unless someone came back.
function afterLeave(st: AppState, id: string, fr: FileRoom): void {
  const l = live(st);
  // As the server stops, `stop` saves the rooms, a few at a time.
  if (!unused(l, id, fr) || l.closing.signal.aborted) {
    return;
  }
  if (fr.dirty) {
    void saveUnused(fr);
  }
  endGrace(l, id);
  const cancel = l.later(l.grace, async () => {
    if (l.graces.get(id) === cancel) {
      l.graces.delete(id);
    }
    await closeUnused(st, id, fr).catch((e: unknown) => log.warn("closing a live file's room failed", { item: id, error: e instanceof Error ? e.message : String(e) }));
  });
  l.graces.set(id, cancel);
}

// Writes the changes of a room nobody is in into the file. It runs outside the file's queue, under the snapshot
// lock as every snapshot does: a reopen meanwhile takes the same room at once.
async function saveUnused(fr: FileRoom): Promise<void> {
  try {
    await fr.snapshot(null);
  } catch (e) {
    log.warn("saving a live file as its last editor left failed; it stays marked", { item: fr.id, error: e instanceof Error ? e.message : String(e) });
  }
}

// The grace is over: a server room with unsaved changes is saved, then the room closes.
// The save runs before the file's queue, so a reopen meanwhile keeps the room; the room leaves memory only after it.
async function closeUnused(st: AppState, id: string, fr: FileRoom): Promise<void> {
  const l = live(st);
  if (!unused(l, id, fr)) {
    return;
  }
  if (fr.dirty) {
    await saveUnused(fr);
  }
  await serial(l, id, async () => {
    if (!unused(l, id, fr)) {
      return;
    }
    l.files.delete(id);
    await fr.close();
    // Housekeeping on the way out: a few long-unused clean rooms of other files go, never one that is open.
    const keep = [id, ...l.files.keys(), ...(rooms(st).all().map((r) => r.id))];
    await rooms(st)
      .store()
      .forgetIdle(keep, FORGET_IDLE_DAYS, 20)
      .catch((e: unknown) => log.warn("forgetting idle live rooms failed", { error: e instanceof Error ? e.message : String(e) }));
  });
}

/**
 * Ends a file's room and re-seeds it from the file as it is now. The peers are sent away (1012; they reconnect
 * and find the new epoch), and the room's queue is stored and it leaves memory. When it held changes the file lacks,
 * its content as stored then is kept as a copy file for `person` (the new room names it in `kept`). Then
 * its document is replaced. Once per room: a room that closed meanwhile (its last editor left) is re-seeded all
 * the same, unless a newer one was built since (which kept the content already). Answers the copy, if one was made.
 */
async function reseed(st: AppState, fr: FileRoom, person: string): Promise<DriveItem | null> {
  const l = live(st);
  return await serial(l, fr.id, async () => {
    const store = rooms(st).store();
    const now = l.files.get(fr.id);
    const row = await store.file(fr.id);
    if ((now !== undefined && now !== fr) || row === null || row.epoch !== fr.file.epoch) {
      return null;
    }
    if (now === fr) {
      endGrace(l, fr.id);
    }
    l.files.delete(fr.id);
    await fr.stop();
    const rs = rooms(st);
    const room = rs.peek(fr.id);
    if (room !== null) {
      room.kick(null, RESEEDED, "the file changed");
      const until = performance.now() + RESEED_WAIT;
      while (room.peerCount() > 0 && performance.now() < until) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await room.waitFlushed(RESEED_WAIT).catch(() => {});
      while (!rs.evictNow(fr.id) && performance.now() < until) {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    const backend = await backendOf(st);
    // Decided from what was stored once the peers left.
    // What the room took after its copy stopped counting is unsaved too.
    // Such are keystrokes sent before the peers heard the 1012.
    const stored = await storedDoc(st, fr.id);
    const unsaved = fr.dirty || row.dirty || fr.missed(stored);
    const copy = unsaved ? await keepStored(st, row, backend, person, stored) : null;
    const item = await backend.item(asPerson(person), fr.id);
    const seed = await readContent(backend, person, item);
    evict(st, fr.id);
    cacheSeed(l, await store.seed(fr.id, fr.kind, item.name, seed, item.etag ?? ""));
    if (copy !== null) {
      l.kept.set(fr.id, { id: copy.id, name: copy.name });
      // The people whose edits it holds hear about it too, wherever they are (the room's line shows to those in it):
      // its maker, and the others who can open it.
      const readers = [person];
      for (const other of new Set(fr.unsavedEditors())) {
        if (other !== person && (await backend.item(asPerson(other), copy.id).then(() => true, () => false))) {
          readers.push(other);
        }
      }
      await tell(st, readers, {
        kind: "drive.kept",
        title: `Your edits to ${item.name} were kept`,
        body: `${item.name} changed elsewhere while you were editing it. Your edits are in ${copy.name}.`,
        url: itemUrl(copy.id),
        item_id: copy.id,
        actor: fr.outsideChangeBy(),
      });
    }
    return copy;
  });
}

// The socket's level now; a read of the file also tells its room the file's etag.
async function levelNow(st: AppState, now: Actor, p: FilePeer, id: string): Promise<Verdict<Level>> {
  try {
    const acc = await access(st, now, id);
    fileRoom(st, id)?.noteEtag(acc.item.etag, acc.person, null);
    return { kind: "Level", level: acc.level };
  } catch (e) {
    if (e instanceof OmzError && (e.kind === "not_found" || e.kind === "forbidden" || e.kind === "unauthorized" || refusal(e))) {
      return { kind: "Lost" };
    }
    log.warn("re-checking a live file socket failed; the next sweep retries", { item: id, error: e instanceof Error ? e.message : String(e) });
    return { kind: "Level", level: p.level };
  }
}

/** Re-checks the sockets of `ids` (every socket when null), as after a share changed. */
export async function recheck(st: AppState, ids: readonly string[] | null, signal?: AbortSignal): Promise<void> {
  await shared.recheck(st, live(st), ids, signal);
}

/** After an access change on `ids`: sockets re-checked and rooms fenced; true = not all stored within the wait. */
export async function accessChanged(st: AppState, ids: readonly string[], signal?: AbortSignal): Promise<boolean> {
  return shared.accessChanged(st, live(st), ids, ACCESS_FLUSH_WAIT, signal);
}

/**
 * A file is about to be deleted or put in the trash (call it before the engine removes it). Unsaved changes
 * of a server room are saved into the file first, then the room closes for good (4404) and its rows go.
 */
export async function fileGone(st: AppState, id: string): Promise<void> {
  const l = live(st);
  await serial(l, id, async () => {
    const fr = l.files.get(id);
    endGrace(l, id);
    l.files.delete(id);
    l.seeds.delete(id);
    l.bases.delete(id);
    await fr?.close();
    rooms(st).close(id);
    await rooms(st).store().forget(id);
  });
}

/**
 * Closes every socket and stores every room's queue as the server stops, each socket hearing its final stored count
 * before its 1001. Then the rooms holding changes their files lack are saved, `STOP_SAVES` at a time.
 * A room still unsaved at the stop's bound stays marked: its next opening saves it.
 */
export async function stop(st: AppState): Promise<void> {
  const l = live(st);
  l.closing.abort();
  for (const cancel of l.graces.values()) {
    cancel();
  }
  l.graces.clear();
  const leaveBy = performance.now() + SHUTDOWN_ACK_WAIT + SHUTDOWN_DRAIN + 1_000;
  while (l.sockets() > 0 && performance.now() < leaveBy) {
    await sleep(20);
  }
  const made = l.roomsIfMade();
  if (made !== null) {
    await flushed(made);
  }
  const left = [...l.files.values()];
  l.files.clear();
  const saves = new Semaphore(STOP_SAVES);
  const closed = Promise.all(left.map((fr) => saves.runExclusive(() => fr.close()).catch(() => {})));
  if (!(await timeout(l.stopSaveWait, closed)).ok) {
    log.warn("live files not all saved as the server stopped; each saves when it opens next", { files: left.filter((fr) => !fr.closed).length });
  }
  if (made !== null) {
    await flushed(made);
    made.closeAll();
  }
}

// Every room's queue stored, or its wait over.
async function flushed(made: Rooms<DriveStore>): Promise<void> {
  await Promise.all(
    made.all().map((room) =>
      room.waitFlushed(STOP_FLUSH_WAIT).catch((e: unknown) => log.error("a live file's room was not stored as the server stopped", { item: room.id, error: e instanceof Error ? e.message : String(e) })),
    ),
  );
}

// Runs `f` once `ms` passed, unless the answered call cancels it first; the timer never keeps the process up.
function timer(ms: number, f: () => Promise<void>): () => void {
  const t = setTimeout(() => void f(), ms);
  (t as { unref?: () => void }).unref?.();
  return () => clearTimeout(t);
}

// The 16 bytes of a uuid.
function uuidBytes(id: string): Uint8Array {
  return Uint8Array.from(Buffer.from(id.replaceAll("-", ""), "hex"));
}

export { close as CLOSE };
export type { LiveKind };
