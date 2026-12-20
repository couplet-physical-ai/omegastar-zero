// The Rust query module has no inline tests.
// These tests check SQL text, binds, errors, and cursors against Rust behavior.

import { describe, expect, test } from "bun:test";

import { deserializeJsonText, encodeCursor, F64, jsonText, ListQuery, SerdeError } from "../../../core/index.ts";
import { errorBody } from "../error.ts";
import {
  columnClass,
  cursorKey,
  expect as expectSql,
  fromParams,
  page,
  type QueryBody,
  QueryBodySchema,
  queryBody,
  select,
  Sql,
} from "./query.ts";
import { type ApiSpec, parseApiSpec } from "./spec.ts";

function spec(): ApiSpec {
  return parseApiSpec({
    title: "T",
    fields: {
      name: { type: "string" },
      note: { type: "text" },
      qty: { type: "integer" },
      price: { type: "number" },
      tags: { type: "array", items: { type: "string" } },
      due: { type: "datetime" },
    },
  });
}

function failure(run: () => unknown): [string, string] {
  try {
    run();
  } catch (error) {
    const body = errorBody(error).error;
    return [body.code, body.message];
  }
  throw new Error("expected an error");
}

/// The names of the `error.fields` of the error `run` throws (none: an empty list).
function failedFields(run: () => unknown): string[] {
  try {
    run();
  } catch (error) {
    return Object.keys(errorBody(error).error.fields ?? {});
  }
  throw new Error("expected an error");
}

const ID = "0199f0e0-0000-7000-8000-000000000001";

/// A `QueryBody` read from JSON text (or a value written as JSON) by core's serde layer, as axum's `Json` reads it.
function read(json: unknown): QueryBody {
  const text = typeof json === "string" ? json : JSON.stringify(json);
  return queryBody(deserializeJsonText(text, QueryBodySchema, { paths: true }));
}

/// serde's error text for a body that does not read as a `QueryBody`.
function refusal(text: string): "refused" {
  try {
    deserializeJsonText(text, QueryBodySchema, { paths: true });
  } catch (error) {
    if (error instanceof SerdeError) return "refused";
    throw error;
  }
  throw new Error(`${text} was read`);
}

function selecting(body: unknown): () => unknown {
  return () => select("a", spec(), read(body));
}

