// Every case of testdata/oracle.json (made by axum 0.8.9's real Json/Query/Form extractors with the locked
// serde, serde_json, serde_urlencoded, serde_path_to_error, uuid and chrono) must answer the same here.

import { describe, expect, test } from "bun:test";

import { F64, JsonError, jsonText, parseJson } from "../json.ts";
import { deserializeForm, deserializeJson, deserializeQuery, deserializeValue, REJECTION, SerdeError } from "./index.ts";
import first from "./testdata/oracle.json" with { type: "json" };
import second from "./testdata/oracle-2.json" with { type: "json" };
import third from "./testdata/oracle-3.json" with { type: "json" };
import fourth from "./testdata/oracle-4.json" with { type: "json" };
import { schemas } from "./testdata/schemas.ts";
import { FLATTENED, schemas4 } from "./testdata/schemas-4.ts";

interface Row {
  ex: "json" | "slice" | "query" | "form" | "valuetext" | "value";
  ty: string;
  in?: string;
  b64?: string;
  status: number;
  body: string;
  value?: unknown;
}

/// What the Rust server answered for `row`, computed here: status, rejection text, value.
export function answer(row: Row): { status: number; body: string; value?: unknown } {
  if (row.ex === "valuetext") {
    try {
      return { status: 200, body: jsonText(parseJson(row.in ?? "")) };
    } catch (e) {
      if (e instanceof JsonError) return { status: 400, body: e.message };
      throw e;
    }
  }
  const schema = schemas[row.ty] ?? schemas4[row.ty];
  if (schema === undefined) throw new Error(`no schema ${row.ty}`);
  const bytes = row.b64 === undefined ? new TextEncoder().encode(row.in ?? "") : Buffer.from(row.b64, "base64");
  try {
    let value: unknown;
    if (row.ex === "value") value = deserializeValue(parseJson(row.in ?? ""), schema);
    else if (row.ex === "json") value = deserializeJson(bytes, schema);
    else if (row.ex === "slice") value = deserializeJson(bytes, schema, { paths: false });
    else if (row.ex === "query") value = deserializeQuery(row.in ?? "", schema);
    else value = deserializeForm(bytes, schema);
    return { status: 200, body: "", value };
  } catch (e) {
    if (!(e instanceof SerdeError)) throw e;
    if (row.ex === "slice") return { status: 400, body: `invalid cursor: ${e.message}` };
    if (row.ex === "value") return { status: 400, body: e.message };
    const r =
      row.ex === "json"
        ? e.kind === "data"
          ? REJECTION.jsonData
          : REJECTION.jsonSyntax
        : row.ex === "query"
          ? REJECTION.query
          : REJECTION.formBody;
    return { status: r.status, body: `${r.prefix}: ${e.message}` };
  }
}

/// A value with `None`s dropped and numbers as numbers, to compare outputs with Rust's `Serialize`.
function normal(value: unknown, flat = false): unknown {
  if (value === null || value === undefined) return undefined;
  if (value instanceof F64) return value.value;
  if (typeof value === "number" && !Number.isFinite(value)) return undefined;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "object" && JSON.isRawJSON(value)) return Number((value as { rawJSON: string }).rawJSON);
  if (Array.isArray(value)) return value.map((v) => normal(v, flat) ?? null);
  if (typeof value === "object") {
    let entries = Object.entries(value);
    // `#[serde(flatten)]` fields: inline, as Rust writes them.
    if (flat) entries = entries.flatMap(([k, v]) => (FLATTENED.has(k) && typeof v === "object" && v !== null ? Object.entries(v) : [[k, v]]));
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const n = normal(v, flat);
      if (n !== undefined) out[k] = n;
    }
    return out;
  }
  return value;
}

const SKIP_VALUE = new Set(["Flat", "FlatDeny", "FlatMap", "QFlat", "QFlatMap", "Value", "One_value", "WithValue", "One_f32", "QDefault"]);

// Rows of the first set (axum's extractors) and of the second (serde_json::from_value, builder outputs, enum texts,
// `deserialize_with` positions) and of the third (`#[serde(other)]` as rustls-acme 0.15.4 reads it, byte order marks,
// IpAddr and `deserialize_with` through Query/Form, recursive types) and of the fourth (omz-platform's flattened,
// self-holding `FieldKind` at depths 1-4; recursion through every enum shape, maps, sequences and options, each
// also reached through a flattened copy first).
const rows = [...(first as Row[]), ...(second as Row[]), ...(third as Row[]), ...(fourth as Row[])];
const flattened = new Set(fourth as Row[]);

describe("serde oracle", () => {
  test("every case answers as axum did", () => {
    const mismatches: string[] = [];
    const counts = { value: 0, typed: 0 };
    for (const row of rows as Row[]) {
      const got = answer(row);
      const label = `${row.ex} ${row.ty} ${row.in ?? row.b64}`;
      if (row.ex === "valuetext") counts.value += 1;
      else counts.typed += 1;
      if (got.status !== row.status || got.body !== row.body) {
        mismatches.push(`${label}\n  rust: ${row.status} ${row.body}\n  ts:   ${got.status} ${got.body}`);
      } else if (row.status === 200 && !SKIP_VALUE.has(row.ty)) {
        const a = JSON.stringify(normal(row.value));
        const b = JSON.stringify(normal(got.value, flattened.has(row)));
        if (a !== b) mismatches.push(`${label}\n  rust value: ${a}\n  ts value:   ${b}`);
      }
    }
    if (mismatches.length > 0) console.log(`${mismatches.length} of ${rows.length} differ\n${mismatches.join("\n")}`);
    expect(mismatches).toEqual([]);
    expect(counts.typed).toBeGreaterThan(1000);
  });
});
