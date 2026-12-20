// Reports: a fixed set of the ERP's accounting reports, run as the caller, with typed columns.

import { Hono } from "hono";
import { z } from "zod";

import { actorOf, compareUtf8, jsonBody, OmzError, pathParam, serde } from "../../core/index.ts";
import type { Actor, AppState, OmzEnv } from "../../core/index.ts";
import * as api from "./api.ts";
import { asciiLower } from "./docs.ts";
import { READ } from "./index.ts";
import type { Json } from "./frappe.ts";
import { withSession } from "./keys.ts";
import { type JsonMap, asF64, decimal, ErpError, get, isMap, snake, text } from "./model.ts";
import type { Items } from "./model.ts";
import { Check } from "./writes.ts";

/** One allowed report: its name, what it shows and the filters it takes. */
export type ReportSpec = readonly [name: string, description: string, filters: readonly string[]];

/** Each allowed report: its name, what it shows and the filters it takes. */
export const REPORTS: readonly ReportSpec[] = [
  ["General Ledger", "Every posting by account and date", ["from", "to", "account", "supplier", "customer"]],
  ["Trial Balance", "Opening balance, debits, credits and closing balance of every account", ["from", "to"]],
  ["Profit and Loss Statement", "Income and expenses over the period", ["from", "to"]],
  ["Balance Sheet", "Assets, liabilities and equity at the end of the period", ["from", "to"]],
  ["Cash Flow", "Cash in and out by operating, investing and financing activities", ["from", "to"]],
  ["Accounts Payable", "What is owed to each supplier, by age", ["to", "supplier"]],
  ["Accounts Receivable", "What each customer owes, by age", ["to", "customer"]],
  ["Purchase Register", "Every bill with its totals and taxes", ["from", "to", "supplier"]],
];

/** Reports listing documents, whose money columns add up. */
const SUMMED: readonly string[] = ["Accounts Payable", "Accounts Receivable", "Purchase Register"];

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/erp/reports", async (c) => {
    return c.json(reportsList(actorOf(c)));
  });
  app.post("/api/v1/erp/reports/:name/run", async (c) => {
    const actor = actorOf(c);
    const name = pathParam(c, "name");
    const body = await jsonBody(c, RunReportSchema);
    return c.json(await reportsRun(state, actor, name, body));
  });
  return app;
}

export interface Report {
  name: string;
  description: string;
  /** What `erp.reports_run` takes: `from`, `to` and the keys of `filters`. */
  filters: string[];
}

export function reportList(): Report[] {
  return REPORTS.map(([name, description, filters]) => ({ name, description, filters: [...filters] }));
}

function reportsList(actor: Actor): Items<Report> {
  api.require(actor, READ);
  return { items: reportList(), next_cursor: null };
}

/** A report run. */
export interface RunReport {
  /** The first day; the start of the fiscal year when absent. */
  from?: string | null;
  /** The last day; today when absent. */
  to?: string | null;
  /** The report's other filters, such as `{"supplier": "Mesa Logistics"}`. */
  filters?: Record<string, unknown>;
}

export const RunReportSchema = serde(
  z.strictObject({
    from: z.string().nullish().describe("The first day; the start of the fiscal year when absent."),
    to: z.string().nullish().describe("The last day; today when absent."),
    filters: serde(z.record(z.string(), z.unknown()), { fieldDefault: true })
      .describe('The report\'s other filters, such as `{"supplier": "Mesa Logistics"}`.')
      .meta({ propertyNames: { type: "string" } }),
  }),
  { name: "RunReport" },
).describe("A report run.");

export interface Column {
  key: string;
  label: string;
  /** `text`, `date`, `number`, `money` or `link`. */
  type: string;
}

export interface ReportResult {
  columns: Column[];
  rows: JsonMap[];
  currency: string;
  /** The sum of each money column, for reports that list documents. */
  totals: JsonMap;
}

/** The allowed report `name` names, matched without regard to case, spaces or underscores. */
export function find(name: string): ReportSpec | null {
  const wanted = snake(name.trim());
  return REPORTS.find(([known]) => snake(known) === wanted) ?? null;
}

/** The bridge arguments of a run, or field errors. */
export function runArgs(name: string, filters: readonly string[], body: RunReport): Record<string, unknown> {
  const check = new Check();
  const from = body.from ?? null;
  const to = body.to ?? null;
  check.date("from", from);
  check.date("to", to);
  if (from !== null && to !== null && compareUtf8(from, to) > 0) check.fail("to", "is before from");
  const extra: Record<string, unknown> = {};
  const given = body.filters ?? {};
  for (const key of Object.keys(given).toSorted(compareUtf8)) {
    const value = given[key];
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!filters.includes(key) || key === "from" || key === "to") {
      check.fail(`filters.${key}`, `${name} takes ${filters.join(", ")}`);
    } else if (trimmed !== "") {
      extra[key] = trimmed;
    } else {
      check.fail(`filters.${key}`, "must be a name");
    }
  }
  check.finish();
  return { filters: extra, from_date: from, name, to_date: to };
}

/** `Label:Currency/currency:120`, the old column form, as a label and field type. */
function splitColumn(spec: string): [string, string] {
  const parts = spec.split(":");
  const label = parts[0] ?? "";
  const fieldtype = parts[1] === undefined ? "" : (parts[1].split("/")[0] ?? "");
  return [label, fieldtype];
}

