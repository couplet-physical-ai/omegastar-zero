/**
 * The shared room engine on an in-memory store that can hold or fail writes. Applying never waits for the store.
 * A lost write resets the room and closes every peer. The log replays to the room, one room per document.
 */

import { describe, expect, jest, test } from "bun:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import * as decoding from "lib0/decoding";
import * as Y from "yjs";

import { TASKS } from "../../../../blocking-tasks.ts";
import { ServerPeer } from "../../../../lib/live/peer.ts";
import { OmzError, blockingInline, newId, setBlockingInline } from "../../../../core/index.ts";
import { type BroadcastReceiver, Notify, RwLock, sleep, timeout } from "../../sync.ts";
import {
  Author,
  COMPACT_EVERY,
  type Frame,
  IDLE_EVICT,
  MAX_QUEUE_BYTES,
  type Room,
  type RoomStore,
  Rooms,
  SERVER_ORIGIN,
  type StateVector,
  advanced,
  internal,
  newDoc,
  readsAsSerdeValue,
  stateVectorOf,
} from "../index.ts";
import type { Stored } from "../store.ts";

const SLOW = 60_000; // ms, bun's per-test bound for tests that wait on store retries or shutdown drains

class Mem {
  snapshot: [number, Uint8Array] | null = null;
  updates: [number, Uint8Array][] = [];
  seq = 0;
  compactions = 0;
  rounds = 0;
}

/**
 * A store that keeps rows in memory; `hold` blocks writes while held, `fail` makes them fail. Loads are counted;
 * an armed `gate` holds each load (after `loadEntered`) until it resolves, and `failLoad` makes loads fail.
 */
class MemStore implements RoomStore {
  readonly KIND = "mem";
  readonly DELETED = "gone";
  readonly MAX_STATE_BYTES: number | null = null;
  readonly TABLE_SPANS = false;
  readonly mem = new Mem();
  readonly hold = new RwLock<null>(null);
  readonly fail = { value: false };
  readonly entered = new Notify();
  loads = 0;
  loading = 0;
  maxLoading = 0;
  readonly loadSignals: (AbortSignal | undefined)[] = [];
  readonly loadEntered = new Notify();
  gate: PromiseWithResolvers<void> | null = null;
  failLoad = false;
  /** The document is gone: writes answer 404 */
  gone = false;
  appends = 0;

  async load(_id: string, _within: number, signal?: AbortSignal): Promise<Stored> {
    this.loads += 1;
    this.loading += 1;
    this.maxLoading = Math.max(this.maxLoading, this.loading);
    this.loadSignals.push(signal);
    try {
      this.loadEntered.notifyOne();
      if (this.gate !== null) {
        await this.gate.promise;
      }
      if (this.failLoad) {
        throw internal("injected load failure");
      }
      const m = this.mem;
      return { snapshot: m.snapshot, updates: [...m.updates] };
    } finally {
      this.loading -= 1;
    }
  }

  async appendBatch(_id: string, rows: ReadonlyArray<readonly [Uint8Array, Author]>): Promise<number> {
    this.appends += 1;
    this.entered.notifyOne();
    const held = await this.hold.read();
    try {
      if (this.gone) {
        throw OmzError.notFound("mem");
      }
      if (this.fail.value) {
        throw internal("injected store failure");
      }
      const m = this.mem;
      m.rounds += 1;
      for (const [u] of rows) {
        m.seq += 1;
        m.updates.push([m.seq, u]);
      }
      return m.seq;
    } finally {
      held.release();
    }
  }

  async compact(_id: string, upto: number, state: Uint8Array): Promise<number> {
    const m = this.mem;
    const before = m.updates.length;
    m.snapshot = [upto, state.slice()];
    m.updates = m.updates.filter(([s]) => s > upto);
    m.compactions += 1;
    return before - m.updates.length;
  }

  async onUpdate(_room: Room<this>): Promise<void> {}
}

/** What the stored snapshot + log replay to: (text, state vector). */
function replayed(store: MemStore): [string, StateVector] {
  const doc = new Y.Doc();
  const m = store.mem;
  const rows = m.snapshot === null ? m.updates : [m.snapshot, ...m.updates];
  doc.transact(() => {
    for (const [, blob] of rows) {
      Y.applyUpdate(doc, blob);
    }
  });
  return [doc.getText("t").toString(), stateVectorOf(doc)];
}

