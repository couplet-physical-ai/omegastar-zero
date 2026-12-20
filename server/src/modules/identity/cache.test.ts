import { expect, spyOn, test } from "bun:test";

import { LoadingCache } from "./cache.ts";

const SECOND = 1000;
const TTL = 60 * SECOND;

/// A clock the test moves by hand.
class Clock {
  ms = 1_000_000;
  now(): number {
    return this.ms;
  }
}

/// A cache whose loads the test counts, each answering `<key>@<load number>`.
function counted(clock = new Clock()): [LoadingCache<{ v: string }, null>, string[], Clock] {
  const loads: string[] = [];
  const cache = new LoadingCache<{ v: string }, null>(
    (key) => {
      loads.push(key);
      return Promise.resolve({ v: `${key}@${loads.length}` });
    },
    TTL,
    clock,
  );
  return [cache, loads, clock];
}

/// A promise the test settles by hand.
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

test("entries_live_until_their_deadline", async () => {
  const [cache, loads, clock] = counted();
  expect(await cache.get("a", null)).toEqual({ v: "a@1" });
  clock.ms += 59 * SECOND;
  expect(await cache.get("a", null)).toEqual({ v: "a@1" });
  clock.ms += 2 * SECOND;
  // An expired entry is loaded again.
  expect(await cache.get("a", null)).toEqual({ v: "a@2" });
  expect(loads).toEqual(["a", "a"]);
});

test("put_for_counts_from_now", async () => {
  const [cache, loads, clock] = counted();
  cache.put("a", { v: "kept" });
  expect(await cache.get("a", null)).toEqual({ v: "kept" });
  cache.put("b", { v: "short" }, SECOND);
  clock.ms += 2 * SECOND;
  expect(await cache.get("a", null)).toEqual({ v: "kept" });
  expect(await cache.get("b", null)).toEqual({ v: "b@1" });
  expect(loads).toEqual(["b"]);
});

test("remove_forgets_one_entry", async () => {
  const [cache] = counted();
  cache.put("a", { v: "1" });
  cache.put("b", { v: "2" });
  cache.forget("a");
  expect(await cache.get("a", null)).toEqual({ v: "a@1" });
  expect(await cache.get("b", null)).toEqual({ v: "2" });
  cache.clear();
  expect(await cache.get("b", null)).toEqual({ v: "b@2" });
});

test("a_miss_loads_once_for_every_waiting_request", async () => {
  const pending = deferred<{ v: string }>();
  let loads = 0;
  const cache = new LoadingCache<{ v: string }, null>(() => {
    loads += 1;
    return pending.promise;
  }, TTL);
  const waiting = Array.from({ length: 10 }, () => cache.get("a", null));
  pending.resolve({ v: "loaded" });
  const values = await Promise.all(waiting);
  expect(loads).toBe(1);
  expect(values.every((value) => value.v === "loaded")).toBe(true);
  // Every request gets its own copy.
  (values[0] as { v: string }).v = "changed";
  expect(await cache.get("a", null)).toEqual({ v: "loaded" });
  expect(loads).toBe(1);
});

test("forgetting_a_key_during_its_load_drops_the_result", async () => {
  for (const change of ["forget", "clear"] as const) {
    const answers = [deferred<{ v: string }>(), deferred<{ v: string }>()];
    let loads = 0;
    const cache = new LoadingCache<{ v: string }, null>(() => {
      loads += 1;
      return (answers[loads - 1] as (typeof answers)[number]).promise;
    }, TTL);
    const waiting = [cache.get("a", null), cache.get("a", null)];
    // The roles change while the first load runs.
    if (change === "forget") cache.forget("a");
    else cache.clear();
    (answers[0] as (typeof answers)[number]).resolve({ v: "before the change" });
    await Bun.sleep(0);
    (answers[1] as (typeof answers)[number]).resolve({ v: "after the change" });
    expect([change, await Promise.all(waiting)]).toEqual([
      change,
      [{ v: "after the change" }, { v: "after the change" }],
    ]);
    expect([change, loads]).toEqual([change, 2]);
    expect(await cache.get("a", null)).toEqual({ v: "after the change" });
    expect([change, loads]).toEqual([change, 2]);
  }
});

