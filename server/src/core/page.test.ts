import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { OmzError } from "./error.ts";
import { newId } from "./ids.ts";
import { ListQuery, Page, decodeCursor, encodeCursor } from "./page.ts";

const query = (limit?: number) => new ListQuery({ limit });

const tupleKey = (value: unknown) => z.tuple([z.number().int(), z.uuid()]).parse(value);

function code(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof OmzError ? error.code : "not an OmzError";
  }
  return undefined;
}

describe("page", () => {
  test("limit is clamped", () => {
    for (const [asked, got] of [
      [undefined, 50],
      [0, 1],
      [20, 20],
      [500, 200],
    ] as const) {
      expect(query(asked).limit()).toBe(got);
    }
    expect(query(20).fetch()).toBe(21);
  });

  test("cursor round trips", () => {
    const key = [1_733_000_000, newId()];
    const cursor = encodeCursor(key);
    expect(/^[A-Za-z0-9_-]+$/.test(cursor)).toBe(true);
    expect(decodeCursor(cursor, tupleKey)).toEqual(key as [number, string]);
    const withCursor = new ListQuery({ cursor });
    expect(withCursor.cursorKey(tupleKey)).toEqual(key as [number, string]);
    expect(new ListQuery().cursorKey()).toBeUndefined();
  });

  test("the cursor bytes are serde_json's", () => {
    // serde_json writes (1733000000_i64, "id") as [1733000000,"id"] with no spaces.
    expect(Buffer.from(encodeCursor([1_733_000_000, "x"]), "base64url").toString()).toBe(
      '[1733000000,"x"]',
    );
    expect(encodeCursor(3)).toBe("Mw");
  });

  test("bad cursors are bad requests", () => {
    const notJson = encodeCursor("text");
    for (const cursor of ["***", "", notJson]) {
      expect(code(() => decodeCursor(cursor, tupleKey))).toBe("invalid_cursor");
    }
  });

  test("a full page has a cursor to the next", () => {
    const page = Page.fromRows([1, 2, 3, 4], query(3), (row) => row);
    expect(page.items).toEqual([1, 2, 3]);
    expect(decodeCursor<number>(page.next_cursor ?? "")).toBe(3);
  });

  test("the last page has no cursor", () => {
    for (const rows of [[1, 2, 3], [1], []]) {
      const page = Page.fromRows(rows, query(3), (row: number) => row);
      expect(page.items).toEqual(rows);
      expect(page.next_cursor).toBeNull();
    }
  });

  test("a limit that is not a number is a query rejection", () => {
    expect(code(() => ListQuery.fromQuery({ limit: "ten" }))).toBe("bad_request");
    expect(ListQuery.fromQuery({ limit: "7", cursor: "abc" }).limit()).toBe(7);
  });
});
