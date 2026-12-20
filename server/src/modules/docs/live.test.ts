import { describe, expect, test } from "bun:test";

import type { ServerWebSocket } from "bun";
import * as encoding from "lib0/encoding";
import * as Y from "yjs";

import { Actor, AppState, Config, MIGRATOR, newId, runMigrations, websocket } from "../../core/index.ts";
import { TempDb, fixedAuthenticator, moduleApp, spec, testState } from "../../core/testing.ts";
import { spec as identitySpec } from "../identity/index.ts";
import { spec as peopleSpec } from "../people/index.ts";
import { Level } from "./caller.ts";
import * as grants from "./db/grants.ts";
import { spec as docsSpec } from "./index.ts";
import {
  ACCESS_FLUSH_WAIT,
  accessChanged,
  credential,
  live,
  MAX_SOCKETS_PER_PAGE,
  MAX_SOCKETS_PER_PERSON_PAGE,
  ownOrigins,
  rooms,
  routes,
  sameOrigin,
  samePrincipal,
  stop,
  SWEEP_EVERY,
} from "./live.ts";
import { personKey } from "./principals.ts";
import type { DocRoom, DocsStore } from "./room/store.ts";
import { Conn, type Peer, serve } from "./room/ws.ts";
import { ROOM_LOAD_PERMITS } from "./room/index.ts";
import { rooms as driveRooms } from "../drive/rooms/index.ts";

const PAGE = "0190f5b2-6c1a-7d3e-8a4b-0123456789ab";

interface ErrorJson {
  error: { code: string; message: string; hint: string };
}

function app(config?: Config) {
  const docs = { ...spec("docs", true), routes };
  const state = testState([docs], {
    authenticator: fixedAuthenticator(Actor.user({ id: crypto.randomUUID(), email: "a@example.com", roles: [] })),
    ...(config === undefined ? {} : { config }),
  });
  return { state, app: moduleApp(state) };
}

describe("live", () => {
  test("origins match on scheme, host and port", () => {
    expect(sameOrigin("https://Docs.Example.org", "https://docs.example.org")).toBe(true);
    expect(sameOrigin("https://docs.example.org/wiki/", "https://docs.example.org:443")).toBe(true);
    expect(sameOrigin("https://docs.example.org", "http://docs.example.org")).toBe(false);
    expect(sameOrigin("https://docs.example.org", "https://docs.example.org:8443")).toBe(false);
    expect(sameOrigin("https://docs.example.org", "https://evil.example")).toBe(false);
    expect(sameOrigin("not a url", "https://docs.example.org")).toBe(false);
    expect(sameOrigin("https://docs.example.org", "null")).toBe(false);
    expect(sameOrigin("data:text/plain,x", "data:text/plain,x")).toBe(false);
  });

  test("the same principal is the same user or the same key", () => {
    const ada = Actor.user({ id: "a", email: "a@x", roles: [] });
    expect(samePrincipal(ada, Actor.user({ id: "a", email: "other@x", roles: ["admin"] }))).toBe(true);
    expect(samePrincipal(ada, Actor.user({ id: "b", email: "a@x", roles: [] }))).toBe(false);
    const key = Actor.apiKey({ key_id: "k", owner: "a", scopes: [] });
    expect(samePrincipal(key, Actor.apiKey({ key_id: "k", owner: "b", scopes: ["docs:read"] }))).toBe(true);
    expect(samePrincipal(key, ada)).toBe(false);
    expect(samePrincipal(Actor.anonymous(), Actor.anonymous())).toBe(false);
  });

  test("a socket keeps only its credential headers", () => {
    const kept = credential(
      new Headers({ authorization: "Bearer t", cookie: "omz_session=s", origin: "https://x", "user-agent": "u" }),
    );
    expect([...kept.entries()]).toEqual([
      ["authorization", "Bearer t"],
      ["cookie", "omz_session=s"],
    ]);
  });

  test("the caps and the sweep period", () => {
    expect(MAX_SOCKETS_PER_PERSON_PAGE).toBe(16);
    expect(MAX_SOCKETS_PER_PAGE).toBe(500);
    expect(SWEEP_EVERY).toBe(30_000);
    const { state } = app();
    const l = live(state);
    expect(live(state)).toBe(l);
    expect(l.sweepEvery()).toBe(SWEEP_EVERY);
    l.setSweepEvery(0);
    expect(l.sweepEvery()).toBe(1);
    expect(l.sockets()).toBe(0);
  });

  test("the server's own origins: the configured domain without a database", async () => {
    const config = Config.default();
    config.domain = "docs.example.org";
    const { state } = app(config);
    expect(await ownOrigins(state)).toEqual(["https://docs.example.org"]);
    expect(await ownOrigins(app().state)).toEqual([]);
  });

  test("a cookie socket from another origin is refused before anything is read", async () => {
    const config = Config.default();
    config.domain = "docs.example.org";
    const { app: a } = app(config);
    const path = `/api/v1/docs/pages/${PAGE}/live`;
    // Not a WebSocket request either. The handler checks the origin first and the WebSocket handshake last.
    const foreign = await a.request(path, { headers: { origin: "https://evil.example", cookie: "s=1" } });
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toEqual({
      error: {
        code: "docs_bad_origin",
        message: "a session WebSocket must come from this server's own pages",
        hint: "Send Authorization: Bearer <session or key> from apps (the desktop relay); cookies only work same-origin.",
      },
    });
    const none = await a.request(path);
    expect(none.status).toBe(403);
    const badId = await a.request("/api/v1/docs/pages/nope/live?ack=1&ack=1");
    expect(badId.status).toBe(400);
    const badIdError = ((await badId.json()) as ErrorJson).error;
    expect([badIdError.code, badIdError.message]).toEqual(["bad_request", expect.stringMatching(/\bid\b/)]);
  });

  // axum ran `Query<SocketQuery>` after `Path` and before the handler. A repeated `ack` is 400 before the origin
  // check or any access check.
  test("a repeated ack is refused before the origin check", async () => {
    const config = Config.default();
    config.domain = "docs.example.org";
    const { app: a } = app(config);
    const path = `/api/v1/docs/pages/${PAGE}/live`;
    const dup = await a.request(`${path}?ack=1&ack=1`, { headers: { origin: "https://evil.example", cookie: "s=1" } });
    expect(dup.status).toBe(400);
    expect(((await dup.json()) as ErrorJson).error.code).toBe("bad_request");
    const other = await a.request(`${path}?ack=1&x=1&x=2`, { headers: { origin: "https://evil.example" } });
    expect(other.status).toBe(403); // unknown keys are ignored, repeated or not
  });
});

