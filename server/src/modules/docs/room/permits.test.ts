import { describe, expect, test } from "bun:test";

import { OmzError } from "../../../core/index.ts";
import { Permits, dbBusy } from "./permits.ts";

describe("permits", () => {
  test("permits bound holders and free on drop", async () => {
    const p = new Permits("t", 1);
    expect([p.name(), p.capacity(), p.available()]).toEqual(["t", 1, 1]);
    const held = await p.acquire(10);
    expect(held).not.toBeNull();
    expect(p.tryAcquire()).toBeNull();
    expect(await p.acquire(20)).toBeNull();
    held?.release();
    // release notes: async-mutex keeps the timed-out wait's place; the freed permit passes through it and is free
    // again a microtask later (tokio took the waiter out at once).
    await Bun.sleep(0);
    expect(p.tryAcquire()).not.toBeNull();
    expect(new Permits("z", 0).capacity()).toBe(1);
    const three = new Permits("three", 3);
    expect([three.capacity(), three.available()]).toEqual([3, 3]);
  });

  test("db busy is a 503", () => {
    const e = dbBusy("x");
    expect(e.message).toContain("x waited");
    expect(e).toBeInstanceOf(OmzError);
    expect(e.kind).toBe("domain");
    expect(e.code).toBe("db_busy");
    expect(e.status()).toBe(503);
  });
});
