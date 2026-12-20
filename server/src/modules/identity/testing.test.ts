import { expect, test } from "bun:test";
import postgres from "postgres";

import { TempDb } from "./testing.ts";

async function left(name: string): Promise<number> {
  const admin = postgres(process.env["OMZ_TEST_DATABASE_URL"] as string, {
    max: 1,
    connect_timeout: 10,
    onnotice: () => {},
  });
  try {
    const rows = await admin.unsafe("SELECT count(*) FROM pg_database WHERE datname = $1", [name]);
    return Number(rows[0]?.["count"]);
  } finally {
    await admin.end({ timeout: 5 });
  }
}

test("a_test_that_stops_early_leaves_no_database_behind", async () => {
  const db = await TempDb.create();
  if (db === null) return;
  const name = db.name;
  let stopped: unknown;
  try {
    await using held = db;
    expect(held.name).toBe(name);
    throw new Error("stopped early");
  } catch (error) {
    stopped = error;
  }
  expect((stopped as Error).message).toBe("stopped early");
  expect(await left(name)).toBe(0);
});

test("a_finished_test_removes_its_database", async () => {
  const db = await TempDb.create();
  if (db === null) return;
  const name = db.name;
  await db.drop();
  expect(await left(name)).toBe(0);
});