// On PostgreSQL (OMZ_TEST_DATABASE_URL; returns early when unset): what a socket holds is released with it.

const ADA = "018f0000-0000-7000-8000-000000000a0a";

interface LiveKit {
  state: AppState;
  page: string;
  url: string;
  token: string;
}

async function withLive(body: (kit: LiveKit) => Promise<void>): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) {
    return;
  }
  const specs = [identitySpec(), peopleSpec(), docsSpec()];
  const token = `omz_s_${newId()}`;
  const actor = Actor.user({ id: ADA, email: "ada@example.org", roles: ["docs:read", "docs:write"] });
  const state = new AppState(Config.default(), specs, (_st, headers) =>
    Promise.resolve(headers.get("authorization") === `Bearer ${token}` ? actor : Actor.anonymous()),
  );
  let server: ReturnType<typeof Bun.serve> | null = null;
  try {
    const db = await temp.connect();
    await runMigrations(db.sql, [MIGRATOR, ...specs.flatMap((m) => (m.migrations === null ? [] : [m.migrations]))]);
    await db.sql.unsafe("INSERT INTO omz.people (id, email, name) VALUES ($1, 'ada@example.org', 'Ada')", [ADA]);
    const acl = await grants.newAcl(db.sql, [[personKey(ADA), Level.Edit]], null);
    const [space] = await db.sql.unsafe<{ id: string }[]>(
      "INSERT INTO omz.docs_spaces (key, name, kind, acl_id) VALUES ('LIVE', 'live', 'team', $1) RETURNING id",
      [acl],
    );
    const [page] = await db.sql.unsafe<{ id: string }[]>(
      "INSERT INTO omz.docs_pages (space_id, position, acl_id, title) VALUES ($1, 'a', $2, 'Live') RETURNING id",
      [space!.id, acl],
    );
    await state.attachDb(db);
    state.setMembership(() => Promise.resolve({ email: "", groups: [] }));
    const docsApp = moduleApp(state, [docsSpec()]);
    // the env every server passes: `{ server, … }` (core/ws.ts)
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req, srv) => docsApp.fetch(req, { server: srv }),
      websocket,
    });
    const url = `ws://127.0.0.1:${server.port}/api/v1/docs/pages/${page!.id}/live`;
    await body({ state, page: page!.id, url, token });
  } finally {
    await stop(state);
    await server?.stop(true);
    await state.dbIfAttached()?.close();
    await temp.drop();
  }
}

