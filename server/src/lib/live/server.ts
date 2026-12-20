/**
 * The socket side of live documents, shared by every module that serves rooms (Docs pages, Drive files). It covers
 * who may open a socket, the open sockets of one server with their caps, and the sweep that re-checks them all.
 * A module supplies its rooms, its access check (as a level) and its error codes ([`LiveKind`]); this layer runs
 * the same steps for each.
 *
 * - A session cookie works only from the server's own origin; `Authorization: Bearer` works from anywhere (sessions
 *   and API keys).
 * - Every open socket is re-checked on a sweep: credential gone → 4401, no access → 4403, another level → 4409.
 */

import type { Context } from "hono";
import { z } from "zod";

import { Actor, type AppState, OmzError, type OmzEnv, fromValue, newId, settings, upgradeWebSocket } from "../../core/index.ts";
import type { Logger } from "../../core/log.ts";
import { type Author, FLUSH_WAIT, type Gate, type Room, type RoomStore, type Rooms } from "./room.ts";
import { Conn, type Identity, type Peer, close, serve, socketEvents } from "./ws.ts";

/** Every open socket is re-checked this often (the safety net for changes with no event). */
export const SWEEP_EVERY = 30_000; // ms
/** The request headers that carry a credential, kept per socket to re-authenticate it. */
const AUTH_HEADERS = ["authorization", "cookie"] as const;
/** Access changes one module remembers per document and person; past it they are forgotten and opens re-check. */
const MAX_CHANGES = 4_096;

/** The process's access clock: every access change a module reports moves it on. */
let accessClock = 0;
/** The access clock when a live request first read its actor ([`actorOrAnonymous`]). */
const requestMarks = new WeakMap<Request, number>();

/** One open socket: who it is, how it authenticated, its level when last checked, and the module's own data. */
export interface LivePeer<L, X = null> {
  conn: string;
  actor: Actor;
  who: string;
  cred: Headers;
  level: L;
  writable: Gate;
  extra: X;
}

/** What a re-check found: sign in again, no access any more, or the level now. */
export type Verdict<L> = { kind: "Reauth" } | { kind: "Lost" } | { kind: "Level"; level: L };

/** What a module tells the live layer about its documents. */
export interface LiveKind<L, X, S extends RoomStore> {
  /** Where the module's socket logs go. */
  readonly log: Logger;
  /** Sockets one person may hold on one document, and sockets on one document. */
  readonly maxPerPerson: number;
  readonly maxPerDocument: number;
  /** The module's rooms; throws before the database is attached. */
  rooms(st: AppState): Rooms<S>;
  /** Whether a socket at `level` may change the document. */
  writes(level: L): boolean;
  /**
   * The socket's level now, after its credential resolved to the same principal as `now`; `Lost` when the person
   * has lost access. A failure that says nothing about access keeps the level (the next sweep retries).
   */
  recheck(st: AppState, now: Actor, peer: LivePeer<L, X>, id: string): Promise<Verdict<L>>;
  /** The 429 a socket over a cap gets. */
  tooMany(): OmzError;
}

/** The open sockets of one server for one module, and its shutdown signal. */
export class LiveSockets<L, X, S extends RoomStore> {
  #rooms: Rooms<S> | null = null;
  /** conn → (document, peer) */
  readonly #peers = new Map<string, [string, LivePeer<L, X>]>();
  /** Aborted when the server stops: sockets close with 1001. */
  readonly closing = new AbortController();
  sweeping = false;
  #sweepMs = SWEEP_EVERY;
  /** The access clock when access last changed, per document (`d:<id>`) and per person (`p:<id>`). */
  readonly #changed = new Map<string, number>();
  /** The access clock when every socket's access changed. */
  #everyone = 0;
  /** Changes before this point of the access clock were forgotten. */
  #forgotten = 0;
  /** Sockets told to close before they joined their room: closed as soon as they open. */
  readonly #kicked = new Map<string, [number, string]>();

  constructor(readonly kind: LiveKind<L, X, S>) {}

  /** The access clock now. Read it before a socket's access check; [`accept`] re-checks when it moved since. */
  accessMark(): number {
    return accessClock;
  }

