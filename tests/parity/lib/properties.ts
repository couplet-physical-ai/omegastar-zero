// Named added properties (golden/added-0.3.0.json, `properties` of the keys `cli` and `mcp_frames`).
// A v0.3.0 answer gains response properties that v0.2.5 lacks.
// The checker puts each named one, with its pinned value, into the golden answer before it compares.
// So a wrong value, a missing property or one nobody named still fails.
// Values are lossless-json values: numbers keep their text.

import { unescape as unescapeToken } from "@swaggerexpert/json-pointer";
import { isLosslessNumber, stringify as stringifyLossless } from "lossless-json";

/** A value as lossless-json parses it: a number is a LosslessNumber, an object a plain object. */
type Value = unknown;
type Plain = Record<string, Value>;

function isPlain(v: Value): v is Plain {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !isLosslessNumber(v);
}

/**
 * The tokens of a pointer ("" is the whole document). The token `*` stands for every element of an array, so
 * "/items/*" selects each item of `items`.
 */
export function propertyPointer(at: string): string[] {
  if (at === "") return [];
  if (!at.startsWith("/")) throw new Error(`"${at}" is not a JSON pointer`);
  return at.split("/").slice(1).map(unescapeToken);
}

/** `obj` with each named key put at its place in code-point order (the server writes object keys sorted). */
function withKeys(obj: Plain, values: Readonly<Plain>, where: string): Plain {
  const entries = Object.entries(obj);
  for (const key of Object.keys(values).toSorted()) {
    if (Object.hasOwn(obj, key)) throw new Error(`${where} already has ${key}: name only properties v0.2.5 lacks`);
    const at = entries.findIndex(([k]) => k > key);
    // The value is shared, never changed: the output is only serialized or compared.
    entries.splice(at < 0 ? entries.length : at, 0, [key, values[key]]);
  }
  return Object.fromEntries(entries);
}

function place(v: Value, tokens: string[], values: Readonly<Plain>, where: string, count: { n: number }): Value {
  const [head, ...rest] = tokens;
  if (head === undefined) {
    if (!isPlain(v)) throw new Error(`${where === "" ? "the document" : where} is not an object`);
    count.n++;
    return withKeys(v, values, where === "" ? "the document" : where);
  }
  if (head === "*") {
    if (!Array.isArray(v)) throw new Error(`${where === "" ? "the document" : where} is not an array (for *)`);
    return v.map((x, i) => place(x, rest, values, `${where}/${i}`, count));
  }
  if (Array.isArray(v) && /^(0|[1-9]\d*)$/.test(head) && Number(head) < v.length) {
    const i = Number(head);
    return v.map((x, j) => (j === i ? place(x, rest, values, `${where}/${head}`, count) : x));
  }
  if (isPlain(v) && Object.hasOwn(v, head)) return { ...v, [head]: place(v[head], rest, values, `${where}/${head}`, count) };
  throw new Error(`${where}/${head} does not exist`);
}

/**
 * `doc` with `values` in every object `at` selects, each key at its sorted place.
 * It is an error when a selected object already has a named key.
 * So is a pointer that selects nothing, or something other than an object.
 */
export function insertProperties(doc: Value, at: string, values: Readonly<Plain>): Value {
  const count = { n: 0 };
  const out = place(doc, propertyPointer(at), values, "", count);
  if (count.n === 0) throw new Error(`${at} selects no object`);
  return out;
}

/** JSON as serde_json's pretty printer writes it: 2-space indent, `"key": value`, `[]` and `{}` when empty, a final newline. */
export function prettyJson(v: Value): string {
  return `${stringifyLossless(v, undefined, 2) ?? "null"}\n`;
}
