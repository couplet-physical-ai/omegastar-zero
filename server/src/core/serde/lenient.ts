//! Refusals serde_json skipped inside a value the type ignores.
//!
//! serde_json skips an ignored value without checking UTF-8, surrogate escapes, number range or nesting depth,
//! so a body with such a token in an unknown field is accepted.
//! The token is refused only where the type reads it.
//! Here each such token becomes a sentinel string, the body is decoded, and the original error stands
//! unless no sentinel reached the output.

import type { z } from "zod";

import { type JsonError, parseJsonOrdered } from "../json.ts";
import { metaOf } from "./schema.ts";

const SKIP = "\u0000omz-skip-";
const CODES = ["number does not fit in a 64-bit float", "unpaired surrogate in a \\u escape", "nested more than 127 levels deep"];
const lossy = new TextDecoder("utf-8", { ignoreBOM: true });

type Segment = string | number;

class Bail extends Error {}

/// The decoded body when every refused token sat in a value the type ignores, or `undefined` to keep `error`.
/// `decode` decodes the parsed value and throws on a type error.
export function skipIgnored(bytes: Uint8Array, error: JsonError, schema: z.ZodType, decode: (value: unknown) => unknown): { value: unknown } | undefined {
  const badUtf8 = error.line === 0 && error.category === "syntax";
  if (!badUtf8 && !CODES.some((code) => error.message.startsWith(code))) return undefined;
  if (buffers(schema, new Set())) return undefined;
  const text = lossy.decode(bytes);
  if (text.charCodeAt(0) === 0xfeff) return undefined;
  let sanitized: { text: string; keys: Segment[][] };
  try {
    sanitized = sanitize(text, badUtf8);
  } catch (e) {
    if (e instanceof Bail) return undefined;
    throw e;
  }
  let value: unknown;
  let out: unknown;
  try {
    value = parseJsonOrdered(sanitized.text);
    out = decode(value);
  } catch {
    return undefined;
  }
  if (holdsSentinel(out, new Set())) return undefined;
  if (sanitized.keys.some((path) => reached(out, path))) return undefined;
  return { value: out };
}

/// The text with each refused token replaced by a sentinel string, and the paths of the objects whose keys were.
function sanitize(text: string, badUtf8: boolean): { text: string; keys: Segment[][] } {
  let i = 0;
  let next = 0;
  const parts: string[] = [];
  const keys: Segment[][] = [];
  const sentinel = (): string => JSON.stringify(`${SKIP}${next++}`);
  const ws = (): void => {
    const start = i;
    while (i < text.length && " \t\n\r".includes(text.charAt(i))) i += 1;
    parts.push(text.slice(start, i));
  };
  const stringToken = (): string => {
    if (text.charCodeAt(i) !== 0x22) throw new Bail();
    const end = stringEnd(text, i);
    if (end < 0) throw new Bail();
    const token = text.slice(i, end + 1);
    i = end + 1;
    return token;
  };
  const bad = (token: string): boolean => (badUtf8 && token.includes("\ufffd")) || hasLoneSurrogate(token);
  const value = (path: Segment[], depth: number): void => {
    ws();
    const c = text.charCodeAt(i);
    if (c === 0x22) {
      const token = stringToken();
      parts.push(bad(token) ? sentinel() : token);
    } else if (c === 0x5b || c === 0x7b) {
      if (depth + 1 >= 128) {
        i = containerEnd(text, i) + 1;
        parts.push(sentinel());
        return;
      }
      parts.push(text.charAt(i));
      i += 1;
      const close = c === 0x5b ? "]" : "}";
      ws();
      if (text.charAt(i) === close) {
        parts.push(close);
        i += 1;
        return;
      }
      for (let index = 0; ; index += 1) {
        let segment: Segment = index;
        if (c === 0x7b) {
          ws();
          const token = stringToken();
          if (bad(token)) {
            keys.push(path);
            segment = `${SKIP}${next}`;
            parts.push(sentinel());
          } else {
            segment = JSON.parse(token) as string;
            parts.push(token);
          }
          ws();
          if (text.charAt(i) !== ":") throw new Bail();
          parts.push(":");
          i += 1;
        }
        value([...path, segment], depth + 1);
        ws();
        const d = text.charAt(i);
        i += 1;
        parts.push(d);
        if (d === close) return;
        if (d !== ",") throw new Bail();
      }
    } else {
      const start = i;
      while (i < text.length && !" \t\n\r,]}:".includes(text.charAt(i))) i += 1;
      const token = text.slice(start, i);
      const number = /^-?\d/.test(token) ? Number(token) : 0;
      parts.push(Math.abs(number) === Infinity ? sentinel() : token);
    }
  };
  value([], 0);
  ws();
  if (i !== text.length) throw new Bail();
  return { text: parts.join(""), keys };
}