describe("query", () => {
  test("columns have classes", () => {
    expect(columnClass(spec(), "qty")).toBe("int");
    expect(columnClass(spec(), "created_at")).toBe("time");
    expect(columnClass(spec(), "tags")).toBe("json");
    expect(columnClass(spec(), "nope")).toBeUndefined();
  });

  test("casts bind jsonb", () => {
    const sql = new Sql();
    expect(sql.cast("int", 1)).toBe("($1::jsonb #>> '{}')::bigint");
    expect(sql.cast("json", { a: 1 })).toBe("$2::jsonb");
    expect(sql.binds).toEqual([1, { a: 1 }]);
  });

  test("select builds the rust sql", () => {
    const body = read({
      where: [
        { field: "qty", op: "gte", value: 2 },
        { field: "name", op: "in", value: ["a", "b"] },
        { field: "note", op: "contains", value: "X" },
        { field: "tags", op: "contains", value: ["t"] },
        { field: "due", op: "is_null" },
        { field: "name", op: "ne", value: "z" },
        { field: "name", op: "starts_with", value: "p" },
      ],
      q: "  Hi ",
      sort: "-qty",
      limit: 10,
    });
    const [sql, sort] = select("work-orders", spec(), body);
    expect(sort).toEqual({ column: "qty", class: "int", descending: true });
    expect(sql.text).toBe(
      "SELECT to_jsonb(t.*) FROM omz.x_work_orders t WHERE " +
        "t.\"qty\" >= ($1::jsonb #>> '{}')::bigint AND " +
        "t.\"name\" = ANY(ARRAY(SELECT (x #>> '{}')::text FROM jsonb_array_elements($2::jsonb) x)) AND " +
        "strpos(lower(t.\"note\"), lower(($3::jsonb #>> '{}')::text)) > 0 AND " +
        't."tags" @> $4::jsonb AND ' +
        't."due" IS NULL AND ' +
        "t.\"name\" IS DISTINCT FROM ($5::jsonb #>> '{}')::text AND " +
        "starts_with(t.\"name\", ($6::jsonb #>> '{}')::text) AND " +
        "(strpos(lower(coalesce(t.\"name\", '')), $7::jsonb #>> '{}') > 0 OR " +
        "strpos(lower(coalesce(t.\"note\", '')), $7::jsonb #>> '{}') > 0) " +
        'ORDER BY t."qty" DESC NULLS LAST, t.id DESC LIMIT 11',
    );
    expect(sql.binds).toEqual([2, ["a", "b"], "X", ["t"], "z", "p", "hi"]);
  });

  test("the default sort is newest first", () => {
    const [sql] = select("a", spec(), { where: [] });
    expect(sql.text).toBe("SELECT to_jsonb(t.*) FROM omz.x_a t ORDER BY t.id DESC LIMIT 51");
  });

  test("misfits name their path", () => {
    expect(failure(selecting({ where: [{ field: "x", op: "eq", value: 1 }] }))).toEqual([
      "invalid_input",
      "where[0].field: is not a field of this API",
    ]);
    expect(failure(selecting({ where: [{ field: "tags", op: "lt", value: 1 }] }))).toEqual([
      "invalid_input",
      "where[0]: json and array fields take eq, contains, is_null or not_null",
    ]);
    expect(failure(selecting({ where: [{ field: "qty", op: "contains", value: 1 }] }))).toEqual([
      "invalid_input",
      "where[0].op: contains and starts_with take string, text or enum fields (contains also json)",
    ]);
    expect(failure(selecting({ where: [{ field: "qty", op: "in", value: [] }] }))).toEqual([
      "invalid_input",
      "where[0].value: must be an array of 1-100 values",
    ]);
    expect(failure(selecting({ where: [{ field: "qty", op: "in", value: [1, "x"] }] }))).toEqual([
      "invalid_input",
      "where[0].value[1]: must be an integer",
    ]);
    expect(failure(selecting({ sort: "tags" }))).toEqual([
      "invalid_input",
      "sort: must name a field that is not json or array, optionally prefixed with -",
    ]);
    const bare = parseApiSpec({ title: "T", fields: { n: { type: "integer" } } });
    expect(failure(() => select("a", bare, { where: [], q: "x" }))).toEqual([
      "invalid_input",
      "q: this API has no text fields to search",
    ]);
  });

  test("cursors page by sort value then id", () => {
    const body = { where: [], sort: "qty", limit: 1 };
    const rows = [
      { id: ID, qty: 3 },
      { id: "x", qty: 4 },
    ];
    const first = page(rows, body, { column: "qty", class: "int", descending: false });
    expect(first.items).toEqual([{ id: ID, qty: 3 }]);
    expect(first.next_cursor).toBe(encodeCursor([3, ID]));
    const [sql] = select("a", spec(), { ...body, cursor: first.next_cursor ?? undefined });
    expect(sql.text).toBe(
      "SELECT to_jsonb(t.*) FROM omz.x_a t WHERE " +
        "(t.\"qty\" > ($2::jsonb #>> '{}')::bigint OR (t.\"qty\" = ($2::jsonb #>> '{}')::bigint AND " +
        "t.id > ($1::jsonb #>> '{}')::uuid) OR t.\"qty\" IS NULL) " +
        'ORDER BY t."qty" ASC NULLS LAST, t.id ASC LIMIT 2',
    );
    expect(sql.binds).toEqual([ID, 3]);
    const [nulls] = select("a", spec(), { ...body, cursor: encodeCursor([null, ID]) });
    expect(nulls.text).toContain("(t.\"qty\" IS NULL AND t.id > ($1::jsonb #>> '{}')::uuid)");
    const [byId] = select("a", spec(), { where: [], cursor: encodeCursor([ID, ID]) });
    expect(byId.text).toBe(
      "SELECT to_jsonb(t.*) FROM omz.x_a t WHERE t.id < ($1::jsonb #>> '{}')::uuid ORDER BY t.id DESC LIMIT 51",
    );
  });

  test("float cursors keep serde's text", () => {
    const rows = [
      { id: ID, price: new F64(5) },
      { id: ID, price: new F64(6) },
    ];
    const next = page(rows, { where: [], limit: 1 }, { column: "price", class: "num", descending: true }).next_cursor;
    expect(Buffer.from(next ?? "", "base64url").toString()).toBe(`[5.0,"${ID}"]`);
    const big = JSON.rawJSON("9007199254740993");
    const [sql] = select("a", spec(), { where: [], sort: "qty", cursor: encodeCursor([big, ID]) });
    expect(JSON.stringify(sql.binds)).toBe(`["${ID}",9007199254740993]`);
  });

  test("bad cursors answer invalid_cursor", () => {
    const at = (key: string) =>
      failure(() => select("a", spec(), { where: [], cursor: Buffer.from(key).toString("base64url") }));
    // A key that is no JSON pair of two values is refused as an invalid cursor.
    for (const key of ['"x"', "5", "1.5", "null", ' {"a":1}', "[1]", "[]", "[1,2,3]", `${"[".repeat(130)}${"]".repeat(130)}`]) {
      const [code, message] = at(key);
      expect(code).toBe("invalid_cursor");
      expect(message).toStartWith("invalid cursor: ");
    }
    expect(at('["x","x"]')).toEqual(["invalid_cursor", "invalid cursor: must be a UUID"]);
    expect(failure(() => select("a", spec(), { where: [], sort: "qty", cursor: encodeCursor(["x", ID]) }))).toEqual([
      "invalid_cursor",
      "invalid cursor: must be an integer",
    ]);
    expect(cursorKey(new ListQuery())).toBeUndefined();
  });

  test("query strings filter by equality", () => {
    const body = fromParams(spec(), { qty: "3", limit: "+7", q: "x", name: "n", cursor: "c", sort: "name" });
    expect(body).toEqual({
      where: [
        { field: "name", op: "eq", value: "n" },
        { field: "qty", op: "eq", value: 3 },
      ],
      q: "x",
      sort: "name",
      cursor: "c",
      limit: 7,
    });
    for (const limit of ["-1", "", "4294967296"]) {
      const [code, message] = failure(() => fromParams(spec(), { limit }));
      expect(code).toBe("invalid_input");
      expect(message).toStartWith("limit: must be a whole number");
      expect(failedFields(() => fromParams(spec(), { limit }))).toEqual(["limit"]);
    }
    expect(failure(() => fromParams(spec(), { nope: "1" }))[1]).toBe("nope: is not a field of this API");
    expect(failure(() => fromParams(spec(), { qty: "x" }))[1]).toBe("qty: must be an integer");
  });

  test("expect ands equalities in key order", () => {
    const sql = new Sql();
    const clause = expectSql(spec(), sql, { qty: 2, name: null });
    expect(clause).toEqual({ ok: true, value: "TRUE AND t.\"name\" IS NULL AND t.\"qty\" = ($1::jsonb #>> '{}')::bigint" });
    expect(sql.binds).toEqual([2]);
    expect(expectSql(spec(), new Sql(), { x: 1 })).toEqual({
      ok: false,
      error: { path: "expect.x.field", reason: "is not a field of this API" },
    });
  });

  test("bodies read as serde reads them", () => {
    expect(read({})).toEqual({ where: [] });
    // A struct also reads from a sequence: every member of `QueryBody` has a default.
    expect(read([])).toEqual({ where: [] });
    expect(read({ where: [{ field: "a", op: "is_null" }], q: null, sort: null, limit: null, cursor: null })).toEqual({
      where: [{ field: "a", op: "is_null", value: null }],
    });
    expect(read({ where: [], q: "x", sort: "-a", limit: 3, cursor: "c" })).toEqual({
      where: [],
      q: "x",
      sort: "-a",
      limit: 3,
      cursor: "c",
    });
    expect(refusal('{"extra":1}')).toBe("refused");
    // `#[serde(default)] Vec<Condition>`: missing is empty, `null` is the wrong type.
    expect(refusal('{"where":null}')).toBe("refused");
    expect(refusal('{"where":[{"field":"a","op":"like"}]}')).toBe("refused");
    expect(refusal('{"where":[{"field":"a","op":"eq","value":1,"x":2}]}')).toBe("refused");
    expect(refusal('{"where":[{"op":"eq"}]}')).toBe("refused");
    // `limit` is a u32: a float (`5.0` included) is the wrong type, a negative or big integer the wrong value.
    expect(refusal('{"limit":-1}')).toBe("refused");
    expect(refusal('{"limit":5.0}')).toBe("refused");
    expect(refusal('{"limit":18446744073709551615}')).toBe("refused");
    expect(read('{"limit":4294967295}').limit).toBe(4294967295);
    // A condition's operand is a `serde_json::Value`: `2.0` stays a float.
    expect(jsonText(read('{"where":[{"field":"a","op":"eq","value":2.0}]}').where[0]?.value)).toBe("2.0");
  });

  test("conditions take every number form serde_json holds", () => {
    const [sql] = select(
      "a",
      spec(),
      read('{"where":[{"field":"qty","op":"eq","value":9223372036854775807},{"field":"price","op":"gte","value":2.0}]}'),
    );
    expect(jsonText(sql.binds)).toBe("[9223372036854775807,2.0]");
    expect(failure(() => select("a", spec(), read('{"where":[{"field":"qty","op":"eq","value":1.0}]}')))).toEqual([
      "invalid_input",
      "where[0].value: must be an integer",
    ]);
  });
});
