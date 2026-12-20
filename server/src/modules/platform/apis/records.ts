// Reading and writing records of a live config API.
//
// Errors use `OmzError` or the module's `invalidInput` and `refused`; Rust's `?` returns them.
// PostgreSQL returns records as `to_jsonb(t.*)` text. Core's `parseJson` reads it as sqlx's `serde_json::Value` did.
// Keys are sorted, integers stay exact, and numbers with a fraction or exponent become `F64`.
// A row written back as JSON has the same text as the Rust server's response.
// Core's `jsonParam` binds every JSON parameter as `jsonb`; `null` stays JSON `null`.

import {
  type Actor,
  audit,
  describeUuidError,
  type Executor,
  jsonParam,
  jsonText,
  OmzError,
  one,
  parseJson,
  parseRfc3339Strict,
  parseUuid,
  query,
  requireV7,
  sortKeys,
  sqlState,
  timestampNanos,
} from "../../../core/index.ts";
import { invalidInput, refused } from "../error.ts";
import { indexName } from "./migrate.ts";
import { expect as expectSql, Sql } from "./query.ts";
import {
  type ApiSpec,
  deserializeApiSpec,
  type FieldKind,
  jsonNumber,
  kindSequence,
  own,
  put,
  quote,
  sortedKeys,
  table,
  type Transition,
} from "./spec.ts";
import { type Ctx, orThrow, record } from "./values.ts";

/** A live config API as one request sees it. */
export interface Api {
  slug: string;
  spec: ApiSpec;
}

/** How a request holds the API's spec: reads take it as is, writes keep it from changing until they commit. */
export type Hold = "read" | "write";
export const Hold = { Read: "read", Write: "write" } as const satisfies Record<string, Hold>;

/** The live API `slug`, or `404`. */
export async function load(conn: Executor, slug: string, hold: Hold): Promise<Api> {
  const sql =
    hold === "read"
      ? "SELECT spec FROM omz.platform_apis WHERE slug = $1 AND status = 'live'"
      : "SELECT spec FROM omz.platform_apis WHERE slug = $1 AND status = 'live' FOR SHARE";
  const found = await query(() => conn.unsafe(sql, [slug]));
  const row = found[0];
  if (row === undefined) throw OmzError.notFound("api");
  const spec = deserializeApiSpec((row as unknown as { spec: unknown }).spec);
  // sqlx's `Json<ApiSpec>` decode failure is a database error (500).
  if (!spec.ok) throw OmzError.db(spec.error);
  return { slug, spec: spec.value };
}

/** The text of the first column of every row of a query, as PostgreSQL sent it (`null` for SQL NULL). */
async function firstCells(conn: Executor, text: string, params: unknown[]): Promise<(string | null)[]> {
  const found = await conn.unsafe(text, params as never[]).raw();
  return found.map((row) => {
    const cell = (row as unknown as (Buffer | null)[])[0];
    return cell === null || cell === undefined ? null : cell.toString("utf8");
  });
}

/** The first column of every row of a query, as JSON (`query_scalar::<Value>`). */
async function scalars(conn: Executor, text: string, params: unknown[]): Promise<unknown[]> {
  const cells = await firstCells(conn, text, params);
  return cells.map((cell) => (cell === null ? null : parseJson(cell)));
}

/** `query_scalar::<bool>(text).fetch_one`: PostgreSQL's `t` or `f`. */
async function oneBool(conn: Executor, text: string, params: unknown[]): Promise<boolean> {
  return one(await query(() => firstCells(conn, text, params))) === "t";
}

/** Runs `sql`, one JSON value per row. */
export async function rows(conn: Executor, sql: Sql): Promise<unknown[]> {
  const params = sql.binds.map((bind) => jsonParam(conn, bind));
  return query(() => scalars(conn, sql.text, params));
}

/** One record, or `404`. */
export async function get(conn: Executor, api: Api, id: string): Promise<unknown> {
  return fetch(conn, api, id, "");
}

async function fetch(conn: Executor, api: Api, id: string, suffix: string): Promise<unknown> {
  const sql = `SELECT to_jsonb(t.*) FROM ${quotedTable(api.slug)} t WHERE t.id = $1${suffix}`;
  const found = await query(() => scalars(conn, sql, [id]));
  if (found.length === 0) throw OmzError.notFound("record");
  return found[0];
}

