/**
 * Docs synchronization uses `async-mutex` for semaphores, mutexes, and read/write locks. Web Streams provide mpsc.
 * `EventTarget` provides watch, and `node:timers/promises` provides sleep and timeout. This file implements Notify
 * as one stored permit and broadcast as a bounded ring. Lagging receivers learn how many messages they missed.
 * JavaScript has no drop, so senders and receivers must be closed explicitly.
 */

import { getEventListeners } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

import { E_CANCELED, Mutex as LibMutex, Semaphore as LibSemaphore } from "async-mutex";

// Waiter list (Notify and broadcast)

/** Parks on `list` until a waker calls the entry; an aborted `signal` takes it out of the list and rejects. */
function park(list: (() => void)[], signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason);
  }
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const onAbort = (): void => {
    const at = list.indexOf(wake);
    if (at >= 0) {
      list.splice(at, 1);
    }
    reject(signal?.reason);
  };
  const wake = (): void => {
    signal?.removeEventListener("abort", onAbort);
    resolve();
  };
  list.push(wake);
  signal?.addEventListener("abort", onAbort, { once: true });
  return promise;
}

// sleep / timeout

/** Resolves after `ms` milliseconds. */
export function sleep(ms: number): Promise<void> {
  return delay(Math.max(0, ms));
}

/** The settled value of `p`, or `{ ok: false }` once `ms` elapse first (`tokio::time::timeout`). */
export async function timeout<T>(ms: number, p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      p.then((value) => ({ ok: true as const, value })),
      delay(Math.max(0, ms), { ok: false as const }, { signal: timer.signal }),
    ]);
  } finally {
    timer.abort();
  }
}

// Library acquires that a signal can give up on

/**
 * `p` (a library acquire), or the rejection of `signal` once it aborts first. async-mutex cannot take a waiter out
 * of its queue: the given-up wait keeps its place and hands back at once whatever it is granted later.
 */
function abortable<R>(p: Promise<R>, giveBack: () => void, signal: AbortSignal | undefined): Promise<R> {
  if (signal === undefined) {
    return p;
  }
  return new Promise<R>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (r) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          giveBack();
        } else {
          resolve(r);
        }
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** `lib.acquire(n)`; `onQueued` runs when the library queued it (did not grant it at once), `onSettled` once it left. */
function acquireOn(lib: LibSemaphore, n: number, onQueued: () => void, onSettled: () => void): Promise<unknown> {
  const before = lib.getValue();
  const p = lib.acquire(n);
  if (lib.getValue() !== before) {
    return p;
  }
  onQueued();
  return p.finally(onSettled);
}

// Notify

/** `tokio::sync::Notify`: `notifyOne` wakes one waiter or stores one permit; `notifyWaiters` wakes all current ones. */
export class Notify {
  private waiters: (() => void)[] = [];
  private permit = false;

  /** Waits for a notification; consumes the stored permit at once if there is one. `signal` cancels the wait. */
  notified(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason);
    }
    if (this.permit) {
      this.permit = false;
      return Promise.resolve();
    }
    return park(this.waiters, signal);
  }

  notifyOne(): void {
    const wake = this.waiters.shift();
    if (wake) {
      wake();
    } else {
      this.permit = true;
    }
  }

  notifyWaiters(): void {
    for (const wake of this.waiters.splice(0)) {
      wake();
    }
  }
}

// Semaphore

export class AcquireError extends Error {
  constructor() {
    super("semaphore closed");
    this.name = "AcquireError";
  }
}

/** Permits held from a [`Semaphore`]; `release()` gives them back (idempotent). */
export class Permit {
  private done = false;
  constructor(
    private readonly lib: LibSemaphore,
    readonly count: number,
  ) {}

  release(): void {
    if (this.done) {
      return;
    }
    this.done = true;
    this.lib.release(this.count);
  }

  [Symbol.dispose](): void {
    this.release();
  }
}

