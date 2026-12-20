/**
 * Live editing: `GET /api/v1/docs/pages/{id}/live` upgrades to the page's y-websocket room.
 * A session cookie works only from the server's own origin; `Authorization: Bearer` works from anywhere.
 * Bearer covers sessions and API keys.
 * Every open socket is re-checked on a sweep: credential gone → 4401, no view → 4403, another level → 4409.
 * The sockets, their caps and the sweep are the shared live layer's (server/src/lib/live/server.ts); docs supplies
 * its rooms, its access check and its error codes.
 */

import { type Context, Hono } from "hono";

import { type Actor, type AppState, OmzError, type OmzEnv, logger, newId, pathUuid, queryParams } from "../../core/index.ts";
import * as shared from "../../lib/live/server.ts";
import type { LiveKind, LivePeer, Verdict } from "../../lib/live/server.ts";
import { PUBLIC_URL_SETTING } from "../identity/index.ts";
import { Caller, Level, Origin } from "./caller.ts";
import * as catchup from "./catchup.ts";
import * as acl from "./db/acl.ts";
import { drainCompletions } from "./landed.ts";
import { hub } from "./hub.ts";
import { type Author, Rooms, roomLoads } from "./room/index.ts";
import { type DocRoom, DocsStore } from "./room/store.ts";
import { SocketQuery, heldOff } from "./room/ws.ts";

export { credential, sameOrigin, samePrincipal } from "../../lib/live/server.ts";

const log = logger("omz_docs::live");

/** Every open socket is re-checked this often (the safety net for changes with no event, People changes included). */
export const SWEEP_EVERY = shared.SWEEP_EVERY; // ms
/** An access change waits this long at most for what the old right accepted to be stored. */
export const ACCESS_FLUSH_WAIT = 5_000; // ms
/** Sockets one principal may hold on one page, and sockets on one page. */
export const MAX_SOCKETS_PER_PERSON_PAGE = 16;
export const MAX_SOCKETS_PER_PAGE = 500;
/** How long [`stop`] waits for every room to store what it accepted. */
export const STOP_FLUSH_WAIT = 5_000; // ms

/** What docs keeps about a socket beyond the shared fields: how its caller came in. */
type DocsPeer = LivePeer<Level, Origin>;

const DOCS: LiveKind<Level, Origin, DocsStore> = {
  log,
  maxPerPerson: MAX_SOCKETS_PER_PERSON_PAGE,
  maxPerDocument: MAX_SOCKETS_PER_PAGE,
  rooms: (st) => rooms(st),
  writes: (level) => Level.ge(level, Level.Edit),
  recheck: (st, now, p, page) => levelNow(st, now, p, page),
  tooMany: () => tooManySockets(),
};

