//! Store parity checks (no Rust counterpart): `date` values chrono writes outside PostgreSQL's own text
//! (`+12345-01-01`, BC years) and the `invalid_cursor` refusals of the people list.

import { describe, expect, test } from "bun:test";

import { encodeCursor, ListQuery, newId, OmzError } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { spec } from "./index.ts";
import * as store from "./store.ts";

/// A cursor of any JSON text.
function raw(text: string): string {
  return Buffer.from(text).toString("base64url");
}

describe("store", () => {
  test("start_date_round_trips_chrono_text", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const state = testState([spec()]);
    await state.attachDb(await temp.connect());
    try {
      const sql = state.db().sql;
      const id = newId();
      await store.insert(sql, { id, email: "ada@example.org", name: "Ada", joined: true });
      for (const date of ["2026-03-01", "+12345-01-01", "-0043-03-15", "0000-01-01"]) {
        await store.update(sql, id, { start_date: date });
        expect((await store.findPerson(sql, id)).start_date).toBe(date);
      }
      // An absent start date keeps the stored one (`COALESCE`).
      await store.update(sql, id, { phone: "1" });
      expect((await store.findPerson(sql, id)).start_date).toBe("0000-01-01");
    } finally {
      await state.db().close();
      await temp.drop();
    }
  });

  test("cursor_keys_report_serde_json_errors", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const state = testState([spec()]);
    await state.attachDb(await temp.connect());
    try {
      const sql = state.db().sql;
      /// `[status, error.code]` of the list refusing `cursor`, or `accepted`.
      const outcome = async (cursor: string): Promise<"accepted" | [number, string | undefined]> => {
        try {
          await store.list(sql, new ListQuery({ cursor }), {});
          return "accepted";
        } catch (error) {
          if (!(error instanceof OmzError)) throw error;
          return [error.status(), error.code];
        }
      };
      // `serde_json::from_slice::<Uuid>` of the decoded cursor refused each of these, as the Rust server did:
      // 400 `invalid_cursor` (the parser's wording is not pinned).
      const U = "0190f0a8-1c2b-7d3e-8f40-123456789abc";
      const cases = ['"x"', "1", "null", "[]", "{}", "1.5", "true", `"${U}" 1`, "", "12345"];
      for (const json of cases) {
        expect([json, await outcome(raw(json))]).toEqual([json, [400, "invalid_cursor"]]);
      }
      const id = newId();
      expect((await store.list(sql, new ListQuery({ cursor: encodeCursor(`URN:UUID:${id}`) }), {})).items).toEqual([]);
    } finally {
      await state.db().close();
      await temp.drop();
    }
  });
});
