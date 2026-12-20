/**
 * What derives share in one process: the derive permits, the spawned derive tasks and the failing pages.
 * The shutdown drain waits for the tasks; the sweeper retries the failing pages.
 */

import { OmzError, PoolTimedOut, sqlState } from "../../core/index.ts";
import { Notify, type Permit, Semaphore, timeout } from "./sync.ts";

/** Derive transactions open at once (each holds a main-pool connection from `begin` to its commit). */
export const DERIVE_PERMITS = 4;
/** A page whose derive failed this many times in a row is logged at error level, once per streak. */
export const FAILING_ALERT = 10;
/** The error class of a sweep derive that stepped aside for an interactive one (not a failure). */
export const YIELDED = "docs_derive_yielded";

/** Who asks for a permit: the sweeper holds at most one while an interactive (REST, socket, settle) derive waits. */
export type Lane = "Interactive" | "Sweep";
export const Lane = {
  Interactive: "Interactive",
  Sweep: "Sweep",
} as const satisfies Record<Lane, Lane>;

/** What a settled derive should log. */
export type Note = "Quiet" | "Warn" | "Alert";
export const Note = {
  Quiet: "Quiet",
  /** The first failure of its class in a row: one warning */
  Warn: "Warn",
  /** The [`FAILING_ALERT`]th failure in a row: one error */
  Alert: "Alert",
} as const satisfies Record<Note, Note>;

/** What asking for a permit gave. */
export type Got =
  | { kind: "Permit"; permit: DerivePermit }
  /** None freed within the wait */
  | { kind: "Busy" }
  /** A sweep derive steps aside: it holds one permit already and an interactive derive waits */
  | { kind: "Yield" };

/** A gauge of work in flight and its high-water mark. */
export class InFlight {
  private nowCount = 0;
  private peakCount = 0;

  /** Counts one in until the guard drops. */
  enter(): Entered {
    this.nowCount += 1;
    this.peakCount = Math.max(this.peakCount, this.nowCount);
    return new Entered(this);
  }

  now(): number {
    return this.nowCount;
  }

  /** The most in flight at once so far. */
  peak(): number {
    return this.peakCount;
  }

  /** @internal Called by [`Entered`] when it drops. */
  leave(): void {
    this.nowCount -= 1;
  }
}

/** One unit counted by an [`InFlight`] gauge; `drop()` (idempotent) counts it out. */
export class Entered {
  private dropped = false;

  constructor(private readonly gauge: InFlight) {}

  drop(): void {
    if (this.dropped) return;
    this.dropped = true;
    this.gauge.leave();
  }

  [Symbol.dispose](): void {
    this.drop();
  }
}

/** One of [`DERIVE_PERMITS`], held from just before a derive's `begin` until it commits or rolls back. */
export class DerivePermit {
  private dropped = false;

  constructor(
    private readonly permit: Permit,
    private readonly open: Entered,
    private readonly swept: Entered | null,
  ) {}

  /** Gives the permit back (Rust: drop); idempotent. */
  drop(): void {
    if (this.dropped) return;
    this.dropped = true;
    // Field drop order of the Rust struct: the permit, then the gauges.
    this.permit.release();
    this.open.drop();
    this.swept?.drop();
  }

  [Symbol.dispose](): void {
    this.drop();
  }
}

class Tasks {
  live = 0;
  readonly idleNotify = new Notify();

  /** Resolves once no task runs; `signal` (a dropped wait) takes the waiter out of the notify queue and rejects. */
  async idle(signal?: AbortSignal): Promise<void> {
    for (;;) {
      // Registered before the check, as `Notified::enable` does: a wake in between is never missed. A waiter
      // not awaited (the check passed) leaves the queue, as a dropped `Notified` does.
      const enabled = new AbortController();
      const notified = this.idleNotify.notified(
        signal === undefined ? enabled.signal : AbortSignal.any([signal, enabled.signal]),
      );
      if (this.live === 0) {
        notified.catch(() => undefined);
        enabled.abort();
        return;
      }
      await notified;
    }
  }
}

/** A running derive task (see [`DeriveState.start`]); `drop()` (idempotent) counts it out. */
export class Running {
  private dropped = false;

  constructor(private readonly tasks: Tasks) {}

  drop(): void {
    if (this.dropped) return;
    this.dropped = true;
    this.tasks.live -= 1;
    if (this.tasks.live === 0) {
      this.tasks.idleNotify.notifyWaiters();
    }
  }

  [Symbol.dispose](): void {
    this.drop();
  }
}

class Streak {
  constructor(
    public cls: string,
    public count: number,
  ) {}

  next(cls: string): Note {
    const changed = this.count === 0 || this.cls !== cls;
    this.cls = cls;
    this.count = Math.min(this.count + 1, 0xffff_ffff);
    if (this.count === FAILING_ALERT) return Note.Alert;
    return changed ? Note.Warn : Note.Quiet;
  }
}

