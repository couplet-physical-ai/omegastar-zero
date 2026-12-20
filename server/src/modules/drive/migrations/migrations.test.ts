import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { AppState } from "../../../core/index.ts";
import { TempDb, testState } from "../../../core/testing.ts";
import m18000 from "./18000_drive.sql" with { type: "text" };
import { MIGRATOR } from "./index.ts";

/** Whether the database refused the statement. */
async function refused(query: Promise<unknown>): Promise<boolean> {
  try {
    await query;
    return false;
  } catch {
    return true;
  }
}

describe("drive migrations", () => {
  // The database is made and dropped outside the test: CREATE and DROP DATABASE wait on a cluster-wide checkpoint,
  // which costs seconds when other test processes write.
  let temp: TempDb | null = null;
  let state: AppState | null = null;
  beforeAll(async () => {
    temp = await TempDb.create();
    if (temp === null) return;
    state = testState([]);
    await state.attachDb(await temp.connect());
  });
  afterAll(async () => {
    await state?.dbIfAttached()?.close();
    await temp?.drop();
  });

  test("18000 makes the omz.drive_* tables, and their checks hold", async () => {
    if (state === null) return;
    const sql = state.db().sql;
    await sql.unsafe(m18000);
    const tables = await sql.unsafe<{ name: string }[]>(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'omz' AND table_name LIKE 'drive\\_%' ORDER BY 1",
    );
    expect(tables.map((row) => row.name)).toEqual([
      "drive_comments",
      "drive_handovers",
      "drive_links",
      "drive_people",
      "drive_seen",
      "drive_uploads",
    ]);
    const person = "0193b6f0-0000-7000-8000-000000000001";
    await sql.unsafe(
      "INSERT INTO omz.drive_uploads (id, person_id, drive_id, parent_id, name, size, engine_url, expires_at) " +
        "VALUES ($1, $2, 'd', 'p', 'a.bin', 10, 'http://engine/data/x', now() + interval '1 day')",
      ["0193b6f0-0000-7000-8000-0000000000a1", person],
    );
    expect(await refused(sql.unsafe('UPDATE omz.drive_uploads SET "offset" = 11'))).toBe(true);
    const empty = sql.unsafe(
      "INSERT INTO omz.drive_comments (id, item_id, author_id, author_name, body) VALUES ($1, 'i', $2, 'Ada', '')",
      ["0193b6f0-0000-7000-8000-0000000000c1", person],
    );
    expect(await refused(empty)).toBe(true);
    expect(MIGRATOR).toBeDefined();
  });
});
