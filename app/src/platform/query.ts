// List queries for `GET /api/v1/x/<slug>/<collection>`: exact-match filters on declared filter fields,
// `is_null`, `q` search, `sort` and keyset paging.
import type { ApiRecord, Collection } from "./types";

export type FilterOp = "eq" | "is_null";

export interface Filter {
  field: string;
  op: FilterOp;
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
const RESERVED = new Set(["limit", "cursor", "q", "sort", "is_null", "expand"]);

/** The fields a collection lets lists filter on. */
export const filterFields = (c: Collection): string[] => (c.filters ?? []).filter((f) => f in c.fields);

/**
 * The query string params for one list call. Filters on undeclared fields, reserved names and empty values are
 * dropped (the server would refuse them); a later filter on the same field wins; `is_null` fields are joined.
 */
export function buildListQuery(c: Collection, state: ListState): Record<string, string> {
  const allowed = new Set(filterFields(c));
  const out: Record<string, string> = {};
  const nulls: string[] = [];
  for (const f of state.filters) {
    if (!allowed.has(f.field) || RESERVED.has(f.field)) continue;
    if (f.op === "is_null") {
      delete out[f.field];
      if (!nulls.includes(f.field)) nulls.push(f.field);
      continue;
    }
    const value = (f.value ?? "").trim();
    if (value === "") continue;
    const at = nulls.indexOf(f.field);
    if (at >= 0) nulls.splice(at, 1);
    out[f.field] = value;
  }
  if (nulls.length > 0) out.is_null = nulls.join(",");
  const q = (state.q ?? "").trim();
  if (q !== "" && (c.search ?? []).length > 0) out.q = q;
  if (state.sort && state.sort.field in c.fields) {
    out.sort = state.sort.dir === "desc" ? `-${state.sort.field}` : state.sort.field;
  }
  const limit = Math.trunc(state.limit ?? DEFAULT_LIMIT);
  out.limit = String(Math.min(Math.max(limit, 1), MAX_LIMIT));
  if (state.cursor) out.cursor = state.cursor;
  return out;
}

/** `?a=1&b=2` (empty string for no params), keys in insertion order. */
export function queryString(params: Record<string, string>): string {
  const text = new URLSearchParams(params).toString();
  return text ? `?${text}` : "";
}

function compare(a: unknown, b: unknown): number {
  const emptyA = a === null || a === undefined || a === "";
  const emptyB = b === null || b === undefined || b === "";
  if (emptyA || emptyB) return Number(emptyA) - Number(emptyB);
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

/** One page sorted on the client (servers without `sort` answer in id order); empty values always last. */
export function sortRows(rows: readonly ApiRecord[], sort: Sort | null | undefined): ApiRecord[] {
  if (!sort) return [...rows];
  const sign = sort.dir === "desc" ? -1 : 1;
  return rows.toSorted((x, y) => {
    const a = x[sort.field];
    const b = y[sort.field];
    const emptyA = a === null || a === undefined || a === "";
    const emptyB = b === null || b === undefined || b === "";
    if (emptyA !== emptyB) return emptyA ? 1 : -1;
    return sign * compare(a, b);
  });
}

/** The sort after clicking a column header: asc → desc → none. */
export function nextSort(current: Sort | null | undefined, field: string): Sort | null {
  if (!current || current.field !== field) return { field, dir: "asc" };
  return current.dir === "asc" ? { field, dir: "desc" } : null;
}
