// Query builder for a config API's table.
//
// Functions that return `Result<_, Bad>` use `values.ts`'s `Outcome<_>` union here.
// Callers branch on that union or convert it.
// Functions that return `omz_core::Result` throw `OmzError`.
//
// Values use the representation of `serde_json::Value` in core's `json.ts`.
// Object keys are sorted. Integers beyond 2^53 use `JSON.rawJSON` text.
// PostgreSQL values with a fraction or exponent use `F64`.
// Core's `jsonParam` binds every SQL parameter as `jsonb`, so `null` remains JSON `null`.
//
// Core's serde layer reads request bodies through `jsonBody` and the module's `body`.
// The schemas mirror the Rust types without zod checks or transforms.
// [`queryBody`] converts the result to a [`QueryBody`], representing `None` as `undefined`.

import { z } from "zod";

import { value as anyValue, ListQuery, OmzError, Page, parseRustInt, serde, u32 } from "../../../core/index.ts";
import {
  type ApiSpec,
  type Class,
  classOfMeta,
  classPg,
  kindClass,
  own,
  quote,
  sortedKeys,
  table,
} from "./spec.ts";
import { badAt, badError, checkClass, type Outcome, parseText } from "./values.ts";

const MAX_IN = 100;
/** Query-string keys of a list that are not field filters. */
const RESERVED = ["limit", "cursor", "sort", "q"] as const;

/** A condition operator, in its serde spelling. */
export type Op =
  | "eq"
  | "ne"
  | "lt"
  | "lte"
  | "gt"
  | "gte"
  | "in"
  | "contains"
  | "starts_with"
  | "is_null"
  | "not_null";
export const Op = {
  Eq: "eq",
  Ne: "ne",
  Lt: "lt",
  Lte: "lte",
  Gt: "gt",
  Gte: "gte",
  In: "in",
  Contains: "contains",
  StartsWith: "starts_with",
  IsNull: "is_null",
  NotNull: "not_null",
} as const satisfies Record<string, Op>;

export const OpSchema = serde(
  z.enum(["eq", "ne", "lt", "lte", "gt", "gte", "in", "contains", "starts_with", "is_null", "not_null"]),
  { name: "Op" },
);

/** One condition of a query. */
export interface Condition {
  field: string;
  op: Op;
  /** The operand; an array for `in`, absent (null) for `is_null` and `not_null`. */
  value: unknown;
}

/** `Condition` as serde reads it (`deny_unknown_fields`; `#[serde(default)] value: Value` is null when missing). */
export const ConditionSchema = serde(
  z.object({ field: z.string(), op: OpSchema, value: anyValue().default(null) }).strict(),
  { name: "Condition" },
);

/** `POST /api/v1/x/<slug>/_query`: conditions that must all hold, text search, sort and a keyset page. */
export interface QueryBody {
  where: Condition[];
  /** Case-insensitive substring over the API's search fields. */
  q?: string | undefined;
  /** A field, or `-field` for descending; newest first by default. */
  sort?: string | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
}

/** `#[serde(default)] Option<T>`: missing or null is `None`. */
const opt = <T extends z.ZodType>(schema: T) => serde(schema.nullish(), { default: true });

/**
 * `QueryBody` as serde reads it: `deny_unknown_fields` and `#[serde(default)]` on every member.
 * Missing `where` becomes an empty list. `null` is refused for `Vec`; `null` options become `None`.
 * `limit` is a `u32`.
 * Use core's serde layer to read it, then convert the result with [`queryBody`].
 */
export const QueryBodySchema = serde(
  z
    .object({
      where: z.array(ConditionSchema).default(() => []),
      q: opt(z.string()),
      sort: opt(z.string()),
      limit: opt(u32()),
      cursor: opt(z.string()),
    })
    .strict(),
  { name: "QueryBody" },
);