/** `tokio::sync::Semaphore` on async-mutex: fair (FIFO), so a queued large request blocks later small ones. */
export class Semaphore {
  private readonly lib: LibSemaphore;
  private closed = false;
  /** Acquires waiting in the library's queue (a try-acquire never jumps them). */
  private queued = 0;

  constructor(permits: number) {
    this.lib = new LibSemaphore(permits);
  }

  availablePermits(): number {
    return this.lib.getValue();
  }

  isClosed(): boolean {
    return this.closed;
  }

  /** Waits for `n` permits in FIFO order; an aborted `signal` rejects with its reason. */
  async acquire(n = 1, signal?: AbortSignal): Promise<Permit> {
    signal?.throwIfAborted();
    if (this.closed) {
      throw new AcquireError();
    }
    const granted = acquireOn(
      this.lib,
      n,
      () => (this.queued += 1),
      () => (this.queued -= 1),
    );
    try {
      await abortable(granted, () => this.lib.release(n), signal);
    } catch (e) {
      throw e === E_CANCELED ? new AcquireError() : e;
    }
    return new Permit(this.lib, n);
  }

  /** `n` permits now, or null (not enough free, waiters queued, or closed). */
  tryAcquire(n = 1): Permit | null {
    if (this.closed || this.queued > 0 || this.lib.getValue() < n) {
      return null;
    }
    void this.lib.acquire(n); // free and nobody queued: granted synchronously
    return new Permit(this.lib, n);
  }

  addPermits(n: number): void {
    if (n > 0) {
      this.lib.release(n);
    }
  }

  /** Waiters fail with AcquireError, and so does every later acquire. */
  close(): void {
    this.closed = true;
    this.lib.cancel();
  }
}

// Mutex / RwLock

/** A held lock; `release()` is idempotent. `value` is the protected value. */
export interface Guard<T> {
  value: T;
  release(): void;
  [Symbol.dispose](): void;
}

/** A [`RwLock`] write guard, which can also become a read guard. */
export interface WriteGuard<T> extends Guard<T> {
  /** `RwLockWriteGuard::downgrade`: this guard ends and a read guard takes its place atomically. */
  downgrade(): Guard<T>;
}

function guardOf<T>(holder: { value: T }, give: () => void): Guard<T> {
  let held = true;
  const release = (): void => {
    if (held) {
      held = false;
      give();
    }
  };
  return {
    get value() {
      return holder.value;
    },
    set value(v: T) {
      holder.value = v;
    },
    release,
    [Symbol.dispose]: release,
  };
}

/** `tokio::sync::Mutex` on async-mutex: FIFO async mutex around `value`. */
export class Mutex<T> {
  private readonly lib = new LibMutex();

  constructor(public value: T) {}

  isLocked(): boolean {
    return this.lib.isLocked();
  }

  /** Waits for the lock in FIFO order; an aborted `signal` rejects with its reason. */
  async lock(signal?: AbortSignal): Promise<Guard<T>> {
    signal?.throwIfAborted();
    const release = await abortable(this.lib.acquire(), () => this.lib.release(), signal);
    return guardOf(this, release);
  }
}

/** The readers a [`RwLock`] admits at once; more wait for one to leave (tokio's `RwLock::with_max_readers`). */
export const MAX_READS = 1024;

/**
 * `RwLock` uses a fair semaphore with `maxReads` permits. Readers acquire one permit; writers acquire all permits.
 * Downgrade releases all but one permit. Queued writers block later readers, while downgrade admits readers queued
 * before the next writer.
 */
export class RwLock<T> {
  private readonly sem: LibSemaphore;
  /** Writers waiting in the library's queue: a try-read never jumps them. */
  private writers = 0;
  /** The waits queued for the lock now; a wait that gave up has left (its place in the library stays). */
  readonly queue: object[] = [];

  constructor(
    public value: T,
    readonly maxReads = MAX_READS,
  ) {
    this.sem = new LibSemaphore(maxReads);
  }

