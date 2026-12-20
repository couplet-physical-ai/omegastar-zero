// A person made again with the same email gets a new id, and the engine answers them with the old person's
// engine user. Recording that must hand the user over, not fail on the user_id key (409 in the Tasks page).

import { describe, expect, test } from "bun:test";

import { TempDb, testState } from "../../core/testing.ts";
import { spec as peopleSpec } from "../people/index.ts";
import { remember } from "./people.ts";
import { spec as tasksSpec } from "./index.ts";

const OLD = "0193f1a2-0000-7000-8000-0000000000a1";
const NEW = "0193f1a2-0000-7000-8000-0000000000a2";

describe("a person made again with the same email", () => {
  test("takes over the engine user the old person had", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const state = testState([peopleSpec(), tasksSpec()]);
    await state.attachDb(await temp.connect());
    try {
      const pool = state.db().sql;
      await remember(pool, { id: OLD, email: "ada@example.com", name: "Ada", active: true }, "kAda");
      await remember(pool, { id: NEW, email: "ada@example.com", name: "Ada Again", active: true }, "kAda");
      const rows = (await pool.unsafe(
        "SELECT person_id::text AS person, user_id AS user, name FROM omz.tasks_people ORDER BY person_id",
      )) as unknown as { person: string; user: string; name: string }[];
      expect(rows.map((row) => [row.person, row.user, row.name])).toEqual([[NEW, "kAda", "Ada Again"]]);
      // the same person again changes nothing but the row's details
      await remember(pool, { id: NEW, email: "ada@example.com", name: "Ada A", active: true }, "kAda");
      const again = (await pool.unsafe("SELECT count(*)::int AS n FROM omz.tasks_people")) as unknown as { n: number }[];
      expect(again[0]?.n).toBe(1);
    } finally {
      await state.db().close();
      await temp.drop();
    }
  });
});
