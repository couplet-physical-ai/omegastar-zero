import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { Limiter, Lru } from "./cache.ts";

function uuidFromU128(n: number): string {
  const hex = n.toString(16).padStart(32, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

describe("unfurl cache", () => {
  test("the lru evicts the least recent and expires entries", () => {
    const now = performance.now();
    const ttl = 10_000; // ms
    const lru = new Lru<number>(2);
    lru.put("a", 1, ttl, now);
    lru.put("b", 2, ttl, now);
    expect(lru.get("a", now)).toBe(1);
    lru.put("c", 3, ttl, now);
    expect(lru.get("b", now)).toBeUndefined();
    expect([lru.get("a", now), lru.get("c", now)]).toEqual([1, 3]);
    expect(lru.len()).toBe(2);
    // release notes: lru-cache expires an entry once its age is past the ttl.
    // At exactly `now + ttl` it is still a hit. The Rust map missed from `expires <= now`.
    // One millisecond later it is gone.
    expect(lru.get("a", now + ttl + 1)).toBeUndefined();
    lru.put("c", 4, ttl, now);
    expect(lru.get("c", now)).toBe(4);
    expect(lru.len()).toBe(1);
    expect(lru.isEmpty()).toBe(false);
  });

  test("limits slide per person", () => {
    // Whole milliseconds: `now + 60_000 - now` of a fractional float can fall a hair short of the window.
    const now = Math.floor(performance.now());
    const [ana, bo] = [uuidFromU128(1), uuidFromU128(2)];
    const limits = new Limiter();
    expect(limits.allow(ana, 2, now)).toBe(true);
    expect(limits.allow(ana, 2, now + 30_000)).toBe(true);
    expect(limits.allow(ana, 2, now + 59_000)).toBe(false);
    expect(limits.allow(bo, 2, now + 59_000)).toBe(true);
    expect(limits.allow(ana, 2, now + 60_000)).toBe(true);
    expect(limits.allow(ana, 2, now + 61_000)).toBe(false);
  });

  // Not a Rust test. On random operations, the lru-cache path answers like the old hand-written map.
  // That map was a Map in recency order, expired from `expires <= now`.
  // Expiries never fall exactly on a read time: the ttl is 250k + 1 on a 250 ms grid.
  // That boundary is the one documented difference, shown in the next test.
  test("the library lru answers as the old map did", () => {
    type Op = { put: boolean; key: number; step: number; ttl: number };
    const op = fc.record({
      put: fc.boolean(),
      key: fc.integer({ min: 0, max: 15 }),
      step: fc.integer({ min: 0, max: 3 }),
      ttl: fc.integer({ min: 1, max: 6 }),
    });
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 8 }), fc.array(op, { maxLength: 80 }), (cap, ops: Op[]) => {
        const lru = new Lru<number | null>(cap);
        const model = new Map<string, { value: number | null; expires: number }>();
        let now = 1000;
        for (const [i, { put, key: k, step, ttl: t }] of ops.entries()) {
          now += step * 250;
          const key = `k${k % (cap * 2)}`;
          const value = i % 5 === 0 ? null : i;
          if (put) {
            const ttl = t * 250 + 1;
            lru.put(key, value, ttl, now);
            model.delete(key);
            while (model.size >= cap) model.delete(model.keys().next().value as string);
            model.set(key, { value, expires: now + ttl });
          } else {
            const slot = model.get(key);
            let want: number | null | undefined;
            if (slot !== undefined) {
              model.delete(key);
              if (slot.expires > now) {
                model.set(key, slot);
                want = slot.value;
              }
            }
            expect(lru.get(key, now)).toBe(want);
          }
          expect(lru.len()).toBe(model.size);
        }
      }),
      { numRuns: 2000 },
    );
  });

  // release notes: an entry read at exactly its expiry time is still a hit (lru-cache: age > ttl expires).
  test("an entry is a hit at exactly its expiry and gone after it", () => {
    const lru = new Lru<string>(4);
    lru.put("a", "x", 1000, 5000);
    expect(lru.get("a", 6000)).toBe("x");
    expect(lru.get("a", 6001)).toBeUndefined();
    expect(lru.isEmpty()).toBe(true);
  });
});