/// The index of the quote that closes the string opened at `open`, or -1.
function stringEnd(text: string, open: number): number {
  for (let q = text.indexOf('"', open + 1); q >= 0; q = text.indexOf('"', q + 1)) {
    let k = q - 1;
    while (text.charCodeAt(k) === 0x5c) k -= 1;
    if ((q - k) % 2 === 1) return q;
  }
  return -1;
}

/// The index of the bracket that closes the container opened at `open`.
function containerEnd(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x22) {
      i = stringEnd(text, i);
      if (i < 0) break;
    } else if (c === 0x5b || c === 0x7b) {
      depth += 1;
    } else if ((c === 0x5d || c === 0x7d) && --depth === 0) {
      return i;
    }
  }
  throw new Bail();
}

/// Whether a string token holds a `\u` escape of a surrogate that is not a well-formed pair.
function hasLoneSurrogate(token: string): boolean {
  for (let i = token.indexOf("\\"); i >= 0; i = token.indexOf("\\", i + 2)) {
    if (token.charCodeAt(i + 1) !== 0x75) continue;
    const u = Number.parseInt(token.slice(i + 2, i + 6), 16);
    if (u >= 0xdc00 && u <= 0xdfff) return true;
    if (u >= 0xd800 && u <= 0xdbff) {
      const low = token.startsWith("\\u", i + 6) ? Number.parseInt(token.slice(i + 8, i + 12), 16) : 0;
      if (!(low >= 0xdc00 && low <= 0xdfff)) return true;
      i += 6;
    }
  }
  return false;
}

/// Whether a sentinel string reached the decoded output, as a value or a key.
function holdsSentinel(value: unknown, seen: Set<object>): boolean {
  if (typeof value === "string") return value.startsWith(SKIP);
  if (typeof value !== "object" || value === null || seen.has(value)) return false;
  seen.add(value);
  if (value instanceof Map) return [...value].some(([k, v]) => holdsSentinel(k, seen) || holdsSentinel(v, seen));
  if (value instanceof Set) return [...value].some((v) => holdsSentinel(v, seen));
  return Object.entries(value).some(([k, v]) => k.startsWith(SKIP) || holdsSentinel(v, seen));
}

type Def = { type?: string; shape?: Record<string, z.ZodType>; catchall?: z.ZodType; element?: z.ZodType; items?: z.ZodType[]; rest?: z.ZodType | null; keyType?: z.ZodType; valueType?: z.ZodType; innerType?: z.ZodType; in?: z.ZodType; out?: z.ZodType; options?: z.ZodType[] };

/// Whether the type holds a union or a flattened field anywhere.
/// serde buffers those as content, which checks every string and number, so nothing there is skipped.
function buffers(schema: z.ZodType, seen: Set<z.ZodType>): boolean {
  if (seen.has(schema)) return false;
  seen.add(schema);
  const meta = metaOf(schema);
  if (meta.flatten === true || meta.untagged === true || meta.external === true || meta.tag !== undefined) return true;
  const internals = Reflect.get(schema, "_zod") as { def: Def; innerType?: z.ZodType };
  const def = internals.def;
  if (def.type === "union" || def.type === "intersection") return true;
  const inner = def.type === "lazy" ? [internals.innerType] : [def.innerType, def.in, def.out, def.element, def.rest, def.keyType, def.valueType, def.catchall];
  const children = [...inner, ...(def.items ?? []), ...(def.options ?? []), ...Object.values(def.shape ?? {})];
  // zod leaves `rest` of a tuple without one as `null`.
  return children.some((child) => child !== undefined && child !== null && buffers(child, seen));
}

/// Whether the decoded output holds a value at `path`, so the object there was read.
function reached(out: unknown, path: Segment[]): boolean {
  let node = out;
  for (const segment of path) {
    if (typeof node !== "object" || node === null) return false;
    if (node instanceof Map) {
      if (!node.has(segment)) return false;
      node = node.get(segment);
    } else if (Object.hasOwn(node, segment)) {
      node = (node as Record<Segment, unknown>)[segment];
    } else {
      return false;
    }
  }
  return node !== undefined;
}
