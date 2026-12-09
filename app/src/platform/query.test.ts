import { describe, expect, it } from "vitest";

import { buildListQuery, filterFields, nextSort, queryString, sortRows } from "./query";
import type { Collection } from "./types";

const c: Collection = {
  title: "Tasks",
  fields: { state: { type: "enum", values: ["a", "b"] }, owner: { type: "person" }, title: { type: "string" }, n: { type: "integer" } },
  filters: ["state", "owner", "gone"],
  search: ["title"],
};

describe("buildListQuery", () => {
  it("defaults to the first page of 25", () => {
    expect(buildListQuery(c, { filters: [] })).toEqual({ limit: "25" });
  });

  it("keeps declared filters only and trims values", () => {
    const q = buildListQuery(c, {
      filters: [
        { field: "state", op: "eq", value: " a " },
        { field: "title", op: "eq", value: "x" },
        { field: "owner", op: "eq", value: "  " },
        { field: "gone", op: "eq", value: "x" },
      ],
    });
    expect(q).toEqual({ state: "a", limit: "25" });
  });

  it("joins is_null fields and lets the last filter on a field win", () => {
    expect(
      buildListQuery(c, {
        filters: [
          { field: "state", op: "eq", value: "a" },
          { field: "state", op: "is_null" },
          { field: "owner", op: "is_null" },
          { field: "owner", op: "is_null" },
        ],
      }),
    ).toEqual({ is_null: "state,owner", limit: "25" });
    expect(
      buildListQuery(c, {
        filters: [
          { field: "state", op: "is_null" },
          { field: "state", op: "eq", value: "b" },
        ],
      }),
    ).toEqual({ state: "b", limit: "25" });
  });

  it("adds search, sort, limit and cursor", () => {
    const q = buildListQuery(c, { filters: [], q: " hi ", sort: { field: "n", dir: "desc" }, limit: 50, cursor: "abc" });
    expect(q).toEqual({ q: "hi", sort: "-n", limit: "50", cursor: "abc" });
    expect(buildListQuery(c, { filters: [], sort: { field: "n", dir: "asc" } }).sort).toBe("n");
    expect(buildListQuery(c, { filters: [], sort: { field: "nope", dir: "asc" } }).sort).toBeUndefined();
    expect(buildListQuery(c, { filters: [], q: "   " }).q).toBeUndefined();
    expect(buildListQuery({ ...c, search: [] }, { filters: [], q: "hi" }).q).toBeUndefined();
    expect(buildListQuery(c, { filters: [], cursor: null }).cursor).toBeUndefined();
  });

  it("clamps the limit", () => {
    expect(buildListQuery(c, { filters: [], limit: 0 }).limit).toBe("1");
    expect(buildListQuery(c, { filters: [], limit: 999 }).limit).toBe("200");
    expect(buildListQuery(c, { filters: [], limit: 7.9 }).limit).toBe("7");
    expect(buildListQuery(c, { filters: [], limit: 200 }).limit).toBe("200");
    expect(buildListQuery(c, { filters: [], limit: 1 }).limit).toBe("1");
  });

  it("never lets a filter shadow a reserved name", () => {
    const r: Collection = { title: "x", fields: { limit: { type: "string" } }, filters: ["limit"] };
    expect(buildListQuery(r, { filters: [{ field: "limit", op: "eq", value: "9" }] })).toEqual({ limit: "25" });
  });
});

describe("filterFields", () => {
  it("lists declared filters that exist", () => {
    expect(filterFields(c)).toEqual(["state", "owner"]);
    expect(filterFields({ title: "x", fields: {} })).toEqual([]);
  });
});

describe("queryString", () => {
  it("encodes params", () => {
    expect(queryString({ a: "1 2", b: "x&y" })).toBe("?a=1+2&b=x%26y");
    expect(queryString({})).toBe("");
  });
});

describe("sortRows", () => {
  const rows = [
    { id: "1", n: 10, t: "b2" },
    { id: "2", n: 2, t: "b10" },
    { id: "3", n: null, t: "" },
    { id: "4", n: 5, t: "a" },
  ];

  it("sorts numbers, text naturally, and puts empty values last both ways", () => {
    expect(sortRows(rows, { field: "n", dir: "asc" }).map((r) => r.id)).toEqual(["2", "4", "1", "3"]);
    expect(sortRows(rows, { field: "n", dir: "desc" }).map((r) => r.id)).toEqual(["1", "4", "2", "3"]);
    expect(sortRows(rows, { field: "t", dir: "asc" }).map((r) => r.id)).toEqual(["4", "1", "2", "3"]);
    expect(sortRows(rows, null).map((r) => r.id)).toEqual(["1", "2", "3", "4"]);
  });

  it("sorts booleans false first", () => {
    const b = [
      { id: "1", d: true },
      { id: "2", d: false },
    ];
    expect(sortRows(b, { field: "d", dir: "asc" }).map((r) => r.id)).toEqual(["2", "1"]);
  });

  it("does not change its input", () => {
    const copy = [...rows];
    sortRows(rows, { field: "n", dir: "asc" });
    expect(rows).toEqual(copy);
  });
});

describe("nextSort", () => {
  it("cycles asc, desc, none and restarts on a new column", () => {
    expect(nextSort(null, "a")).toEqual({ field: "a", dir: "asc" });
    expect(nextSort({ field: "a", dir: "asc" }, "a")).toEqual({ field: "a", dir: "desc" });
    expect(nextSort({ field: "a", dir: "desc" }, "a")).toBeNull();
    expect(nextSort({ field: "a", dir: "desc" }, "b")).toEqual({ field: "b", dir: "asc" });
  });
});
