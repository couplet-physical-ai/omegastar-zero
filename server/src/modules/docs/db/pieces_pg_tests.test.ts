// `./pieces.ts` on PostgreSQL. A staged text reads back as the text sent whole (as `text`, `bytea` and `jsonb`).
// Its table ends with the transaction, and a read in pieces brings every row and joins each value back.
// Each test makes its own database from OMZ_TEST_DATABASE_URL and returns early when it is unset.
import { afterEach, expect, test } from "bun:test";

import type { Db, Tx } from "../../../core/index.ts";
import { TempDb } from "../../../core/testing.ts";
import { byRow, fetched, numberOf, pieceBytes, pieces, piecesSql, setPieceSizes, staged } from "./pieces.ts";

afterEach(() => {
  setPieceSizes(undefined);
});

async function withDb(f: (db: Db) => Promise<void>): Promise<void> {
  const temp = await TempDb.create({ template: null });
  if (temp === null) {
    return;
  }
  try {
    const db = await temp.connect();
    try {
      await f(db);
    } finally {
      await db.close();
    }
  } finally {
    await temp.drop();
  }
}

// `f` in a transaction of `db`.
function inTx<T>(db: Db, f: (tx: Tx) => Promise<T>): Promise<T> {
  return db.sql.begin((tx) => f(tx as unknown as Tx)) as Promise<T>;
}

test("a staged text reads back as the text sent whole", () =>
  withDb(async (db) => {
    setPieceSizes({ stage: 16, piece: 8, bytes: 8 });
    // Non-ASCII letters and a surrogate pair across a piece boundary.
    const text = `${"abcdefg"}😀${"é中".repeat(20)}\\"quoted"\ttab\nline${"z".repeat(30)}`;
    expect(pieces(text).length).toBeGreaterThan(5);
    const [same, count] = await inTx(db, async (tx) => {
      const params: unknown[] = [text, text];
      const a = await staged(tx, params, { 1: text });
      expect(typeof params[0]).toBe("number");
      const rows = await tx.unsafe(`SELECT ${a(1, "text")} = $2::text AS same`, params as never);
      const n = await tx.unsafe("SELECT count(*)::int AS n FROM pg_temp.docs_pieces");
      return [(rows[0] as unknown as { same: boolean }).same, (n[0] as unknown as { n: number }).n];
    });
    expect(same).toBe(true);
    expect(count).toBe(pieces(text).length);
    // The table ends with the transaction.
    const after = await db.sql.unsafe("SELECT to_regclass('pg_temp.docs_pieces') IS NULL AS gone");
    expect((after[0] as unknown as { gone: boolean }).gone).toBe(true);
  }));

test("staged texts read back as bytea and jsonb, two in one statement", () =>
  withDb(async (db) => {
    setPieceSizes({ stage: 16, piece: 8, bytes: 8 });
    const bytes = new Uint8Array(100).map((_, i) => (i * 37) % 256);
    const hex = `\\x${Buffer.from(bytes).toString("hex")}`;
    const json = JSON.stringify({ a: [1, 2.5, "x"], b: { c: "é😀", d: null }, e: "a\\b" });
    const got = await inTx(db, async (tx) => {
      const params: unknown[] = [hex, json, Buffer.from(bytes).toString("hex"), json];
      const a = await staged(tx, params, { 1: hex, 2: json });
      const rows = await tx.unsafe(
        `SELECT ${a(1, "bytea")} = decode($3, 'hex') AS b, ${a(2, "jsonb")} = $4::text::jsonb AS j, ` +
          `octet_length(${a(1, "bytea")}) AS n`,
        params as never,
      );
      return rows[0] as unknown as { b: boolean; j: boolean; n: number };
    });
    expect(got).toEqual({ b: true, j: true, n: 100 });
  }));

test("a read in pieces brings every row and copies its last column", () =>
  withDb(async (db) => {
    const [rows, copies] = await inTx(db, async (tx) =>
      fetched(tx, "SELECT g, convert_to(repeat('ab', g), 'UTF8') FROM generate_series(1, 5) g", []),
    );
    expect(rows.length).toBe(5);
    expect(copies.map((c) => new TextDecoder().decode(c))).toEqual(
      [1, 2, 3, 4, 5].map((g) => `\\x${Buffer.from("ab".repeat(g)).toString("hex")}`),
    );
  }));

test("values read in pieces join back to the stored bytes, with their columns and in row order", () =>
  withDb(async (db) => {
    setPieceSizes({ stage: 8, piece: 4, bytes: 3 });
    // Lengths around the piece size, an empty value, and a row number that is not the row order of the answer.
    const lengths = [7, 0, 3, 1, 6];
    const sql = piecesSql(
      "SELECT 6 - g AS n, g * 10 AS tag, convert_to(repeat('x', ($1::int[])[g]) || g::text, 'UTF8') AS bytes " +
        "FROM generate_series(1, 5) g",
      ["tag"],
      2,
    );
    const [rows, copies] = await inTx(db, (tx) => fetched(tx, sql, [tx.array(lengths), pieceBytes()]));
    const values = byRow(rows, copies).map((v) => ({
      tag: numberOf(v.columns[0]),
      text: Buffer.concat(v.pieces.map((p) => Buffer.from(new TextDecoder().decode(p).slice(2), "hex"))).toString(),
    }));
    expect(values).toEqual(
      [5, 4, 3, 2, 1].map((g) => ({ tag: g * 10, text: `${"x".repeat(lengths[g - 1] as number)}${g}` })),
    );
  }));