/**
 * The API's table as a quoted SQL identifier, `"omz"."x_<slug>"`: each dotted part quoted as postgres.js's `sql(name)`
 * quotes it, for SQL texts built before they run.
 */
function quotedTable(slug: string): string {
  return table(slug)
    .split(".")
    .map((part) => `"${part.replaceAll('"', '""')}"`)
    .join(".");
}

/** A record id from a path or a body: any UUID for lookups. Returns it hyphenated and lower-case. */
export function parseId(text: string): string {
  const id = parseUuid(text);
  if (typeof id !== "string") throw OmzError.badRequest("invalid_id", `id: ${describeUuidError(id)}`);
  return id;
}

/** A JSON object (`serde_json::Map`). */
export type JsonMap = Record<string, unknown>;

/** Who writes and when. `now` is chrono's text of the instant (core's `nowTimestamp()`). */
export class Writer {
  readonly api: Api;
  readonly actor: Actor;
  readonly now: string;

  constructor(init: { api: Api; actor: Actor; now: string }) {
    this.api = init.api;
    this.actor = init.actor;
    this.now = init.now;
  }

  ctx(): Ctx {
    return { actor: this.actor.person() ?? null, now: timestampNanos(this.now) };
  }

  table(): string {
    return table(this.api.slug);
  }

  async audit(conn: Executor, verb: string, id: string, data: unknown): Promise<void> {
    const slug = this.api.slug;
    await audit.record(conn, this.actor, `x.${slug}.${verb}`, `x/${slug}/${id}`, data);
  }

  /** Creates a record from a create body (which may carry a client-chosen v7 `id`). */
  async create(conn: Executor, input: JsonMap): Promise<unknown> {
    const given = own(input, "id");
    const rest: JsonMap = {};
    for (const key of Object.keys(input)) if (key !== "id") put(rest, key, input[key]);
    let id: string;
    if (given === undefined || given === null) {
      id = requireV7(null);
    } else if (typeof given === "string") {
      id = requireV7(parseId(given));
    } else {
      throw invalidInput("id", `must be a UUID, not ${jsonText(sortKeys(given))}`);
    }
    const spec = this.api.spec;
    const data = orThrow(record(spec, rest, "create", this.ctx()));
    for (const name of sortedKeys(spec.rules.transitions)) {
      const rule = own(spec.rules.transitions, name) as Transition;
      const to = own(data, name);
      if (typeof to === "string") starts(name, rule, to);
    }
    await checkRefs(conn, spec, data);
    await this.assignSequences(conn, data);
    const person = this.actor.person() ?? null;
    put(data, "id", id);
    put(data, "created_by", person);
    put(data, "updated_by", person);
    const columns = sortedKeys(data)
      .map((k) => quote(k))
      .join(", ");
    const tableName = quotedTable(this.api.slug);
    const sql =
      `INSERT INTO ${tableName} AS t (${columns}) SELECT ${columns} ` +
      `FROM jsonb_populate_record(NULL::${tableName}, $1) RETURNING to_jsonb(t.*)`;
    let row: unknown;
    try {
      row = one(await scalars(conn, sql, [jsonParam(conn, sortKeys(data))]));
    } catch (error) {
      throw uniqueRefusal(this.api.slug, error);
    }
    await this.audit(conn, "create", id, { record: row });
    return row;
  }

  async assignSequences(conn: Executor, data: JsonMap): Promise<void> {
    for (const name of sortedKeys(this.api.spec.fields)) {
      const field = own(this.api.spec.fields, name);
      const sequence = field === undefined ? undefined : kindSequence(field);
      if (sequence === undefined) continue;
      // The `i64` start as its digits (exact beyond 2^53); PostgreSQL types the parameter from the column.
      // The returned `bigint` is read raw (its text), so it stays exact beyond 2^53 too.
      const last = one(
        await query(() =>
          firstCells(
          conn,
          "INSERT INTO omz.platform_sequences AS s (slug, field, last) VALUES ($1, $2, $3) " +
            "ON CONFLICT (slug, field) DO UPDATE SET last = s.last + 1 RETURNING last",
            [this.api.slug, name, String(sequence.start)],
          ),
        ),
      );
      const n = BigInt(last ?? "0");
      const value = sequence.format.replace("{n}", () => zeroPad(n, sequence.pad));
      put(data, name, value);
    }
  }