/** The derive bookkeeping of one docs store. */
export class DeriveState {
  private readonly permits = new Semaphore(DERIVE_PERMITS);
  private readonly open = new InFlight();
  private readonly waitingGauge = new InFlight();
  private readonly sweptGauge = new InFlight();
  private longestWaitMs = 0;
  private readonly tasks = new Tasks();
  private readonly failing = new Map<string, Streak>();

  /** `DeriveState::default()`. */
  static default(): DeriveState {
    return new DeriveState();
  }

  /** Waits (first come, first served) at most `wait` ms for a derive permit. */
  async permit(lane: Lane, wait: number): Promise<Got> {
    switch (lane) {
      case "Interactive":
        return this.interactive(wait);
      case "Sweep":
        return this.swept(wait);
    }
  }

  // `time::timeout(wait, permits.acquire())`: a permit within `wait`, else null. The timed-out acquire is dropped:
  // its waiter leaves the queue, and permits assigned to it in the meantime go back (tokio's `Acquire` drop).
  private async acquireWithin(wait: number): Promise<Permit | null> {
    const dropped = new AbortController();
    const acquiring = this.permits.acquire(1, dropped.signal);
    const got = await timeout(wait, acquiring);
    if (got.ok) return got.value;
    dropped.abort();
    acquiring.then(
      (late) => late.release(),
      () => undefined,
    );
    return null;
  }

  private async interactive(wait: number): Promise<Got> {
    const queued = this.waitingGauge.enter();
    const started = performance.now();
    let permit: Permit | null;
    try {
      permit = await this.acquireWithin(wait);
    } finally {
      queued.drop();
    }
    const waited = Math.floor(performance.now() - started);
    this.longestWaitMs = Math.max(this.longestWaitMs, waited);
    if (permit === null) {
      return { kind: "Busy" };
    }
    return { kind: "Permit", permit: new DerivePermit(permit, this.open.enter(), null) };
  }

  // Checked before and after the wait: a sweep never takes a second permit while an interactive derive waits.
  private async swept(wait: number): Promise<Got> {
    if (this.sweepStepsAside()) {
      return { kind: "Yield" };
    }
    const permit = await this.acquireWithin(wait);
    if (permit === null) {
      return { kind: "Busy" };
    }
    if (this.sweepStepsAside()) {
      permit.release();
      return { kind: "Yield" };
    }
    const swept = this.sweptGauge.enter();
    return { kind: "Permit", permit: new DerivePermit(permit, this.open.enter(), swept) };
  }

  private sweepStepsAside(): boolean {
    return this.sweptGauge.now() >= 1 && this.waiting() > 0;
  }

  /** The longest an interactive derive waited for its permit so far, in ms. */
  longestWait(): number {
    return this.longestWaitMs;
  }

  /** Interactive derives waiting for a permit now. */
  waiting(): number {
    return this.waitingGauge.now();
  }

  /** (permits free now, the most derive transactions open at once, the most sweep permits held at once). */
  load(): [number, number, number] {
    return [this.permits.availablePermits(), this.open.peak(), this.sweptGauge.peak()];
  }

  /** Counts a spawned derive task until the guard drops. */
  start(): Running {
    this.tasks.live += 1;
    return new Running(this.tasks);
  }

  /** Waits at most `within` ms until no derive task runs; false when some still did. */
  async waitIdle(within: number): Promise<boolean> {
    const dropped = new AbortController();
    const idle = this.tasks.idle(dropped.signal);
    idle.catch(() => undefined);
    const got = await timeout(within, idle);
    if (!got.ok) dropped.abort();
    return got.ok;
  }

  /** Records how a page's derive ended and what to log about it (a yield changes nothing). */
  settled(page: string, failure: unknown | null): Note {
    if (failure === null || failure === undefined) {
      this.failing.delete(page);
      return Note.Quiet;
    }
    const cls = classOf(failure);
    if (cls === YIELDED) {
      return Note.Quiet;
    }
    let streak = this.failing.get(page);
    if (streak === undefined) {
      streak = new Streak(cls, 0);
      this.failing.set(page, streak);
    }
    return streak.next(cls);
  }

  /** Pages whose last derive failed (`docs_derive_failing_pages` is their count). */
  failingPages(): string[] {
    return [...this.failing.keys()];
  }

  /** `docs_derive_failing_pages`: pages left stale by at least one failed derive in a row. */
  failingCount(): number {
    return this.failing.size;
  }

  /** Forgets failing pages that were derived elsewhere or deleted since. */
  keepFailing(stale: string[]): void {
    for (const page of this.failing.keys()) {
      if (!stale.includes(page)) this.failing.delete(page);
    }
  }
}

/** The stable class of a derive failure (its log and gauge key). */
export function classOf(e: unknown): string {
  const err = OmzError.from(e);
  switch (err.kind) {
    case "db": {
      const cause = err.cause;
      if (sqlState(cause) === "55P03") return "lock_timeout";
      if (cause instanceof PoolTimedOut) return "pool_timeout";
      return "database";
    }
    case "domain":
    case "bad_request":
    case "conflict":
      return err.code ?? "other";
    default:
      return "other";
  }
}
