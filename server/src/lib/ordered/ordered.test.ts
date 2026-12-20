import { describe, expect, test } from "bun:test";

import { allInOrder, mapInOrder } from "./index.ts";

function later<T>(ms: number, value: T): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms));
}

function failLater(ms: number, message: string): Promise<never> {
  return new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms));
}

/** Item 1 fails late and item 2 fails early. */
function twoFailures(item: number): Promise<number> {
  if (item === 1) return failLater(30, "first");
  if (item === 2) return failLater(1, "second");
  return later(1, item);
}

/** Item 0 fails at once and the others take long. */
function failsFast(item: number): Promise<number> {
  return item === 0 ? failLater(1, "early") : later(500, item);
}

describe("mapInOrder", () => {
  test("answers in the items' order when the calls finish out of order", async () => {
    const got = await mapInOrder([30, 5, 20, 1], 8, (ms, index) => later(ms, `item ${index}`));
    expect(got).toEqual(["item 0", "item 1", "item 2", "item 3"]);
  });

  test("never runs more than the limit at once and starts items in order", async () => {
    let running = 0;
    let most = 0;
    const order: number[] = [];
    await mapInOrder([1, 2, 3, 4, 5, 6, 7], 3, async (item) => {
      order.push(item);
      running += 1;
      most = Math.max(most, running);
      await later(5, null);
      running -= 1;
    });
    expect(most).toBe(3);
    expect(order).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  test("throws the first failure in item order, not the first in time", async () => {
    await expect(mapInOrder([0, 1, 2, 3], 8, twoFailures)).rejects.toThrow("first");
  });

  test("starts nothing after a failure", async () => {
    const seen: number[] = [];
    const work = async (item: number): Promise<number> => {
      seen.push(item);
      if (item === 1) throw new Error("stop");
      return later(1, item);
    };
    await expect(mapInOrder([0, 1, 2, 3, 4], 1, work)).rejects.toThrow("stop");
    expect(seen).toEqual([0, 1]);
  });

  test("does not wait for a slow call after the failure that decides the answer", async () => {
    const started = Date.now();
    await expect(mapInOrder([0, 1], 8, failsFast)).rejects.toThrow("early");
    expect(Date.now() - started).toBeLessThan(400);
  });

  test("an empty list answers at once", async () => {
    expect(await mapInOrder([], 8, () => later(1, 1))).toEqual([]);
  });
});

describe("allInOrder", () => {
  test("answers each call's result in its place", async () => {
    const [a, b, c] = await allInOrder([later(20, "a"), later(1, 2), later(5, true)]);
    expect([a, b, c]).toEqual(["a", 2, true]);
  });

  test("throws the earliest call's failure even when a later one fails first", async () => {
    await expect(allInOrder([later(1, 0), failLater(30, "first"), failLater(1, "second")])).rejects.toThrow("first");
  });
});