async function inRoom(room: Room<MemStore>): Promise<[string, StateVector]> {
  const g = await room.read();
  const doc = g.doc();
  const text = doc.share.has("t") ? doc.getText("t").toString() : "";
  return [text, stateVectorOf(doc)];
}

/** One client typing into text `t`: each call returns the update of one more character. */
class Typist {
  readonly doc: Y.Doc;

  constructor(id: number) {
    this.doc = new Y.Doc();
    this.doc.clientID = id;
  }

  key(s: string): Uint8Array {
    const before = Y.encodeStateVector(this.doc);
    const t = this.doc.getText("t");
    t.insert(t.length, s);
    return Y.encodeStateAsUpdate(this.doc, before);
  }
}

function setup(): [MemStore, Rooms<MemStore>, Room<MemStore>] {
  const store = new MemStore();
  const rooms = Rooms.new(store);
  const room = rooms.get(newId());
  return [store, rooms, room];
}

function kicked(rx: BroadcastReceiver<Frame>): number | null {
  for (;;) {
    const r = rx.tryRecv();
    if (!r.ok) {
      return null;
    }
    if (r.value.kind === "Kick" && r.value.person === null) {
      return r.value.code;
    }
  }
}

/** The stored state vectors carried by the durable acknowledgements a receiver got. */
function durableSvs(rx: BroadcastReceiver<Frame>): StateVector[] {
  const out: StateVector[] = [];
  for (;;) {
    const r = rx.tryRecv();
    if (!r.ok) {
      if (r.error === "lagged") {
        continue;
      }
      break;
    }
    const f = r.value;
    if (f.kind !== "Durable") {
      continue;
    }
    const d = decoding.createDecoder(f.bytes);
    while (decoding.hasContent(d)) {
      const tag = decoding.readVarUint(d);
      const payload = decoding.readVarUint8Array(d);
      if (tag === 100) {
        out.push(Y.decodeStateVector(payload));
      }
    }
  }
  return out;
}

function sv(pairs: [number, number][]): StateVector {
  return new Map(pairs);
}