  /** Waits for a read lock (behind any queued writer); an aborted `signal` rejects with its reason. */
  async read(signal?: AbortSignal): Promise<Guard<T>> {
    await this.wait(1, false, signal);
    return this.readGuard();
  }

  /** Waits for the write lock; an aborted `signal` rejects with its reason. */
  async write(signal?: AbortSignal): Promise<WriteGuard<T>> {
    await this.wait(this.maxReads, true, signal);
    return this.writeGuard();
  }

  // Takes `n` permits in FIFO order.
  private async wait(n: number, writer: boolean, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const me = {};
    const granted = acquireOn(
      this.sem,
      n,
      () => {
        this.queue.push(me);
        this.writers += writer ? 1 : 0;
      },
      () => (this.writers -= writer ? 1 : 0),
    );
    try {
      await abortable(granted, () => this.sem.release(n), signal);
    } finally {
      const at = this.queue.indexOf(me);
      if (at >= 0) {
        this.queue.splice(at, 1);
      }
    }
  }

  tryRead(): Guard<T> | null {
    if (this.writers > 0 || this.sem.getValue() < 1) {
      return null;
    }
    void this.sem.acquire(1); // a permit free and no writer queued: granted synchronously
    return this.readGuard();
  }

  tryWrite(): WriteGuard<T> | null {
    if (this.sem.getValue() < this.maxReads) {
      return null;
    }
    void this.sem.acquire(this.maxReads); // nobody holds it, so nobody waits: granted synchronously
    return this.writeGuard();
  }

  private readGuard(): Guard<T> {
    return guardOf(this, () => this.sem.release(1));
  }

  private writeGuard(): WriteGuard<T> {
    let left = this.maxReads; // permits this guard still holds
    const g = guardOf(this, () => {
      if (left > 0) {
        this.sem.release(left);
      }
      left = 0;
    });
    const downgrade = (): Guard<T> => {
      if (left === 0) {
        throw new Error("downgrade of a released write guard");
      }
      left = 0;
      if (this.maxReads > 1) {
        this.sem.release(this.maxReads - 1);
      }
      return this.readGuard();
    };
    return Object.assign(g, { downgrade });
  }
}

// broadcast

export class SendError<T> extends Error {
  constructor(readonly value: T) {
    super("channel closed");
    this.name = "SendError";
  }
}

export type BroadcastRecv<T> =
  | { ok: true; value: T }
  | { ok: false; error: "lagged"; skipped: number }
  | { ok: false; error: "closed" };

export type BroadcastTryRecv<T> = BroadcastRecv<T> | { ok: false; error: "empty" };

class BroadcastShared<T> {
  readonly cap: number;
  readonly buf: (T | undefined)[];
  /** Position of the next value sent. */
  tail = 0;
  receivers = new Set<BroadcastReceiver<T>>();
  senders = 1;
  closed = false;
  waiters: (() => void)[] = [];

  constructor(capacity: number) {
    if (capacity < 1) {
      throw new Error("broadcast channel capacity cannot be zero");
    }
    let cap = 1;
    while (cap < capacity) {
      cap *= 2;
    }
    this.cap = cap;
    this.buf = Array.from<T | undefined>({ length: cap });
  }

  wakeAll(): void {
    for (const wake of this.waiters.splice(0)) {
      wake();
    }
  }
}

/** The sending half of a [`broadcast`] channel. */
export class BroadcastSender<T> {
  constructor(private readonly shared: BroadcastShared<T>) {}

  /** Sends to every receiver; returns how many there are, or throws SendError when there are none. */
  send(value: T): number {
    const s = this.shared;
    if (s.receivers.size === 0) {
      throw new SendError(value);
    }
    s.buf[s.tail % s.cap] = value;
    s.tail += 1;
    s.wakeAll();
    return s.receivers.size;
  }

  subscribe(): BroadcastReceiver<T> {
    const r = new BroadcastReceiver(this.shared, this.shared.tail);
    this.shared.receivers.add(r);
    return r;
  }

