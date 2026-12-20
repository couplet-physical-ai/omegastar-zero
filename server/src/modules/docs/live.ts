/**
 * Live editing: `GET /api/v1/docs/pages/{id}/live` upgrades to the page's y-websocket room.
 * A session cookie works only from the server's own origin; `Authorization: Bearer` works from anywhere.
 * Bearer covers sessions and API keys.
 * Every open socket is re-checked on a sweep: credential gone → 4401, no view → 4403, another level → 4409.
 */

import { type Context, Hono } from "hono";
import { z } from "zod";

import {
  Actor,
  type AppState,
  OmzError,
  type OmzEnv,
  fromValue,
  logger,
  newId,
  pathUuid,
  queryParams,
  settings,
  upgradeWebSocket,
} from "../../core/index.ts";
import { PUBLIC_URL_SETTING } from "../identity/index.ts";
import { Caller, Level, Origin } from "./caller.ts";
import * as catchup from "./catchup.ts";
import * as acl from "./db/acl.ts";
import { hub } from "./hub.ts";
import { type Author, FLUSH_WAIT, type Gate, Rooms } from "./room/index.ts";
import { type DocRoom, DocsStore } from "./room/store.ts";
import { Conn, type Identity, type Peer, SocketQuery, close, heldOff, serve, socketEvents } from "./room/ws.ts";

const log = logger("omz_docs::live");

/** Every open socket is re-checked this often (the safety net for changes with no event, People changes included). */
export const SWEEP_EVERY = 30_000; // ms
/** An access change waits this long at most for what the old right accepted to be stored. */
export const ACCESS_FLUSH_WAIT = 5_000; // ms
/** Sockets one principal may hold on one page, and sockets on one page. */
export const MAX_SOCKETS_PER_PERSON_PAGE = 16;
export const MAX_SOCKETS_PER_PAGE = 500;
/** How long [`stop`] waits for every room to store what it accepted. */
export const STOP_FLUSH_WAIT = 5_000; // ms
/** The request headers that carry a credential, kept per socket to re-authenticate it. */
const AUTH_HEADERS = ["authorization", "cookie"] as const;

/** One open socket: who it is, how it authenticated, and its level when last checked. */
interface LivePeer {
  conn: string;
  actor: Actor;
  who: string;
  cred: Headers;
  origin: Origin;
  level: Level;
  writable: Gate;
}

/** The live state of one server: the rooms, the open sockets and the shutdown signal. */
export class Live {
  #rooms: Rooms<DocsStore> | null = null;
  /** conn → (page, peer) */
  readonly #peers = new Map<string, [string, LivePeer]>();
  /** Aborted when the server stops (Rust `watch::Sender<bool>` set to true): sockets close with 1001. */
  readonly closing = new AbortController();
  sweeping = false;
  #sweepMs = SWEEP_EVERY;

  /** The rooms, once made. */
  roomsIfMade(): Rooms<DocsStore> | null {
    return this.#rooms;
  }