describe("room engine", () => {
  test(
    "reading and applying never wait for the store",
    async () => {
      const [store, rooms, room] = setup();
      const rx = room.join();
      const a = new Typist(1);
      const held = await store.hold.write();
      const t0 = performance.now();
      for (let i = 0; i < 200; i++) {
        await room.applyRemote(7, a.key(`${i % 10}`));
      }
      expect(performance.now() - t0, "applying waited for the store").toBeLessThan(2_000);
      let seen = 0;
      for (;;) {
        const r = rx.tryRecv();
        if (!r.ok || r.value.kind !== "Data") {
          break;
        }
        seen += 1;
      }
      expect(seen, "every update was broadcast while the store was held").toBe(200);
      expect(store.mem.updates.length).toBe(0);
      held.release();
      await rooms.flushAll(10_000);
      const m = store.mem.rounds;
      expect(m, "the backlog was stored in a few rounds, not one per update").toBeLessThan(10);
      expect(replayed(store), "flushed (as at shutdown): the log replays to the room").toEqual(await inRoom(room));
    },
    SLOW,
  );

  test(
    "a failing store closes every peer and never drops a write",
    async () => {
      const [store, , room] = setup();
      const rx = room.join();
      const a = new Typist(1);
      await room.applyRemote(7, a.key("kept"));
      await room.waitFlushed(10_000);
      store.fail.value = true;
      await room.applyRemote(7, a.key(" and kept"));
      let failed = false;
      try {
        await room.waitFlushed(8_000);
      } catch {
        failed = true;
      }
      expect(failed, "not stored while the store fails").toBe(true);
      expect(kicked(rx), "every peer is told (closed to resync)").toBe(1011);
      store.fail.value = false;
      await room.waitFlushed(10_000);
      expect((await inRoom(room))[0]).toBe("kept and kept");
      expect(replayed(store), "the write accepted during the outage was stored").toEqual(await inRoom(room));
    },
    SLOW,
  );

  test(
    "a cancelled write still lands",
    async () => {
      const [store, , room] = setup();
      const rx = room.join();
      const held = await store.hold.write();
      const entered = store.entered.notified();
      const caller = new AbortController();
      const task = room.transact(
        SERVER_ORIGIN,
        (txn) => {
          txn.doc.getText("t").insert(0, "server write");
        },
        caller.signal,
      );
      task.catch(() => undefined);
      await entered;
      caller.abort();
      held.release();
      await room.waitFlushed(10_000);
      const first = rx.tryRecv();
      expect(first.ok && first.value.kind === "Data", "it was broadcast").toBe(true);
      expect(replayed(store)[0], "and stored, though its caller went away").toBe("server write");
      expect(replayed(store)).toEqual(await inRoom(room));
    },
    SLOW,
  );

  test(
    "the log always replays to the room",
    async () => {
      const [store, , room] = setup();
      const a = new Typist(1);
      const b = new Typist(2);
      const authors: [Author, Author] = [{ person: newId(), api_key: null, via_agent: false }, Author.default()];
      for (let round = 0; round < 450; round++) {
        const ups: Uint8Array[] = [];
        for (let i = 0; i < (round % 3) + 1; i++) {
          ups.push(i % 2 === 0 ? a.key("a") : b.key("b"));
        }
        const author = authors[round % 2 === 0 ? 1 : 0];
        await room.applyRemoteBatch((round % 3) + 1, author, ups);
        if (round % 10 === 9) {
          await room.waitFlushed(10_000);
          expect(replayed(store), `round ${round}`).toEqual(await inRoom(room));
        }
      }
      await room.waitFlushed(10_000);
      expect(replayed(store)).toEqual(await inRoom(room));
      expect(store.mem.compactions, "compaction ran and still replays").toBeGreaterThanOrEqual(1);
    },
    SLOW,
  );

  test(
    "a full queue backpressures writers",
    async () => {
      const [store, , room] = setup();
      const a = new Typist(1);
      const big = "x".repeat(1 << 20);
      const held = await store.hold.write();
      for (let i = 0; i < MAX_QUEUE_BYTES / (1 << 20); i++) {
        await room.applyRemote(7, a.key(big));
      }
      const caller = new AbortController();
      const pending = room.applyRemote(7, a.key(big), caller.signal);
      pending.catch(() => undefined);
      const blocked = await timeout(300, pending);
      if (!blocked.ok) {
        caller.abort();
      }
      expect(blocked.ok, "a writer past the queue bound waits (the socket is not read meanwhile)").toBe(false);
      held.release();
      await room.applyRemote(7, a.key("y"));
      await room.waitFlushed(10_000);
      expect(replayed(store)).toEqual(await inRoom(room));
    },
    SLOW,
  );

  test("an applied update goes to the store at once, with no timer between", async () => {
    const [store, , room] = setup();
    await room.applyRemote(7, new Typist(1).key("a"));
    // Only microtasks run here: a timer, even of 0 ms, cannot fire between them (it cost about 1 ms a keystroke).
    for (let i = 0; i < 50 && store.appends === 0; i += 1) {
      await Promise.resolve();
    }
    expect(store.appends).toBe(1);
    await room.waitFlushed(10_000);
  });

  test(
    "one room per document",
    async () => {
      const [store, rooms, room] = setup();
      const id = room.id;
      await room.applyRemote(7, new Typist(1).key("hello"));
      expect(rooms.get(id)).toBe(room);
      expect(rooms.evictNow(id), "a room in use is never evicted").toBe(false);
      await room.waitFlushed(10_000);
      expect(rooms.evictNow(id)).toBe(true);
      const again = rooms.get(id);
      expect(again).not.toBe(room);
      expect(await inRoom(again), "the next room loads what was stored").toEqual(replayed(store));
    },
    SLOW,
  );

  test(
    "an update missing its dependency is reported",
    async () => {
      const [store, , room] = setup();
      const a = new Typist(1);
      const first = a.key("1");
      const second = a.key("2");
      let applied = await room.applyRemote(7, second);
      expect(applied.missing && applied.added, JSON.stringify(applied)).toBe(true);
      const resync = Y.mergeUpdates([first, second]);
      applied = await room.applyRemote(7, resync);
      expect(applied.missing, JSON.stringify(applied)).toBe(false);
      await room.waitFlushed(10_000);
      expect(replayed(store)[0], "an update ahead of its dependency waits for the sender's re-sync").toBe("12");
    },
    SLOW,
  );

  test(
    "every flush acknowledges the stored vector room wide",
    async () => {
      const [, , room] = setup();
      const sender = room.join();
      const other = room.join();
      const a = new Typist(1);
      await room.applyRemote(7, a.key("a"));
      await room.waitFlushed(10_000);
      const want = stateVectorOf(a.doc);
      expect(durableSvs(sender).at(-1), "the sender hears what is stored").toEqual(want);
      expect(durableSvs(other).at(-1), "and so does every other socket of the room").toEqual(want);
    },
    SLOW,
  );

  test(
    "a sender that dropped before the store hears the next flush",
    async () => {
      const [store, , room] = setup();
      const a = new Typist(1);
      const update = a.key("typed");
      const held = await store.hold.write();
      const gone = room.join();
      await room.applyRemote(7, update);
      gone.close();
      const back = room.join();
      const again = await room.applyRemote(8, update);
      expect(again.missing, "the resend is a no-op for the server").toBe(false);
      held.release();
      await room.waitFlushed(10_000);
      const acked = durableSvs(back);
      const want = stateVectorOf(a.doc);
      expect(acked.at(-1), "the reconnected sender's update is covered by the room-wide ack").toEqual(want);
    },
    SLOW,
  );

  test(
    "idle sockets get at most one ack per flush",
    async () => {
      const [store, , room] = setup();
      const idle: BroadcastReceiver<Frame>[] = [];
      for (let i = 0; i < 200; i++) {
        idle.push(room.join());
      }
      const a = new Typist(1);
      for (let i = 0; i < 300; i++) {
        await room.applyRemote(7, a.key(`${i % 10}`));
        if (i % 30 === 0) {
          await sleep(5);
        }
      }
      await room.waitFlushed(10_000);
      const rounds = store.mem.rounds;
      for (const rx of idle) {
        const n = durableSvs(rx).length;
        expect(n >= 1 && n <= rounds, `acks ${n} vs store rounds ${rounds}`).toBe(true);
      }
    },
    SLOW,
  );

  test(
    "a panicked transaction reloads what was stored",
    async () => {
      const [store, , room] = setup();
      const rx = room.join();
      await room.applyRemote(7, new Typist(1).key("stored"));
      let r: unknown = null;
      try {
        await room.transact(SERVER_ORIGIN, (txn) => {
          txn.doc.getText("t").insert(0, "half ");
          throw new Error("injected");
        });
      } catch (e) {
        r = e;
      }
      expect(r).not.toBeNull();
      expect(kicked(rx), "every peer resyncs").toBe(1011);
      let text: string | null = null;
      for (let i = 0; i < 100; i++) {
        let ok = true;
        try {
          await room.read();
        } catch {
          ok = false;
        }
        if (ok) {
          text = (await inRoom(room))[0];
          break;
        }
        await sleep(50);
      }
      expect(text, "the half-applied write is gone, the stored one kept").toBe("stored");
      expect(replayed(store)).toEqual(await inRoom(room));
    },
    SLOW,
  );

  test("an ack never announces less than before", () => {
    const old = sv([
      [1, 5],
      [2, 3],
    ]);
    expect(
      advanced(
        sv([
          [1, 6],
          [2, 3],
        ]),
        old,
      ),
    ).toBe(true);
    expect(
      advanced(
        sv([
          [1, 5],
          [2, 3],
          [3, 1],
        ]),
        old,
      ),
      "a new client advances",
    ).toBe(true);
    expect(advanced(old, old), "equal is not advanced").toBe(false);
    expect(advanced(sv([[1, 9]]), old), "losing a client's clock is never announced").toBe(false);
    expect(
      advanced(
        sv([
          [1, 4],
          [2, 9],
        ]),
        old,
      ),
      "a smaller clock is never announced",
    ).toBe(false);
  });
});

