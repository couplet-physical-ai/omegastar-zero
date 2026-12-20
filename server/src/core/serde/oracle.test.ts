// Every case of testdata/oracle*.json must answer with the same status and value, and accept or refuse alike.
// axum 0.8.9's real Json, Query and Form extractors made the cases, with the locked serde, serde_json,
// serde_urlencoded, serde_path_to_error, uuid and chrono.
// Texts are informational.
// Ours are zod's or our own, and the counts are printed.
// The rows of testdata/oracle-edge.json are the known EDGE differences (release notes), by class.

import { describe, expect, test } from "bun:test";

import { F64, JsonError, jsonText, parseJson } from "../json.ts";
import { deserializeForm, deserializeJson, deserializeQuery, deserializeValue, REJECTION, SerdeError } from "./index.ts";
import first from "./testdata/oracle.json" with { type: "json" };
import second from "./testdata/oracle-2.json" with { type: "json" };
import third from "./testdata/oracle-3.json" with { type: "json" };
import fourth from "./testdata/oracle-4.json" with { type: "json" };
import edgeRows from "./testdata/oracle-edge.json" with { type: "json" };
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
export function answer(row: Row): { status: number; body: string; value?: unknown; path?: string } {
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
    return { status: r.status, body: `${r.prefix}: ${e.message}`, path: e.path };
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

// The rows of all four sets.
// - The first: axum's extractors.
// - The second: serde_json::from_value, builder outputs, enum texts, `deserialize_with` positions.
// - The third: `#[serde(other)]` as rustls-acme 0.15.4 reads it, byte order marks, IpAddr and `deserialize_with`
//   through Query/Form, recursive types.
// - The fourth: omz-platform's flattened, self-holding `FieldKind` at depths 1-4.
//   It recurses through every enum shape, maps, sequences and options, each also reached through a flattened copy
//   first.
const rows = [...(first as Row[]), ...(second as Row[]), ...(third as Row[]), ...(fourth as Row[])];
const flattened = new Set(fourth as Row[]);

const key = (row: { ex: string; ty: string; in?: string; b64?: string }): string => `${row.ex} ${row.ty} ${row.in ?? row.b64}`;

/// The axum prefixes of a rejection text.
const REJECTED = /^(?:Failed to deserialize the JSON body into the target type|Failed to parse the request body as JSON|Failed to deserialize query string|Failed to deserialize form body|Failed to deserialize form): /;

/// serde_path_to_error's path in a Rust rejection text: what stands before the first `: ` when it holds no space.
/// serde's own texts start with words, so a head with a space is no path.
/// The path is empty at the root.
export function rustPath(body: string): string {
  const text = body.replace(REJECTED, "").replace(/ at line \d+ column \d+$/, "");
  const at = text.indexOf(": ");
  const head = at < 0 ? "" : text.slice(0, at);
  return /\s/.test(head) ? "" : head;
}

/// The field or variant serde's first error named, where its text names one.
function namedError(body: string): string | undefined {
  return /(?:missing|unknown|duplicate) (?:field|variant) `([^`]*)`/.exec(body.replace(REJECTED, ""))?.[1];
}

/// Whether our text names the same field or variant: our texts for those errors start with the name in backticks.
function names(body: string, name: string): boolean {
  return body.includes(`\`${name}\` is `);
}

describe("serde oracle", () => {
  test("every case answers as axum did: status, accept or refuse, value", () => {
    // `syntax-path` rows differ only in (c), below.
    const edge = new Map(
      (edgeRows as { class: string; ex: string; ty: string; in?: string; b64?: string }[]).filter((r) => r.class !== "syntax-path").map((r) => [key(r), r.class]),
    );
    const unexpected: string[] = [];
    const differ = new Set<string>();
    const counts = { value: 0, typed: 0, same: 0, texts: 0 };
    const valueRows = (rows as Row[]).filter((r) => r.ex === "valuetext").length;
    for (const row of rows as Row[]) {
      if (row.ex === "valuetext") {
        // Raw JSON text to `Value` (json.ts): the status and, for 200, the value's text.
        const got = answer(row);
        if (got.status === row.status && (row.status !== 200 || got.body === row.body)) counts.value += 1;
        else {
          differ.add(key(row));
          if (!edge.has(key(row))) unexpected.push(`${key(row)}\n  rust: ${row.status} ${row.body}\n  ts:   ${got.status} ${got.body}`);
        }
        continue;
      }
      counts.typed += 1;
      const got = answer(row);
      const label = key(row);
      if (got.status === row.status && got.body === row.body) counts.texts += 1;
      let why: string | undefined;
      if (got.status !== row.status) why = `rust: ${row.status} ${row.body}\n  ts:   ${got.status} ${got.body}`;
      else if (row.status === 200 && !SKIP_VALUE.has(row.ty)) {
        const a = JSON.stringify(normal(row.value));
        const b = JSON.stringify(normal(got.value, flattened.has(row)));
        if (a !== b) why = `rust value: ${a}\n  ts value:   ${b}`;
      }
      if (why === undefined) counts.same += 1;
      else {
        differ.add(label);
        if (!edge.has(label)) unexpected.push(`${label}\n  ${why}`);
      }
    }
    const same = [...edge.keys()].filter((k) => !differ.has(k)).length;
    console.log(
      `oracle: (a) ${counts.same}/${counts.typed} typed rows match (status, accept/refuse, value); ${edge.size - same} of ${edge.size} known EDGE rows differ; (b) texts ${counts.texts}/${counts.typed}; json.ts Value rows ${counts.value}/${valueRows}`,
    );
    if (unexpected.length > 0) console.log(`${unexpected.length} unexpected\n${unexpected.join("\n")}`);
    expect(unexpected).toEqual([]);
    expect(counts.typed).toBeGreaterThan(1000);
  });

  // (c) The error's path, which modules turn into `error.fields` keys, and which error is reported.
  // serde stops at the first error in input order.
  // Missing fields come after the input's own errors, in field order.
  // An unknown field is reported at its key.
  //
  // Buffered content, as in flatten and internally tagged and untagged enums, is reported where the buffering started.
  // Only the EDGE rows may differ.
  // `syntax-path` rows are JSON syntax errors.
  // The whole-text parse finds them before any typing, so they have no path.
  test("every refusal names the path and the error serde named first", () => {
    const edge = new Map((edgeRows as { class: string; ex: string; ty: string; in?: string; b64?: string }[]).map((r) => [key(r), r.class]));
    const misses: string[] = [];
    let refused = 0;
    let same = 0;
    for (const row of rows as Row[]) {
      if (row.status === 200 || !["json", "query", "form"].includes(row.ex)) continue;
      refused += 1;
      const got = answer(row);
      const want = rustPath(row.body);
      const named = namedError(row.body);
      if (got.path === want && (named === undefined || names(got.body, named))) {
        same += 1;
        continue;
      }
      if (edge.has(key(row))) continue;
      misses.push(`${key(row)}\n  rust: ${row.body}\n  ts:   ${got.status} path ${JSON.stringify(got.path)} ${got.body}`);
    }
    const syntax = [...edge.values()].filter((c) => c === "syntax-path").length;
    console.log(`oracle: (c) paths and first errors ${same}/${refused} refused rows match; ${syntax} syntax-path EDGE rows`);
    if (misses.length > 0) console.log(`${misses.length} unexpected\n${misses.join("\n")}`);
    expect(misses).toEqual([]);
    expect(refused).toBeGreaterThan(2000);
  });
});
