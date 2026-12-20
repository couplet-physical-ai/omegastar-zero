// The shared background reading: one read for concurrent callers, the last read between ticks, no reads once
// nobody asks. Fake timers move the clock and the ticks.

import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";

import { Refresher } from "./reading.ts";

const EVERY = 5_000;
const IDLE = 60_000;

/** A read that counts its calls and answers the call number; `hold` keeps the next answers until `release`. */
function counter(): {
  read: (signal: AbortSignal) => Promise<number>;
  calls: () => number;
  signals: AbortSignal[];
  hold: () => void;
  release: () => void;
} {
  let calls = 0;
  let held: Array<() => void> | null = null;
  const signals: AbortSignal[] = [];
  return {
    read: (signal) => {
      calls += 1;
      signals.push(signal);
      const answer = calls;
      if (held === null) return Promise.resolve(answer);
      const waiting = held;
      return new Promise((resolve) => waiting.push(() => resolve(answer)));
    },
    calls: () => calls,
    signals,
    hold: () => {
      held = [];
    },
    release: () => {
      const waiting = held ?? [];
      held = null;
      for (const resolve of waiting) resolve();
    },
  };
}

/** Lets settled promises run their callbacks. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

/** Moves the clock by `ms` in tick-sized steps, letting each read settle. */
async function advance(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 1_000) {
    jest.advanceTimersByTime(Math.min(1_000, left));
    await settle();
  }
}

describe("refresher", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  test("concurrent_callers_share_one_read", async () => {
    const reads = counter();
    reads.hold();
    const refresher = new Refresher(reads.read, { everyMs: EVERY, idleMs: IDLE });
    const answers = Promise.all(Array.from({ length: 10 }, () => refresher.get()));
    expect(reads.calls()).toBe(1);
    reads.release();
    expect(await answers).toEqual(Array.from({ length: 10 }, () => 1));
    refresher.stop();
  });

  test("calls_between_two_ticks_answer_the_last_read", async () => {
    const reads = counter();
    const refresher = new Refresher(reads.read, { everyMs: EVERY, idleMs: IDLE });
    expect(await refresher.get()).toBe(1);
    await advance(EVERY - 1_000);
    expect(await refresher.get()).toBe(1);
    expect(reads.calls()).toBe(1);
    await advance(1_000);
    expect(reads.calls()).toBe(2);
    expect(await refresher.get()).toBe(2);
    refresher.stop();
  });

  test("reads_stop_once_nobody_asked_for_the_idle_window", async () => {
    const reads = counter();
    const refresher = new Refresher(reads.read, { everyMs: EVERY, idleMs: IDLE });
    await refresher.get();
    await advance(IDLE);
    // One read at the start, then one per tick until the window ran out.
    const read = reads.calls();
    expect(read).toBe(1 + IDLE / EVERY - 1);
    await advance(10 * IDLE);
    expect(reads.calls()).toBe(read);
    // The first call after the quiet spell waits for a fresh read rather than answering the old one.
    expect(await refresher.get()).toBe(read + 1);
    refresher.stop();
  });

  test("an_invalidated_value_is_read_again_and_a_read_from_before_is_not_kept", async () => {
    const reads = counter();
    const refresher = new Refresher(reads.read, { everyMs: EVERY, idleMs: IDLE });
    expect(await refresher.get()).toBe(1);
    refresher.invalidate();
    expect(await refresher.get()).toBe(2);
    reads.hold();
    await advance(EVERY);
    expect(reads.calls()).toBe(3);
    // Read 3 started before this: the next call waits for read 4.
    refresher.invalidate();
    const next = refresher.get();
    expect(reads.calls()).toBe(4);
    reads.release();
    expect(await next).toBe(4);
    expect(await refresher.get()).toBe(4);
    refresher.stop();
  });

  test("stop_cancels_the_read_in_flight_and_the_ticks", async () => {
    const reads = counter();
    const refresher = new Refresher(reads.read, { everyMs: EVERY, idleMs: IDLE });
    await refresher.get();
    reads.hold();
    await advance(EVERY);
    expect(reads.calls()).toBe(2);
    refresher.stop();
    expect(reads.signals[1]?.aborted).toBe(true);
    reads.release();
    await advance(5 * EVERY);
    expect(reads.calls()).toBe(2);
    // A later call starts again with a signal of its own.
    expect(await refresher.get()).toBe(3);
    expect(reads.signals[2]?.aborted).toBe(false);
    refresher.stop();
  });

  test("reads_stop_while_the_owner_is_inactive", async () => {
    const reads = counter();
    let active = true;
    const refresher = new Refresher(reads.read, { everyMs: EVERY, idleMs: IDLE, active: () => active });
    await refresher.get();
    await advance(EVERY);
    expect(reads.calls()).toBe(2);
    active = false;
    await advance(5 * EVERY);
    expect(reads.calls()).toBe(2);
    refresher.stop();
  });
});