/** What [`QueryBodySchema`] read, as a [`QueryBody`]: `None`s (null) left out. */
export function queryBody(raw: z.output<typeof QueryBodySchema>): QueryBody {
  const out: QueryBody = {
    where: raw.where.map((c) => ({ field: c.field, op: c.op, value: c.value === undefined ? null : c.value })),
  };
  if (raw.q !== undefined && raw.q !== null) out.q = raw.q;
  if (raw.sort !== undefined && raw.sort !== null) out.sort = raw.sort;
  if (raw.limit !== undefined && raw.limit !== null) out.limit = raw.limit;
  if (raw.cursor !== undefined && raw.cursor !== null) out.cursor = raw.cursor;
  return out;
}

/** `QueryBody::default()`. */
export function defaultQueryBody(): QueryBody {
  return { where: [] };
}

/** serde's output of a `QueryBody`: `where` always, the options only when set, in declaration order. */
export function serializeQueryBody(body: QueryBody): Record<string, unknown> {
  const out: Record<string, unknown> = {
    where: body.where.map((c) => ({ field: c.field, op: c.op, value: c.value })),
  };
  if (body.q !== undefined) out["q"] = body.q;
  if (body.sort !== undefined) out["sort"] = body.sort;
  if (body.limit !== undefined) out["limit"] = body.limit;
  if (body.cursor !== undefined) out["cursor"] = body.cursor;
  return out;
}

/** SQL text and its parameters; every parameter is bound as `jsonb` and cast in the text. */
export class Sql {
  text = "";
  binds: unknown[] = [];

  /** Adds a parameter and returns its placeholder (`$n`). */
  bind(value: unknown): string {
    this.binds.push(value);
    return `$${this.binds.length}`;
  }

  /** Binds `value` and returns the placeholder cast to the column type of `class`. */
  cast(c: Class, value: unknown): string {
    const param = this.bind(value);
    if (c === "json") return `${param}::jsonb`;
    return `(${param}::jsonb #>> '{}')::${classPg(c)}`;
  }
}

/** The class of a column of the API's table: a field or a meta column. */
export function columnClass(spec: ApiSpec, name: string): Class | undefined {
  const field = own(spec.fields, name);
  return field !== undefined ? kindClass(field) : classOfMeta(name);
}

export interface Sort {
  column: string;
  class: Class;
  descending: boolean;
}

function ok<T>(value: T): Outcome<T> {
  return { ok: true, value };
}

function bad<T>(path: string, reason: string): Outcome<T> {
  return { ok: false, error: badAt(path, reason) };
}

function sort(spec: ApiSpec, given: string | undefined): Outcome<Sort> {
  const text = given ?? "-id";
  const [name, descending] = text.startsWith("-") ? [text.slice(1), true] : [text, false];
  const c = columnClass(spec, name);
  if (c !== undefined && c !== "json") return ok({ column: name, class: c, descending });
  return bad("sort", "must name a field that is not json or array, optionally prefixed with -");
}

/**
 * `check_class` for values that may come back from PostgreSQL or a cursor: an `F64` is an `f64` and a raw
 * JSON integer an exact `u64`/`i64`, as serde_json's `Value` holds them.
 */
export function checkValue(path: string, c: Class, value: unknown): Outcome<unknown> {
  // values.ts' `checkClass` reads every number form (plain, `F64`, raw JSON) as serde_json's `Value` holds it.
  return checkClass(path, c, value);
}

