import { afterEach, describe, expect, jest, test } from "bun:test";

import type { ServerWebSocket } from "bun";
import { Hono } from "hono";
import * as encoding from "lib0/encoding";

import { OmzError, type OmzEnv, upgradeWebSocket, websocket } from "../../../core/index.ts";
import { type BroadcastSender, type WatchSender, broadcast, watch } from "../sync.ts";
import { countMessage } from "./acks.ts";
import {
  type Author,
  type AwarenessUpdate,
  type Durable,
  type Frame,
  type Gate,
  type Room,
  type RoomStore,
  Rooms,
  type StateVector,
  type Taken,
} from "./index.ts";
import {
  Conn,
  MAX_MESSAGE_BYTES,
  type Peer,
  PING_EVERY,
  READ_TIMEOUT,
  SocketQuery,
  close,
  decodeFrame,
  heldOff,
  ownStates,
  serve,
  socketEvents,
} from "./ws.ts";

/** A room that records what the socket asked of it. */
class FakeRoom {
  readonly id = "0190f5b2-6c1a-7d3e-8a4b-0123456789ab";
  readonly tx: BroadcastSender<Frame>;
  readonly durable: WatchSender<Durable>;
  taken: Uint8Array[][] = [];
  awareness: AwarenessUpdate[] = [];
  refused: [string, number][] = [];
  left: Set<number>[] = [];
  greet: Uint8Array[] = [Uint8Array.of(0, 0, 1, 0)];
  issued = 0;
  presence = new Set<number>();
  peers = 0;

  constructor() {
    const [tx, rx] = broadcast<Frame>(4);
    rx.close();
    this.tx = tx;
    const [durable, drx] = watch<Durable>({ stored: 0, abandoned: 0 });
    drx.close();
    this.durable = durable;
  }

  join() {
    this.peers += 1;
    return this.tx.subscribe();
  }

  storedRx() {
    return this.durable.subscribe();
  }

  async greeting(_ack: boolean) {
    return this.greet;
  }

  leave(_peer: number, controlled: Set<number>) {
    this.peers -= 1;
    this.left.push(new Set(controlled));
  }

  async waitFlushed(_ms: number) {}

  async takeRemote(_peer: number, _a: Author, updates: Uint8Array[], gate: Gate, _owed: StateVector): Promise<Taken> {
    if (updates.some((u) => u.length === 1 && u[0] === 0xff)) {
      throw OmzError.domain(422, "room_too_deep", "too deep", "hint");
    }
    if (!gate.value) {
      return { applied: { missing: false, added: false }, ticket: null, owed: new Map() };
    }
    this.taken.push(updates);
    this.issued += 1;
    return { applied: { missing: false, added: false }, ticket: this.issued, owed: new Map() };
  }

  drained: Uint8Array[][] = [];

  async applyRemoteGated(_peer: number, _a: Author, updates: Uint8Array[]) {
    this.drained.push(updates);
    return { missing: false, added: false };
  }

  async syncStep1() {
    return Uint8Array.of(0, 0, 1, 0);
  }

  async syncStep2(sv: StateVector) {
    return Uint8Array.of(0, 1, 1, sv.size);
  }

  hasPresence(c: number) {
    return this.presence.has(c);
  }

  applyAwareness(_peer: number, update: AwarenessUpdate, controlled: Set<number>) {
    this.awareness.push(update);
    for (const c of update.clients.keys()) {
      controlled.add(c);
    }
  }

  awarenessMessage() {
    return null;
  }

  store() {
    return {
      KIND: "page",
      DELETED: "page deleted",
      onRefused: async (_id: string, _a: Author, kind: string, bytes: number) => {
        this.refused.push([kind, bytes]);
      },
    };
  }
}

/** A server around one peer, and a client that records what it gets. */
interface Harness {
  room: FakeRoom;
  closing: AbortController;
  writable: Gate;
  url: string;
  stop(): void;
}

const servers: { stop(close?: boolean): unknown }[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) {
    s.stop(true);
  }
});