  receiverCount(): number {
    return this.shared.receivers.size;
  }

  /** Another sender of the same channel (`Sender::clone`). */
  clone(): BroadcastSender<T> {
    this.shared.senders += 1;
    return new BroadcastSender(this.shared);
  }

  /** Drops this sender; once every sender is closed, receivers drain then see `closed`. */
  close(): void {
    const s = this.shared;
    s.senders -= 1;
    if (s.senders <= 0) {
      s.closed = true;
      s.wakeAll();
    }
  }
}

/** The receiving half of a [`broadcast`] channel. */
export class BroadcastReceiver<T> {
  private dropped = false;

  constructor(
    private readonly shared: BroadcastShared<T>,
    private next: number,
  ) {}

  tryRecv(): BroadcastTryRecv<T> {
    const s = this.shared;
    if (this.next < s.tail - s.cap) {
      const oldest = s.tail - s.cap;
      const skipped = oldest - this.next;
      this.next = oldest;
      return { ok: false, error: "lagged", skipped };
    }
    if (this.next < s.tail) {
      const value = s.buf[this.next % s.cap] as T;
      this.next += 1;
      return { ok: true, value };
    }
    if (s.closed || this.dropped) {
      return { ok: false, error: "closed" };
    }
    return { ok: false, error: "empty" };
  }

  async recv(): Promise<BroadcastRecv<T>> {
    for (;;) {
      const r = this.tryRecv();
      if (r.ok || r.error !== "empty") {
        return r as BroadcastRecv<T>;
      }
      await park(this.shared.waiters);
    }
  }

  /** How many values wait unread (`Receiver::len`). */
  len(): number {
    return Math.min(this.shared.tail - this.next, this.shared.cap);
  }

  isEmpty(): boolean {
    return this.shared.tail === this.next;
  }

  /** A new receiver at the current tail (`Receiver::resubscribe`). */
  resubscribe(): BroadcastReceiver<T> {
    const r = new BroadcastReceiver(this.shared, this.shared.tail);
    this.shared.receivers.add(r);
    return r;
  }

  /** Drops this receiver. */
  close(): void {
    if (this.dropped) {
      return;
    }
    this.dropped = true;
    this.shared.receivers.delete(this);
    this.shared.wakeAll();
  }
}

/** `tokio::sync::broadcast::channel(capacity)` (capacity rounds up to a power of two, as tokio does). */
export function broadcast<T>(capacity: number): [BroadcastSender<T>, BroadcastReceiver<T>] {
  const shared = new BroadcastShared<T>(capacity);
  const tx = new BroadcastSender(shared);
  return [tx, tx.subscribe()];
}

// watch

/** A watch channel: the latest value and its version; `change` fires on every send and when the sender closes. */
class WatchShared<T> extends EventTarget {
  version = 0;
  closed = false;
  readonly receivers = new Set<WatchReceiver<T>>();

  constructor(public value: T) {
    super();
  }

  /** The waits parked on the channel (tests check that none is left behind). */
  get waiters(): unknown[] {
    return getEventListeners(this, "change");
  }

  publish(): void {
    this.version += 1;
    this.dispatchEvent(new Event("change"));
  }
}

/** The sending half of a [`watch`] channel. */
export class WatchSender<T> {
  constructor(private readonly shared: WatchShared<T>) {}

  /** Stores `value` and notifies; throws SendError (value not stored) when no receiver is left, as tokio does. */
  send(value: T): void {
    if (this.shared.receivers.size === 0) {
      throw new SendError(value);
    }
    this.sendReplace(value);
  }

  /** Stores `value` whether or not anyone listens, and returns the previous value. */
  sendReplace(value: T): T {
    const old = this.shared.value;
    this.shared.value = value;
    this.shared.publish();
    return old;
  }

  /** Changes the value in place (or to what `f` returns) and notifies. */
  sendModify(f: (value: T) => T | undefined): void {
    const next = f(this.shared.value);
    if (next !== undefined) {
      this.shared.value = next;
    }
    this.shared.publish();
  }