function columnType(fieldtype: string): string {
  switch (fieldtype) {
    case "Currency":
      return "money";
    case "Date":
    case "Datetime":
      return "date";
    case "Int":
    case "Float":
    case "Percent":
      return "number";
    case "Link":
    case "Dynamic Link":
      return "link";
    default:
      return "text";
  }
}

export function columns(raw: readonly unknown[]): Column[] {
  const found: Column[] = [];
  for (const column of raw) {
    let label: string;
    let fieldtype: string;
    let key: string;
    if (typeof column === "string") {
      [label, fieldtype] = splitColumn(column);
      key = snake(label);
    } else {
      label = text(column, "label");
      const named = text(column, "fieldname");
      key = named !== "" ? named : snake(label);
      fieldtype = text(column, "fieldtype");
    }
    if (key !== "") found.push({ key, label, type: columnType(fieldtype) });
  }
  return found;
}

/** Rust's `str::parse::<f64>`: a decimal or exponent number, `inf`, `infinity` or `nan`; `null` otherwise. */
function parseF64(value: string): number | null {
  const match = /^([+-]?)(?:(inf|infinity|nan)|((?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?))$/i.exec(value);
  if (match === null) return null;
  const negative = match[1] === "-";
  if (match[2] !== undefined) {
    if (asciiLower(match[2]) === "nan") return Number.NaN;
    return negative ? -Infinity : Infinity;
  }
  return Number(value);
}

/** `value` with 2 decimals, as Rust formats any `f64`. */
function money(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "inf";
  if (value === -Infinity) return "-inf";
  return decimal(value, 2);
}

function trimQuotes(value: string): string {
  return value.replace(/^'+/, "").replace(/'+$/, "");
}

function cell(kind: string, value: Json | undefined): Json {
  if (value === null || value === undefined) return null;
  const amount = asF64(value);
  if (kind === "money" && amount !== null) return money(amount);
  if (kind === "money" && typeof value === "string") {
    const parsed = parseF64(value.trim());
    return parsed === null ? value : money(parsed);
  }
  if (typeof value === "string") return trimQuotes(value);
  // Anything else as the ERP sent it: `parseJson` kept serde's text of its numbers.
  return value;
}

const isObject = isMap;

/** `entries` as an object with its keys in order, as serde_json writes a `Map`. */
function ordered(entries: Map<string, Json>): JsonMap {
  const out: JsonMap = {};
  for (const key of [...entries.keys()].toSorted(compareUtf8)) out[key] = entries.get(key) ?? null;
  return out;
}

/** The rows by column key, with money as decimal strings; `indent` stays for tree reports. */
export function rows(found: readonly Column[], raw: readonly Json[]): JsonMap[] {
  const out: JsonMap[] = [];
  for (const row of raw) {
    if (!isObject(row) && !Array.isArray(row)) continue;
    const cells = new Map<string, Json>();
    found.forEach((column, index) => {
      const value = Array.isArray(row) ? row[index] : get(row, column.key);
      cells.set(column.key, cell(column.type, value));
    });
    const indent = get(row, "indent");
    if (indent !== undefined) cells.set("indent", indent);
    out.push(ordered(cells));
  }
  return out;
}

/** Whether a row is a total the report added itself. */
function isTotal(row: JsonMap): boolean {
  return Object.values(row).some((value) => typeof value === "string" && asciiLower(value) === "total");
}

/** The sum of each money column over the rows, leaving out total rows. */
export function totals(found: readonly Column[], table: readonly JsonMap[]): JsonMap {
  const sums = new Map<string, Json>();
  for (const column of found) {
    if (column.type !== "money") continue;
    let sum = 0;
    for (const row of table) {
      if (isTotal(row)) continue;
      const value = row[column.key];
      if (typeof value !== "string") continue;
      const parsed = parseF64(value);
      if (parsed !== null) sum += parsed;
    }
    sums.set(column.key, money(sum));
  }
  return ordered(sums);
}

export function result(name: string, answer: Json, fallbackCurrency: string): ReportResult {
  const listedColumns = get(answer, "columns");
  const listedRows = get(answer, "result");
  const rawColumns = Array.isArray(listedColumns) ? listedColumns : [];
  const rawRows = Array.isArray(listedRows) ? listedRows : [];
  const found = columns(rawColumns);
  const table = rows(found, rawRows);
  const currency = text(answer, "currency");
  return {
    columns: found,
    rows: table,
    currency: currency !== "" ? currency : fallbackCurrency,
    totals: SUMMED.includes(name) ? totals(found, table) : {},
  };
}

async function reportsRun(state: AppState, actor: Actor, wanted: string, body: RunReport): Promise<ReportResult> {
  api.require(actor, READ);
  const spec = find(wanted);
  if (spec === null) throw new ErpError({ kind: "Core", error: OmzError.notFound("report") });
  const [name, , filters] = spec;
  const args = runArgs(name, filters, body);
  return withSession(state, actor, async (session) => {
    const answer = await session.frappe.call("omz_bridge.api.run_report", args as Json);
    return result(name, answer, api.currency(session.engine));
  });
}
