import { describe, expect, it } from "vitest";

import { buildQuery, defaultColumns, filterFields, nextSort, opsFor, searchable, typedValue } from "./query";
import type { ApiSpec } from "./types";

const spec: ApiSpec = {
  title: "Tasks",
  fields: {
    title: { type: "string" },
    state: { type: "enum", values: ["open", "done"] },
    points: { type: "integer" },
    ratio: { type: "number" },
    done: { type: "boolean" },
    owner: { type: "person" },
    meta: { type: "json" },
    tags: { type: "array", items: { type: "string" } },
  },
};

describe("buildQuery", () => {
  it("defaults to the first page of 25 with no conditions", () => {
    expect(buildQuery(spec, { filters: [] })).toEqual({ where: [], limit: 25 });
  });

  it("types each value by its field", () => {
    const body = buildQuery(spec, {
      filters: [
        { field: "title", op: "contains", value: " plan " },
        { field: "points", op: "gte", value: "3" },
        { field: "ratio", op: "lt", value: "0.5" },
        { field: "done", op: "eq", value: "false" },
        { field: "state", op: "in", value: "open, done" },
        { field: "owner", op: "is_null", value: "ignored" },
        { field: "created_at", op: "gt", value: "2026-01-01" },
      ],
    });
    expect(body.where).toEqual([
      { field: "title", op: "contains", value: "plan" },
      { field: "points", op: "gte", value: 3 },
      { field: "ratio", op: "lt", value: 0.5 },
      { field: "done", op: "eq", value: false },
      { field: "state", op: "in", value: ["open", "done"] },
      { field: "owner", op: "is_null" },
      { field: "created_at", op: "gt", value: "2026-01-01" },
    ]);
  });

  it("drops filters the server would refuse", () => {
    const body = buildQuery(spec, {
      filters: [
        { field: "nope", op: "eq", value: "x" },
        { field: "meta", op: "eq", value: "x" },
        { field: "points", op: "eq", value: "2.5" },
        { field: "points", op: "contains", value: "2" },
        { field: "done", op: "eq", value: "maybe" },
        { field: "title", op: "eq", value: "  " },
        { field: "points", op: "in", value: "1, x" },
        { field: "state", op: "in", value: " , " },
        { field: "owner", op: "lt", value: "a" },
      ],
    });
    expect(body.where).toEqual([]);
  });

  it("adds search, sort, limit and cursor", () => {
    expect(buildQuery(spec, { filters: [], q: " hi ", sort: { field: "points", dir: "desc" }, limit: 50, cursor: "abc" })).toEqual({
      where: [],
      q: "hi",
      sort: "-points",
      limit: 50,
      cursor: "abc",
    });
    expect(buildQuery(spec, { filters: [], sort: { field: "created_at", dir: "asc" } }).sort).toBe("created_at");
    expect(buildQuery(spec, { filters: [], sort: { field: "meta", dir: "asc" } }).sort).toBeUndefined();
    expect(buildQuery(spec, { filters: [], q: "   " }).q).toBeUndefined();
    expect(buildQuery({ title: "n", fields: { n: { type: "integer" } } }, { filters: [], q: "hi" }).q).toBeUndefined();
    expect(buildQuery(spec, { filters: [], cursor: null }).cursor).toBeUndefined();
  });

  it("clamps the limit", () => {
    expect(buildQuery(spec, { filters: [], limit: 0 }).limit).toBe(1);
    expect(buildQuery(spec, { filters: [], limit: 999 }).limit).toBe(200);
    expect(buildQuery(spec, { filters: [], limit: 7.9 }).limit).toBe(7);
    expect(buildQuery(spec, { filters: [], limit: 200 }).limit).toBe(200);
    expect(buildQuery(spec, { filters: [], limit: 1 }).limit).toBe(1);
  });
});

describe("fields and operators", () => {
  it("filters on every field but json and array, plus the record dates", () => {
    expect(filterFields(spec)).toEqual(["title", "state", "points", "ratio", "done", "owner", "created_at", "updated_at"]);
  });

  it("offers operators by type", () => {
    expect(opsFor("string")).toContain("contains");
    expect(opsFor("integer")).toContain("gte");
    expect(opsFor("integer")).not.toContain("contains");
    expect(opsFor("boolean")).toEqual(["eq", "ne", "is_null", "not_null"]);
    expect(opsFor("person")).not.toContain("lt");
  });

  it("reads typed values", () => {
    expect(typedValue("integer", "4")).toBe(4);
    expect(typedValue("integer", "4.5")).toBeUndefined();
    expect(typedValue("number", "4.5")).toBe(4.5);
    expect(typedValue("number", "x")).toBeUndefined();
    expect(typedValue("boolean", "true")).toBe(true);
    expect(typedValue("string", " a ")).toBe("a");
    expect(typedValue("string", " ")).toBeUndefined();
  });

  it("knows whether q has anything to search", () => {
    expect(searchable(spec)).toBe(true);
    expect(searchable({ title: "x", fields: { n: { type: "integer" } } })).toBe(false);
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

describe("defaultColumns", () => {
  it("puts the title field first and keeps the rest in order", () => {
    expect(defaultColumns({ ...spec, title_field: "owner" }, 3)).toEqual(["owner", "title", "state"]);
  });

  it("keeps field order without a title field, or when it names no field", () => {
    expect(defaultColumns(spec, 2)).toEqual(["title", "state"]);
    expect(defaultColumns({ ...spec, title_field: "gone" }, 2)).toEqual(["title", "state"]);
  });
});
