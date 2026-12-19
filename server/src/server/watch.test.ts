import { describe, expect, test } from "bun:test";

import { changesTo, isNone, isSome, joined, stopped, until, waitFor, Watch } from "./watch.ts";

const SOON = 50;

/// `tokio::time::timeout(SOON, wait)`: true when `wait` ended in time.
async function inTime(wait: Promise<unknown>, ms = SOON): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([wait.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

describe("watch", () => {
  test("until follows the domain and gives up when its sender is gone", async () => {
    const domain = new Watch<string | undefined>(undefined);
    domain.send("work.example.com");
    expect(await until(domain, isSome)).toBe(true);
    domain.close();
    expect(await until(domain, isNone)).toBe(false);
  });

  test("changes_to gives up when the server drains", async () => {
    const domain = new Watch<string | undefined>(undefined);
    const serving = new Watch(false);
    expect(await changesTo(domain, isNone, serving)).toBe(true);
    const stopping = new Watch(false);
    stopping.send(true);
    expect(await changesTo(domain, isSome, stopping)).toBe(false);
  });

  test("stopped returns once the server drains and never without a sender", async () => {
    const stopping = new Watch(false);
    expect(await inTime(stopped(stopping))).toBe(false);
    stopping.send(true);
    expect(await inTime(stopped(stopping))).toBe(true);
    const orphan = new Watch(false);
    orphan.close();
    expect(await inTime(stopped(orphan))).toBe(false);
  });

  test("joined waits for the listener to end", async () => {
    let done = false;
    const server = (async () => {
      await Bun.sleep(SOON);
      done = true;
    })();
    await joined(server);
    expect(done).toBe(true);
    // A failed listener is logged, not thrown.
    await joined(Promise.reject(new Error("boom")));
  });

  test("changes_to follows a later change and drops its subscriptions", async () => {
    const domain = new Watch<string | undefined>(undefined);
    const stopping = new Watch(false);
    const set = changesTo(domain, isSome, stopping);
    expect(await inTime(set)).toBe(false);
    domain.send("work.example.com");
    expect(await set).toBe(true);
    const unset = changesTo(domain, isNone, stopping);
    stopping.send(true);
    expect(await unset).toBe(false);
  });

  test("wait_for answers at once for the current value and false when the sender goes first", async () => {
    const value = new Watch(1);
    expect(await value.waitFor((n) => n === 1)).toBe(true);
    const later = value.waitFor((n) => n === 3);
    value.send(2);
    expect(await inTime(later)).toBe(false);
    expect(value.send(3)).toBe(2);
    expect(await later).toBe(true);
    const gone = value.waitFor((n) => n === 4);
    value.close();
    expect(await gone).toBe(false);
    // The value still counts after the sender is gone.
    expect(await value.waitFor((n) => n === 3)).toBe(true);
  });

  test("wait_for works on any watchable and stops on abort", async () => {
    const listeners = new Set<(value: number) => void>();
    let current = 0;
    const source = {
      get: () => current,
      subscribe(listener: (value: number) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const reached = waitFor(source, (n) => n > 1);
    current = 2;
    for (const listener of listeners) listener(2);
    expect(await reached).toBe(true);
    expect(listeners.size).toBe(0);
    const abort = new AbortController();
    const cut = waitFor(source, (n) => n > 5, abort.signal);
    abort.abort();
    expect(await cut).toBe(false);
    expect(listeners.size).toBe(0);
  });
});