// Port additions: the waits a handler may give up on, read guards, room documents' client ids and the awareness state
// check. Rust drops a handler's future when its client goes away.
/** Lets the promises that became ready run (a few turns of the microtask queue). */
async function turns(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

/** Waits until `p` settles; whether it rejected. */
async function rejects(p: Promise<unknown>): Promise<boolean> {
  try {
    await p;
    return false;
  } catch {
    return true;
  }
}

/** An update of client 77 that nests `levels` maps in root map `m`. */
function nestedMaps(levels: number): Uint8Array {
  const doc = new Y.Doc();
  doc.clientID = 77;
  let map = doc.getMap("m");
  for (let i = 0; i < levels; i++) {
    const inner = new Y.Map<unknown>();
    map.set("k", inner);
    map = inner;
  }
  return Y.encodeStateAsUpdate(doc);
}

// What a room answers to a peer's batches: the outcome of each, then the room's text and the stored rows' replay.
// Offload bytes 0 checks every batch in the blocking pool; infinite checks them on the event loop.
async function peerOutcomes(bytes: number): Promise<unknown[]> {
  const [store, rooms, room] = setup();
  rooms.setOffloadBytes(bytes);
  const out: unknown[] = [];
  const send = async (updates: Uint8Array[]): Promise<void> => {
    try {
      out.push(await room.applyRemoteBatch(1, Author.default(), updates));
    } catch (e) {
      out.push(e instanceof OmzError ? [e.status(), e.code] : `not an OmzError: ${String(e)}`);
    }
  };
  const a = new Typist(1);
  await send([a.key("hello"), a.key(" world")]);
  await send([nestedMaps(63)]);
  await send([nestedMaps(70)]);
  const b = new Typist(2);
  b.key("lost");
  await send([b.key(" after")]);
  await send([new Uint8Array([1, 2, 3])]);
  await send([a.key("!")]);
  await room.waitFlushed(10_000);
  out.push(await inRoom(room), replayed(store));
  return out;
}

describe("room engine (port)", () => {
  test("a server copy of a large document is built in the blocking pool and filled in steps", async () => {
    const was = blockingInline();
    setBlockingInline(true);
    const built = jest.spyOn(TASKS, "docs.prescan");
    try {
      const [, rooms, room] = setup();
      const a = new Typist(1);
      for (let i = 0; i < 40; i += 1) {
        await room.applyRemote(7, a.key(`word ${i} `));
      }
      // Deletions too: the copy gets them in a step of their own.
      const before = Y.encodeStateVector(a.doc);
      a.doc.getText("t").delete(0, 30);
      await room.applyRemote(7, Y.encodeStateAsUpdate(a.doc, before));
      const [want] = await inRoom(room);
      expect(want.startsWith("word 0")).toBe(false);
      rooms.setOffloadBytes(Number.POSITIVE_INFINITY);
      const here = await ServerPeer.join(room, { author: Author.default() });
      expect(built).not.toHaveBeenCalled();
      rooms.setOffloadBytes(0);
      const pooled = await ServerPeer.join(room, { author: Author.default() });
      expect(built).toHaveBeenCalledTimes(1);
      expect([here.doc.getText("t").toString(), pooled.doc.getText("t").toString()]).toEqual([want, want]);
      expect(Y.encodeStateVector(pooled.doc)).toEqual(Y.encodeStateVector(here.doc));
      // The copy follows the room after it joined, and its own change reaches the room.
      await room.applyRemote(7, a.key("after"));
      pooled.doc.getText("t").insert(0, "copy ");
      await pooled.settled();
      const [now] = await inRoom(room);
      expect(now.startsWith("copy ") && now.endsWith("after")).toBe(true);
      await here.leave();
      await pooled.leave();
      await room.waitFlushed(10_000);
    } finally {
      built.mockRestore();
      setBlockingInline(was);
    }
  });

  test("a peer that lacks much of a large document gets its SyncStep2 made in the blocking pool", async () => {
    const was = blockingInline();
    setBlockingInline(true);
    const made = jest.spyOn(TASKS, "docs.update");
    try {
      const [, rooms, room] = setup();
      const a = new Typist(1);
      for (let i = 0; i < 40; i += 1) {
        await room.applyRemote(7, a.key(`word ${i} `));
      }
      const fresh: StateVector = new Map();
      rooms.setOffloadBytes(Number.POSITIVE_INFINITY);
      const here = await room.syncStep2(fresh);
      expect(made).not.toHaveBeenCalled();
      rooms.setOffloadBytes(0);
      // A peer with no copy at all: the pool makes the same reply.
      expect(await room.syncStep2(fresh)).toEqual(here);
      expect(made).toHaveBeenCalledTimes(1);
      // A peer one keystroke behind lacks little: answered on the event loop.
      const clock = stateVectorOf((await room.read()).doc()).get(1) ?? 0;
      const near: StateVector = new Map([[1, clock - 1]]);
      const behind = await room.syncStep2(near);
      expect(made).toHaveBeenCalledTimes(1);
      rooms.setOffloadBytes(Number.POSITIVE_INFINITY);
      expect(await room.syncStep2(near)).toEqual(behind);
      await room.waitFlushed(10_000);
    } finally {
      made.mockRestore();
      setBlockingInline(was);
    }
  });


  test("a peer's large batch is checked in the blocking pool as on the event loop", async () => {
    const pooled = await peerOutcomes(0);
    expect(pooled).toEqual(await peerOutcomes(Number.POSITIVE_INFINITY));
    expect(pooled.slice(2, 5)).toEqual([[422, "room_too_deep"], { missing: true, added: true }, [400, "docs_bad_update"]]);
  });

  test(
    "durability waits end when their caller gives up, and the update is still stored",
    async () => {
      const [store, , room] = setup();
      const held = await store.hold.write();
      const typist = new Typist(1);
      const ticket = await room.fence(() => {});
      await room.applyRemote(7, typist.key("x"));
      const issued = await room.fence(() => {});
      expect(issued).toBeGreaterThan(ticket);
      const waits: ((signal: AbortSignal) => Promise<unknown>)[] = [
        (signal) => room.waitDurable(issued, 60_000, signal),
        (signal) => room.waitFlushed(60_000, signal),
        (signal) => room.settled(issued, signal),
      ];
      for (const wait of waits) {
        const caller = new AbortController();
        const pending = wait(caller.signal);
        const raced = await timeout(50, pending);
        expect(raced.ok, "the update is not stored yet").toBe(false);
        caller.abort();
        const done = await timeout(1_000, rejects(pending));
        expect(done.ok && done.value, "an abandoned wait ends at once").toBe(true);
      }
      const write = new AbortController();
      const server = room.transactStored(SERVER_ORIGIN, Author.default(), (txn) => {
        txn.doc.getText("t").insert(0, "s");
      }, write.signal);
      await sleep(20);
      write.abort();
      expect((await timeout(1_000, rejects(server))).ok, "the server write's durability wait ends").toBe(true);
      held.release();
      await room.waitFlushed(10_000);
      expect(await inRoom(room), "both writes are stored anyway").toEqual(replayed(store));
      expect((await inRoom(room))[0]).toBe("sx");
    },
    SLOW,
  );

  test("lock waits end when their caller gives up", async () => {
    const [, , room] = setup();
    await room.read();
    const guard = await room.readGuard();
    const caller = new AbortController();
    const fence = room.fence(() => {}, caller.signal);
    expect((await timeout(50, fence)).ok, "a writer waits for the read guard").toBe(false);
    caller.abort();
    expect(await rejects(fence)).toBe(true);
    guard.release();
    expect(await room.fence(() => {})).toBeGreaterThanOrEqual(0);
  });

  test("a read guard keeps writers out and the room in use until released", async () => {
    const [, rooms, room] = setup();
    await room.applyRemote(7, new Typist(1).key("hi"));
    await room.waitFlushed(10_000);
    const guard = await room.readGuard();
    expect(guard.value.doc().getText("t").toString()).toBe("hi");
    let wrote = false;
    const write = room.applyRemote(7, new Typist(2).key("!")).then(() => {
      wrote = true;
    });
    await sleep(30);
    expect(wrote, "the write waits for the guard").toBe(false);
    expect(rooms.evictNow(room.id), "a room with a guard out is in use").toBe(false);
    guard.release();
    guard.release();
    await write;
    expect(wrote).toBe(true);
    await room.waitFlushed(10_000);
    expect(rooms.evictNow(room.id)).toBe(true);
  });

  test("a first load hands over a read guard: another reader goes while it is held", async () => {
    const [, , room] = setup();
    const first = await room.readGuard();
    const second = await timeout(1_000, room.readGuard());
    expect(second.ok, "a reader does not wait for the loading reader's guard").toBe(true);
    let fenced = false;
    const fence = room.fence(() => {
      fenced = true;
    });
    await sleep(20);
    expect(fenced, "a writer still waits for both").toBe(false);
    first.release();
    if (second.ok) second.value.release();
    await fence;
    expect(fenced).toBe(true);
  });

  test("N concurrent opens load the stored rows once", async () => {
    const [store, rooms, room] = setup();
    await room.applyRemote(7, new Typist(1).key("stored"));
    await room.waitFlushed(10_000);
    expect(rooms.evictNow(room.id)).toBe(true);
    const cold = rooms.get(room.id);
    const before = store.loads;
    store.gate = Promise.withResolvers<void>();
    const entered = store.loadEntered.notified();
    const reads = Array.from({ length: 20 }, () => cold.read());
    const guards = Array.from({ length: 5 }, () =>
      cold.readGuard().then((g) => {
        g.release();
        return g.value;
      }),
    );
    const writes = Array.from({ length: 5 }, (_, i) => cold.applyRemote(10 + i, new Typist(10 + i).key("w")));
    await entered;
    store.gate.resolve();
    const states = await Promise.all([...reads, ...guards]);
    await Promise.all(writes);
    expect(store.loads - before, "one load for 30 opens").toBe(1);
    expect(store.maxLoading).toBe(1);
    expect(new Set(states).size, "every open got the same document").toBe(1);
    expect(rooms.get(room.id)).toBe(cold);
    await cold.waitFlushed(10_000);
    expect(replayed(store)).toEqual(await inRoom(cold));
  });

  test("an open that gives up does not cancel the load others wait on", async () => {
    const [store, , room] = setup();
    store.gate = Promise.withResolvers<void>();
    const entered = store.loadEntered.notified();
    const leader = new AbortController();
    const a = room.read(leader.signal);
    const b = room.read();
    await entered;
    leader.abort();
    expect(await rejects(a), "the open that gave up ends at once").toBe(true);
    expect(store.loadSignals[0]?.aborted, "the load goes on for the other open").toBe(false);
    store.gate.resolve();
    expect((await b).doc()).toBeDefined();
    expect(store.loads, "the other open did not load again").toBe(1);
  });

  test("the last open to give up cancels the load and a later open loads again", async () => {
    const [store, , room] = setup();
    store.gate = Promise.withResolvers<void>();
    const entered = store.loadEntered.notified();
    const caller = new AbortController();
    const a = room.read(caller.signal);
    await entered;
    caller.abort();
    expect(await rejects(a)).toBe(true);
    expect(store.loadSignals[0]?.aborted, "nobody waits: the store's read is cancelled").toBe(true);
    store.gate.resolve();
    store.gate = null;
    await room.read();
    expect(store.loads).toBe(2);
  });

  test("a failed load fails its waiters together and the next open loads again", async () => {
    const [store, rooms, room] = setup();
    store.gate = Promise.withResolvers<void>();
    store.failLoad = true;
    const entered = store.loadEntered.notified();
    const reads = Array.from({ length: 10 }, () => room.read());
    await entered;
    store.gate.resolve();
    store.gate = null;
    const errors = await Promise.all(reads.map((r) => r.then(() => null, (e: unknown) => e)));
    expect(errors[0]).toBeInstanceOf(OmzError);
    expect(errors.every((e) => e === errors[0]), "every waiter got the load's error").toBe(true);
    expect(store.loads, "one load for the burst").toBe(1);
    expect(store.maxLoading).toBe(1);
    const soon = await room.read().then(() => null, (e: unknown) => e);
    expect(soon, "an open right after the failure gets the same error").toBe(errors[0]);
    expect(store.loads).toBe(1);
    rooms.setLoadFailureHold(0);
    store.failLoad = false;
    await room.read();
    expect(store.loads, "once the failure is old, the next open loads again").toBe(2);
  });

  test("a room closed while it loads answers its opens with a 404", async () => {
    const [store, rooms, room] = setup();
    store.gate = Promise.withResolvers<void>();
    const entered = store.loadEntered.notified();
    const a = room.read();
    await entered;
    rooms.close(room.id);
    const out = await a.then(() => null, (e: unknown) => e);
    expect(out instanceof OmzError ? out.kind : out).toBe("not_found");
    expect(store.loadSignals[0]?.aborted, "the load stopped").toBe(true);
    store.gate.resolve();
  });

  test("a store that says the document is gone closes the room for good, with no retry", async () => {
    const [store, rooms, room] = setup();
    const rx = room.join();
    store.gone = true;
    await room.applyRemote(7, new Typist(1).key("lost"));
    const ticket = room.issued();
    expect(await room.settled(ticket), "the update is dropped, never stored").toBe("Abandoned");
    expect(store.appends, "the store was asked once").toBe(1);
    const codes: number[] = [];
    for (let r = rx.tryRecv(); r.ok; r = rx.tryRecv()) {
      if (r.value.kind === "Kick") codes.push(r.value.code);
    }
    expect(codes, "every peer is told the document is gone").toEqual([4404]);
    expect(rooms.peek(room.id), "the room left its registry").toBeNull();
    const write = await room.transact(SERVER_ORIGIN, () => undefined).then(
      () => null,
      (e: unknown) => e,
    );
    expect(write instanceof OmzError ? write.kind : write, "a later write answers 404").toBe("not_found");
  });

  test("a room taken from the registry and never read leaves it once idle", async () => {
    jest.useFakeTimers();
    try {
      const rooms = Rooms.new(new MemStore());
      const id = newId();
      rooms.get(id);
      await turns();
      jest.advanceTimersByTime(IDLE_EVICT - 1);
      await turns();
      expect(rooms.peek(id), "not before it is idle").not.toBeNull();
      jest.advanceTimersByTime(1);
      await turns();
      expect(rooms.peek(id), "an unused room is not kept forever").toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  test("a compaction never stores a transaction that panicked", async () => {
    const [store, , room] = setup();
    const a = new Typist(1);
    for (let i = 0; i < COMPACT_EVERY - 1; i += 1) {
      await room.applyRemote(7, a.key("s"));
      await room.waitFlushed(10_000);
    }
    expect(store.mem.compactions).toBe(0);
    const held = await store.hold.write();
    // The row that makes a compaction due, held at the store.
    await room.applyRemote(7, a.key("s"));
    const reader = await room.readGuard();
    const panicked = room.transact(SERVER_ORIGIN, (txn) => {
      txn.doc.getText("t").insert(0, "half ");
      throw new Error("injected");
    });
    panicked.catch(() => undefined);
    await turns();
    held.release();
    // Stored: its compaction now waits for the room lock, behind the transaction.
    await room.waitFlushed(10_000);
    await turns();
    reader.release();
    expect(await rejects(panicked)).toBe(true);
    let text: string | null = null;
    for (let i = 0; i < 1_000 && text === null; i += 1) {
      try {
        text = (await inRoom(room))[0];
      } catch {
        await nextTurn();
      }
    }
    const typed = "s".repeat(COMPACT_EVERY);
    expect(text, "the room reloaded without the panicked text").toBe(typed);
    expect(replayed(store)[0], "and so does what is stored").toBe(typed);
  });

  test("room documents take 53-bit client ids as yrs does", () => {
    let wide = 0;
    for (let i = 0; i < 64; i++) {
      const id = newDoc().clientID;
      expect(Number.isSafeInteger(id) && id >= 0 && id < 2 ** 53).toBe(true);
      if (id >= 2 ** 32) wide += 1;
    }
    expect(wide, "almost every id is past 32 bits").toBeGreaterThan(48);
  });

  test("awareness states count only when serde_json reads them as a Value", () => {
    expect(readsAsSerdeValue('{"user":{"name":"Ada","color":"#f00"}}')).toBe(true);
    expect(readsAsSerdeValue('{"cursor":{"anchor":1.0,"head":50.0}}'), "whole-number floats").toBe(true);
    expect(readsAsSerdeValue("null")).toBe(true);
    expect(readsAsSerdeValue("{")).toBe(false);
    expect(readsAsSerdeValue('{"a":"\\ud800"}'), "a lone surrogate escape").toBe(false);
    expect(readsAsSerdeValue('{"\\udc00":1}'), "a lone surrogate in a key").toBe(false);
    expect(readsAsSerdeValue('{"a":"\\ud83d\\ude00"}'), "a surrogate pair").toBe(true);
    expect(readsAsSerdeValue("1e400"), "a number past f64").toBe(false);
    expect(readsAsSerdeValue(`${"[".repeat(127)}${"]".repeat(127)}`), "127 levels").toBe(true);
    expect(readsAsSerdeValue(`${"[".repeat(128)}${"]".repeat(128)}`), "serde's recursion limit").toBe(false);
    expect(readsAsSerdeValue(`${'{"a":'.repeat(128)}1${"}".repeat(128)}`)).toBe(false);
    expect(readsAsSerdeValue(`${'{"a":'.repeat(127)}1${"}".repeat(127)}`)).toBe(true);
  });
});