  /** Makes the rooms on first use. */
  roomsOr(make: () => Rooms<DocsStore>): Rooms<DocsStore> {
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

  register(page: string, peer: LivePeer): Registration {
    let all = 0;
    let mine = 0;
    for (const [p, other] of this.#peers.values()) {
      if (p !== page) {
        continue;
      }
      all += 1;
      mine += other.who === peer.who ? 1 : 0;
    }
    if (all >= MAX_SOCKETS_PER_PAGE || mine >= MAX_SOCKETS_PER_PERSON_PAGE) {
      throw tooManySockets();
    }
    this.#peers.set(peer.conn, [page, peer]);
    return new Registration(this, peer.conn);
  }

  /** Unregisters socket `conn`. */
  unregister(conn: string): void {
    this.#peers.delete(conn);
  }

  peersWhere(keep: (page: string, p: LivePeer) => boolean): [string, LivePeer][] {
    return [...this.#peers.values()].filter(([page, p]) => keep(page, p));
  }
}

/** Unregisters a socket however its task ends (`drop()` once). */
class Registration {
  #dropped = false;

  constructor(
    private readonly owner: Live,
    private readonly conn: string,
  ) {}

  drop(): void {
    if (!this.#dropped) {
      this.#dropped = true;
      this.owner.unregister(this.conn);
    }
  }
}

// The live state's slot in the state.
const LIVE_KEY = Symbol("docs.live");

/** The live state of `state`, made on first use. */
export function live(state: AppState): Live {
  return state.extension(LIVE_KEY, () => new Live());
}

/** The page rooms of `state` (they need the database: throws 503 `not_ready` before setup). */
export function rooms(state: AppState): Rooms<DocsStore> {
  const l = live(state);
  const made = l.roomsIfMade();
  if (made !== null) {
    return made;
  }
  const db = state.db();
  return l.roomsOr(() => Rooms.new(new DocsStore(db).serving(state)));
}

/** The room of page `id`. */
export function room(state: AppState, id: string): DocRoom {
  return rooms(state).get(id);
}

function tooManySockets(): OmzError {
  return OmzError.domain(
    429,
    "docs_too_many_sockets",
    "too many live connections to this page",
    "Close other tabs on this page, then retry.",
  );
}

function badOrigin(): OmzError {
  return OmzError.domain(
    403,
    "docs_bad_origin",
    "a session WebSocket must come from this server's own pages",
    "Send Authorization: Bearer <session or key> from apps (the desktop relay); cookies only work same-origin.",
  );
}

/** The routes of live editing. */
export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/docs/pages/:id/live", (c) => upgrade(c, state));
  return app;
}

// Whether the request is a WebSocket handshake (RFC 6455 section 4.2.1) this server can take over.
// The access checks answer before this refusal, so the handshake is checked first and refused later.
function isHandshake(c: Context<OmzEnv>): boolean {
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

function notWebSocket(): OmzError {
  return OmzError.badRequest("docs_not_websocket", "expected a WebSocket upgrade");
}

/** `GET /api/v1/docs/pages/{id}/live`. */
export async function upgrade(c: Context<OmzEnv>, st: AppState): Promise<Response> {
  // Resolve Actor, Path, headers, and query before checking the WebSocket handshake result.
  const actor = (c.get("actor") as Actor | undefined) ?? Actor.anonymous();
  const id = pathUuid(c, "id");
  const headers = c.req.raw.headers;
  const q = queryParams(c, SocketQuery.schema);
  const handshake = isHandshake(c);
  // The request signal cancels waits when the client disconnects.
  const gone = c.req.raw.signal;
  await checkOrigin(st, headers);
  gone.throwIfAborted();
  const origin = Origin.Direct;
  const caller = await Caller.resolve(st, actor, origin);
  gone.throwIfAborted();
  caller.read();
  const level = (await acl.page(st, caller, id)).level;
  gone.throwIfAborted();
  if (!handshake) {
    throw notWebSocket();
  }
  const r = room(st, id);
  await r.read(gone);
  gone.throwIfAborted();
  const held = r.held();
  if (held !== null) {
    return heldOff(held);
  }
  const l = live(st);
  const peer: LivePeer = {
    conn: newId(),
    who: caller.personId(),
    actor,
    cred: credential(headers),
    origin,
    level,
    writable: { value: Level.ge(level, Level.Edit) },
  };
  const reg = l.register(id, peer);
  const identity: Identity = { id: caller.personId(), agent: null };
  const p: Peer<DocsStore> = {
    room: r,
    person: peer.conn,
    author: author(caller),
    closing: l.closing.signal,
    writable: peer.writable,
    identity,
    ack: SocketQuery.wantsAck(q),
  };
  ensureSweep(st);
  const conn = new Conn();
  const release = (): void => reg.drop();
  const events = socketEvents(
    conn,
    () => {
      void serve(p, conn).finally(release);
    },
    release,
  );
  try {
    return await upgradeWebSocket(c, events);
  } catch {
    release();
    throw notWebSocket();
  }
}

/** Who the update log attributes a caller's writes to. */
export function author(c: Caller): Author {
  return { person: c.personId(), api_key: c.apiKeyId(), via_agent: c.viaAgent() };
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

// A cookie rides along on any cross-site WebSocket: without a Bearer header the Origin must be one of ours.
async function checkOrigin(st: AppState, headers: Headers): Promise<void> {
  if (headers.has("authorization")) {
    return;
  }
  const origin = headerText(headers.get("origin"));
  if (origin === null) {
    throw badOrigin();
  }
  if ((await ownOrigins(st)).some((o) => sameOrigin(o, origin))) {
    return;
  }
  throw badOrigin();
}

// `serde_json::from_value::<String>`.
function asString(v: unknown): string {
  return fromValue(z.string(), v);
}

/** The origins the server's pages are served from, read now: the stored public URL, then the configured domain. */
export async function ownOrigins(st: AppState): Promise<string[]> {
  const out: string[] = [];
  const db = st.dbIfAttached();
  if (db !== undefined) {
    try {
      const url = await settings.get(db.sql, PUBLIC_URL_SETTING, asString);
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

type Verdict = { kind: "Reauth" } | { kind: "Lost" } | { kind: "Level"; level: Level };

// The credential must still resolve to the same principal; the page must still be visible at the same level.
async function verdict(st: AppState, p: LivePeer, page: string): Promise<Verdict> {
  let now: Actor;
  try {
    now = await st.authenticator()(st, p.cred);
  } catch {
    return { kind: "Reauth" };
  }
  if (!samePrincipal(now, p.actor)) {
    return { kind: "Reauth" };
  }
  let c: Caller;
  try {
    c = await Caller.resolveFresh(st, now, p.origin);
    c.read();
  } catch {
    return { kind: "Lost" };
  }
  try {
    return { kind: "Level", level: (await acl.page(st, c, page)).level };
  } catch (e) {
    if (e instanceof OmzError && (e.kind === "not_found" || e.kind === "forbidden")) {
      return { kind: "Lost" };
    }
    log.warn("re-checking a live socket failed; the next sweep retries", { page, error: errorText(e) });
    return { kind: "Level", level: p.level };
  }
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

// Disable writes and kick the socket under the room lock, ordered against every apply.
// Return the room and the last update accepted before the change.
// If the request aborts while waiting, leave the room unchanged.
async function act(
  st: AppState,
  page: string,
  p: LivePeer,
  v: Verdict,
  signal?: AbortSignal,
): Promise<[DocRoom, number] | null> {
  let writes: boolean;
  let code: number;
  let why: string;
  switch (v.kind) {
    case "Level":
      if (v.level === p.level) {
        return null;
      }
      [writes, code, why] = [Level.ge(v.level, Level.Edit), close.LEVEL_CHANGED, "access level changed"];
      break;
    case "Reauth":
      [writes, code, why] = [false, close.UNAUTHENTICATED, "authenticate again"];
      break;
    case "Lost":
      [writes, code, why] = [false, close.REVOKED, "access revoked"];
      break;
  }
  let r: DocRoom | null = null;
  try {
    r = rooms(st).peek(page);
  } catch {
    r = null;
  }
  if (r === null) {
    p.writable.value = writes;
    return null;
  }
  const fence = await r.fence(() => {
    p.writable.value = writes;
  }, signal);
  r.kick(p.conn, code, why);
  return [r, fence];
}

// A dropped future stops at its next await: once `signal` aborts no further peer is checked, flipped or kicked.
async function recheckPeers(
  st: AppState,
  peers: [string, LivePeer][],
  signal?: AbortSignal,
): Promise<[DocRoom, number][]> {
  const fences: [DocRoom, number][] = [];
  for (const [page, p] of peers) {
    signal?.throwIfAborted();
    const v = await verdict(st, p, page);
    signal?.throwIfAborted();
    const f = await act(st, page, p, v, signal);
    if (f !== null) {
      fences.push(f);
    }
  }
  return fences;
}

// `join_all` of the waits; `signal` aborting (the caller gone) ends every wait and rejects with its reason, logging
// nothing (the dropped `join_all` logged nothing).
async function flushedWithin(fences: [DocRoom, number][], wait: number, signal?: AbortSignal): Promise<boolean> {
  const results = await Promise.allSettled(fences.map(([r, ticket]) => r.waitDurable(ticket, wait, signal)));
  signal?.throwIfAborted();
  let stored = true;
  results.forEach((res, i) => {
    if (res.status === "rejected") {
      const r = (fences[i] as [DocRoom, number])[0];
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
 * Re-checks the sockets of `pages` (every socket when null) before returning. `signal`: the request's
 * (`c.req.raw.signal`); a caller gone ends the lock and store waits as axum's dropped handler future did (rejecting
 * with its reason). The sweep passes none: Rust's sweep task is spawned and selects only its sleep.
 */
export async function recheck(st: AppState, pages: readonly string[] | null, signal?: AbortSignal): Promise<void> {
  const peers = live(st).peersWhere((p) => pages === null || pages.includes(p));
  await flushedWithin(await recheckPeers(st, peers, signal), FLUSH_WAIT, signal);
}

/**
 * After an access change on `pages` commits: sockets re-checked and loaded rooms fenced; true = not all stored
 * within [`ACCESS_FLUSH_WAIT`]. `signal`: the request's, as in [`recheck`].
 */
export async function accessChanged(st: AppState, pages: readonly string[], signal?: AbortSignal): Promise<boolean> {
  const peers = live(st).peersWhere((p) => pages.includes(p));
  const fences = await recheckPeers(st, peers, signal);
  let all: DocRoom[] = [];
  try {
    all = rooms(st).all();
  } catch {
    all = [];
  }
  for (const r of all.filter((x) => pages.includes(x.id))) {
    const ticket = await r.fence(() => {}, signal);
    fences.push([r, ticket]);
  }
  return !(await flushedWithin(fences, ACCESS_FLUSH_WAIT, signal));
}

/** Re-checks the sockets of these people (their principals or sessions changed). `signal` as in [`recheck`]. */
export async function recheckPeople(st: AppState, people: readonly string[], signal?: AbortSignal): Promise<void> {
  const peers = live(st).peersWhere((_, p) => people.includes(p.who));
  await flushedWithin(await recheckPeers(st, peers, signal), FLUSH_WAIT, signal);
}

// While any socket is open, every one is re-checked every sweep period.
function ensureSweep(st: AppState): void {
  const l = live(st);
  if (l.sweeping) {
    return;
  }
  l.sweeping = true;
  void sweep(st, l);
}

// Resolves true when `signal` aborts first, false after `ms`; leaves no timer or listener behind.
function sleepUnless(ms: number, signal: AbortSignal): Promise<boolean> {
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

async function sweep(st: AppState, l: Live): Promise<void> {
  for (;;) {
    if (await sleepUnless(l.sweepEvery(), l.closing.signal)) {
      return;
    }
    if (l.sockets() === 0 && stopSweeping(l)) {
      return;
    }
    try {
      // No signal: the stop ends only the sleep above, never a recheck under way (Rust's `select!` covers the sleep).
      await recheck(st, null);
    } catch (e) {
      log.error("re-checking live sockets failed", { error: errorText(e) });
    }
  }
}

// Stops unless a socket registered meanwhile (then this sweep carries on).
function stopSweeping(l: Live): boolean {
  l.sweeping = false;
  if (l.sockets() === 0) {
    return true;
  }
  const was = l.sweeping;
  l.sweeping = true;
  return was;
}

/**
 * Runs with the docs hub: a boot sweep derives pages left behind.
 * When the server stops, sockets close with 1001 once their last updates are read.
 * Then every room stores what it accepted and stale loaded pages are derived.
 */
export function start(state: AppState): void {
  const h = hub(state);
  h.spawn(async (stopping) => {
    if (state.dbIfAttached() !== undefined) {
      // `select!` with `stopping.wait()`: the stop drops the sweep (its statement is cancelled, no page starts).
      const dropped = new AbortController();
      void stopping.wait().then(() => dropped.abort(new DOMException("the docs hub is stopping", "AbortError")));
      try {
        const c = await catchup.sweep(state, AbortSignal.any([dropped.signal, stopping.signal]));
        log.info("docs boot sweep done", { derived: c.derived, failed: c.failed });
      } catch (e) {
        if (!dropped.signal.aborted && !stopping.signal.aborted) {
          log.warn("docs boot sweep failed; edits derive their pages", { error: errorText(e) });
        }
      }
    }
    await stopping.wait();
    await stop(state);
  });
}

/**
 * Closes every socket, stores every room's queue (bounded by [`STOP_FLUSH_WAIT`]), derives what is behind, then
 * unloads the rooms.
 */
export async function stop(st: AppState): Promise<void> {
  const l = live(st);
  l.closing.abort();
  const made = l.roomsIfMade();
  if (made === null) {
    return;
  }
  await made.flushAll(STOP_FLUSH_WAIT);
  await catchup.drain(st, catchup.DRAIN_WAIT);
  made.closeAll();
}