/** A client socket that keeps what it heard (frames, the close). */
class Sock {
  readonly ws: WebSocket;
  readonly frames: Uint8Array[] = [];
  opened = false;
  closed: number | null = null;

  constructor(url: string, token: string) {
    // Bun's client takes request headers (the desktop relay sends the Bearer the same way).
    this.ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as unknown as string[]);
    this.ws.binaryType = "arraybuffer";
    this.ws.addEventListener("open", () => {
      this.opened = true;
    });
    this.ws.addEventListener("message", (e) => {
      if (e.data instanceof ArrayBuffer) {
        this.frames.push(new Uint8Array(e.data));
      }
    });
    this.ws.addEventListener("close", (e) => {
      this.closed = e.code;
    });
  }

  /** The count acknowledgements heard (custom message 102). */
  counts(): number[] {
    return this.frames.filter((f) => f[0] === 102).map((f) => f[2] ?? -1);
  }
}

async function until(f: () => boolean, ms = 10_000): Promise<void> {
  const end = performance.now() + ms;
  while (!f()) {
    if (performance.now() > end) {
      throw new Error("timed out");
    }
    await Bun.sleep(5);
  }
}

function update(doc: Y.Doc, text: string): Uint8Array {
  const before = Y.encodeStateVector(doc);
  doc.getText("qa").insert(0, text);
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, 0);
  encoding.writeVarUint(enc, 2);
  encoding.writeVarUint8Array(enc, Y.encodeStateAsUpdate(doc, before));
  return encoding.toUint8Array(enc);
}

interface RoomInsides {
  tx: { receiverCount(): number };
  durable: { receiverCount(): number; shared: { waiters: unknown[] } };
}

describe("live on PostgreSQL", () => {
  test("Docs and Drive rooms of one server share one set of room-load permits", async () => {
    await withLive(async ({ state }) => {
      const permits = rooms(state).loadPermits();
      expect(driveRooms(state).loadPermits()).toBe(permits);
      expect(permits.capacity()).toBe(ROOM_LOAD_PERMITS);
    });
  });

  test("a plain request is refused as no upgrade, after the access check", async () => {
    await withLive(async ({ url, token }) => {
      const http = url.replace("ws://", "http://");
      const res = await fetch(http, { headers: { authorization: `Bearer ${token}` } });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: {
          code: "docs_not_websocket",
          message: expect.any(String) as unknown as string,
          hint: expect.any(String) as unknown as string,
        },
      });
      // Error precedence: axum runs the extractors in argument order, then the handler body in its order.
      // A page out of reach is 404 before "not a WebSocket". The Caller refuses a stranger before either.
      // A bad id wins over everything.
      const other = await fetch(http.replace(/pages\/[^/]+/, `pages/${newId()}`), {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(other.status).toBe(404);
      const stranger = await fetch(http.replace(/pages\/[^/]+/, `pages/${newId()}`), {
        headers: { authorization: "Bearer nobody" },
      });
      expect(stranger.status).toBe(403);
      expect(((await stranger.json()) as ErrorJson).error.code).toBe("docs_verified_required");
      const badId = await fetch(`${http.replace(/pages\/[^/]+/, "pages/nope")}?ack=1&ack=1`, {
        headers: { cookie: "omz_session=x", origin: "https://evil.example" },
      });
      expect(badId.status).toBe(400);
      const badIdError = ((await badId.json()) as ErrorJson).error;
      expect([badIdError.code, badIdError.message]).toEqual(["bad_request", expect.stringMatching(/\bid\b/)]);
    });
  }, 60_000);

  test("200 sockets opened and closed leave no registration, room seat, subscription or permit behind", async () => {
    await withLive(async ({ state, page, url, token }) => {
      const l = live(state);
      const doc = new Y.Doc();
      let stored = 0;
      for (let wave = 0; wave < 13; wave += 1) {
        const n = wave === 12 ? 200 - 12 * MAX_SOCKETS_PER_PERSON_PAGE : MAX_SOCKETS_PER_PERSON_PAGE;
        const socks = Array.from({ length: n }, (_, i) => new Sock(`${url}${i % 2 === 0 ? "?ack=1" : ""}`, token));
        if (wave % 4 === 3) {
          // closed by the client before (or as) it opens
          for (const s of socks) s.ws.close();
          await until(() => socks.every((s) => s.closed !== null));
          // the server lets go of them too (the next wave would hit the cap otherwise)
          await until(() => l.sockets() === 0);
          continue;
        }
        await until(() => socks.every((s) => s.frames.length > 0));
        expect(l.sockets()).toBe(n);
        if (wave === 0) {
          // One socket over the cap is refused at the handshake and never registered.
          const over = new Sock(url, token);
          await until(() => over.closed !== null);
          expect(over.opened).toBe(false);
          expect(l.sockets()).toBe(n);
        }
        if (wave % 3 === 0) {
          const writer = socks[0]!;
          writer.ws.send(update(doc, `wave ${wave}`));
          stored += 1;
          await until(() => writer.counts().includes(1));
        }
        if (wave % 2 === 1) {
          // closed by the server: everyone in the room is kicked
          rooms(state).peek(page)!.kick(null, 4409, "access level changed");
          await until(() => socks.every((s) => s.closed !== null));
          expect(new Set(socks.map((s) => s.closed))).toEqual(new Set([4409]));
        } else {
          for (const s of socks) s.ws.close();
          await until(() => socks.every((s) => s.closed !== null));
        }
        await until(() => l.sockets() === 0);
      }
      await until(() => l.sockets() === 0 && (rooms(state).peek(page)?.peerCount() ?? 0) === 0);
      const r = rooms(state).peek(page)!;
      const insides = r as unknown as RoomInsides;
      expect(insides.tx.receiverCount()).toBe(0);
      expect(insides.durable.receiverCount()).toBe(0);
      // a closed socket's pending wait on the stored counter is gone too (not left until the next store)
      expect(insides.durable.shared.waiters.length).toBe(0);
      expect(rooms(state).loadPermits().available()).toBe(rooms(state).loadPermits().capacity());
      expect(stored).toBeGreaterThan(0);
      await r.waitFlushed(5_000);
      expect(rooms(state).evictNow(page)).toBe(true);
    });
  }, 120_000);
});