test("a_failed_load_fails_the_waiting_requests_and_is_not_kept", async () => {
  let loads = 0;
  const failing = deferred<{ v: string }>();
  const cache = new LoadingCache<{ v: string }, null>(() => {
    loads += 1;
    return loads === 1 ? failing.promise : Promise.resolve({ v: "second" });
  }, TTL);
  const waiting = [cache.get("a", null), cache.get("a", null)].map((p) => p.catch((error: unknown) => error));
  failing.reject(new Error("keycloak is down"));
  const errors = await Promise.all(waiting);
  expect(errors.map((error) => (error as Error).message)).toEqual(["keycloak is down", "keycloak is down"]);
  expect(await cache.get("a", null)).toEqual({ v: "second" });
  expect(loads).toBe(2);
});

test("a_request_waiting_on_a_reload_when_the_key_is_forgotten_loads_again", async () => {
  const clock = new Clock();
  const answers = [deferred<{ v: string }>(), deferred<{ v: string }>(), deferred<{ v: string }>()];
  let loads = 0;
  const cache = new LoadingCache<{ v: string }, null>(
    () => {
      loads += 1;
      return (answers[loads - 1] as (typeof answers)[number]).promise;
    },
    TTL,
    clock,
  );
  const first = cache.get("a", null);
  (answers[0] as (typeof answers)[number]).resolve({ v: "old roles" });
  expect(await first).toEqual({ v: "old roles" });
  // The entry expires; a reload starts while the expired value is still held, then the roles change.
  clock.ms += 2 * TTL;
  const waiting = [cache.get("a", null), cache.get("a", null)];
  cache.forget("a");
  (answers[1] as (typeof answers)[number]).resolve({ v: "read before the change" });
  await Bun.sleep(0);
  (answers[2] as (typeof answers)[number]).resolve({ v: "new roles" });
  expect(await Promise.all(waiting)).toEqual([{ v: "new roles" }, { v: "new roles" }]);
  expect(loads).toBe(3);
});

/// One load the test settles by hand.
type Load = ReturnType<typeof deferred<{ v: string }>>;

/// A cache that serves a value for one more `TTL` past its time while it is refreshed.
/// Each load waits until the test settles it.
function refreshed(clock: Clock): [LoadingCache<{ v: string }, null>, Load[]] {
  const loads: Load[] = [];
  const cache = new LoadingCache<{ v: string }, null>(
    () => {
      const load = deferred<{ v: string }>();
      loads.push(load);
      return load.promise;
    },
    TTL,
    clock,
    TTL,
  );
  return [cache, loads];
}

/// The `n`th load of a test.
function nth<T>(loads: T[], n: number): T {
  return loads[n] as T;
}

/// What `promise` holds once the pending callbacks have run, or `waiting` while it waits on a load.
function atOnce<T>(promise: Promise<T>): Promise<T | "waiting"> {
  return Promise.race([promise, Bun.sleep(0).then(() => "waiting" as const)]);
}

/// What the server logs on stderr while `run` runs.
async function logged(run: () => Promise<void>): Promise<string> {
  let text = "";
  const spy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    text += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array);
    return true;
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return text;
}

/// Loads "a" as `old` and lets it go stale.
async function staleOld(cache: LoadingCache<{ v: string }, null>, loads: Load[], clock: Clock): Promise<void> {
  const first = cache.get("a", null);
  nth(loads, 0).resolve({ v: "old" });
  expect(await first).toEqual({ v: "old" });
  clock.ms += TTL + SECOND;
}

