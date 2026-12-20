import { describe, expect, test } from "bun:test";

import { OmzError, newId } from "../../core/index.ts";
import { DERIVE_PERMITS, DeriveState, FAILING_ALERT, type Got, Lane, Note, YIELDED } from "./derive_state.ts";
import { timeout } from "./sync.ts";

function failed(code: string): OmzError {
  return OmzError.conflict(code, "");
}

/** Rust `drop(got)`: a permit goes back. */
function drop(...gots: Got[]): void {
  for (const got of gots) {
    if (got.kind === "Permit") got.permit.drop();
  }
}

const SHORT = 20; // ms

describe("derive_state", () => {
  test("failure streaks warn once and alert at the threshold", () => {
    const ds = DeriveState.default();
    const [page, other] = [newId(), newId()];
    expect(ds.settled(page, failed("a"))).toBe(Note.Warn);
    expect(ds.settled(page, failed("a"))).toBe(Note.Quiet);
    expect(ds.settled(page, failed("b"))).toBe(Note.Warn);
    expect(ds.settled(page, failed(YIELDED))).toBe(Note.Quiet);
    for (let i = 3; i < FAILING_ALERT - 1; i += 1) {
      expect(ds.settled(page, failed("b"))).toBe(Note.Quiet);
    }
    expect(ds.settled(page, failed("b"))).toBe(Note.Alert);
    expect(ds.settled(page, failed("b"))).toBe(Note.Quiet);
    expect(ds.settled(other, failed("a"))).toBe(Note.Warn);
    expect(ds.failingCount()).toBe(2);
    ds.keepFailing([other]);
    expect(ds.failingPages()).toEqual([other]);
    expect(ds.settled(other, null)).toBe(Note.Quiet);
    expect(ds.failingCount()).toBe(0);
    expect(ds.settled(page, failed(YIELDED))).toBe(Note.Quiet);
    expect(ds.failingCount()).toBe(0); // a yield is not a failure
  });

  test("load and idle follow permits and tasks", async () => {
    const ds = DeriveState.default();
    expect(ds.load()).toEqual([DERIVE_PERMITS, 0, 0]);
    const sweep = await ds.permit(Lane.Sweep, SHORT);
    const one = await ds.permit(Lane.Interactive, SHORT);
    expect(ds.load()).toEqual([DERIVE_PERMITS - 2, 2, 1]);
    drop(sweep, one);
    expect(ds.load()).toEqual([DERIVE_PERMITS, 2, 1]);
    expect(await ds.waitIdle(SHORT)).toBe(true);
    const running = ds.start();
    expect(await ds.waitIdle(SHORT)).toBe(false);
    running.drop();
    expect(await ds.waitIdle(SHORT)).toBe(true);
  });

  test("a sweep holding a permit steps aside for a waiting interactive derive", async () => {
    const ds = DeriveState.default();
    const held: Got[] = [];
    for (let i = 0; i < DERIVE_PERMITS; i += 1) {
      const got = await ds.permit(Lane.Interactive, SHORT);
      expect(got.kind).toBe("Permit");
      held.push(got);
    }
    const waiter = ds.permit(Lane.Interactive, 5000);
    expect((await timeout(SHORT, waiter)).ok).toBe(false);
    expect(ds.waiting()).toBe(1);
    // no sweep holds a permit yet: it waits like anyone
    expect((await ds.permit(Lane.Sweep, SHORT)).kind).toBe("Busy");
    drop(held.pop() as Got);
    const got = await waiter;
    expect(got.kind).toBe("Permit");
    expect(ds.longestWait()).toBeGreaterThanOrEqual(SHORT);
    held.push(got);
    drop(held.pop() as Got);
    const sweep = await ds.permit(Lane.Sweep, SHORT);
    expect(sweep.kind).toBe("Permit");
    const second = ds.permit(Lane.Interactive, 5000);
    expect((await timeout(SHORT, second)).ok).toBe(false);
    expect((await ds.permit(Lane.Sweep, SHORT)).kind).toBe("Yield");
    drop(sweep);
    expect((await second).kind).toBe("Permit");
  });

  // tokio drops a timed-out `acquire()`: its waiter leaves the semaphore queue, so a permit freed later is free.
  test("a timed out permit wait leaves the queue", async () => {
    const ds = DeriveState.default();
    const held: Got[] = [];
    for (let i = 0; i < DERIVE_PERMITS; i += 1) {
      held.push(await ds.permit(Lane.Interactive, SHORT));
    }
    expect((await ds.permit(Lane.Interactive, SHORT)).kind).toBe("Busy");
    expect((await ds.permit(Lane.Sweep, SHORT)).kind).toBe("Busy");
    expect(ds.waiting()).toBe(0);
    drop(held.pop() as Got);
    // release notes: async-mutex keeps the timed-out waits' places; the freed permit passes through them and is free
    // again a few microtasks later (tokio took them out at once).
    await Bun.sleep(0);
    expect(ds.load()[0]).toBe(1); // nobody queued kept it
    const next = await ds.permit(Lane.Interactive, SHORT);
    expect(next.kind).toBe("Permit");
    expect(ds.load()[0]).toBe(0);
    drop(next, ...held);
    expect(ds.load()[0]).toBe(DERIVE_PERMITS);
  });

  // A dropped `Notified` leaves the notify queue: a wait that timed out or never had to wait leaves nothing behind.
  test("idle waits leave no waiter behind", async () => {
    const ds = DeriveState.default();
    const queued = (): number =>
      (Reflect.get(Reflect.get(Reflect.get(ds, "tasks") as object, "idleNotify") as object, "waiters") as unknown[])
        .length;
    expect(await ds.waitIdle(SHORT)).toBe(true);
    expect(queued()).toBe(0);
    const running = ds.start();
    expect(await ds.waitIdle(SHORT)).toBe(false);
    expect(queued()).toBe(0);
    const idle = ds.waitIdle(5000);
    await Bun.sleep(SHORT);
    expect(queued()).toBe(1);
    running.drop();
    expect(await idle).toBe(true);
    expect(queued()).toBe(0);
  });

  test("sweeps share permits while nobody waits", async () => {
    const ds = DeriveState.default();
    const first = await ds.permit(Lane.Sweep, SHORT);
    expect(first.kind).toBe("Permit");
    expect((await ds.permit(Lane.Sweep, SHORT)).kind).toBe("Permit");
    expect(ds.longestWait()).toBe(0);
    drop(first);
  });
});
