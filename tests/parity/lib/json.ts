// JSON helpers shared by every check: value types, JSON pointers, deep equality, stable output.

import { isDeepStrictEqual } from "node:util";

import { compile, evaluate, URIFragmentIdentifier } from "@swaggerexpert/json-pointer";
import stableStringify from "json-stable-stringify";

export type Json = null | boolean | number | string | Json[] | JsonObject;
export type JsonObject = { [key: string]: Json };

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asObject(value: unknown): JsonObject {
  return isObject(value) ? value : {};
}

export function asArray(value: unknown): Json[] {
  return Array.isArray(value) ? (value as Json[]) : [];
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** `base` extended by `tokens`, each escaped (RFC 6901). */
export function pointer(base: string, ...tokens: (string | number)[]): string {
  return base + compile(tokens.map(String));
}

/** The value at a JSON pointer or a `#` URI fragment pointer, or undefined when it does not resolve. */
export function at(doc: Json, ptr: string): Json | undefined {
  try {
    return evaluate<Json>(doc, ptr.startsWith("#") ? URIFragmentIdentifier.from(ptr) : ptr);
  } catch {
    return undefined;
  }
}

/** Deep equality of JSON values (object key order ignored, array order kept; -0 differs from 0). */
export const deepEqual: (a: unknown, b: unknown) => boolean = isDeepStrictEqual;

/** Compact, key-sorted JSON for one-line display; long values are cut. */
export function show(value: unknown, max = 160): string {
  if (value === undefined) return "(absent)";
  const text = stableStringify(value);
  if (text === undefined) return String(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function parseJson(text: string, what: string): Json {
  try {
    return JSON.parse(text) as Json;
  } catch (error) {
    throw new Error(`${what} is not valid JSON: ${(error as Error).message}`, { cause: error });
  }
}