test("a_stale_value_is_served_at_once_while_one_load_refreshes_it", async () => {
  const clock = new Clock();
  const [cache, loads] = refreshed(clock);
  await staleOld(cache, loads, clock);
  const answers = Array.from({ length: 5 }, () => atOnce(cache.get("a", null)));
  expect(await Promise.all(answers)).toEqual(Array.from({ length: 5 }, () => ({ v: "old" })));
  // One refresh serves every request.
  expect(loads.length).toBe(2);
  nth(loads, 1).resolve({ v: "new" });
  await Bun.sleep(0);
  expect(await atOnce(cache.get("a", null))).toEqual({ v: "new" });
  expect(loads.length).toBe(2);
});

test("a_failed_refresh_keeps_the_stale_value_and_logs_once_per_value", async () => {
  const clock = new Clock();
  const [cache, loads] = refreshed(clock);
  await staleOld(cache, loads, clock);
  const text = await logged(async () => {
    expect(await atOnce(cache.get("a", null))).toEqual({ v: "old" });
    nth(loads, 1).reject(new Error("keycloak is down"));
    await Bun.sleep(0);
    // The next request tries again and still gets the stale value.
    expect(await atOnce(cache.get("a", null))).toEqual({ v: "old" });
    expect(loads.length).toBe(3);
    nth(loads, 2).reject(new Error("keycloak is still down"));
    await Bun.sleep(0);
    expect(await atOnce(cache.get("a", null))).toEqual({ v: "old" });
    nth(loads, 3).resolve({ v: "new" });
    await Bun.sleep(0);
    expect(await atOnce(cache.get("a", null))).toEqual({ v: "new" });
    // A failed refresh of the new value is logged again.
    clock.ms += TTL + SECOND;
    expect(await atOnce(cache.get("a", null))).toEqual({ v: "new" });
    nth(loads, 4).reject(new Error("keycloak is down again"));
    await Bun.sleep(0);
  });
  expect(loads.length).toBe(5);
  expect(text.match(/cache refresh failed/g)?.length).toBe(2);
  expect([text.includes("keycloak is down"), text.includes("still down"), text.includes("down again")]).toEqual([
    true,
    false,
    true,
  ]);
});

test("forgetting_a_stale_value_drops_it_at_once", async () => {
  for (const change of ["forget", "clear"] as const) {
    const clock = new Clock();
    const [cache, loads] = refreshed(clock);
    await staleOld(cache, loads, clock);
    expect([change, await atOnce(cache.get("a", null))]).toEqual([change, { v: "old" }]);
    // The roles change while the refresh runs: the next request waits for a load that starts after the change.
    if (change === "forget") cache.forget("a");
    else cache.clear();
    const next = cache.get("a", null);
    expect([change, await atOnce(next), loads.length]).toEqual([change, "waiting", 3]);
    nth(loads, 1).resolve({ v: "read before the change" });
    await Bun.sleep(0);
    nth(loads, 2).resolve({ v: "after the change" });
    expect([change, await next]).toEqual([change, { v: "after the change" }]);
    expect([change, await atOnce(cache.get("a", null)), loads.length]).toEqual([
      change,
      { v: "after the change" },
      3,
    ]);
  }
});

test("a_value_older_than_its_stale_time_waits_for_its_load", async () => {
  const clock = new Clock();
  const [cache, loads] = refreshed(clock);
  await staleOld(cache, loads, clock);
  await logged(async () => {
    expect(await atOnce(cache.get("a", null))).toEqual({ v: "old" });
    nth(loads, 1).reject(new Error("keycloak is down"));
    await Bun.sleep(0);
  });
  // Twice its time old, the value is not served: the request waits as on a miss, and fails with its load.
  clock.ms += TTL;
  const late = cache.get("a", null);
  expect(await atOnce(late)).toBe("waiting");
  const failed = late.catch((error: unknown) => (error as Error).message);
  nth(loads, 2).reject(new Error("keycloak is still down"));
  expect(await failed).toBe("keycloak is still down");
  const next = cache.get("a", null);
  expect(await atOnce(next)).toBe("waiting");
  nth(loads, 3).resolve({ v: "new" });
  expect(await next).toEqual({ v: "new" });
  expect(loads.length).toBe(4);
});
