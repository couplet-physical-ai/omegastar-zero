import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { type AppState, Db } from "../../core/index.ts";
import { skipOrFail } from "../../core/testing.ts";
import { KEY, tryLock } from "./lock.ts";

// The lock is PostgreSQL's own, so these tests take it on the native test server.
// They create no database, since an advisory lock needs none.
// They use the database of OMZ_TEST_DATABASE_URL as it is, under a key of their own.

const BASE = process.env["OMZ_TEST_DATABASE_URL"] ?? "";

/** What `tryLock` reads of the state: the server's connection string. */
function server(): AppState {
  return { db: () => ({ url: () => BASE }) } as unknown as AppState;
}

/** A key no other run uses, in the positive int8 range. */
function freshKey(): bigint {
  return BigInt(`0x${randomBytes(8).toString("hex")}`) & 0x3fff_ffff_ffff_ffffn;
}

/** The backends that hold the advisory lock `key` in the current database. */
async function holders(db: Db, key: bigint): Promise<number[]> {
  const rows = await db.sql.unsafe<{ pid: number }[]>(
    "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted AND objsubid = 1 AND classid = $1::bigint::oid AND objid = $2::bigint::oid " +
      "AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
    [(key >> 32n).toString(), (key & 0xffff_ffffn).toString()],
  );
  return rows.map((row) => row.pid);
}

describe("the CRM lock", () => {
  test("its key is the bytes of omzcrmlk", () => {
    expect(Buffer.from(KEY.toString(16), "hex").toString("latin1")).toBe("omzcrmlk");
  });

  test("one session holds it: a second one gets nothing, never waits, and gets it once the first gives it back", async () => {
    if (BASE === "") return skipOrFail("OMZ_TEST_DATABASE_URL is not set");
    const key = freshKey();
    const first = await tryLock(server(), key);
    expect(first).not.toBeNull();
    const started = performance.now();
    expect(await tryLock(server(), key)).toBeNull();
    expect(performance.now() - started).toBeLessThan(2000);
    await first?.release();
    const second = await tryLock(server(), key);
    expect(second).not.toBeNull();
    await second?.release();
    await second?.release();
  });

  test("a holder whose session ends, as when its process dies, gives it back", async () => {
    if (BASE === "") return skipOrFail("OMZ_TEST_DATABASE_URL is not set");
    const key = freshKey();
    const admin = await Db.connect(BASE);
    try {
      const held = await tryLock(server(), key);
      expect(held).not.toBeNull();
      const [pid, ...others] = await holders(admin, key);
      expect(pid).toBeDefined();
      expect(others).toEqual([]);
      await admin.sql.unsafe("SELECT pg_terminate_backend($1, 5000)", [pid ?? 0]);
      const next = await tryLock(server(), key);
      expect(next).not.toBeNull();
      // Giving back a lock whose session is gone does not fail.
      await held?.release();
      await next?.release();
      expect(await holders(admin, key)).toEqual([]);
    } finally {
      await admin.close();
    }
  });
});
