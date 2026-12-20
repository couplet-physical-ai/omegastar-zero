// How `./pieces.ts` cuts a text and when it stages one, against a stand-in for the database.
import { afterEach, expect, test } from "bun:test";

import type { Executor } from "../../../core/index.ts";
import { SIZES, isLong, pieces, plain, setPieceSizes, staged } from "./pieces.ts";

afterEach(() => {
  setPieceSizes(undefined);
});

// A database that answers the TEMP privilege question with `ok` and records every statement.
function standIn(ok: boolean): [Executor, [string, unknown[]][]] {
  const sent: [string, unknown[]][] = [];
  const unsafe = (sql: string, params: unknown[] = []): Promise<unknown[]> => {
    sent.push([sql, params]);
    return Promise.resolve(sql.includes("has_database_privilege") ? [{ ok }] : []);
  };
  return [{ unsafe } as unknown as Executor, sent];
}

test("the server's sizes keep a statement near 1 MB and stage texts past 4 Mi units", () => {
  expect(SIZES).toEqual({ stage: 4 << 20, piece: 1 << 20, bytes: 1 << 20 });
  expect(isLong("x".repeat(4 << 20))).toBe(false);
  expect(isLong("x".repeat((4 << 20) + 1))).toBe(true);
});

test("pieces hold the size's units at most, join to the text and never split a surrogate pair", () => {
  setPieceSizes({ stage: 4, piece: 4, bytes: 4 });
  const text = "abc😀defgh中é😀";
  const cut = pieces(text);
  expect(cut.join("")).toBe(text);
  expect(cut).toEqual(["abc", "😀de", "fgh中", "é😀"]);
  for (const piece of cut) {
    expect(piece.length).toBeLessThanOrEqual(4);
  }
  expect(pieces("")).toEqual([]);
  expect(pieces("abcd")).toEqual(["abcd"]);
});

test("short texts are sent as parameters, with no statement ahead", async () => {
  setPieceSizes({ stage: 8, piece: 4, bytes: 4 });
  const [tx, sent] = standIn(true);
  const params: unknown[] = ["page", "12345678"];
  const a = await staged(tx, params, { 2: "12345678" });
  expect(a).toBe(plain);
  expect(a(2, "jsonb")).toBe("$2");
  expect(params).toEqual(["page", "12345678"]);
  expect(sent).toEqual([]);
});

test("a role that may not make temporary tables sends a long text whole", async () => {
  setPieceSizes({ stage: 4, piece: 4, bytes: 4 });
  const [tx, sent] = standIn(false);
  const params: unknown[] = ["page", "123456789"];
  const a = await staged(tx, params, { 2: "123456789" });
  expect(a(2, "jsonb")).toBe("$2");
  expect(params).toEqual(["page", "123456789"]);
  expect(sent.map(([sql]) => sql)).toEqual(["SELECT has_database_privilege(current_database(), 'TEMP') AS ok"]);
});

test("a long text goes ahead in pieces and its parameter becomes the key it is read back by", async () => {
  setPieceSizes({ stage: 4, piece: 4, bytes: 4 });
  const [tx, sent] = standIn(true);
  const params: unknown[] = ["page", "123456789", "shrt", "abcdefgh"];
  const a = await staged(tx, params, { 2: "123456789", 3: "shrt", 4: "abcdefgh" });
  expect(params[0]).toBe("page");
  expect(params[2]).toBe("shrt");
  const [two, four] = [params[1] as number, params[3] as number];
  expect(four).toBe(two + 1);
  expect(a(1, "text")).toBe("$1");
  expect(a(3, "text")).toBe("$3");
  expect(a(2, "bytea")).toBe("(SELECT string_agg(v, '' ORDER BY i) FROM pg_temp.docs_pieces WHERE k = $2)::bytea");
  expect(a(4, "jsonb")).toBe("(SELECT string_agg(v, '' ORDER BY i) FROM pg_temp.docs_pieces WHERE k = $4)::jsonb");
  const insert = "INSERT INTO pg_temp.docs_pieces (k, i, v) VALUES ($1, $2, $3)";
  expect(sent).toEqual([
    ["SELECT has_database_privilege(current_database(), 'TEMP') AS ok", []],
    [
      "CREATE TEMP TABLE IF NOT EXISTS docs_pieces (k int NOT NULL, i int NOT NULL, v text NOT NULL) ON COMMIT DROP",
      [],
    ],
    ["ALTER TABLE pg_temp.docs_pieces ALTER COLUMN v SET STORAGE EXTERNAL", []],
    [insert, [two, 0, "1234"]],
    [insert, [two, 1, "5678"]],
    [insert, [two, 2, "9"]],
    [insert, [four, 0, "abcd"]],
    [insert, [four, 1, "efgh"]],
  ]);
});
