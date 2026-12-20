import { describe, expect, test } from "bun:test";

import {
  AcquireError,
  MAX_READS,
  Mutex,
  Notify,
  RwLock,
  Semaphore,
  broadcast,
  mpsc,
  sleep,
  timeout,
  watch,
} from "./sync.ts";

/** Lets the microtasks queued so far run (an aborted library waiter hands back what it is granted in them). */
function settle(): Promise<void> {
  return sleep(0);
}

describe("sync", () => {
  test("a semaphore waiter whose signal aborts leaves the queue", async () => {
    const sem = new Semaphore(1);
    const held = sem.tryAcquire();
    expect(held).not.toBeNull();
    const stop = new AbortController();
    const waiting = sem.acquire(1, stop.signal);
    stop.abort(new Error("gave up"));
    await expect(waiting).rejects.toThrow("gave up");
    held?.release();
    // release notes: async-mutex keeps an aborted waiter's place. tokio took the waiter out at once.
    // The permit freed next passes through that place and is free again a few microtasks later.
    expect(sem.tryAcquire()).toBeNull();
    await settle();
    const again = sem.tryAcquire();
    expect(again).not.toBeNull();
    again?.release();
    expect(sem.availablePermits()).toBe(1);
  });

  test("a semaphore is fair and a removed large waiter lets small ones through", async () => {
    const sem = new Semaphore(1);
    const big = new AbortController();
    const bigWait = sem.acquire(2, big.signal);
    expect(sem.tryAcquire()).toBeNull();
    const small = sem.acquire(1);
    big.abort();
    await expect(bigWait).rejects.toBeDefined();
    // release notes: the aborted large waiter keeps its place.
    // In tokio, the small waiter behind it went through at once.
    // Here the small one goes once enough permits for the large one are free. Every server acquire takes 1 permit.
    let through = false;
    void small.then(() => (through = true));
    await settle();
    expect(through).toBe(false);
    sem.addPermits(1);
    const permit = await small;
    expect(permit.count).toBe(1);
    permit.release();
  });

  test("an aborted writer lets the readers queued behind it in", async () => {
    const lock = new RwLock(0);
    const reader = await lock.read();
    const stop = new AbortController();
    const writer = lock.write(stop.signal);
    let second = false;
    const behind = lock.read().then((g) => {
      second = true;
      return g;
    });
    await sleep(1);
    expect(second).toBe(false);
    expect(lock.queue.length).toBe(2);
    stop.abort();
    await expect(writer).rejects.toBeDefined();
    expect(lock.queue.length).toBe(1);
    // release notes: the aborted writer keeps its place, so the readers queued behind it go in once the readers
    // ahead of it leave (tokio let them in at once). Room read guards are let go within the call that takes them.
    await settle();
    expect(second).toBe(false);
    reader.release();
    const g = await behind;
    expect(second).toBe(true);
    expect(lock.queue.length).toBe(0);
    g.release();
    const w = lock.tryWrite();
    expect(w).not.toBeNull();
    w?.release();
  });

  test("a mutex hands off in order and skips aborted waiters", async () => {
    const m = new Mutex<number[]>([]);
    const first = await m.lock();
    const stop = new AbortController();
    const skipped = m.lock(stop.signal);
    const next = m.lock();
    stop.abort();
    await expect(skipped).rejects.toBeDefined();
    first.release();
    const g = await next;
    g.value.push(1);
    g.release();
    expect(m.isLocked()).toBe(false);
  });

  test("notify keeps one permit and wakes waiters", async () => {
    const n = new Notify();
    n.notifyOne();
    await n.notified();
    const stop = new AbortController();
    const cancelled = n.notified(stop.signal);
    stop.abort();
    await expect(cancelled).rejects.toBeDefined();
    const woken = n.notified();
    n.notifyWaiters();
    await woken;
  });

  test("a lagging broadcast receiver learns how many it missed", async () => {
    const [tx, rx] = broadcast<number>(3);
    for (let i = 0; i < 6; i += 1) {
      tx.send(i);
    }
    expect(await rx.recv()).toEqual({ ok: false, error: "lagged", skipped: 2 });
    expect(await rx.recv()).toEqual({ ok: true, value: 2 });
    rx.close();
    expect(() => tx.send(9)).toThrow();
    const late = tx.subscribe();
    tx.close();
    expect(await late.recv()).toEqual({ ok: false, error: "closed" });
  });

  test("watch receivers see the latest value and a closed sender", async () => {
    const [tx, rx] = watch(0);
    const seen = rx.waitFor((v) => v >= 2);
    tx.send(1);
    tx.send(2);
    expect(await seen).toBe(2);
    tx.close();
    expect(await rx.changed()).toBe(false);
  });

  test("an aborted watch wait leaves the receiver's waiters and rejects", async () => {
    const [tx, rx] = watch(0);
    const stop = new AbortController();
    const waiting = rx.changed(stop.signal);
    const other = rx.clone();
    const seen = other.waitFor((v) => v === 1);
    stop.abort(new Error("left"));
    await expect(waiting).rejects.toThrow("left");
    tx.send(1);
    expect(await seen).toBe(1);
    expect(await rx.changed()).toBe(true);
    const gone = new AbortController();
    gone.abort();
    await expect(rx.waitFor(() => false, gone.signal)).rejects.toBeDefined();
    tx.close();
  });

  test("closing a watch receiver ends its parked wait and leaves nothing behind", async () => {
    const [tx, rx] = watch(0);
    const other = rx.clone();
    const waiting = rx.changed();
    const until = rx.clone().waitFor((v) => v > 5);
    rx.close();
    expect(await waiting).toBe(false);
    const shared = (tx as unknown as { shared: { waiters: unknown[] } }).shared;
    expect(shared.waiters.length).toBe(1);
    tx.send(1);
    expect(await other.changed()).toBe(true);
    tx.send(6);
    expect(await until).toBe(6);
    expect(shared.waiters.length).toBe(0);
    tx.close();
  });

  test("a downgraded write guard lets queued readers in but not a writer", async () => {
    const lock = new RwLock(0);
    const w = await lock.write();
    w.value = 1;
    const order: string[] = [];
    const reader = lock.read().then((g) => {
      order.push(`read ${g.value}`);
      return g;
    });
    await Promise.resolve();
    expect(order).toEqual([]);
    const r = w.downgrade();
    expect(r.value).toBe(1);
    const g = await reader;
    expect(order).toEqual(["read 1"]);
    expect(() => w.downgrade()).toThrow();
    let wrote = false;
    const writer = lock.write().then((wg) => {
      wrote = true;
      wg.release();
    });
    await Promise.resolve();
    expect(lock.tryRead()).toBeNull();
    r.release();
    await Promise.resolve();
    expect(wrote).toBe(false);
    g.release();
    await writer;
    expect(wrote).toBe(true);
  });

  test("a downgrade leaves a writer queued ahead of readers first in line", async () => {
    const lock = new RwLock(0);
    const w = await lock.write();
    const events: string[] = [];
    const writer = lock.write().then((wg) => {
      events.push("write");
      wg.release();
    });
    const reader = lock.read().then((g) => {
      events.push("read");
      g.release();
    });
    const r = w.downgrade();
    await Promise.resolve();
    expect(events).toEqual([]);
    r.release();
    await Promise.all([writer, reader]);
    expect(events).toEqual(["write", "read"]);
  });

  test("mpsc drains then ends when every sender is gone", async () => {
    const [tx, rx] = mpsc<number>(1);
    expect(tx.trySend(1)).toBe("ok");
    expect(tx.trySend(2)).toBe("full");
    tx.close();
    expect(await rx.recv()).toBe(1);
    expect(await rx.recv()).toBeNull();
  });

  test("an rwlock admits max reads readers and the next one after a release", async () => {
    const lock = new RwLock(0);
    expect(lock.maxReads).toBe(1024);
    const held = await Promise.all(Array.from({ length: MAX_READS }, () => lock.read()));
    let last = false;
    const next = lock.read().then((g) => {
      last = true;
      return g;
    });
    await settle();
    expect(last).toBe(false);
    expect(lock.tryRead()).toBeNull();
    held.pop()?.release();
    const g = await next;
    expect(last).toBe(true);
    g.release();
    for (const h of held) {
      h.release();
    }
    const w = lock.tryWrite();
    expect(w).not.toBeNull();
    w?.release();
  });

  test("rwlock try locks take a free lock at once and never jump a queued writer", async () => {
    const lock = new RwLock("a");
    const w = lock.tryWrite();
    expect(w).not.toBeNull();
    expect(lock.tryRead()).toBeNull();
    expect(lock.tryWrite()).toBeNull();
    if (w) {
      w.value = "b";
      w.release();
      w.release();
    }
    const r = lock.tryRead();
    expect(r?.value).toBe("b");
    expect(lock.tryWrite()).toBeNull();
    const writer = lock.write();
    expect(lock.tryRead()).toBeNull();
    r?.release();
    const wg = await writer;
    wg.release();
    expect(lock.tryRead()).not.toBeNull();
  });

  test("a closed semaphore fails its waiters and later acquires", async () => {
    const sem = new Semaphore(1);
    const held = await sem.acquire();
    const waiting = sem.acquire();
    sem.close();
    await expect(waiting).rejects.toBeInstanceOf(AcquireError);
    await expect(sem.acquire()).rejects.toBeInstanceOf(AcquireError);
    expect(sem.tryAcquire()).toBeNull();
    expect(sem.isClosed()).toBe(true);
    held.release();
    expect(sem.availablePermits()).toBe(1);
  });

  test("mpsc send waits for room in order and a clone keeps it open", async () => {
    const [tx, rx] = mpsc<number>(2);
    const tx2 = tx.clone();
    expect(await tx.send(1)).toBe(true);
    expect(await tx.send(2)).toBe(true);
    let third = false;
    const p = tx2.send(3).then((ok) => {
      third = ok;
    });
    await sleep(5);
    expect(third).toBe(false);
    expect(await rx.recv()).toBe(1);
    await p;
    expect(third).toBe(true);
    tx.close();
    expect(await rx.recv()).toBe(2);
    expect(await rx.recv()).toBe(3);
    tx2.close();
    expect(await rx.recv()).toBeNull();
  });

  test("a closed mpsc receiver makes senders see closed", async () => {
    const [tx, rx] = mpsc<number>(1);
    expect(tx.trySend(1)).toBe("ok");
    const waiting = tx.send(2);
    rx.close();
    expect(await waiting).toBe(false);
    expect(tx.trySend(3)).toBe("closed");
    expect(tx.isClosed()).toBe(true);
    expect(await rx.recv()).toBeNull();
    tx.close();
  });

  test("a parked mpsc recv wakes on send", async () => {
    const [tx, rx] = mpsc<string>(4);
    const r = rx.recv();
    await sleep(2);
    expect(tx.trySend("a")).toBe("ok");
    expect(await r).toBe("a");
  });

  test("mpsc recv now takes only what is queued and never waits", async () => {
    const [tx, rx] = mpsc<number>(3);
    expect(await rx.recvNow()).toBeNull();
    tx.trySend(1);
    tx.trySend(2);
    expect(await rx.recvNow()).toBe(1);
    const parked = rx.recv();
    expect(await parked).toBe(2);
    const again = rx.recv();
    expect(await rx.recvNow()).toBeNull(); // the parked recv takes the next value, not this
    tx.trySend(3);
    expect(await again).toBe(3);
    tx.trySend(4);
    tx.close();
    expect(await rx.recvNow()).toBe(4);
    expect(await rx.recvNow()).toBeNull();
    expect(() => mpsc(0)).toThrow(RangeError);
  });

  test("timeout races without leaking the timer", async () => {
    expect(await timeout(5, sleep(50))).toEqual({ ok: false });
    expect(await timeout(50, Promise.resolve(3))).toEqual({ ok: true, value: 3 });
  });
});