  /** Records an access change of documents `ids` (every document when null) and of `people`. */
  accessMoved(ids: readonly string[] | null, people: readonly string[]): void {
    accessClock += 1;
    if (ids === null) {
      this.#everyone = accessClock;
      return;
    }
    if (this.#changed.size + ids.length + people.length > MAX_CHANGES) {
      this.#changed.clear();
      this.#forgotten = accessClock;
    }
    for (const id of ids) {
      this.#changed.set(`d:${id}`, accessClock);
    }
    for (const who of people) {
      this.#changed.set(`p:${who}`, accessClock);
    }
  }

  /** Whether access to document `id`, or access of person `who`, may have changed since `mark`. */
  accessChangedSince(mark: number, id: string, who: string): boolean {
    if (mark < this.#forgotten || mark < this.#everyone) {
      return true;
    }
    return (this.#changed.get(`d:${id}`) ?? 0) > mark || (this.#changed.get(`p:${who}`) ?? 0) > mark;
  }

  /** Socket `conn` must close with `code` once it opens (it may not have joined its room yet). */
  kickPeer(conn: string, code: number, reason: string): void {
    if (this.#peers.has(conn)) {
      this.#kicked.set(conn, [code, reason]);
    }
  }

  /** The close socket `conn` was told to make before it joined, if any. */
  takeKick(conn: string): [number, string] | null {
    const kick = this.#kicked.get(conn) ?? null;
    this.#kicked.delete(conn);
    return kick;
  }

  /** The rooms, once made. */
  roomsIfMade(): Rooms<S> | null {
    return this.#rooms;
  }

  /** Makes the rooms on first use. */
  roomsOr(make: () => Rooms<S>): Rooms<S> {
    if (this.#rooms === null) {
      this.#rooms = make();
    }
    return this.#rooms;
  }

  /** Sockets open now. */
  sockets(): number {
    return this.#peers.size;
  }

  /** How often the sweep re-checks every socket, in ms (tests shorten it). */
  setSweepEvery(every: number): void {
    this.#sweepMs = Math.max(Math.floor(every), 1);
  }

  sweepEvery(): number {
    return this.#sweepMs;
  }

  /** Counts `peer` on document `id`; the module's 429 when a cap is reached. */
  register(id: string, peer: LivePeer<L, X>): Registration {
    let all = 0;
    let mine = 0;
    for (const [d, other] of this.#peers.values()) {
      if (d !== id) {
        continue;
      }
      all += 1;
      mine += other.who === peer.who ? 1 : 0;
    }
    if (all >= this.kind.maxPerDocument || mine >= this.kind.maxPerPerson) {
      throw this.kind.tooMany();
    }
    this.#peers.set(peer.conn, [id, peer]);
    return new Registration(this, peer.conn);
  }

  /** Unregisters socket `conn`. */
  unregister(conn: string): void {
    this.#peers.delete(conn);
    this.#kicked.delete(conn);
  }

  peersWhere(keep: (id: string, p: LivePeer<L, X>) => boolean): [string, LivePeer<L, X>][] {
    return [...this.#peers.values()].filter(([id, p]) => keep(id, p));
  }
}

/** Unregisters a socket however its task ends (`drop()` once). */
export class Registration {
  #dropped = false;

  constructor(
    private readonly owner: { unregister(conn: string): void },
    private readonly conn: string,
  ) {}

  drop(): void {
    if (!this.#dropped) {
      this.#dropped = true;
      this.owner.unregister(this.conn);
    }
  }
}

/** One socket that passed its module's access check, ready to join its room. */
export interface Joining<L, X, S extends RoomStore> {
  /** The document the caps and re-checks count it on. */
  id: string;
  /** The loaded room it joins. */
  room: Room<S>;
  peer: LivePeer<L, X>;
  /** Who the update log attributes its writes to. */
  author: Author;
  /** Set = presence pinned to who the socket is. */
  identity: Identity | null;
  /** `?ack=1`: durable acknowledgements. */
  ack: boolean;
  /** Sent first on `?ack=1` sockets: which document the room holds now (16 bytes, a uuid). */
  epoch?: Uint8Array | null;
  /**
   * The access clock ([`LiveSockets.accessMark`]) read before the module's access check.
   * Absent: the clock when the request first read its actor ([`actorOrAnonymous`]).
   */
  mark?: number;
  /** The module's 400 for a request that is no WebSocket handshake. */
  notWebSocket(): OmzError;
  /** Runs once the socket is gone (after it left the room, or when it closed before opening). */
  ended?: () => void;
}

/**
 * Registers the socket (the module's 429 past a cap), then upgrades it and serves it until it closes. An access
 * change since the module's access check that the re-checks of registered sockets missed is checked here.
 */
export async function accept<L, X, S extends RoomStore>(
  c: Context<OmzEnv>,
  st: AppState,
  sockets: LiveSockets<L, X, S>,
  j: Joining<L, X, S>,
): Promise<Response> {
  const mark = j.mark ?? requestMarks.get(c.req.raw) ?? -1;
  const reg = sockets.register(j.id, j.peer);
  let ended = false;
  const release = (): void => {
    reg.drop();
    if (!ended) {
      ended = true;
      j.ended?.();
    }
  };
  // Registered first: a change from here on re-checks this socket with the others.
  if (sockets.accessChangedSince(mark, j.id, j.peer.who)) {
    try {
      const v = await verdict(st, sockets, j.peer, j.id);
      await act(st, sockets, j.id, j.peer, v, c.req.raw.signal);
    } catch (e) {
      release();
      throw e;
    }
  }
  const p: Peer<S> = {
    room: j.room,
    person: j.peer.conn,
    author: j.author,
    closing: sockets.closing.signal,
    writable: j.peer.writable,
    identity: j.identity,
    ack: j.ack,
    ...(j.epoch === undefined || j.epoch === null ? {} : { epoch: j.epoch }),
  };
  ensureSweep(st, sockets);
  const conn = new Conn();
  const events = socketEvents(
    conn,
    () => {
      const kicked = sockets.takeKick(j.peer.conn);
      if (kicked !== null) {
        conn.close(kicked[0], kicked[1]);
        release();
        return;
      }
      void serve(p, conn).finally(release);
    },
    release,
  );
  try {
    return await upgradeWebSocket(c, events);
  } catch {
    release();
    throw j.notWebSocket();
  }
}

// Whether the request is a WebSocket handshake (RFC 6455 section 4.2.1) this server can take over.
// The access checks answer before this refusal, so the handshake is checked first and refused later.
export function isHandshake(c: Context<OmzEnv>): boolean {
  const headers = c.req.raw.headers;
  return (
    c.req.method === "GET" &&
    headerContains(headers.get("connection"), "upgrade") &&
    (headers.get("upgrade") ?? "").toLowerCase() === "websocket" &&
    headers.has("sec-websocket-key") &&
    (headers.get("sec-websocket-version") ?? "").toLowerCase() === "13" &&
    upgradable(c)
  );
}

// A header value read as UTF-8 (a value that is not never matches), ASCII-lower-cased.
function headerContains(value: string | null, needle: string): boolean {
  if (value === null) {
    return false;
  }
  let text: string;
  try {
    text = UTF8.decode(Buffer.from(value, "latin1"));
  } catch {
    return false;
  }
  return text.replace(/[A-Z]+/g, (m) => m.toLowerCase()).includes(needle);
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

// The Bun server that can take the connection over (hono's `getBunServer`).
function upgradable(c: Context<OmzEnv>): boolean {
  const env = c.env as unknown;
  if (env === null || typeof env !== "object") {
    return false;
  }
  const server = "server" in env ? (env as { server: unknown }).server : env;
  return typeof (server as { upgrade?: unknown } | null)?.upgrade === "function";
}

/** The credential headers of a request (`Authorization`, `Cookie`), kept to re-authenticate its socket. */
export function credential(headers: Headers): Headers {
  const out = new Headers();
  for (const name of AUTH_HEADERS) {
    const v = headers.get(name);
    if (v !== null) {
      out.append(name, v);
    }
  }
  return out;
}

// `HeaderValue::to_str`: visible ASCII and tab only.
function headerText(v: string | null): string | null {
  if (v === null) {
    return null;
  }
  for (let i = 0; i < v.length; i += 1) {
    const ch = v.charCodeAt(i);
    if (!((ch >= 0x20 && ch < 0x7f) || ch === 0x09)) {
      return null;
    }
  }
  return v;
}

/**
 * A cookie rides along on any cross-site WebSocket: without a Bearer header the Origin must be one of `origins`
 * (else the module's 403).
 */
export async function checkOrigin(headers: Headers, origins: () => Promise<string[]>, refused: () => OmzError): Promise<void> {
  if (headers.has("authorization")) {
    return;
  }
  const origin = headerText(headers.get("origin"));
  if (origin === null) {
    throw refused();
  }
  if ((await origins()).some((o) => sameOrigin(o, origin))) {
    return;
  }
  throw refused();
}

// `serde_json::from_value::<String>`.
function asString(v: unknown): string {
  return fromValue(z.string(), v);
}

/** The origins the server's pages are served from, read now: the stored public URL (`setting`), then the domain. */
export async function ownOrigins(st: AppState, setting: string, log: Logger): Promise<string[]> {
  const out: string[] = [];
  const db = st.dbIfAttached();
  if (db !== undefined) {
    try {
      const url = await settings.get(db.sql, setting, asString);
      if (url !== undefined) {
        out.push(url);
      }
    } catch (e) {
      log.warn("reading the public URL for a socket's origin check failed", { error: errorText(e) });
    }
  }
  const domain = st.config().domain;
  if (domain !== undefined) {
    out.push(`https://${domain}`);
  }
  return out;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const DEFAULT_PORTS: Record<string, number> = { "http:": 80, "https:": 443, "ws:": 80, "wss:": 443, "ftp:": 21 };

// `Url::host_str` (lower-cased); none for URLs without a host.
function host(u: URL): string | null {
  return u.hostname === "" ? null : u.hostname.toLowerCase();
}

// `Url::port_or_known_default`.
function port(u: URL): number | null {
  return u.port !== "" ? Number(u.port) : (DEFAULT_PORTS[u.protocol] ?? null);
}

/** `url` and `origin` name the same scheme, host and port. */
export function sameOrigin(url: string, origin: string): boolean {
  let a: URL;
  let b: URL;
  try {
    a = new URL(url);
    b = new URL(origin);
  } catch {
    return false;
  }
  return a.protocol === b.protocol && host(a) !== null && host(a) === host(b) && port(a) === port(b);
}

/** The same user (by id) or the same API key (by key id). */
export function samePrincipal(now: Actor, then: Actor): boolean {
  const a = now.data;
  const b = then.data;
  if (a.kind === "user" && b.kind === "user") {
    return a.id === b.id;
  }
  if (a.kind === "api_key" && b.kind === "api_key") {
    return a.key_id === b.key_id;
  }
  return false;
}

/** A fresh id for a socket's registration. */
export function connId(): string {
  return newId();
}

// The credential must still resolve to the same principal; then the module says what access is left.
async function verdict<L, X, S extends RoomStore>(
  st: AppState,
  sockets: LiveSockets<L, X, S>,
  p: LivePeer<L, X>,
  id: string,
): Promise<Verdict<L>> {
  let now: Actor;
  try {
    now = await st.authenticator()(st, p.cred);
  } catch {
    return { kind: "Reauth" };
  }
  if (!samePrincipal(now, p.actor)) {
    return { kind: "Reauth" };
  }
  return sockets.kind.recheck(st, now, p, id);
}

// Disable writes and kick the socket under the room lock, ordered against every apply.
// Return the room and the last update accepted before the change.
// If the request aborts while waiting, leave the room unchanged.
async function act<L, X, S extends RoomStore>(
  st: AppState,
  sockets: LiveSockets<L, X, S>,
  id: string,
  p: LivePeer<L, X>,
  v: Verdict<L>,
  signal?: AbortSignal,
): Promise<[Room<S>, number] | null> {
  let writes: boolean;
  let code: number;
  let why: string;
  switch (v.kind) {
    case "Level":
      if (v.level === p.level) {
        return null;
      }
      [writes, code, why] = [sockets.kind.writes(v.level), close.LEVEL_CHANGED, "access level changed"];
      break;
    case "Reauth":
      [writes, code, why] = [false, close.UNAUTHENTICATED, "authenticate again"];
      break;
    case "Lost":
      [writes, code, why] = [false, close.REVOKED, "access revoked"];
      break;
  }
  let r: Room<S> | null = null;
  try {
    r = sockets.kind.rooms(st).peek(id);
  } catch {
    r = null;
  }
  if (r === null) {
    p.writable.value = writes;
    sockets.kickPeer(p.conn, code, why);
    return null;
  }
  const fence = await r.fence(() => {
    p.writable.value = writes;
  }, signal);
  r.kick(p.conn, code, why);
  sockets.kickPeer(p.conn, code, why);
  return [r, fence];
}

// A dropped future stops at its next await: once `signal` aborts no further peer is checked, flipped or kicked.
async function recheckPeers<L, X, S extends RoomStore>(
  st: AppState,
  sockets: LiveSockets<L, X, S>,
  peers: [string, LivePeer<L, X>][],
  signal?: AbortSignal,
): Promise<[Room<S>, number][]> {
  const fences: [Room<S>, number][] = [];
  for (const [id, p] of peers) {
    signal?.throwIfAborted();
    const v = await verdict(st, sockets, p, id);
    signal?.throwIfAborted();
    const f = await act(st, sockets, id, p, v, signal);
    if (f !== null) {
      fences.push(f);
    }
  }
  return fences;
}

// `join_all` of the waits; `signal` aborting (the caller gone) ends every wait and rejects with its reason, logging
// nothing.
async function flushedWithin<S extends RoomStore>(
  log: Logger,
  fences: [Room<S>, number][],
  wait: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const results = await Promise.allSettled(fences.map(([r, ticket]) => r.waitDurable(ticket, wait, signal)));
  signal?.throwIfAborted();
  let stored = true;
  results.forEach((res, i) => {
    if (res.status === "rejected") {
      const r = (fences[i] as [Room<S>, number])[0];
      log.warn("updates accepted before an access change are not stored yet", {
        page: r.id,
        error: errorText(res.reason),
      });
      stored = false;
    }
  });
  return stored;
}

/**
 * After an access change of `ids` (every document when null): re-checks their sockets before returning. Sockets
 * still opening re-check in [`accept`]. `signal`: the request's (`c.req.raw.signal`); a caller gone ends the lock
 * and store waits (rejecting with its reason).
 */
export async function recheck<L, X, S extends RoomStore>(
  st: AppState,
  sockets: LiveSockets<L, X, S>,
  ids: readonly string[] | null,
  signal?: AbortSignal,
): Promise<void> {
  sockets.accessMoved(ids, []);
  await recheckOpen(st, sockets, ids, signal);
}

// Re-checks the registered sockets of `ids` (every socket when null); the sweep's re-check reports no change.
async function recheckOpen<L, X, S extends RoomStore>(
  st: AppState,
  sockets: LiveSockets<L, X, S>,
  ids: readonly string[] | null,
  signal?: AbortSignal,
): Promise<void> {
  const peers = sockets.peersWhere((id) => ids === null || ids.includes(id));
  await flushedWithin(sockets.kind.log, await recheckPeers(st, sockets, peers, signal), FLUSH_WAIT, signal);
}

/**
 * After an access change on `ids` commits: sockets re-checked and loaded rooms fenced; true = not all stored
 * within `wait`. `signal`: the request's, as in [`recheck`].
 */
export async function accessChanged<L, X, S extends RoomStore>(
  st: AppState,
  sockets: LiveSockets<L, X, S>,
  ids: readonly string[],
  wait: number,
  signal?: AbortSignal,
): Promise<boolean> {
  sockets.accessMoved(ids, []);
  const peers = sockets.peersWhere((id) => ids.includes(id));
  const fences = await recheckPeers(st, sockets, peers, signal);
  let all: Room<S>[] = [];
  try {
    all = sockets.kind.rooms(st).all();
  } catch {
    all = [];
  }
  for (const r of all.filter((x) => ids.includes(x.id))) {
    const ticket = await r.fence(() => {}, signal);
    fences.push([r, ticket]);
  }
  return !(await flushedWithin(sockets.kind.log, fences, wait, signal));
}

/**
 * Closes the sockets of documents `ids` that went out of reach (a trashed page).
 * Writes stop at once.
 * What the rooms accepted is stored first, for at most `wait` ms,
 * and then the sockets close 4404 with the store's reason.
 * The rooms stay in memory until idle, so a restore opens what was stored.
 * It needs no caller to finish.
 */
export async function documentsGone<L, X, S extends RoomStore>(
  sockets: LiveSockets<L, X, S>,
  ids: readonly string[],
  wait: number,
): Promise<void> {
  sockets.accessMoved(ids, []);
  const rooms = sockets.roomsIfMade();
  if (rooms === null) {
    // No room was made yet, so no socket is open.
    return;
  }
  const reason = rooms.store().DELETED;
  const peers = sockets.peersWhere((id) => ids.includes(id));
  const fences: [Room<S>, number][] = [];
  for (const id of ids) {
    const mine = peers.filter(([d]) => d === id).map(([, p]) => p);
    const stop = (): void => {
      for (const p of mine) {
        p.writable.value = false;
      }
    };
    const r = rooms.peek(id);
    if (r === null) {
      stop();
    } else {
      fences.push([r, await r.fence(stop)]);
    }
  }
  await flushedWithin(sockets.kind.log, fences, wait);
  for (const [r] of fences) {
    r.kick(null, close.DELETED, reason);
  }
  for (const [, p] of peers) {
    sockets.kickPeer(p.conn, close.DELETED, reason);
  }
}

/** After documents `ids` were deleted for good: their rooms close (what they queued is dropped), sockets 4404. */
export function documentsDeleted<L, X, S extends RoomStore>(sockets: LiveSockets<L, X, S>, ids: readonly string[]): void {
  sockets.accessMoved(ids, []);
  const rooms = sockets.roomsIfMade();
  if (rooms === null) {
    return;
  }
  for (const id of ids) {
    rooms.close(id);
  }
  for (const [, p] of sockets.peersWhere((id) => ids.includes(id))) {
    p.writable.value = false;
    sockets.kickPeer(p.conn, close.DELETED, rooms.store().DELETED);
  }
}

/** Re-checks the sockets of these people (their principals or sessions changed). `signal` as in [`recheck`]. */
export async function recheckPeople<L, X, S extends RoomStore>(
  st: AppState,
  sockets: LiveSockets<L, X, S>,
  people: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  sockets.accessMoved([], people);
  const peers = sockets.peersWhere((_, p) => people.includes(p.who));
  await flushedWithin(sockets.kind.log, await recheckPeers(st, sockets, peers, signal), FLUSH_WAIT, signal);
}

// While any socket is open, every one is re-checked every sweep period.
export function ensureSweep<L, X, S extends RoomStore>(st: AppState, sockets: LiveSockets<L, X, S>): void {
  if (sockets.sweeping) {
    return;
  }
  sockets.sweeping = true;
  void sweep(st, sockets);
}

/** Resolves true when `signal` aborts first, false after `ms`; leaves no timer or listener behind. */
export function sleepUnless(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(false);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function sweep<L, X, S extends RoomStore>(st: AppState, sockets: LiveSockets<L, X, S>): Promise<void> {
  for (;;) {
    if (await sleepUnless(sockets.sweepEvery(), sockets.closing.signal)) {
      return;
    }
    if (sockets.sockets() === 0 && stopSweeping(sockets)) {
      return;
    }
    try {
      // No signal: the stop ends only the sleep above, never a recheck under way.
      await recheckOpen(st, sockets, null);
    } catch (e) {
      sockets.kind.log.error("re-checking live sockets failed", { error: errorText(e) });
    }
  }
}

// Stops unless a socket registered meanwhile (then this sweep carries on).
function stopSweeping<L, X, S extends RoomStore>(sockets: LiveSockets<L, X, S>): boolean {
  sockets.sweeping = false;
  if (sockets.sockets() === 0) {
    return true;
  }
  const was = sockets.sweeping;
  sockets.sweeping = true;
  return was;
}

/**
 * The request's actor (anonymous when it carries none). It also notes the access clock for the request: a socket
 * that [`accept`] takes later re-checks its access when an access change came after this point.
 */
export function actorOrAnonymous(c: Context<OmzEnv>): Actor {
  if (!requestMarks.has(c.req.raw)) {
    requestMarks.set(c.req.raw, accessClock);
  }
  return (c.get("actor") as Actor | undefined) ?? Actor.anonymous();
}