// Waits a gone caller ends (axum dropped the handler's future) and waits nothing ends (the socket task's own).

/** What a test reaches inside a room: its lock, its waits on the stored counter. */
interface Locks {
  doc: { write(): Promise<{ release(): void }>; queue: unknown[] };
  durableWaiters: Set<unknown>;
}

function locks(r: DocRoom): Locks {
  return r as unknown as Locks;
}

/** Collects what the server logs (core's logger writes to stderr) until `restore()`. */
function captureLogs(): { lines: string[]; restore(): void } {
  const real = process.stderr.write;
  const lines: string[] = [];
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    lines.push(String(chunk));
    return (real as (...a: unknown[]) => boolean).call(process.stderr, chunk, ...rest);
  }) as typeof process.stderr.write;
  return {
    lines,
    restore() {
      process.stderr.write = real;
    },
  };
}

/** A server socket without a network whose peer is already gone (`Conn.ended`). */
class GoneSocket {
  readyState = 3;
  sendBinary(): number {
    return 0;
  }
  ping(): number {
    return 0;
  }
  getBufferedAmount(): number {
    return 0;
  }
  close(): void {}
  terminate(): void {}
}

function gonePeer(r: DocRoom): { conn: Conn; served: Promise<void> } {
  const conn = new Conn();
  conn.attach(new GoneSocket() as unknown as ServerWebSocket<unknown>);
  const p: Peer<DocsStore> = {
    room: r,
    person: newId(),
    author: { person: ADA, api_key: null, via_agent: false },
    closing: new AbortController().signal,
    writable: { value: true },
    identity: null,
    ack: true,
  };
  const served = serve(p, conn);
  conn.ended();
  return { conn, served };
}

async function settledClean(r: DocRoom): Promise<void> {
  const insides = r as unknown as RoomInsides;
  expect(r.peerCount()).toBe(0);
  // what the room still runs on its own (its writer, the derive an update starts) ends by itself
  await until(() => !r.inUse());
  expect(locks(r).doc.queue.length).toBe(0);
  expect(locks(r).durableWaiters.size).toBe(0);
  expect(insides.tx.receiverCount()).toBe(0);
  expect(insides.durable.receiverCount()).toBe(0);
}

const gone = (): DOMException => new DOMException("the client went away", "AbortError");

