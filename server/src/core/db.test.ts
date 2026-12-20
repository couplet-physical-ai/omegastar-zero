import { describe, expect, test } from "bun:test";

import { audit } from "./index.ts";
import { Actor } from "./actor.ts";
import { Db, int8 } from "./db.ts";
import { OmzError } from "./error.ts";
import { jsonText } from "./json.ts";
import { TempDb } from "./testing.ts";

describe("db", () => {
  test("connect rejects a bad url", async () => {
    let error: unknown;
    try {
      await Db.connect("mysql://nope");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(OmzError);
    expect((error as OmzError).kind).toBe("db");
  });

  test("values come back in their Rust wire shape", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const db = await temp.connect();
    try {
      const [row] = await db.sql.unsafe(
        "SELECT '2026-12-19 10:00:00.123456+00'::timestamptz AS at, " +
          "ARRAY['2026-12-19 10:00:00.5+00'::timestamptz] AS ats, " +
          "'2026-12-19 10:00:00.25'::timestamp AS naive, '2026-12-19'::date AS day, " +
          "ARRAY['2026-01-02'::date] AS days, 9007199254740991::int8 AS big, $1::int8 AS bound, " +
          "current_setting('search_path') AS path, current_setting('TimeZone') AS zone",
        [42],
      );
      expect({ ...row }).toEqual({
        at: "2026-12-19T10:00:00.123456Z",
        ats: ["2026-12-19T10:00:00.500Z"],
        naive: "2026-12-19T10:00:00.250",
        day: "2026-12-19",
        days: ["2026-01-02"],
        big: 9007199254740991,
        bound: 42,
        path: "omz",
        zone: "UTC",
      });
      const limited = await db.sql.unsafe("SELECT g FROM generate_series(1, 5) g LIMIT $1", [3]);
      expect(limited.length).toBe(3);
    } finally {
      await db.close();
      await temp.drop();
    }
  });

  test("json values round trip as serde_json::Value, null included", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const db = await temp.connect();
    try {
      await db.sql.unsafe("CREATE SCHEMA omz");
      await db.sql.unsafe("CREATE TABLE omz.audit_log (id uuid PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), actor_kind text NOT NULL, actor_id uuid, action text NOT NULL, target text NOT NULL, data jsonb NOT NULL DEFAULT '{}'::jsonb)");
      const id = await audit.record(db.sql, Actor.setup(), "x.delete", "x:1", null);
      const other = await audit.record(db.sql, Actor.setup(), "x.update", "x:2", { b: 1.5, a: 9007199254740993n });
      const rows = await db.sql.unsafe("SELECT id, data, data IS NULL AS sql_null FROM omz.audit_log ORDER BY id");
      expect(rows.map((r) => [r["id"], r["data"], r["sql_null"]])).toEqual([
        [id, null, false],
        [other, { a: JSON.rawJSON("9007199254740993"), b: 1.5 }, false],
      ]);
      expect(JSON.stringify(rows[1]?.["data"])).toBe('{"a":9007199254740993,"b":1.5}');
    } finally {
      await db.close();
      await temp.drop();
    }
  });
});

describe("int8", () => {
  test("cells are numbers up to 2^53 - 1 and bigints beyond, as sqlx's i64", async () => {
    expect(int8("9007199254740991")).toBe(9007199254740991);
    expect(int8("-9007199254740991")).toBe(-9007199254740991);
    expect(int8("9007199254740992")).toBe(9007199254740992n);
    expect(int8("-9223372036854775808")).toBe(-9223372036854775808n);
    const temp = await TempDb.create();
    if (temp === null) return;
    const db = await temp.connect();
    try {
      const big = 9007199254740993n;
      const [row] = await db.sql.unsafe(
        "SELECT 9007199254740993::int8 AS literal, $1::int8 AS bound, $2 + 0::int8 AS inferred, count(*) AS n, " +
          "ARRAY[1, 9223372036854775807]::int8[] AS list FROM generate_series(1, 3)",
        [big, big],
      );
      expect({ ...row }).toEqual({ literal: big, bound: big, inferred: big, n: 3, list: [1, 9223372036854775807n] });
      // `bigint` is a parameter type of `Sql` (`DbTypes`), in templates, `unsafe` and `array`, with no cast.
      const [tagged] = await db.sql`SELECT ${big} AS v, ${-big}::int8 AS w, ${[big, 2n]} AS a, ${db.sql.array([big, 3n])} AS b`;
      expect({ ...tagged }).toEqual({ v: big, w: -big, a: [big, 2], b: [big, 3] });
      await db.sql`CREATE TEMP TABLE ids (id int8 NOT NULL)`;
      await db.sql`INSERT INTO ids ${db.sql([{ id: big }, { id: 5n }])}`;
      const ids = await db.sql`SELECT id FROM ids WHERE id = ANY(${[big, 5n]}) ORDER BY id`;
      expect(ids.map((r) => r["id"])).toEqual([5, big]);
      // A row's keys keep the column order.
      expect(jsonText({ ...row })).toBe(
        '{"literal":9007199254740993,"bound":9007199254740993,"inferred":9007199254740993,"n":3,"list":[1,9223372036854775807]}',
      );
    } finally {
      await db.close();
      await temp.drop();
    }
  });
  test("close runs every beforeClose hook once, before the connections end, even when one throws", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const db = await temp.connect();
    const seen: string[] = [];
    try {
      db.beforeClose(async () => {
        await db.pool()`SELECT 1`;
        seen.push("queried");
      });
      db.beforeClose(() => {
        throw new Error("a hook that throws at once");
      });
      db.beforeClose(() => Promise.reject(new Error("a hook that rejects")));
      await db.close();
      await db.close();
      expect(seen).toEqual(["queried"]);
    } finally {
      await temp.drop();
    }
  });
});
