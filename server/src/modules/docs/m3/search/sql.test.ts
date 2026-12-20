import { describe, expect, test } from "bun:test";

import { uuidFromU128 } from "../../../../core/index.ts";

import { type Cand, cancellable, capped, Trigrams } from "./sql.ts";

function cands(n: number): Cand[] {
  return Array.from({ length: n }, (_, i) => ({ id: uuidFromU128(BigInt(i)), score: 1.0 }));
}

describe("sql", () => {
  test("candidates past the cap are cut and reported", () => {
    let [kept, partial] = capped(cands(3), 2);
    expect([kept.length, partial]).toEqual([2, true]);
    [kept, partial] = capped(cands(2), 2);
    expect([kept.length, partial]).toEqual([2, false]);
  });

  test("the fuzzy mode names itself", () => {
    expect(Trigrams.Schema("public").name()).toBe("trigram");
    expect(Trigrams.Ilike.name()).toBe("ilike");
  });

  // Beyond the Rust tests: a statement stops with the request that runs it (axum drops the handler future).
  test("an aborted request cancels its statement", async () => {
    let cancelled = 0;
    const { promise, resolve: finish } = Promise.withResolvers<string>();
    const query = Object.assign(promise, { cancel: () => (cancelled += 1) });
    const gone = new AbortController();
    const running = cancellable(query, gone.signal);
    gone.abort();
    expect(cancelled).toBe(1);
    finish("done");
    expect(await running).toBe("done");
    expect(await cancellable(Promise.resolve(1))).toBe(1);
    const early = Object.assign(Promise.resolve(2), { cancel: () => (cancelled += 1) });
    await expect(cancellable(early, AbortSignal.abort(new Error("gone")))).rejects.toThrow("gone");
    expect(cancelled).toBe(1);
  });
});
