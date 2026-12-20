/**
 * Inline comment anchors: shape and size checks, then the canonical copy that is stored and served.
 * Each position keeps the shape of `Y.relativePositionToJSON`, each id only `{client, clock}`.
 * The editor resolves anchors; the page is never read.
 */
import { OmzError, jsonText } from "../../../core/index.ts";
import { json, type Json, type JsonObject } from "../../../lib/docmodel/index.ts";

const { asI64, asU64, clone, entries } = json;

/** Longest `quote`, in characters. */
export const MAX_QUOTE_CHARS = 2000;
/** Longest `quote`, in UTF-8 bytes. */
export const MAX_QUOTE_BYTES = 6144;
/** Largest anchor, serialized. */
export const MAX_ANCHOR_BYTES = 8 * 1024;
/** The page document's shared type, the only root a position may name. */
export const FRAGMENT = "default";
/** Yjs client ids are 53-bit. */
const MAX_CLIENT = 2 ** 53 - 1;
const U32_MAX = 4_294_967_295;

type KeyCheck = (value: Json) => boolean;

/** Every key an anchor may carry: its check and what the check wants. */
const KEYS: readonly (readonly [string, KeyCheck, string])[] = [
  ["start", positionOrNull, "must be a Yjs relative position in the page's document or null"],
  ["end", positionOrNull, "must be a Yjs relative position in the page's document or null"],
  ["quote", quoteOk, "must be a string of at most 2000 characters and 6144 bytes"],
  ["blockId", blockIdOk, "must be an editor block id (^[A-Za-z0-9_-]{6,64}$)"],
  ["offset", offsetOk, "must be a non-negative integer of at most 4294967295"],
];
const REQUIRED = ["start", "end", "quote"] as const;

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function has(object: JsonObject, key: string): boolean {
  return Object.hasOwn(object, key);
}

function get(value: Json | undefined, key: string): Json | undefined {
  return isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

/** `serde_json::to_vec(value).len()`. */
function serializedBytes(value: Json): number {
  return Buffer.byteLength(jsonText(value), "utf8");
}

/** A JSON object with `key` set, safe for `__proto__`. */
function put(object: JsonObject, key: string, value: Json): void {
  Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });
}

/** Checks a client's anchor (known keys, types, caps) and returns its canonical copy. */
export function check(anchor: Json): Json {
  if (!isObject(anchor)) {
    throw invalid("anchor must be an object {start, end, quote}");
  }
  if (serializedBytes(anchor) > MAX_ANCHOR_BYTES) {
    throw invalid(`anchor is at most ${MAX_ANCHOR_BYTES / 1024} KiB serialized`);
  }
  for (const [key, value] of entries(anchor)) {
    keyOk(key, value);
  }
  const missing = REQUIRED.find((key) => !has(anchor, key));
  if (missing !== undefined) {
    throw invalid(`anchor.${missing} is required`);
  }
  return canonical(anchor);
}

function canonical(object: JsonObject): Json {
  const out: JsonObject = {};
  for (const [key, value] of entries(object)) {
    put(out, key, key === "start" || key === "end" ? position(value) : clone(value));
  }
  return out;
}

function position(value: Json): Json {
  if (!isObject(value)) {
    return null;
  }
  const out: JsonObject = {};
  for (const [key, inner] of entries(value)) {
    put(out, key, key === "item" || key === "type" ? idOf(inner) : clone(inner));
  }
  return out;
}

function idOf(value: Json): Json {
  const client = get(value, "client");
  const clock = get(value, "clock");
  if (client !== undefined && clock !== undefined) {
    return { client: clone(client), clock: clone(clock) };
  }
  return null;
}

function keyOk(key: string, value: Json): void {
  const found = KEYS.find(([name]) => name === key);
  if (found === undefined) {
    throw invalid(`anchor.${key} is not an anchor key (start, end, quote, blockId, offset)`);
  }
  const [, ok, want] = found;
  if (!ok(value)) {
    throw invalid(`anchor.${key} ${want}`);
  }
}

function invalid(message: string): OmzError {
  return OmzError.domain(
    422,
    "docs_anchor_invalid",
    message,
    "Send {start, end, quote} with optional blockId and offset, exactly as the editor builds them.",
  );
}

/** Null, or a relative position: `item` or `type` ids, a `tname` naming the page's fragment, an integer `assoc`. */
function positionOrNull(value: Json): boolean {
  if (!isObject(value)) {
    return value === null;
  }
  const known = entries(value).every(([key, inner]) => {
    switch (key) {
      case "item":
      case "type":
        return idOk(inner);
      case "tname":
        return inner === null || inner === FRAGMENT;
      case "assoc":
        return asI64(inner) !== undefined;
      default:
        return false;
    }
  });
  const anchored = ["item", "type", "tname"].some((key) => {
    const inner = get(value, key);
    return inner !== undefined && inner !== null;
  });
  return known && anchored;
}

function idOk(value: Json): boolean {
  if (value === null) {
    return true;
  }
  const client = asU64(get(value, "client"));
  const clock = asU64(get(value, "clock"));
  return client !== undefined && client <= MAX_CLIENT && clock !== undefined && clock <= U32_MAX;
}

function quoteOk(value: Json): boolean {
  if (typeof value !== "string") {
    return false;
  }
  return Buffer.byteLength(value, "utf8") <= MAX_QUOTE_BYTES && [...value].length <= MAX_QUOTE_CHARS;
}

function blockIdOk(value: Json): boolean {
  return typeof value === "string" && /^[A-Za-z0-9_-]{6,64}$/.test(value);
}

function offsetOk(value: Json): boolean {
  const offset = asU64(value);
  return offset !== undefined && offset <= U32_MAX;
}