function harness(opts: { ack?: boolean; identity?: string | null; person?: string } = {}): Harness {
  const room = new FakeRoom();
  const closing = new AbortController();
  const writable: Gate = { value: true };
  const app = new Hono<OmzEnv>();
  app.get("/ws", (c) => {
    const conn = new Conn();
    const p: Peer = {
      room: room as unknown as Room,
      person: opts.person ?? "conn-1",
      author: { person: "p1", api_key: null, via_agent: false },
      closing: closing.signal,
      writable,
      identity: opts.identity === undefined || opts.identity === null ? null : { id: opts.identity, agent: null },
      ack: opts.ack ?? false,
    };
    return upgradeWebSocket(
      c,
      socketEvents(
        conn,
        () => void serve(p, conn),
        () => {},
      ),
    );
  });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req, srv) => app.fetch(req, srv), websocket });
  servers.push(server);
  return { room, closing, writable, url: `ws://127.0.0.1:${server.port}/ws`, stop: () => server.stop(true) };
}

class Client {
  frames: Uint8Array[] = [];
  closed: { code: number; reason: string } | null = null;
  readonly ws: WebSocket;
  readonly opened: Promise<void>;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.binaryType = "arraybuffer";
    this.opened = new Promise((resolve) => this.ws.addEventListener("open", () => resolve()));
    this.ws.addEventListener("message", (e) => {
      if (e.data instanceof ArrayBuffer) {
        this.frames.push(new Uint8Array(e.data));
      }
    });
    this.ws.addEventListener("close", (e) => {
      this.closed = { code: e.code, reason: e.reason };
    });
  }

  async until(f: () => boolean, ms = 5_000): Promise<void> {
    const end = performance.now() + ms;
    while (!f()) {
      if (performance.now() > end) {
        throw new Error("timed out");
      }
      await Bun.sleep(5);
    }
  }

  async frame(n: number): Promise<Uint8Array> {
    await this.until(() => this.frames.length > n);
    return this.frames[n] as Uint8Array;
  }

  async close(): Promise<{ code: number; reason: string }> {
    await this.until(() => this.closed !== null);
    return this.closed as { code: number; reason: string };
  }
}

function awarenessFrame(entries: [number, number, string][]): Uint8Array {
  const inner = encoding.createEncoder();
  encoding.writeVarUint(inner, entries.length);
  for (const [client, clock, json] of entries) {
    encoding.writeVarUint(inner, client);
    encoding.writeVarUint(inner, clock);
    encoding.writeVarString(inner, json);
  }
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, 1);
  encoding.writeVarUint8Array(e, encoding.toUint8Array(inner));
  return encoding.toUint8Array(e);
}

function updateFrame(...updates: Uint8Array[]): Uint8Array {
  const e = encoding.createEncoder();
  for (const u of updates) {
    encoding.writeVarUint(e, 0);
    encoding.writeVarUint(e, 2);
    encoding.writeVarUint8Array(e, u);
  }
  return encoding.toUint8Array(e);
}

const q = (fields: Record<string, string>) => SocketQuery.schema.parse(fields);

/** A server socket without a network, for tests that move fake time: what was written, pinged and closed. */
class FakeSocket {
  readyState = 1;
  sent: Uint8Array[] = [];
  pings = 0;
  closed: [number, string] | null = null;

  constructor(private readonly conn: Conn) {}

  sendBinary(bytes: Uint8Array): number {
    this.sent.push(bytes);
    return bytes.length;
  }

  ping(): number {
    this.pings += 1;
    return 1;
  }

  getBufferedAmount(): number {
    return 0;
  }

  // Bun runs the close handler inside `close()`.
  close(code: number, reason: string): void {
    this.closed = [code, reason];
    this.readyState = 3;
    this.conn.ended();
  }

  terminate(): void {
    this.readyState = 3;
  }
}

function fakePeer(room: FakeRoom, closing = new AbortController()): Peer {
  return {
    room: room as unknown as Room,
    person: "conn-1",
    author: { person: "p1", api_key: null, via_agent: false },
    closing: closing.signal,
    writable: { value: true },
    identity: null,
    ack: false,
  };
}

async function waitUntil(f: () => boolean, ms = 5_000): Promise<void> {
  const end = performance.now() + ms;
  while (!f()) {
    if (performance.now() > end) {
      throw new Error("timed out");
    }
    await Bun.sleep(5);
  }
}