describe("live: client disconnect", () => {
  test("a socket gone while its greeting waits on the locked room keeps the wait (as Rust), which ends with the lock or the load deadline and leaves nothing", async () => {
    await withLive(async ({ state, page }) => {
      const r = rooms(state).get(page);
      await r.read();
      const lock = locks(r).doc;
      const w = await lock.write();
      const first = gonePeer(r);
      await until(() => lock.queue.length === 1);
      await Bun.sleep(50);
      // the socket task is still in its greeting: Rust awaits it before the read loop, nothing cancels it
      expect(r.peerCount()).toBe(1);
      expect(lock.queue.length).toBe(1);
      w.release();
      await first.served;
      await settledClean(r);

      // the load deadline ends it too: `db_busy`, logged as Rust logs a failed greeting
      rooms(state).setLoadWait(100);
      const w2 = await lock.write();
      const logs = captureLogs();
      const started = performance.now();
      try {
        await gonePeer(r).served;
      } finally {
        logs.restore();
        w2.release();
      }
      expect(performance.now() - started).toBeLessThan(5_000);
      expect(logs.lines.filter((l) => l.includes("room greeting failed")).length).toBe(1);
      await settledClean(r);
    });
  }, 60_000);

  test("a client gone while the upgrade waits on the locked room ends the handler: nothing registered, parked or logged", async () => {
    await withLive(async ({ state, page, url, token }) => {
      const r = rooms(state).get(page);
      await r.read();
      const lock = locks(r).doc;
      const w = await lock.write();
      const logs = captureLogs();
      let s: Sock;
      try {
        s = new Sock(url, token);
        await until(() => lock.queue.length === 1);
        s.ws.close(); // still connecting: the connection is dropped
        // the wait leaves the lock's queue while the lock is still held: the request's signal ended it
        await until(() => lock.queue.length === 0);
        expect(live(state).sockets()).toBe(0);
        expect(r.inUse()).toBe(false);
      } finally {
        logs.restore();
        w.release();
      }
      expect(s.opened).toBe(false);
      expect(logs.lines.filter((l) => l.includes("ERROR") || l.includes("WARN"))).toEqual([]);
      // the room is usable: a fence and a new socket go through
      await r.fence(() => {});
      const next = new Sock(url, token);
      await until(() => next.frames.length > 0);
      next.ws.close();
      await until(() => live(state).sockets() === 0 && r.peerCount() === 0);
    });
  }, 60_000);

  test("an access change whose caller is gone ends its fence and store waits at once: nothing parked, flipped or logged", async () => {
    await withLive(async ({ state, page, url, token }) => {
      const r = rooms(state).get(page);
      await r.read();
      const lock = locks(r).doc;
      const logs = captureLogs();
      try {
        // the fence waits on the room lock
        const s = new Sock(url, token);
        await until(() => s.frames.length > 0);
        const w = await lock.write();
        const caller = new AbortController();
        const fencing = accessChanged(state, [page], caller.signal);
        fencing.catch(() => {});
        await until(() => lock.queue.length === 1);
        caller.abort(gone());
        await expect(fencing).rejects.toThrow("the client went away");
        expect(lock.queue.length).toBe(0);
        w.release();
        // the socket's level did not change, so nothing was flipped or kicked either way
        await Bun.sleep(20);
        expect(s.closed).toBeNull();
        s.ws.close();
        await until(() => live(state).sockets() === 0 && r.peerCount() === 0);

        // the store waits: the writer is stalled behind a table lock
        const isLocked = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        const holder = state.db().sql.begin(async (tx) => {
          await tx.unsafe("LOCK TABLE omz.docs_page_updates IN ACCESS EXCLUSIVE MODE");
          isLocked.resolve();
          await gate.promise;
        });
        await isLocked.promise;
        const doc = new Y.Doc();
        doc.getText("qa").insert(0, "held");
        await r.applyRemote(0, Y.encodeStateAsUpdate(doc));
        const caller2 = new AbortController();
        const started = performance.now();
        const waiting = accessChanged(state, [page], caller2.signal);
        waiting.catch(() => {});
        await until(() => locks(r).durableWaiters.size === 1);
        caller2.abort(gone());
        await expect(waiting).rejects.toThrow("the client went away");
        expect(performance.now() - started).toBeLessThan(ACCESS_FLUSH_WAIT);
        expect(locks(r).durableWaiters.size).toBe(0);
        gate.resolve();
        await holder;
        await r.waitFlushed(5_000);
        // usable after: a change with its caller present waits for the store and finds it stored
        expect(await accessChanged(state, [page])).toBe(false);
        await settledClean(r);
      } finally {
        logs.restore();
      }
      // (the derive the update starts may warn about modules this test does not mount; live and the server never)
      expect(logs.lines.filter((l) => l.includes("omz_docs::live") || l.includes("request failed"))).toEqual([]);
    });
  }, 60_000);
});
