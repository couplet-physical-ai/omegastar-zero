import { describe, expect, test } from "bun:test";

import postgres from "postgres";

import {
  arr,
  arrayLiteral,
  arrayParam,
  type Db,
  JSON_NULL,
  parseArrayText,
  poolOptions,
  type Sql,
  transaction,
  wrapSql,
} from "./db.ts";
import { OmzError, sqlState } from "./error.ts";
import { TempDb } from "./testing.ts";

async function withDb(run: (db: Db) => Promise<void>): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) return;
  const db = await temp.connect();
  try {
    await run(db);
  } finally {
    await db.close();
    await temp.drop();
  }
}

/// A fresh pool whose first query is the one under test (postgres.js learns array types only after it).
async function fresh(run: (db: { sql: Sql }) => Promise<void>): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) return;
  const sql = wrapSql(postgres(temp.url, poolOptions())) as unknown as Sql;
  try {
    await run({ sql });
  } finally {
    await sql.end({ timeout: 5 });
    await temp.drop();
  }
}

describe("array literals", () => {
  test("elements are quoted and escaped, nulls are NULL", () => {
    expect(arrayLiteral(25, ["a", null, 'q"\\', undefined, ""])).toBe('{"a",NULL,"q\\"\\\\",NULL,""}');
    expect(arrayLiteral(16, [true, false, null])).toBe('{"t","f",NULL}');
    expect(arrayLiteral(17, [new Uint8Array([0, 255])])).toBe('{"\\\\x00ff"}');
    expect(arrayLiteral(3802, [{ type: "a", value: 1 }, [1], JSON_NULL, null])).toBe(
      '{"{\\"type\\":\\"a\\",\\"value\\":1}","[1]","null",NULL}',
    );
    expect(arrayLiteral(23, [[1, 2], [3, null]])).toBe('{{"1","2"},{"3",NULL}}');
    expect(arrayLiteral(25, [])).toBe("{}");
  });

  test("array text parses with NULL as null", () => {
    expect(parseArrayText('{a,NULL,"NULL","x \\"y\\"",""}')).toEqual(["a", null, "NULL", 'x "y"', ""]);
    expect(parseArrayText("{}")).toEqual([]);
    expect(parseArrayText("{{1,2},{3,NULL}}", Number)).toEqual([[1, 2], [3, null]]);
    expect(parseArrayText("[0:1]={t,f}", (raw) => raw === "t")).toEqual([true, false]);
  });
});