  borrow(): T {
    return this.shared.value;
  }

  subscribe(): WatchReceiver<T> {
    const r = new WatchReceiver(this.shared, this.shared.version);
    this.shared.receivers.add(r);
    return r;
  }

  receiverCount(): number {
    return this.shared.receivers.size;
  }

  /** Drops the sender: receivers' `changed()` resolve false once they have seen the last value. */
  close(): void {
    this.shared.closed = true;
    this.shared.dispatchEvent(new Event("change"));
  }
}

/** The receiving half of a [`watch`] channel. */
export class WatchReceiver<T> {
  /** Aborted by `close()`: ends this receiver's parked waits. */
  private readonly gone = new AbortController();

  constructor(
    private readonly shared: WatchShared<T>,
    private seen: number,
  ) {}

  borrow(): T {
    return this.shared.value;
  }

  borrowAndUpdate(): T {
    this.seen = this.shared.version;
    return this.shared.value;
  }

  /**
   * Waits for a value not seen yet and marks it seen: true, or false once the sender is closed. An aborted `signal`
   * ends the wait (rejecting with its reason), as dropping tokio's `changed()` future does.
   */
  async changed(signal?: AbortSignal): Promise<boolean> {
    for (;;) {
      if (this.shared.version !== this.seen) {
        this.seen = this.shared.version;
        return true;
      }
      if (this.shared.closed || this.gone.signal.aborted) {
        return false;
      }
      await this.park(signal);
    }
  }

  /**
   * The first value (current included) for which `pred` holds, or null once the sender is closed first. An aborted
   * `signal` ends the wait (rejecting with its reason).
   */
  async waitFor(pred: (value: T) => boolean, signal?: AbortSignal): Promise<T | null> {
    for (;;) {
      this.seen = this.shared.version;
      const value = this.shared.value;
      if (pred(value)) {
        return value;
      }
      if (this.shared.closed || this.gone.signal.aborted) {
        return null;
      }
      await this.park(signal);
    }
  }

  clone(): WatchReceiver<T> {
    const r = new WatchReceiver(this.shared, this.seen);
    this.shared.receivers.add(r);
    return r;
  }

  /** Drops this receiver: a wait still parked on it ends (false / null). */
  close(): void {
    if (!this.gone.signal.aborted) {
      this.shared.receivers.delete(this);
      this.gone.abort();
    }
  }

  /** Until the channel changes or closes, this receiver closes, or `signal` aborts (rejecting with its reason). */
  private park(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const done = new AbortController(); // removes all three listeners
    const opts = { once: true, signal: done.signal };
    const wake = (): void => {
      done.abort();
      resolve();
    };
    this.shared.addEventListener("change", wake, opts);
    this.gone.signal.addEventListener("abort", wake, opts);
    signal?.addEventListener(
      "abort",
      () => {
        done.abort();
        reject(signal.reason);
      },
      opts,
    );
    return promise;
  }
}

/** `tokio::sync::watch::channel(init)`. */
export function watch<T>(init: T): [WatchSender<T>, WatchReceiver<T>] {
  const tx = watchSender(init);
  return [tx, tx.subscribe()];
}

/** A watch sender with no receiver yet (`watch::Sender::new(init)`). */
export function watchSender<T>(init: T): WatchSender<T> {
  return new WatchSender(new WatchShared(init));
}

// mpsc

/** A Web `ReadableStream` that queues `capacity` chunks at most, its controller and its reader. */
function boundedStream<T>(capacity: number, pull: () => void) {
  let ctl: ReadableStreamDefaultController<T> | undefined;
  const stream = new ReadableStream<T>(
    {
      start: (c) => {
        ctl = c;
      },
      pull,
    },
    new CountQueuingStrategy({ highWaterMark: capacity }),
  );
  if (ctl === undefined) {
    throw new Error("ReadableStream did not start");
  }
  return { ctl, reader: stream.getReader() };
}