  /** Applies a patch body; `expect` must match the stored record first. */
  async update(conn: Executor, id: string, patch: JsonMap, expected?: JsonMap | null): Promise<unknown> {
    const stored = await this.lock(conn, id);
    const spec = this.api.spec;
    if (spec.rules.append_only) throw appendOnly();
    await this.checkExpect(conn, id, expected ?? undefined);
    const changed = orThrow(record(spec, patch, "patch", this.ctx()));
    keepRules(spec, stored, changed);
    await checkRefs(conn, spec, changed);
    if (Object.keys(changed).length === 0) return stored;
    const sets = sortedKeys(changed).map((k) => `${quote(k)} = r.${quote(k)}`);
    const tableName = quotedTable(this.api.slug);
    const sql =
      `UPDATE ${tableName} AS t SET ${sets.join(", ")}, updated_at = now(), updated_by = $3 ` +
      `FROM jsonb_populate_record(NULL::${tableName}, $1) AS r WHERE t.id = $2 RETURNING to_jsonb(t.*)`;
    const changedValue = sortKeys(changed);
    let row: unknown;
    try {
      row = one(await scalars(conn, sql, [jsonParam(conn, changedValue), id, this.actor.person() ?? null]));
    } catch (error) {
      throw uniqueRefusal(this.api.slug, error);
    }
    await this.audit(conn, "update", id, { patch: changedValue, record: row });
    return row;
  }

  /** Deletes a record; `expect` must match the stored record first. */
  async delete(conn: Executor, id: string, expected?: JsonMap | null): Promise<void> {
    const stored = await this.lock(conn, id);
    const rules = this.api.spec.rules;
    if (rules.append_only) throw appendOnly();
    if (rules.no_delete) throw refused("no_delete", "records of this API are never deleted");
    await this.checkExpect(conn, id, expected ?? undefined);
    await query(() => conn`DELETE FROM ${conn(this.table())} WHERE id = ${id}`);
    await this.audit(conn, "delete", id, { record: stored });
  }

  async lock(conn: Executor, id: string): Promise<unknown> {
    return fetch(conn, this.api, id, " FOR UPDATE");
  }

  async checkExpect(conn: Executor, id: string, expected: JsonMap | undefined): Promise<void> {
    if (expected === undefined) return;
    const sql = new Sql();
    const idParam = sql.cast("uuid", id);
    const clause = orThrow(expectSql(this.api.spec, sql, expected));
    const tableName = quotedTable(this.api.slug);
    sql.text = `SELECT to_jsonb(EXISTS (SELECT 1 FROM ${tableName} t WHERE t.id = ${idParam} AND ${clause}))`;
    const holds = await rows(conn, sql);
    if (holds[0] !== true) {
      throw refused("precondition_failed", "the stored record does not match expect");
    }
  }
}

/** `format!("{n:0width$}")` of an `i64`: zero-padded after the sign. */
function zeroPad(n: bigint, width: number): string {
  const digits = (n < 0n ? -n : n).toString();
  const sign = n < 0n ? "-" : "";
  return sign + digits.padStart(Math.max(0, width - sign.length), "0");
}

function appendOnly(): OmzError {
  return refused("append_only", "records of this API are never updated or deleted");
}

/** `stored.get(name)` of a record read back as JSON. */
function storedField(stored: unknown, name: string): unknown {
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) return null;
  const value = own(stored as JsonMap, name);
  return value === undefined ? null : value;
}

/**
 * Immutable and sequence fields keep their stored value; transition fields move only as allowed.
 * A sequence field that repeats its stored value is dropped from the patch.
 */
export function keepRules(spec: ApiSpec, stored: unknown, patch: JsonMap): void {
  for (const name of sortedKeys(spec.fields)) {
    const field = own(spec.fields, name);
    if (field === undefined || !Object.hasOwn(patch, name)) continue;
    const next = patch[name];
    const old = storedField(stored, name);
    const isSequence = kindSequence(field) !== undefined;
    const fixed = isSequence || spec.rules.immutable.includes(name);
    if (fixed && same(field, old, next)) {
      if (isSequence) delete patch[name];
    } else if (fixed && old !== null) {
      throw refused("immutable", `${name} cannot change once set (stored ${jsonText(old)})`);
    } else if (isSequence) {
      throw invalidInput(name, "is assigned by the server (sequence); leave it out");
    }
    const rule = own(spec.rules.transitions, name);
    if (rule !== undefined) {
      moves(name, rule, typeof old === "string" ? old : undefined, typeof next === "string" ? next : undefined);
    }
  }
}

