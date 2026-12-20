import { describe, expect, test } from "bun:test";

import type { Hono } from "hono";

import { Actor, type AppState, type Authenticator, type OmzEnv, newId } from "../../core/index.ts";
import { TempDb, moduleApp, testState } from "../../core/testing.ts";
import { spec } from "./index.ts";
import type { ImportResult } from "./model.ts";

interface ErrorBody {
  error: { code: string; message: string; fields?: Record<string, string> };
}

const BASE = "/api/v1/expenses";
const ADA = Actor.user({ id: newId(), email: "ada@example.com", roles: ["expenses:read", "expenses:write"] });

/** Each request names its actor in `x-test-actor`; without one it is anonymous. */
function actors(named: Record<string, Actor>): Authenticator {
  return (_state, headers) => Promise.resolve(named[headers.get("x-test-actor") ?? ""] ?? Actor.anonymous());
}

/** The module's routes on a database of their own, which is dropped afterwards. Skipped without `OMZ_TEST_DATABASE_URL`. */
async function withApp(run: (app: Hono<OmzEnv>, state: AppState) => Promise<void>): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) return;
  const db = await temp.connect();
  try {
    const state = testState([spec()], { authenticator: actors({ ada: ADA }) });
    await state.attachDb(db);
    await run(moduleApp(state), state);
  } finally {
    await db.close();
    await temp.drop();
  }
}

async function importCsv<T>(app: Hono<OmzEnv>, csv: string): Promise<[number, T]> {
  const response = await app.request(`${BASE}/import`, {
    method: "POST",
    headers: { "x-test-actor": "ada", "content-type": "application/json" },
    body: JSON.stringify({ csv }),
  });
  return [response.status, (await response.json()) as T];
}

/** A CSV with a header line and `count` valid expense rows. */
function csvOf(count: number): string {
  const lines = ["date,merchant,amount,currency"];
  for (let i = 0; i < count; i += 1) lines.push(`2026-03-01,Example Store ${i},1.00,USD`);
  return lines.join("\n");
}

async function countItems(state: AppState): Promise<number> {
  const [row] = await state.db().sql.unsafe<{ n: number }[]>("SELECT count(*)::int AS n FROM omz.expenses_items");
  return row?.n ?? -1;
}

describe("expenses CSV import limit", () => {
  test("an import of 5,000 rows is accepted and reads every row", async () => {
    await withApp(async (app, state) => {
      // One valid row and 4,999 rows without a date, which are refused before any insert, keep the test fast.
      const lines = ["date,merchant,amount,currency", "2026-03-01,Example Store,1.00,USD"];
      for (let i = 1; i < 5000; i += 1) lines.push(`,Example Store ${i},1.00,USD`);
      const [status, result] = await importCsv<ImportResult>(app, lines.join("\n"));
      expect(status).toBe(200);
      expect(result.created).toBe(1);
      expect(result.errors.length).toBe(4999);
      expect(result.errors[0]).toEqual({ row: 2, field: "date", code: "required" });
      expect(result.errors.at(-1)).toEqual({ row: 5000, field: "date", code: "required" });
      expect(await countItems(state)).toBe(1);
    });
  });

  test("an import of 5,001 rows is refused with too_many_rows and creates nothing", async () => {
    await withApp(async (app, state) => {
      const [status, body] = await importCsv<ErrorBody>(app, csvOf(5001));
      expect(status).toBe(400);
      expect(body.error.code).toBe("too_many_rows");
      expect(Object.keys(body.error.fields ?? {})).toEqual(["csv"]);
      expect(await countItems(state)).toBe(0);
    });
  });
});