/** An mpsc channel's state: the stream's queue holds what is sent and not received yet. */
class MpscShared<T> {
  readonly ctl: ReadableStreamDefaultController<T>;
  readonly reader: ReturnType<typeof boundedStream<T>>["reader"];
  senders = 1;
  /** Every sender is closed: the receiver drains what is queued, then gets null. */
  closedTx = false;
  closedRx = false;
  /** Senders waiting for room, woken when the stream pulls (the queue went below `capacity`). */
  readonly room: (() => void)[] = [];

  constructor(readonly capacity: number) {
    const { ctl, reader } = boundedStream<T>(capacity, () => {
      for (const wake of this.room.splice(0)) {
        wake();
      }
    });
    this.ctl = ctl;
    this.reader = reader;
  }

  /** Values queued and not read yet (while a sender is open). */
  queued(): number {
    return this.capacity - (this.ctl.desiredSize ?? this.capacity);
  }
}

/** The sending half of an [`mpsc`] channel. */
export class MpscSender<T> {
  private dropped = false;
  constructor(private readonly shared: MpscShared<T>) {}

  /** Waits for room and queues `value`; false when the receiver is closed. */
  async send(value: T): Promise<boolean> {
    const s = this.shared;
    for (;;) {
      if (s.closedRx || s.closedTx) {
        return false;
      }
      if (s.queued() < s.capacity) {
        s.ctl.enqueue(value);
        return true;
      }
      const { promise, resolve } = Promise.withResolvers<void>();
      s.room.push(resolve);
      await promise;
    }
  }

  trySend(value: T): "ok" | "full" | "closed" {
    const s = this.shared;
    if (s.closedRx || s.closedTx) {
      return "closed";
    }
    if (s.queued() >= s.capacity) {
      return "full";
    }
    s.ctl.enqueue(value);
    return "ok";
  }

  isClosed(): boolean {
    return this.shared.closedRx;
  }

  clone(): MpscSender<T> {
    this.shared.senders += 1;
    return new MpscSender(this.shared);
  }

  /** Drops this sender; once all are gone the receiver drains then gets null. */
  close(): void {
    const s = this.shared;
    if (this.dropped) {
      return;
    }
    this.dropped = true;
    s.senders -= 1;
    if (s.senders <= 0 && !s.closedTx) {
      s.closedTx = true;
      if (!s.closedRx) {
        s.ctl.close();
      }
    }
  }
}

/** The receiving half of an [`mpsc`] channel. */
export class MpscReceiver<T> {
  constructor(private readonly shared: MpscShared<T>) {}

  /** The next value, or null once every sender is closed and the queue is empty. */
  async recv(): Promise<T | null> {
    if (this.shared.closedRx) {
      return null;
    }
    const r = await this.shared.reader.read();
    return r.done ? null : r.value;
  }

  /**
   * `recvNow` returns a queued value or `null` when the stream is empty or closed.
   * Stream reads return promises, so the method is async.
   */
  async recvNow(): Promise<T | null> {
    const s = this.shared;
    // With every sender closed, a read never waits: it takes what is queued or ends.
    if (s.closedRx || (!s.closedTx && s.queued() === 0)) {
      return null;
    }
    const r = await s.reader.read();
    return r.done ? null : r.value;
  }

  /** Drops the receiver: what is queued is dropped, senders see closed. */
  close(): void {
    const s = this.shared;
    if (s.closedRx) {
      return;
    }
    s.closedRx = true;
    void s.reader.cancel();
    for (const wake of s.room.splice(0)) {
      wake();
    }
  }
}

/** `tokio::sync::mpsc::channel(capacity)`. */
export function mpsc<T>(capacity: number): [MpscSender<T>, MpscReceiver<T>] {
  if (!Number.isSafeInteger(capacity) || capacity < 1) {
    throw new RangeError("mpsc bounded channel requires buffer > 0");
  }
  const shared = new MpscShared<T>(capacity);
  return [new MpscSender(shared), new MpscReceiver(shared)];
}
