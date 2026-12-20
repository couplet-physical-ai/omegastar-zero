// How API answers print: tables and fields for people, pretty JSON for scripts.

import { jsonText, jsonTextPretty, sortKeys } from "../core/json.ts";
import { type Json, type JsonObject, asArray, asStr, get, isObject, keysOf } from "./json.ts";

const MAX_CELL = 48;

/** How answers are printed. */
export type Output = "Human" | "Json";

/** The number of Unicode scalar values in `text`, as Rust's `chars().count()`. */
export function charCount(text: string): number {
  let count = 0;
  for (const _ of text) {
    count += 1;
  }
  return count;
}

/** Rust `format!("{text:width$}")`: left-aligned, padded with spaces to `width` chars. */
export function padEnd(text: string, width: number): string {
  const count = charCount(text);
  return count >= width ? text : text + " ".repeat(width - count);
}

/** Rust `format!("{text:>width$}")`: right-aligned, padded with spaces to `width` chars. */
export function padStart(text: string, width: number): string {
  const count = charCount(text);
  return count >= width ? text : " ".repeat(width - count) + text;
}

/** The text printed for an API answer. */
export function render(value: unknown, output: Output): string {
  if (output === "Json") {
    return jsonTextPretty(sortKeys(value));
  }
  if (value === null || value === undefined) {
    return "";
  }
  if (Array.isArray(value)) {
    return table(value as Json[]);
  }
  if (typeof value === "string") {
    return value;
  }
  if (isObject(value)) {
    const items = asArray(get(value, "items"));
    if (items === undefined) {
      return fields(value);
    }
    const cursor = asStr(get(value, "next_cursor"));
    return cursor === undefined ? table(items) : `${table(items)}\nmore: --cursor ${cursor}`;
  }
  return jsonText(sortKeys(value));
}

function cell(value: unknown): string {
  const text = value === null || value === undefined ? "" : typeof value === "string" ? value : jsonText(sortKeys(value));
  const flat = text.replace(/[\n\t]/g, " ");
  if (charCount(flat) > MAX_CELL) {
    return `${Array.from(flat).slice(0, MAX_CELL - 1).join("")}…`;
  }
  return flat;
}

function fields(object: JsonObject): string {
  const names = keysOf(object);
  const width = Math.max(0, ...names.map((key) => charCount(key)));
  return names
    .map((key) => {
      const value = object[key] as Json;
      if (Array.isArray(value) || isObject(value)) {
        return `${padEnd(key, width)}  ${jsonText(sortKeys(value))}`;
      }
      if (typeof value === "string" && !/[\n\t]/.test(value)) {
        return `${padEnd(key, width)}  ${value}`;
      }
      return `${padEnd(key, width)}  ${cell(value)}`.trimEnd();
    })
    .join("\n");
}

/** Columns are the keys of the first object, in order; rows that are not objects show as one cell. */
function table(items: Json[]): string {
  const first = items[0];
  if (first === undefined) {
    return "(none)";
  }
  if (!isObject(first)) {
    return items.map(cell).join("\n");
  }
  const columns = keysOf(first);
  const rows = items.map((item) => columns.map((column) => cell(get(item, column) ?? null)));
  const widths = columns.map((name, i) =>
    Math.max(charCount(name), ...rows.map((row) => charCount(row[i] ?? ""))),
  );
  const line = (cells: string[]): string =>
    cells.map((text, i) => padEnd(text, widths[i] ?? 0)).join("  ").trimEnd();
  const header = columns.map((column) => column.toUpperCase());
  return [line(header), ...rows.map(line)].join("\n");
}