describe("array parameters", () => {
  test("bool[] binds on a fresh connection, cast and in unnest", () =>
    fresh(async (db) => {
      const rows = await db.sql.unsafe("SELECT $1::bool[] AS a, (SELECT count(*) FROM unnest($1::bool[])) AS n", [
        [true, false, null],
      ]);
      expect(rows[0]?.["a"]).toEqual([true, false, null]);
      expect(rows[0]?.["n"]).toBe(3);
    }));

  test("text[] and uuid[] with NULL elements bind NULL, not the string", () =>
    fresh(async (db) => {
      const id = "0190a000-0000-7000-8000-000000000001";
      const [row] = await db.sql.unsafe(
        "SELECT $1::text[] AS t, $2::uuid[] AS u, $1::text[] IS NULL AS whole, ($1::text[])[2] IS NULL AS second, " +
          "array_position($2::uuid[], NULL) AS at",
        [
          ["a", null, "NULL"],
          [null, id],
        ],
      );
      expect(row?.["t"]).toEqual(["a", null, "NULL"]);
      expect(row?.["u"]).toEqual([null, id]);
      expect(row?.["whole"]).toBe(false);
      expect(row?.["second"]).toBe(true);
      expect(row?.["at"]).toBe(1);
    }));

  test("bytea[] binds right on a fresh connection", () =>
    fresh(async (db) => {
      const [row] = await db.sql.unsafe("SELECT $1::bytea[] AS b, octet_length(($1::bytea[])[1]) AS len", [
        [new Uint8Array([1, 2, 255]), null, new Uint8Array([])],
      ]);
      expect(row?.["len"]).toBe(3);
      const back = row?.["b"] as (Buffer | null)[];
      expect(back.map((b) => (b === null ? null : [...b]))).toEqual([[1, 2, 255], null, []]);
    }));

  test("int8[], int4[], float8[], jsonb[] and timestamptz[] round trip", () =>
    fresh(async (db) => {
      const [row] = await db.sql.unsafe(
        "SELECT $1::int8[] AS big, $2::int4[] AS small, $3::float8[] AS f, $4::jsonb[] AS j, $5::timestamptz[] AS at",
        [
          [9007199254740991n, null, 1n],
          [1, null, -2],
          [1.5, null, 2],
          [{ type: "x", value: [1] }, null, JSON_NULL, "s"],
          [new Date("2026-12-19T10:00:00.5Z"), null],
        ] as never,
      );
      expect(row?.["big"]).toEqual([9007199254740991, null, 1]);
      expect(row?.["small"]).toEqual([1, null, -2]);
      expect(row?.["f"]).toEqual([1.5, null, 2]);
      expect(row?.["j"]).toEqual([{ type: "x", value: [1] }, null, null, "s"]);
      expect(row?.["at"]).toEqual(["2026-12-19T10:00:00.500Z", null]);
    }));

  test("empty arrays bind as empty arrays", () =>
    fresh(async (db) => {
      const [row] = await db.sql.unsafe(
        "SELECT $1::bool[] AS b, $2::uuid[] AS u, cardinality($3::text[]) AS n, $4::jsonb[] AS j",
        [[], [], [], []],
      );
      expect({ ...row }).toEqual({ b: [], u: [], n: 0, j: [] });
    }));

  test("arr() and arrayParam() type what the server cannot infer", () =>
    fresh(async (db) => {
      const [row] = await db.sql.unsafe(
        "SELECT pg_typeof($1)::text AS a, pg_typeof($2)::text AS b, (SELECT array_agg(x) FROM unnest($3) x) AS c, " +
          "pg_typeof($4)::text AS d, $4 AS j",
        [
          arr(["0190a000-0000-7000-8000-000000000001", null], "uuid"),
          arrayParam(db.sql, [1, 2], "int8"),
          arr([true, null], "bool"),
          arr([{ a: 1 }, JSON_NULL], "jsonb"),
        ],
      );
      expect({ ...row }).toEqual({
        a: "uuid[]",
        b: "bigint[]",
        c: [true, null],
        d: "jsonb[]",
        j: [{ a: 1 }, null],
      });
    }));

  test("unnest of two arrays inserts rows, as syncStates does", () =>
    withDb(async (db) => {
      await db.sql.unsafe("CREATE SCHEMA omz");
      await db.sql.unsafe("CREATE TABLE omz.pairs (id text PRIMARY KEY, enabled bool NOT NULL)");
      await db.sql.unsafe("INSERT INTO omz.pairs SELECT * FROM unnest($1::text[], $2::bool[]) ON CONFLICT (id) DO NOTHING", [
        db.sql.array(["a", "b"]) as never,
        db.sql.array([true, false]) as never,
      ]);
      await db.sql.unsafe("INSERT INTO omz.pairs SELECT * FROM unnest($1::text[], $2::bool[]) ON CONFLICT (id) DO NOTHING", [
        ["b", "c"],
        [true, true],
      ]);
      const rows = await db.sql.unsafe("SELECT id, enabled FROM omz.pairs ORDER BY id");
      expect(rows.map((r) => [r["id"], r["enabled"]])).toEqual([
        ["a", true],
        ["b", false],
        ["c", true],
      ]);
    }));

  test("plain arrays bind in tagged templates, transactions and reserved connections", () =>
    fresh(async (db) => {
      const tagged = await db.sql`SELECT ${[true, null]}::bool[] AS a`;
      expect(tagged[0]?.["a"]).toEqual([true, null]);
      const inTx = await db.sql.begin(async (tx) => {
        const [row] = await tx.unsafe("SELECT $1::bool[] AS a", [[false]]);
        const nested = await tx.savepoint(async (sp) => sp.unsafe("SELECT $1::bytea[] AS b", [[new Uint8Array([7])]]));
        const bytes = (nested[0]?.["b"] as Buffer[] | undefined)?.[0] ?? Buffer.alloc(0);
        return [row?.["a"], [...bytes]];
      });
      expect(inTx).toEqual([[false], [7]]);
      const reserved = await db.sql.reserve();
      try {
        const [row] = await reserved.unsafe("SELECT $1::uuid[] AS u", [[null]]);
        expect(row?.["u"]).toEqual([null]);
      } finally {
        reserved.release();
      }
    }));

  test("a JSON array bound to a jsonb parameter stays JSON", () =>
    withDb(async (db) => {
      const [row] = await db.sql.unsafe("SELECT $1::jsonb AS j, $2::text[] AS t", [["a", 1], ["x"]]);
      expect(row?.["j"]).toEqual(["a", 1]);
      expect(row?.["t"]).toEqual(["x"]);
    }));
});

describe("transaction", () => {
  test("a statement error fn turned into its own error surfaces as fn's error, after the rollback", () =>
    withDb(async (db) => {
      await db.sql.unsafe("CREATE SCHEMA omz");
      await db.sql.unsafe("CREATE TABLE omz.names (name text PRIMARY KEY)");
      await db.sql.unsafe("INSERT INTO omz.names VALUES ('taken')");
      let failed: unknown;
      try {
        await db.transaction(async (tx) => {
          await tx.unsafe("INSERT INTO omz.names VALUES ('new')");
          try {
            await tx.unsafe("INSERT INTO omz.names VALUES ('taken')");
          } catch (error) {
            if (sqlState(error) === "23505") {
              throw OmzError.domain(409, "name_taken", "the name is taken", "Pick another name.");
            }
            throw error;
          }
          return "unreachable";
        });
      } catch (error) {
        failed = error;
      }
      expect(failed).toBeInstanceOf(OmzError);
      expect((failed as OmzError).body().error.code).toBe("name_taken");
      const rows = await db.sql.unsafe("SELECT name FROM omz.names ORDER BY name");
      expect(rows.map((r) => r["name"])).toEqual(["taken"]);
    }));

  test("a plain failure rolls back and rejects with the statement error", () =>
    withDb(async (db) => {
      await db.sql.unsafe("CREATE SCHEMA omz");
      await db.sql.unsafe("CREATE TABLE omz.names (name text PRIMARY KEY)");
      let failed: unknown;
      try {
        await transaction(db.sql, async (tx) => {
          await tx.unsafe("INSERT INTO omz.names VALUES ('a')");
          await tx.unsafe("INSERT INTO omz.names VALUES ('a')");
        });
      } catch (error) {
        failed = error;
      }
      expect(sqlState(failed)).toBe("23505");
      expect((await db.sql.unsafe("SELECT count(*)::int AS n FROM omz.names"))[0]?.["n"]).toBe(0);
      const value = await db.transaction(async (tx) => {
        await tx.unsafe("INSERT INTO omz.names VALUES ($1)", ["b"]);
        return 7;
      });
      expect(value).toBe(7);
      expect((await db.sql.unsafe("SELECT name FROM omz.names")).map((r) => r["name"])).toEqual(["b"]);
    }));
});