/** Moves fake time by `ms`, then lets every promise that became ready run. */
async function advance(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms);
  for (let i = 0; i < 50; i += 1) {
    await Promise.resolve();
  }
}

/** Moves fake time 1 ms at a time (at most 5) until `f` holds: a close takes a few turns once it is due. */
async function advanceUntil(f: () => boolean): Promise<void> {
  for (let i = 0; i < 5 && !f(); i += 1) {
    await advance(1);
  }
}

/** Counts the timers set and not yet fired or cleared (a leak check). */
function spyTimers(): { live: Set<unknown>; restore(): void } {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const live = new Set<unknown>();
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const handle: unknown = realSet(
      (...a: unknown[]) => {
        live.delete(handle);
        fn(...a);
      },
      ms,
      ...args,
    );
    live.add(handle);
    return handle;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((handle: unknown) => {
    live.delete(handle);
    realClear(handle as ReturnType<typeof setTimeout>);
  }) as typeof clearTimeout;
  return {
    live,
    restore() {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
    },
  };
}

function ok(bytes: number[]) {
  const d = decodeFrame(Uint8Array.from(bytes));
  if (!d.ok) throw d.error;
  return d.messages;
}

/** An unsigned varint of any size (lib0 writes numbers only up to 2^53). */
function varBig(n: bigint): number[] {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80n) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

/** The refused frame's status, error code and message (null when the frame decodes). */
function bad(bytes: number[]) {
  const d = decodeFrame(Uint8Array.from(bytes));
  return d.ok ? null : [d.error.status(), d.error.code, d.error.message];
}

const UNDECODABLE = "undecodable message: ";

interface ErrorJson {
  error: { code: string; message: string; hint: string };
}

