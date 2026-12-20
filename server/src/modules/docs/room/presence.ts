/**
 * What a presence state in an identity-pinned room may carry: a cursor whose anchor and head decode as Yjs
 * relative positions (anything else breaks the editors that render it).
 *
 * Presence states are JSON text the room relays.
 * The Rust room read them with `serde_json::from_str::<Value>` and wrote them with `Value::to_string`.
 * Core `parseJson` and `jsonText` do both.
 * [`parseValue`] hands the value over with objects as Maps, so the room can read and replace fields.
 */

import { F64, jsonText, parseJson, sortKeys } from "../../../core/index.ts";

const MAX_TNAME_CHARS = 64;

/** A `serde_json::Value` as core `parseJson` reads it (numbers: safe integer or plain float, [`F64`], or raw
 *  big-integer text), with objects as Maps. */
export type SValue = null | boolean | string | number | F64 | RawJSON | SValue[] | Map<string, SValue>;

/** `Value::Number`. */
export function isNumber(v: SValue | undefined): boolean {
  return typeof v === "number" || v instanceof F64 || JSON.isRawJSON(v);
}

/** `Value::Object`. */
export function isObject(v: SValue | undefined): v is Map<string, SValue> {
  return v instanceof Map;
}

/** `cursor` is absent, null, or `{anchor, head}` with both relative positions. */
export function cursorOk(cursor: SValue | undefined): boolean {
  if (cursor === undefined || cursor === null) {
    return true;
  }
  if (cursor instanceof Map) {
    const anchor = cursor.get("anchor");
    const head = cursor.get("head");
    return anchor !== undefined && relposOk(anchor) && head !== undefined && relposOk(head);
  }
  return false;
}

// Yjs `RelativePosition` JSON: optional item/type ids, tname, assoc; at least one of item, type, tname.
function relposOk(v: SValue): boolean {
  if (!(v instanceof Map)) {
    return false;
  }
  const fields = idOk(v.get("item")) && idOk(v.get("type")) && tnameOk(v.get("tname")) && assocOk(v.get("assoc"));
  return fields && ["item", "type", "tname"].some((k) => present(v, k));
}

function present(o: Map<string, SValue>, key: string): boolean {
  const v = o.get(key);
  return v !== undefined && v !== null;
}

function idOk(v: SValue | undefined): boolean {
  if (v === undefined || v === null) {
    return true;
  }
  if (v instanceof Map) {
    return safeUint(v.get("client")) && safeUint(v.get("clock"));
  }
  return false;
}

// `Value::as_u64` (a non-negative integer, never a float) at most 2^53 - 1. Core reads a float with an integral
// value (`7.0`, `7e0`, `-0`) as an F64 and an integer past 2^53 as raw text, so neither is a plain number here.
function safeUint(v: SValue | undefined): boolean {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function tnameOk(v: SValue | undefined): boolean {
  if (v === undefined || v === null) {
    return true;
  }
  return typeof v === "string" && [...v].length <= MAX_TNAME_CHARS;
}

function assocOk(v: SValue | undefined): boolean {
  return v === undefined || v === null || isNumber(v);
}

/** `serde_json::from_str::<Value>(text)`; throws where serde_json returns an error. */
export function parseValue(text: string): SValue {
  return maps(parseJson(text));
}

/** `Value::to_string()`: compact, keys in byte order, floats as serde writes them. */
export function writeValue(v: SValue): string {
  return jsonText(sortKeys(plain(v)));
}

function maps(v: unknown): SValue {
  if (Array.isArray(v)) {
    return v.map(maps);
  }
  if (v === null || typeof v !== "object" || v instanceof F64 || JSON.isRawJSON(v)) {
    return v as SValue;
  }
  return new Map(Object.entries(v).map(([k, x]) => [k, maps(x)]));
}

// `Object.fromEntries` keeps a `__proto__` key as an own property.
function plain(v: SValue): unknown {
  if (Array.isArray(v)) {
    return v.map(plain);
  }
  return v instanceof Map ? Object.fromEntries([...v].map(([k, x]) => [k, plain(x)])) : v;
}