/**
 * chrono's UTC text parsed by `DateTime::parse_from_rfc3339` is unique for each `DateTime` value.
 * Equal texts represent the same instant according to chrono's `==`.
 * A leap second `:60` remains distinct from the following second.
 */
function instant(value: unknown): string | undefined {
  return typeof value === "string" ? parseRfc3339Strict(value) : undefined;
}

/** Two stored values are the same; datetimes compare as instants. */
export function same(kind: FieldKind, a: unknown, b: unknown): boolean {
  if (kind.type === "datetime") {
    const x = instant(a);
    const y = instant(b);
    return x === y;
  }
  return valueEq(a, b);
}

/**
 * `serde_json::Value` equality keeps integers and floats distinct (`1` is not `1.0`).
 * `jsonNumber` in `spec.ts` reads plain numbers, core `F64`, raw JSON, and `bigint`.
 */
export function valueEq(a: unknown, b: unknown): boolean {
  const x = jsonNumber(a);
  const y = jsonNumber(b);
  if (x !== undefined || y !== undefined) {
    if (x === undefined || y === undefined) return false;
    if (x.kind !== "f64") return y.kind !== "f64" && x.int === y.int;
    return y.kind === "f64" && x.value === y.value;
  }
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => valueEq(item, b[i]));
  }
  const left = Object.keys(a);
  const right = Object.keys(b);
  if (left.length !== right.length) return false;
  return left.every((key) => Object.hasOwn(b, key) && valueEq((a as JsonMap)[key], (b as JsonMap)[key]));
}

export function starts(name: string, rule: Transition, to: string): void {
  if (rule.initial.length === 0 || rule.initial.includes(to)) return;
  throw refused("invalid_transition", `${name} cannot start as ${to} (it starts as ${rule.initial.join(" or ")})`);
}

export function moves(name: string, rule: Transition, from: string | undefined, to: string | undefined): void {
  if (from === undefined && to === undefined) return;
  if (from === undefined) {
    starts(name, rule, to as string);
    return;
  }
  if (to === undefined) throw refused("invalid_transition", `${name} cannot be cleared`);
  if (from === to) return;
  const next = own(rule.allowed, from);
  if (next !== undefined && next.includes(to)) return;
  if (next !== undefined && next.length > 0) {
    throw refused("invalid_transition", `${name} cannot move from ${from} to ${to} (allowed: ${next.join(", ")})`);
  }
  throw refused("invalid_transition", `${name} cannot move from ${from}: ${from} is final`);
}

/** Every set `ref` field points at a record of its API. */
async function checkRefs(conn: Executor, spec: ApiSpec, data: JsonMap): Promise<void> {
  for (const name of sortedKeys(spec.fields)) {
    const field = own(spec.fields, name);
    const id = own(data, name);
    if (field === undefined || field.type !== "ref" || typeof id !== "string") continue;
    const to = field.to;
    const live = await oneBool(conn, "SELECT EXISTS (SELECT 1 FROM omz.platform_apis WHERE slug = $1)", [to]);
    const exists = `SELECT EXISTS (SELECT 1 FROM ${quotedTable(to)} WHERE id = $1)`;
    const found = live && (await oneBool(conn, exists, [parseId(id)]));
    if (!found) throw invalidInput(name, `no ${to} record has the id ${id}`);
  }
}

/** A unique violation as `409 conflict` naming the rule; other errors unchanged. */
export function uniqueRefusal(slug: string, error: unknown): OmzError {
  if (error instanceof OmzError || sqlState(error) !== "23505") return OmzError.from(error);
  const prefix = indexName(slug, "");
  const constraint = (error as { constraint_name?: unknown }).constraint_name;
  const message =
    typeof constraint === "string" && constraint.startsWith(prefix)
      ? `unique rule ${constraint.slice(prefix.length)}: another record already has these values`
      : "a record with this id already exists";
  return refused("conflict", message);
}
