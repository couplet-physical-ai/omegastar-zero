// List queries for `POST /api/v1/x/<slug>/_query`: typed conditions on fields, `q` search, `sort` and keyset paging.
import type { ApiRecord, ApiSpec, Condition, FieldType, QueryBody, QueryOp } from "./types";

export interface Filter {
  field: string;
  op: QueryOp;
  /** What was typed; `in` takes a comma list. Ignored by `is_null` and `not_null`. */
  value?: string;
}

export type SortDir = "asc" | "desc";

export interface Sort {
  field: string;
  dir: SortDir;
}

export interface ListState {
  filters: Filter[];
  q?: string;
  sort?: Sort | null;
  limit?: number;
  cursor?: string | null;
}

export const DEFAULT_LIMIT = 25;
export const MAX_LIMIT = 200;

/** Columns every record has besides its spec's fields. */
export const META_FIELDS: Record<string, FieldType> = { id: "string", created_at: "datetime", updated_at: "datetime" };

const TEXT: ReadonlySet<FieldType> = new Set(["string", "text", "enum"]);
const NO_COMPARE: ReadonlySet<FieldType> = new Set(["json", "array"]);

export const OP_LABELS: Record<QueryOp, string> = {
  eq: "is",
  ne: "is not",
  lt: "<",
  lte: "≤",
  gt: ">",
  gte: "≥",
  in: "is one of",
  contains: "contains",
  starts_with: "starts with",
  is_null: "is empty",
  not_null: "is not empty",
};

const typeOf = (spec: ApiSpec, field: string): FieldType | undefined => spec.fields[field]?.type ?? META_FIELDS[field];

/** The fields a list can filter and sort on: every field except json and array ones, plus the record's dates. */
export function filterFields(spec: ApiSpec): string[] {
  return [...Object.keys(spec.fields), "created_at", "updated_at"].filter((f) => {
    const t = typeOf(spec, f);
    return t !== undefined && !NO_COMPARE.has(t);
  });
}

/** The operators a field of type `t` takes. */
export function opsFor(t: FieldType): QueryOp[] {
  if (TEXT.has(t)) return ["eq", "ne", "contains", "starts_with", "in", "is_null", "not_null"];
  if (t === "boolean" || t === "ref" || t === "person") return ["eq", "ne", "is_null", "not_null"];
  return ["eq", "ne", "lt", "lte", "gt", "gte", "is_null", "not_null"];
}

/** One typed operand from text, or undefined when the text does not read as that type. */
export function typedValue(t: FieldType, text: string): unknown {
  const v = text.trim();
  if (v === "") return undefined;
  if (t === "integer" || t === "number") {
    const n = Number(v);
    return Number.isFinite(n) && (t === "number" || Number.isInteger(n)) ? n : undefined;
  }
  if (t === "boolean") return v === "true" ? true : v === "false" ? false : undefined;
  return v;
}

function condition(spec: ApiSpec, f: Filter): Condition | null {
  const t = typeOf(spec, f.field);
  if (!t || NO_COMPARE.has(t) || !opsFor(t).includes(f.op)) return null;
  if (f.op === "is_null" || f.op === "not_null") return { field: f.field, op: f.op };
  if (f.op === "in") {
    const values = (f.value ?? "").split(",").map((x) => typedValue(t, x));
    const ok = values.filter((x) => x !== undefined);
    return ok.length > 0 && ok.length === values.length ? { field: f.field, op: "in", value: ok } : null;
  }
  const value = typedValue(t, f.value ?? "");
  return value === undefined ? null : { field: f.field, op: f.op, value };
}

/** Does the spec have any field `q` can search? */
export const searchable = (spec: ApiSpec): boolean => Object.values(spec.fields).some((f) => TEXT.has(f.type));

/**
 * The `_query` body for one list call. Filters the server would refuse (unknown fields, wrong operators, text that
 * is not a value of the field's type) are dropped; the rest are ANDed in order.
 */
export function buildQuery(spec: ApiSpec, state: ListState): QueryBody {
  const body: QueryBody = { where: state.filters.flatMap((f) => condition(spec, f) ?? []) };
  const q = (state.q ?? "").trim();
  if (q !== "" && searchable(spec)) body.q = q;
  if (state.sort && filterFields(spec).includes(state.sort.field)) {
    body.sort = state.sort.dir === "desc" ? `-${state.sort.field}` : state.sort.field;
  }
  const limit = Math.trunc(state.limit ?? DEFAULT_LIMIT);
  body.limit = Math.min(Math.max(limit, 1), MAX_LIMIT);
  if (state.cursor) body.cursor = state.cursor;
  return body;
}

/** The sort after clicking a column header: asc → desc → none. */
export function nextSort(current: Sort | null | undefined, field: string): Sort | null {
  if (!current || current.field !== field) return { field, dir: "asc" };
  return current.dir === "asc" ? { field, dir: "desc" } : null;
}

/** The columns a records table shows when a view names none: the title field first, then the others, at most `max`. */
export function defaultColumns(spec: ApiSpec, max = 6): string[] {
  const names = Object.keys(spec.fields);
  const title = spec.title_field;
  const ordered = title && title in spec.fields ? [title, ...names.filter((name) => name !== title)] : names;
  return ordered.slice(0, max);
}

export type { ApiRecord };