/** The live state of one server: the rooms, the open sockets and the shutdown signal. */
export class Live extends shared.LiveSockets<Level, Origin, DocsStore> {
  constructor() {
    super(DOCS);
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
  return l.roomsOr(() => {
    const store = new DocsStore(db).serving(state);
    // Whoever closes the pool (the server's stop, a test) lets the rooms store their queues first.
    // A write stored then derives, and a derive whose caller stopped waiting still writes the page: they end too.
    db.beforeClose(async () => {
      store.stopDerives();
      await stop(state);
      await drainCompletions(state, DERIVE_CLOSE_WAIT);
      await store.derive().waitIdle(DERIVE_CLOSE_WAIT);
    });
    return Rooms.withLoads(store, roomLoads(state));
  });
}

/** How long the pool's close waits for derives still running (ms). */
export const DERIVE_CLOSE_WAIT = 5_000;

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

function notWebSocket(): OmzError {
  return OmzError.badRequest("docs_not_websocket", "expected a WebSocket upgrade");
}

/** `GET /api/v1/docs/pages/{id}/live`. */
export async function upgrade(c: Context<OmzEnv>, st: AppState): Promise<Response> {
  // Resolve Actor, Path, headers, and query before checking the WebSocket handshake result.
  const actor = shared.actorOrAnonymous(c);
  // Read before the access check: an access change after it is checked again when the socket registers.
  const mark = live(st).accessMark();
  const id = pathUuid(c, "id");
  const headers = c.req.raw.headers;
  const q = queryParams(c, SocketQuery.schema);
  const handshake = shared.isHandshake(c);
  // The request signal cancels waits when the client disconnects.
  const gone = c.req.raw.signal;
  const origin = Origin.Direct;
  // The caller's principals are read beside the origin check; a refused origin still answers first.
  const resolving = Caller.resolve(st, actor, origin);
  resolving.catch(() => undefined);
  await checkOrigin(st, headers);
  gone.throwIfAborted();
  const caller = await resolving;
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
  const peer: DocsPeer = {
    conn: newId(),
    who: caller.personId(),
    actor,
    cred: shared.credential(headers),
    level,
    writable: { value: Level.ge(level, Level.Edit) },
    extra: origin,
  };
  return shared.accept(c, st, live(st), {
    id,
    room: r,
    peer,
    author: author(caller),
    identity: { id: caller.personId(), agent: null },
    ack: SocketQuery.wantsAck(q),
    mark,
    notWebSocket,
  });
}

/** Who the update log attributes a caller's writes to. */
export function author(c: Caller): Author {
  return { person: c.personId(), api_key: c.apiKeyId(), via_agent: c.viaAgent() };
}

// A cookie rides along on any cross-site WebSocket: without a Bearer header the Origin must be one of ours.
async function checkOrigin(st: AppState, headers: Headers): Promise<void> {
  await shared.checkOrigin(headers, () => ownOrigins(st), badOrigin);
}

/** The origins the server's pages are served from, read now: the stored public URL, then the configured domain. */
export async function ownOrigins(st: AppState): Promise<string[]> {
  return shared.ownOrigins(st, PUBLIC_URL_SETTING, log);
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// The page must still be visible to the caller, at the same level.
async function levelNow(st: AppState, now: Actor, p: DocsPeer, page: string): Promise<Verdict<Level>> {
  let c: Caller;
  try {
    c = await Caller.resolveFresh(st, now, p.extra);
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

/**
 * Re-checks the sockets of `pages` (every socket when null) before returning. `signal`: the request's
 * (`c.req.raw.signal`); a caller gone ends the lock and store waits as axum's dropped handler future did (rejecting
 * with its reason). The sweep passes none: Rust's sweep task is spawned and selects only its sleep.
 */
export async function recheck(st: AppState, pages: readonly string[] | null, signal?: AbortSignal): Promise<void> {
  await shared.recheck(st, live(st), pages, signal);
}

/**
 * After an access change on `pages` commits: sockets re-checked and loaded rooms fenced; true = not all stored
 * within [`ACCESS_FLUSH_WAIT`]. `signal`: the request's, as in [`recheck`].
 */
export async function accessChanged(st: AppState, pages: readonly string[], signal?: AbortSignal): Promise<boolean> {
  return shared.accessChanged(st, live(st), pages, ACCESS_FLUSH_WAIT, signal);
}

/**
 * After `pages` went to the trash: their sockets stop writing, what their rooms accepted is stored (at most
 * [`ACCESS_FLUSH_WAIT`]), then the sockets close 4404. Runs to its end even when the caller is gone.
 */
export async function pagesGone(st: AppState, pages: readonly string[]): Promise<void> {
  await shared.documentsGone(live(st), pages, ACCESS_FLUSH_WAIT);
}

/** After `pages` were deleted for good: their rooms close and drop what they queued, their sockets close 4404. */
export function pagesPurged(st: AppState, pages: readonly string[]): void {
  shared.documentsDeleted(live(st), pages);
}

/** Re-checks the sockets of these people (their principals or sessions changed). `signal` as in [`recheck`]. */
export async function recheckPeople(st: AppState, people: readonly string[], signal?: AbortSignal): Promise<void> {
  await shared.recheckPeople(st, live(st), people, signal);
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