/** `t."field" <op> <operand>` for one condition. */
export function condition(spec: ApiSpec, sql: Sql, path: string, cond: Condition): Outcome<string> {
  const c = columnClass(spec, cond.field);
  if (c === undefined) return bad(`${path}.field`, "is not a field of this API");
  const column = `t.${quote(cond.field)}`;
  const at = `${path}.value`;
  const operand = (): Outcome<string> => {
    const value = checkValue(at, c, cond.value);
    return value.ok ? ok(sql.cast(c, value.value)) : value;
  };
  const withOperand = (render: (operand: string) => string): Outcome<string> => {
    const value = operand();
    return value.ok ? ok(render(value.value)) : value;
  };
  const compare = (op: string): Outcome<string> => {
    if (c === "json") return bad(path, "json and array fields take eq, contains, is_null or not_null");
    return withOperand((o) => `${column} ${op} ${o}`);
  };
  switch (cond.op) {
    case "eq":
      return withOperand((o) => `${column} = ${o}`);
    case "ne":
      return withOperand((o) => `${column} IS DISTINCT FROM ${o}`);
    case "lt":
      return compare("<");
    case "lte":
      return compare("<=");
    case "gt":
      return compare(">");
    case "gte":
      return compare(">=");
    case "in":
      return anyOf(sql, column, c, at, cond.value);
    case "is_null":
      return ok(`${column} IS NULL`);
    case "not_null":
      return ok(`${column} IS NOT NULL`);
    case "contains":
      if (c === "text") return withOperand((needle) => `strpos(lower(${column}), lower(${needle})) > 0`);
      if (c === "json") return withOperand((o) => `${column} @> ${o}`);
      break;
    case "starts_with":
      if (c === "text") return withOperand((o) => `starts_with(${column}, ${o})`);
      break;
  }
  return bad(`${path}.op`, "contains and starts_with take string, text or enum fields (contains also json)");
}

function anyOf(sql: Sql, column: string, c: Class, at: string, value: unknown): Outcome<string> {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_IN) {
    return bad(at, "must be an array of 1-100 values");
  }
  const checked: unknown[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = checkValue(`${at}[${i}]`, c, value[i]);
    if (!item.ok) return item;
    checked.push(item.value);
  }
  const param = sql.bind(checked);
  const element = c === "json" ? "x" : `(x #>> '{}')::${classPg(c)}`;
  return ok(`${column} = ANY(ARRAY(SELECT ${element} FROM jsonb_array_elements(${param}::jsonb) x))`);
}

function search(spec: ApiSpec, sql: Sql, q: string): Outcome<string> {
  const fields =
    spec.search.length === 0
      ? sortedKeys(spec.fields).filter((name) => {
          const field = own(spec.fields, name);
          return field !== undefined && kindClass(field) === "text";
        })
      : spec.search;
  if (fields.length === 0) return bad("q", "this API has no text fields to search");
  const needle = sql.bind(q.toLowerCase());
  const any = fields.map((name) => `strpos(lower(coalesce(t.${quote(name)}, '')), ${needle}::jsonb #>> '{}') > 0`);
  return ok(`(${any.join(" OR ")})`);
}

/** Rows after the cursor's `(sort value, id)` in the order of `sort`. */
function after(sql: Sql, s: Sort, key: [unknown, unknown]): Outcome<string> {
  const [value, rawId] = key;
  const checkedId = checkValue("cursor", "uuid", rawId);
  if (!checkedId.ok) return checkedId;
  const op = s.descending ? "<" : ">";
  const id = `t.id ${op} ${sql.cast("uuid", checkedId.value)}`;
  if (s.column === "id") return ok(id);
  const column = `t.${quote(s.column)}`;
  if (value === null) return ok(`(${column} IS NULL AND ${id})`);
  const checked = checkValue("cursor", s.class, value);
  if (!checked.ok) return checked;
  const cast = sql.cast(s.class, checked.value);
  return ok(`(${column} ${op} ${cast} OR (${column} = ${cast} AND ${id}) OR ${column} IS NULL)`);
}

/** `?` on a `Result<_, Bad>` in a function returning `omz_core::Result`: `400 invalid_input`. */
function need<T>(outcome: Outcome<T>): T {
  if (outcome.ok) return outcome.value;
  throw badError(outcome.error);
}