describe("ws", () => {
  test("socket bounds are mebibytes", () => {
    expect(MAX_MESSAGE_BYTES).toBe(8 * 1024 * 1024);
    expect(PING_EVERY).toBe(30_000);
    expect(READ_TIMEOUT).toBe(90_000);
    expect(close.LEVEL_CHANGED).toBe(4409);
    expect(close.PAGE_FULL).toBe(4413);
  });

  test("a held room answers 423 with retry after", async () => {
    const res = heldOff("rows need repair");
    expect(res.status).toBe(423);
    expect(res.headers.get("retry-after")).toBe("300");
    expect(((await res.json()) as ErrorJson).error.code).toBe("room_held");
  });

  test("the ack option takes 1 or true", () => {
    // A repeated `ack` is core's `queryParams` (400 duplicate field). live.test.ts covers it on the route.
    expect(q({ ack: "1" })).toEqual({ ack: "1" });
    expect(q({ ack: "" })).toEqual({ ack: "" });
    expect(SocketQuery.wantsAck(q({ ack: "1" }))).toBe(true);
    expect(SocketQuery.wantsAck({ ack: "true" })).toBe(true);
    expect(SocketQuery.wantsAck({ ack: "yes" })).toBe(false);
    expect(SocketQuery.wantsAck({ ack: "" })).toBe(false);
    expect(SocketQuery.wantsAck({ ack: null })).toBe(false);
    expect(q({ x: "2" })).toEqual({ ack: null });
    expect(SocketQuery.default()).toEqual({ ack: null });
  });

  test("frames decode as yrs reads them", () => {
    expect(ok([])).toEqual([]);
    expect(ok([0, 0, 3, 1, 5, 7])).toEqual([{ kind: "sync", step: "step1", sv: new Map([[5, 7]]) }]);
    expect(ok([0, 2, 2, 9, 9, 3])).toEqual([
      { kind: "sync", step: "update", update: Uint8Array.of(9, 9) },
      { kind: "awarenessQuery" },
    ]);
    // A message cut short ends the frame quietly; the ones before it count.
    expect(ok([3, 0, 2, 5, 1])).toEqual([{ kind: "awarenessQuery" }]);
    expect(ok([2, 1])).toEqual([{ kind: "auth", reason: null }]);
    expect(ok([2, 0, 2, 0x68, 0x69])).toEqual([{ kind: "auth", reason: "hi" }]);
    expect(ok([102, 1, 0])).toEqual([{ kind: "custom", tag: 102, data: Uint8Array.of(0) }]);
    // An unknown sync step, a message type past a byte and a state that is not UTF-8 refuse the frame.
    const unexpected = `${UNDECODABLE}while reading, an unexpected value was found`;
    expect(bad([0, 7, 0])).toEqual([400, "docs_bad_update", unexpected]);
    expect(bad([0x80, 0x02])).toEqual([400, "docs_bad_update", `${UNDECODABLE}failed to decode variable length integer`]);
    expect(bad([1, 5, 1, 1, 1, 1, 0xff])).toEqual([400, "docs_bad_update", unexpected]);
    // A state vector that declares more entries than this machine can allocate refuses the frame.
    const memory = `${UNDECODABLE}failed to allocate memory: memory allocation failed because`;
    expect(bad([0, 0, 5, 0xff, 0xff, 0xff, 0xff, 0x0f])).toEqual([
      400,
      "docs_bad_update",
      `${memory} the memory allocator returned an error`,
    ]);
    // An awareness update whose length overflows the map's capacity refuses the frame.
    const many = varBig(1n << 62n);
    expect(bad([1, many.length, ...many])).toEqual([
      400,
      "docs_bad_update",
      `${memory} the computed capacity exceeded the collection's maximum`,
    ]);
    // A client id keeps its low 53 bits, as yrs's `ClientID::new` does in a release build.
    const big = varBig((1n << 53n) + 5n);
    expect(ok([0, 0, 1 + big.length + 1, 1, ...big, 7])).toEqual([{ kind: "sync", step: "step1", sv: new Map([[5, 7]]) }]);
    const awareness = ok([1, 1 + big.length + 3, 1, ...big, 1, 1, 0x7b])[0];
    expect(awareness?.kind === "awareness" ? [...awareness.update.clients.keys()] : null).toEqual([5]);
    // A client id whose var-int passes 2^53 before its last byte is read, and keeps its low 53 bits.
    const huge = varBig((1n << 60n) - 1n);
    expect(ok([0, 0, 1 + huge.length + 1, 1, ...huge, 7])).toEqual([
      { kind: "sync", step: "step1", sv: new Map([[2 ** 53 - 1, 7]]) },
    ]);
    // A clock at or above 2^32 wraps at 32 bits, as yrs's `read_var_u32` does.
    const clock = varBig((1n << 32n) + 1n);
    expect(ok([0, 0, 2 + clock.length, 1, 5, ...clock])).toEqual([{ kind: "sync", step: "step1", sv: new Map([[5, 1]]) }]);
    // A var-int longer than 70 bits refuses the frame.
    expect(bad([0, 0, 14, 1, ...Array<number>(11).fill(0x80), 1, 7])).toEqual([
      400,
      "docs_bad_update",
      `${UNDECODABLE}failed to decode variable length integer`,
    ]);
  });

  test("pinned presence keeps only the socket's own, well-formed states", () => {
    const update: AwarenessUpdate = {
      clients: new Map([
        [1, { clock: 1, json: '{"user":{"id":"me","name":"A"},"agent":{"id":"x"},"cursor":null}' }],
        [2, { clock: 1, json: '{"user":{"id":"someone else"}}' }],
        [3, { clock: 1, json: "null" }],
        [4, { clock: 1, json: "[1]" }],
        [5, { clock: 1, json: "null" }],
        [6, { clock: 1, json: '{"user":{"id":"me"}}' }],
        [7, { clock: 1, json: `{"user":{"id":"me"},"pad":"${"x".repeat(8192)}"}` }],
        [8, { clock: 1, json: '{"user":{"id":"me"},"cursor":{"anchor":{"tname":"t"}}}' }],
      ]),
    };
    const out = ownStates(update, { id: "me", agent: null }, new Set([5]), (c) => c === 6);
    expect([...out.clients.keys()]).toEqual([1, 5]);
    expect(out.clients.get(1)?.json).toBe('{"cursor":null,"user":{"id":"me","name":"A"}}');
    const open: AwarenessUpdate = { clients: new Map([[9, { clock: 2, json: "[1]" }], [10, { clock: 2, json: '{"b":1, "a":2}' }]]) };
    const kept = ownStates(open, null, new Set(), () => false);
    expect([...kept.clients.keys()]).toEqual([10]);
    expect(kept.clients.get(10)?.json).toBe('{"b":1, "a":2}');
  });

  test("an ack socket hears the count first, then the greeting, then counts of what is stored", async () => {
    const h = harness({ ack: true });
    const c = new Client(h.url);
    expect([...(await c.frame(0))]).toEqual([...countMessage(0)]);
    expect([...(await c.frame(1))]).toEqual([0, 0, 1, 0]);
    c.ws.send(updateFrame(Uint8Array.of(1), Uint8Array.of(2)));
    c.ws.send(Uint8Array.of(0, 0, 3, 1, 5, 7));
    expect([...(await c.frame(2))]).toEqual([0, 1, 1, 1]);
    await c.until(() => h.room.taken.length === 1);
    expect(h.room.taken[0]?.map((u) => [...u])).toEqual([[1], [2]]);
    h.room.durable.sendReplace({ stored: 1, abandoned: 0 });
    expect([...(await c.frame(3))]).toEqual([102, 1, 2]);
    c.ws.close();
    await c.close();
  });

  test("text frames are ignored and a message over the limit closes 1009", async () => {
    const h = harness();
    const c = new Client(h.url);
    await c.frame(0);
    c.ws.send("hello");
    c.ws.send(Uint8Array.of(0, 0, 1, 0));
    expect([...(await c.frame(1))]).toEqual([0, 1, 1, 0]);
    c.ws.send(new Uint8Array(MAX_MESSAGE_BYTES + 1));
    expect(await c.close()).toEqual({ code: 1009, reason: "message too big" });
  });

  test("an undecodable frame closes 1007 and is reported; a refused update closes 1008", async () => {
    const h = harness();
    const c = new Client(h.url);
    await c.frame(0);
    c.ws.send(Uint8Array.of(0, 7, 0));
    expect(await c.close()).toEqual({ code: 1007, reason: "invalid message" });
    await c.until(() => h.room.refused.length === 1);
    expect(h.room.refused).toEqual([["invalid_message", 3]]);
    const d = new Client(h.url);
    await d.frame(0);
    d.ws.send(updateFrame(Uint8Array.of(0xff)));
    expect(await d.close()).toEqual({ code: 1008, reason: "room_too_deep" });
    await d.until(() => h.room.refused.length === 2);
    expect(h.room.refused[1]).toEqual(["room_too_deep", 1]);
  });

  test("kicks close their target only; shutdown closes 1001 after the last count", async () => {
    const h = harness({ ack: true, person: "conn-a" });
    const c = new Client(h.url);
    await c.frame(1);
    h.room.tx.send({ kind: "Kick", person: "conn-b", spare: 0, code: 4409, reason: "access level changed" });
    h.room.tx.send({ kind: "Data", origin: 999, bytes: Uint8Array.of(0, 2, 1, 7), echo: false });
    expect([...(await c.frame(2))]).toEqual([0, 2, 1, 7]);
    c.ws.send(updateFrame(Uint8Array.of(3)));
    await c.until(() => h.room.taken.length === 1);
    setTimeout(() => h.room.durable.sendReplace({ stored: 1, abandoned: 0 }), 50);
    h.closing.abort();
    expect(await c.close()).toEqual({ code: 1001, reason: "server shutting down" });
    expect([...(c.frames.at(-1) as Uint8Array)]).toEqual([102, 1, 1]);
    const d = new Client(harness({ person: "conn-a" }).url);
    await d.frame(0);
    const h2 = harness({ person: "conn-a" });
    const e = new Client(h2.url);
    await e.frame(0);
    h2.room.tx.send({ kind: "Kick", person: "conn-a", spare: 0, code: 4403, reason: "access revoked" });
    expect(await e.close()).toEqual({ code: 4403, reason: "access revoked" });
    d.ws.close();
  });

  test("pinned awareness reaches the room rewritten; a slow peer closes 1013", async () => {
    const h = harness({ identity: "me" });
    const c = new Client(h.url);
    await c.frame(0);
    c.ws.send(awarenessFrame([[42, 1, '{"z":0,"user":{"id":"me"},"agent":1}']]));
    await c.until(() => h.room.awareness.length === 1);
    expect(h.room.awareness[0]?.clients.get(42)?.json).toBe('{"user":{"id":"me"},"z":0}');
    for (let i = 0; i < 64; i += 1) {
      h.room.tx.send({ kind: "Data", origin: 0, bytes: Uint8Array.of(0, 2, 0), echo: false });
    }
    expect((await c.close()).code).toBe(1013);
    await c.until(() => h.room.left.length === 1);
    expect([...(h.room.left[0] as Set<number>)]).toEqual([42]);
    expect(h.room.peers).toBe(0);
  });

  test("a peer silent for the read timeout is closed, timed from the start; pongs and any frame count", async () => {
    jest.useFakeTimers();
    try {
      const silent = new FakeRoom();
      const conn = new Conn();
      const sock = new FakeSocket(conn);
      conn.attach(sock as unknown as ServerWebSocket<unknown>);
      const served = serve(fakePeer(silent), conn);
      await advance(0);
      expect(sock.sent.map((b) => [...b])).toEqual([[0, 0, 1, 0]]); // the greeting
      await advance(PING_EVERY);
      expect(sock.pings).toBe(1);
      await advance(READ_TIMEOUT - PING_EVERY - 1);
      expect(sock.pings).toBe(2);
      expect(sock.closed).toBeNull();
      await advanceUntil(() => sock.closed !== null);
      // the read side ends at READ_TIMEOUT: the writer's last word is a normal close
      expect(sock.closed).toEqual([1000, ""]);
      expect(silent.peers).toBe(0);
      await served;

      const answering = new FakeRoom();
      const conn2 = new Conn();
      const sock2 = new FakeSocket(conn2);
      conn2.attach(sock2 as unknown as ServerWebSocket<unknown>);
      const served2 = serve(fakePeer(answering), conn2);
      await advance(0);
      await advance(PING_EVERY);
      conn2.control("pong"); // core's onPong
      await advance(0);
      await advance(PING_EVERY);
      conn2.received("text frame"); // a text frame is traffic too
      await advance(0);
      await advance(READ_TIMEOUT - 1);
      expect(sock2.closed).toBeNull();
      await advanceUntil(() => sock2.closed !== null);
      expect(sock2.closed).toEqual([1000, ""]);
      await served2;
    } finally {
      jest.useRealTimers();
    }
  });

  test("at shutdown, frames that reached the host before the close frame are stored", async () => {
    jest.useFakeTimers();
    try {
      const room = new FakeRoom();
      const conn = new Conn();
      const sock = new FakeSocket(conn);
      conn.attach(sock as unknown as ServerWebSocket<unknown>);
      const closing = new AbortController();
      const served = serve(fakePeer(room, closing), conn);
      await advance(0);
      closing.abort();
      for (let i = 0; i < 50; i += 1) {
        await Promise.resolve();
      }
      // the writer gives the event loop one turn before its close: what the network delivers then is read
      expect(sock.closed).toBeNull();
      conn.received(updateFrame(Uint8Array.of(7)));
      await advanceUntil(() => sock.closed !== null);
      expect(sock.closed).toEqual([1001, "server shutting down"]);
      await advance(0);
      await served;
      expect([...room.taken, ...room.drained].map((b) => b.map((u) => [...u]))).toEqual([[[7]]]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("200 sockets opened and closed leave no seat, subscription or timer behind", async () => {
    const timers = spyTimers();
    try {
      const h = harness({ ack: true });
      for (let wave = 0; wave < 10; wave += 1) {
        const clients = Array.from({ length: 20 }, () => new Client(h.url));
        if (wave % 5 === 4) {
          for (const c of clients) c.ws.close(); // before (or as) they open
        } else {
          await Promise.all(clients.map((c) => c.frame(1)));
          clients[0]?.ws.send(updateFrame(Uint8Array.of(wave)));
          clients[1]?.ws.send(awarenessFrame([[wave + 1, 1, '{"user":{"id":"me"}}']]));
          if (wave % 2 === 1) {
            h.room.tx.send({ kind: "Kick", person: null, spare: 0, code: 4409, reason: "access level changed" });
          } else {
            await clients[0]?.until(() => h.room.taken.length > 0);
            for (const c of clients) c.ws.close();
          }
        }
        await Promise.all(clients.map((c) => c.close()));
      }
      await waitUntil(() => h.room.peers === 0);
      expect(h.room.left.length).toBeGreaterThanOrEqual(160); // every socket that opened left the room
      expect(h.room.tx.receiverCount()).toBe(0);
      expect(h.room.durable.receiverCount()).toBe(0);
      await waitUntil(() => timers.live.size === 0).catch(() => {});
      expect(timers.live.size).toBe(0);
    } finally {
      timers.restore();
    }
  });

  test("a peer gone while its greeting waits keeps the wait (Rust cancels nothing there), then leaves nothing behind", async () => {
    const h = harness({ ack: true });
    const freed = Promise.withResolvers<void>();
    const asked: unknown[][] = [];
    h.room.greeting = async (...args: [boolean]) => {
      asked.push(args);
      await freed.promise; // the room's lock is held
      return h.room.greet;
    };
    const c = new Client(h.url);
    await c.until(() => asked.length === 1);
    expect(h.room.peers).toBe(1);
    c.ws.close();
    await c.close();
    await Bun.sleep(50);
    // the socket's task is still in the greeting, as Rust's `greet(..).await` before the read loop
    expect(h.room.peers).toBe(1);
    expect(asked).toEqual([[true]]); // no signal: nothing in Rust cancels it
    freed.resolve();
    await waitUntil(() => h.room.peers === 0);
    expect(h.room.left.length).toBe(1);
    expect(h.room.tx.receiverCount()).toBe(0);
    expect(h.room.durable.receiverCount()).toBe(0);
    expect(c.frames.length).toBe(0);
  });

  test("a socket whose room closed before it opened closes 4404 and holds no seat", async () => {
    const store: RoomStore = {
      KIND: "page",
      DELETED: "page deleted",
      MAX_STATE_BYTES: null,
      TABLE_SPANS: false,
      load: async () => ({ snapshot: null, updates: [] }),
      appendBatch: async () => 1,
      compact: async () => 0,
      onUpdate: async () => {},
    };
    const rooms = Rooms.new(store);
    const id = new FakeRoom().id;
    const room = rooms.get(id);
    await room.read();
    rooms.close(id);
    const conn = new Conn();
    const sock = new FakeSocket(conn);
    conn.attach(sock as unknown as ServerWebSocket<unknown>);
    await serve({ ...fakePeer(new FakeRoom()), room }, conn);
    expect(sock.closed).toEqual([close.DELETED, "page deleted"]);
    expect(room.peerCount(), "the closed room keeps no seat").toBe(0);
    const again = rooms.get(id);
    expect(again, "the next open gets a new room").not.toBe(room);
    const conn2 = new Conn();
    const sock2 = new FakeSocket(conn2);
    conn2.attach(sock2 as unknown as ServerWebSocket<unknown>);
    const served = serve({ ...fakePeer(new FakeRoom()), room: again }, conn2);
    await waitUntil(() => sock2.sent.length > 0);
    expect(again.peerCount(), "a socket joins the new room").toBe(1);
    conn2.ended();
    await served;
    expect(again.peerCount()).toBe(0);
  });

  test("a socket whose room closes during its greeting closes 4404", async () => {
    const room = new FakeRoom();
    room.greeting = async () => {
      throw OmzError.notFound("page");
    };
    const conn = new Conn();
    const sock = new FakeSocket(conn);
    conn.attach(sock as unknown as ServerWebSocket<unknown>);
    await serve(fakePeer(room), conn);
    expect(sock.closed?.[0]).toBe(close.DELETED);
    expect(room.peers).toBe(0);
  });

  test("a peer that may not write is never acknowledged", async () => {
    const h = harness({ ack: true });
    h.writable.value = false;
    const c = new Client(h.url);
    await c.frame(1);
    c.ws.send(updateFrame(Uint8Array.of(4)));
    c.ws.send(Uint8Array.of(0, 0, 1, 0));
    expect([...(await c.frame(2))]).toEqual([0, 1, 1, 0]);
    expect(h.room.taken.length).toBe(0);
    h.room.durable.sendReplace({ stored: 5, abandoned: 0 });
    await Bun.sleep(50);
    expect(c.frames.length).toBe(3);
    c.ws.close();
    await c.close();
  });
});
