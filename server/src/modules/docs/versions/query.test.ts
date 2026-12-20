import { describe, expect, test } from "bun:test";

import { OmzError } from "../../../core/index.ts";
import { asked } from "./query_harness.ts";
import { against, diffQuery, parseRustInt, versionQuery, versionsQuery } from "./query.ts";

describe("versions query", () => {
  test("against is head or a number", () => {
    expect(against(null)).toEqual({ kind: "Head" });
    expect(against(" head ")).toEqual({ kind: "Head" });
    expect(against("")).toEqual({ kind: "Head" });
    expect(against("3")).toEqual({ kind: "Version", version: 3 });
    let error: unknown;
    try {
      against("x");
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(OmzError);
    expect((error as OmzError).body().error.code).toBe("docs_bad_query");
    expect((error as OmzError).status()).toBe(400);
  });

  test("integers parse as rust parses them", () => {
    expect(parseRustInt("+7", "i32")).toBe(7);
    expect(parseRustInt("-7", "i32")).toBe(-7);
    expect(() => parseRustInt("", "i32")).toThrow();
    expect(() => parseRustInt("-", "i32")).toThrow();
    expect(() => parseRustInt("2147483648", "i32")).toThrow();
    expect(() => parseRustInt("-2147483649", "i32")).toThrow();
    expect(parseRustInt("-2147483648", "i32")).toBe(-2147483648);
    expect(() => parseRustInt(" 1", "i32")).toThrow();
  });

  test("version list queries read as Query<VersionsQuery>", async () => {
    expect(await asked(versionsQuery, "")).toEqual([200, { limit: null, cursor: null }]);
    expect(await asked(versionsQuery, "limit=5&cursor=abc&x=1")).toEqual([200, { limit: 5, cursor: "abc" }]);
    expect(await asked(versionsQuery, "limit=1&limit=2")).toEqual([400, "bad_request"]);
    expect(await asked(versionsQuery, "cursor=a&cursor=b")).toEqual([400, "bad_request"]);
    expect(await asked(versionsQuery, "limit=")).toEqual([400, "bad_request"]);
    expect(await asked(versionsQuery, "limit=-1")).toEqual([400, "bad_request"]);
    expect(await asked(versionsQuery, "limit=4294967296")).toEqual([400, "bad_request"]);
    expect(await asked(versionsQuery, "cursor=a&cursor=b&limit=x")).toEqual([400, "bad_request"]);
    expect(await asked(versionsQuery, "limit=x&cursor=a&cursor=b")).toEqual([400, "bad_request"]);
  });

  test("version reads read as Query<VersionQuery>", async () => {
    expect(await asked(versionQuery, "")).toEqual([200, { format: null, block_ids: null }]);
    expect(await asked(versionQuery, "format=text&block_ids=false")).toEqual([200, { format: "text", block_ids: false }]);
    expect(await asked(versionQuery, "format=pdf")).toEqual([400, "bad_request"]);
    expect(await asked(versionQuery, "block_ids=1")).toEqual([400, "bad_request"]);
    expect(await asked(versionQuery, "block_ids=1&format=pdf")).toEqual([400, "bad_request"]);
  });

  test("repeated version read and diff keys are refused as serde refuses them", async () => {
    expect(await asked(versionQuery, "format=text&format=html")).toEqual([400, "bad_request"]);
    expect(await asked(versionQuery, "block_ids=true&block_ids=true")).toEqual([400, "bad_request"]);
    expect(await asked(diffQuery, "against=1&against=2")).toEqual([400, "bad_request"]);
  });

  test("diff queries read as Query<DiffQuery>", async () => {
    expect(await asked(diffQuery, "")).toEqual([200, { against: null }]);
    expect(await asked(diffQuery, "against=head&other=1")).toEqual([200, { against: "head" }]);
    expect(await asked(diffQuery, "against=%20")).toEqual([200, { against: " " }]);
  });
});