/** The page query of `body` over the table of `slug`, and the sort it pages by. */
export function select(slug: string, spec: ApiSpec, body: QueryBody): [Sql, Sort] {
  const sql = new Sql();
  const clauses: string[] = [];
  body.where.forEach((cond, i) => {
    clauses.push(need(condition(spec, sql, `where[${i}]`, cond)));
  });
  if (body.q !== undefined && body.q.trim() !== "") {
    clauses.push(need(search(spec, sql, body.q.trim())));
  }
  const s = need(sort(spec, body.sort));
  const list = pageOf(body);
  const key = cursorKey(list);
  if (key !== undefined) {
    const clause = after(sql, s, key);
    if (!clause.ok) {
      throw OmzError.badRequest("invalid_cursor", `invalid cursor: ${clause.error.reason}`);
    }
    clauses.push(clause.value);
  }
  const filter = clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`;
  const dir = s.descending ? "DESC" : "ASC";
  const order = s.column === "id" ? `t.id ${dir}` : `t.${quote(s.column)} ${dir} NULLS LAST, t.id ${dir}`;
  sql.text = `SELECT to_jsonb(t.*) FROM ${table(slug)} t${filter} ORDER BY ${order} LIMIT ${list.fetch()}`;
  return [sql, s];
}

/** The `ListQuery` of a query body. */
export function pageOf(body: QueryBody): ListQuery {
  return new ListQuery({ limit: body.limit, cursor: body.cursor });
}

/** `row.get(name).cloned().unwrap_or(Value::Null)`. */
function rowField(row: unknown, name: string): unknown {
  if (row === null || typeof row !== "object" || Array.isArray(row)) return null;
  return own(row as Record<string, unknown>, name) ?? null;
}

/** The page of `rows` fetched by [`select`], with the cursor to the next one. */
export function page(rows: unknown[], body: QueryBody, s: Sort): Page<unknown> {
  return Page.fromRows(rows, pageOf(body), (row) => [rowField(row, s.column), rowField(row, "id")]);
}

/** A list's query string as a query: `?<field>=<value>` filters by equality. */
export function fromParams(spec: ApiSpec, params: Record<string, string>): QueryBody {
  const body: QueryBody = {
    where: [],
    q: own(params, "q"),
    sort: own(params, "sort"),
    cursor: own(params, "cursor"),
  };
  const limit = own(params, "limit");
  if (limit !== undefined) {
    const parsed = parseU32(limit);
    if (typeof parsed === "string") {
      throw badError(badAt("limit", `must be a whole number (${parsed})`));
    }
    body.limit = parsed;
  }
  for (const name of sortedKeys(params)) {
    if ((RESERVED as readonly string[]).includes(name)) continue;
    const text = own(params, name) as string;
    const c = columnClass(spec, name);
    if (c === undefined) throw badError(badAt(name, "is not a field of this API"));
    body.where.push({ field: name, op: "eq", value: need(parseText(name, c, text)) });
  }
  return body;
}

/** `str::parse::<u32>()` (core's `parseRustInt`): the number, or the `ParseIntError` text. */
function parseU32(text: string): number | string {
  const parsed = parseRustInt(text, "u32");
  return typeof parsed === "bigint" ? Number(parsed) : parsed.error;
}

/** `AND`ed equality conditions for a batch op's `expect` (null: is null). */
export function expect(spec: ApiSpec, sql: Sql, expected: Record<string, unknown>): Outcome<string> {
  const clauses = ["TRUE"];
  for (const field of sortedKeys(expected)) {
    const value = own(expected, field);
    const cond: Condition = {
      field,
      op: value === null ? "is_null" : "eq",
      value: value ?? null,
    };
    const clause = condition(spec, sql, `expect.${field}`, cond);
    if (!clause.ok) return clause;
    clauses.push(clause.value);
  }
  return ok(clauses.join(" AND "));
}

// The cursor key as `ListQuery::cursor_key::<(Value, Value)>()` decodes it: core's serde layer reads the JSON
// as serde_json does (its tuple errors with line and column, exact numbers, floats as `F64`).

/** `(Value, Value)`: the sort value and the id of the last row of the previous page. */
const CursorKeySchema = z.tuple([anyValue(), anyValue()]);

/** `page.cursor_key::<(Value, Value)>()?`: the decoded key, `undefined` on the first page, or `400 invalid_cursor`. */
export function cursorKey(query: ListQuery): [unknown, unknown] | undefined {
  return query.cursorKey(CursorKeySchema) as [unknown, unknown] | undefined;
}
