import { describe, expect, test } from "bun:test";

import { encodeCursor, ListQuery, OmzError } from "../../../../core/index.ts";
import { asked } from "../../versions/query_harness.ts";
import { LabelFilter, Paged, stringKey, uuidKey } from "./query.ts";

/** `labels_get`'s two query extractors, in argument order. */
function both(c: Parameters<typeof Paged.fromQuery>[0]): unknown[] {
  return [Paged.fromQuery(c), LabelFilter.fromQuery(c)];
}

function cursorError(cursor: string, key: typeof stringKey | typeof uuidKey): [number, string] {
  try {
    new ListQuery({ cursor }).cursorKey(key);
  } catch (error) {
    if (error instanceof OmzError) return [error.status(), error.body().error.code];
    throw error;
  }
  return [200, "no error"];
}

describe("labels query", () => {
  test("pages read as Query<Paged>", async () => {
    expect(await asked(Paged.fromQuery, "")).toEqual([200, { limit: null, cursor: null }]);
    expect(await asked(Paged.fromQuery, "limit=%2B3&cursor=&q=x")).toEqual([200, { limit: 3, cursor: "" }]);
    expect(await asked(Paged.fromQuery, "limit=1&limit=1")).toEqual([400, "bad_request"]);
    expect(await asked(Paged.fromQuery, "cursor=a&cursor=a")).toEqual([400, "bad_request"]);
    expect(await asked(Paged.fromQuery, "limit=x")).toEqual([400, "bad_request"]);
    // `+` is a space in a query string, and u32 does not take one.
    expect(await asked(Paged.fromQuery, "limit=+3")).toEqual([400, "bad_request"]);
  });

  test("label filters read as Query<LabelFilter>", async () => {
    expect(await asked(LabelFilter.fromQuery, "")).toEqual([200, { q: null }]);
    expect(await asked(LabelFilter.fromQuery, "q=r%C3%B6&limit=x")).toEqual([200, { q: "rö" }]);
    expect(await asked(LabelFilter.fromQuery, "q=a+b")).toEqual([200, { q: "a b" }]);
    // `String::from_utf8_lossy` keeps a leading byte order mark; so does serde_urlencoded's value.
    expect(await asked(LabelFilter.fromQuery, "q=%EF%BB%BFx")).toEqual([200, { q: "\u{feff}x" }]);
  });

  test("a repeated q is refused as serde refuses it", async () => {
    expect(await asked(LabelFilter.fromQuery, "q=a&q=b")).toEqual([400, "bad_request"]);
  });

  test("Query<Paged> runs before Query<LabelFilter>, each over the whole query", async () => {
    expect(await asked(both, "q=a&q=b&limit=x")).toEqual([400, "bad_request"]);
    expect(await asked(both, "q=a&q=b&limit=1")).toEqual([400, "bad_request"]);
  });

  test("cursor keys read as serde_json reads String and Uuid", () => {
    const id = "0190a4e2-7c3b-7d4e-8f00-000000000001";
    expect(new ListQuery({ cursor: encodeCursor("b") }).cursorKey(stringKey)).toBe("b");
    expect(new ListQuery({ cursor: encodeCursor(id.toUpperCase()) }).cursorKey(uuidKey)).toBe(id);
    expect(cursorError(encodeCursor(5), stringKey)).toEqual([400, "invalid_cursor"]);
    expect(cursorError(encodeCursor(5), uuidKey)).toEqual([400, "invalid_cursor"]);
  });
});
