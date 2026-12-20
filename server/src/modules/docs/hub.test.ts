import { describe, expect, spyOn, test } from "bun:test";

import { AppState, Config, setupAuthenticator } from "../../core/index.ts";

import { ABORT_GRACE, hub, start } from "./hub.ts";
import { sleep } from "./sync.ts";

function state(): AppState {
  return AppState.new(Config.default(), [], setupAuthenticator);
}

// A sleep that a task's abort ends, as tokio's abort drops the sleeping future.
function abortableSleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => resolve(true), ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve(false);
      },
      { once: true },
    );
  });
}

describe("hub", () => {
  test("every clone of the state shares one hub", () => {
    const s = state();
    // Every handler and task holds the same `AppState` object (the Rust clones share one `Arc`).
    expect(hub(s)).toBe(hub(s));
    expect(hub(s)).not.toBe(hub(state()));
  });

  test("stop tells tasks and waits for them", async () => {
    const s = state();
    const docs = start(s);
    let finished = false;
    hub(s).spawn(async (stopping) => {
      await stopping.wait();
      await sleep(50);
      finished = true;
    });
    await sleep(200);
    expect(finished).toBe(false);
    await docs.stop();
    expect(finished).toBe(true);
  });

  test("a task that ignores stop is aborted at the bound", async () => {
    const s = state();
    const docs = start(s);
    let finished = false;
    hub(s).spawn(async (stopping) => {
      // Ignores the stop; only the abort at the bound ends the sleep.
      if (!(await abortableSleep(3_600_000, stopping.signal))) return;
      finished = true;
    });
    const began = performance.now();
    await docs.stopWithin(300);
    const took = performance.now() - began;
    expect(took >= 299.5 && took < 5000, String(took)).toBe(true);
    expect(finished).toBe(false);
    expect(hub(s).tasks().size).toBe(0);
  });

  // TS only: `JoinSet::shutdown` waits for the aborted tasks.
  // Here a task that honours the signal has ended when stop returns.
  // A task that ignores the signal is abandoned after ABORT_GRACE.
  test("stop waits for aborted tasks to end and abandons one that ignores the abort", async () => {
    const s = state();
    const docs = start(s);
    let cleaned = false;
    let ignored = false;
    hub(s).spawn(async (stopping) => {
      const slept = await abortableSleep(3_600_000, stopping.signal);
      await sleep(20);
      cleaned = true;
      // Its IO gave up: an aborted task, not a failed one.
      if (!slept) throw stopping.signal.reason;
    });
    const stubborn = { timer: undefined as ReturnType<typeof setTimeout> | undefined };
    hub(s).spawn(
      () =>
        new Promise<void>((resolve) => {
          stubborn.timer = setTimeout(() => {
            ignored = true;
            resolve();
          }, 3_600_000);
        }),
    );
    const signal = hub(s).stopping().signal;
    expect(signal.aborted).toBe(false);
    const lines: string[] = [];
    const spy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    });
    const began = performance.now();
    try {
      await docs.stopWithin(100);
    } finally {
      spy.mockRestore();
    }
    const took = performance.now() - began;
    clearTimeout(stubborn.timer);
    // The task that ended on the abort is not reported as failed (tokio drops a `Cancelled` join silently).
    expect(lines.some((line) => line.includes("background task failed"))).toBe(false);
    expect(signal.aborted).toBe(true);
    expect(cleaned).toBe(true);
    expect(ignored).toBe(false);
    expect(took >= 99.5 + ABORT_GRACE - 1 && took < 100 + ABORT_GRACE + 2000, String(took)).toBe(true);
  });
});
