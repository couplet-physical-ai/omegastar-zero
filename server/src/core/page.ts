import type { z } from "zod";

import { OmzError } from "./error.ts";
import { JsonError, parseJsonBytes } from "./json.ts";
import { deserializeJson, SerdeError } from "./serde/index.ts";
import { Base64Error, decodeBase64UrlNoPad } from "./base64.ts";

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;

/// Query parameters of every list endpoint: `?limit=&cursor=`.
export class ListQuery {
  readonly limitParam: number | undefined;
  /// Opaque `next_cursor` of the previous page.
  readonly cursor: string | undefined;

  constructor(init: { limit?: number | undefined; cursor?: string | undefined } = {}) {
    this.limitParam = init.limit;
    this.cursor = init.cursor;
  }

  /// Reads `limit` and `cursor` as axum's `Query<ListQuery>` (serde_urlencoded): 400 `bad_request`
  /// `Failed to deserialize query string: …` for a `limit` that is not a u32 (`limit: invalid digit found in
  /// string`, `limit: cannot parse integer from empty string`, `limit: number too large to fit in target type`)
  /// or a repeated key (`duplicate field `limit``). Pass the raw query string (or `URLSearchParams`) so repeated
  /// keys are seen; a `Record` (e.g. `c.req.query()`) has one value per key.
  static fromQuery(query: Record<string, string | undefined> | URLSearchParams | string): ListQuery {
    const pairs: [string, string][] =
      typeof query === "string"
        ? [...new URLSearchParams(query)]
        : query instanceof URLSearchParams
          ? [...query]
          : Object.entries(query).filter((e): e is [string, string] => e[1] !== undefined);
    let limit: number | undefined;
    let cursor: string | undefined;
    let seenLimit = false;
    let seenCursor = false;
    for (const [key, value] of pairs) {
      if (key === "limit") {
        if (seenLimit) throw queryRejection("duplicate field `limit`");
        seenLimit = true;
        limit = parseU32(value);
      } else if (key === "cursor") {
        if (seenCursor) throw queryRejection("duplicate field `cursor`");
        seenCursor = true;
        cursor = value;
      }
    }
    return new ListQuery({ limit, cursor });
  }

  /// Page size: `limit` clamped to 1..=200, or 50 when absent.
  limit(): number {
    return this.limitParam === undefined
      ? DEFAULT_LIMIT
      : Math.min(Math.max(this.limitParam, 1), MAX_LIMIT);
  }

  /// The SQL `LIMIT` to fetch with: one row more than the page size shows whether a next page exists.
  fetch(): number {
    return this.limit() + 1;
  }

  /// The keyset key of the last row of the previous page, `undefined` on the first page.
  /// `check` is the key's schema (a zod schema read as serde reads the Rust key type, e.g.
  /// `z.tuple([datetime(), uuid()])`), or a function over the decoded JSON; a failure is `invalid_cursor`.
  cursorKey<K>(check?: z.ZodType<K> | ((value: unknown) => K)): K | undefined {
    return this.cursor === undefined ? undefined : decodeCursor<K>(this.cursor, check);
  }
}

/// `u32::from_str` with `ParseIntError`'s texts, as the `limit` field.
function parseU32(raw: string): number {
  if (raw === "") throw queryRejection("limit: cannot parse integer from empty string");
  const digits = raw.startsWith("+") ? raw.slice(1) : raw;
  let value = 0;
  if (digits === "") throw queryRejection("limit: invalid digit found in string");
  for (const ch of digits) {
    if (ch < "0" || ch > "9") throw queryRejection("limit: invalid digit found in string");
    value = value * 10 + (ch.charCodeAt(0) - 0x30);
    if (value > 4_294_967_295) throw queryRejection("limit: number too large to fit in target type");
  }
  return value;
}

function queryRejection(detail: string): OmzError {
  return OmzError.badRequest("bad_request", `Failed to deserialize query string: ${detail}`);
}

/// One page of a list, in the wire shape `{"items":[…],"next_cursor":"…"|null}`.
export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

export const Page = {
  /// Builds a page from rows fetched in keyset order with `LIMIT query.fetch()`.
  /// `key` gives the keyset key of a row; the last kept row's key becomes `next_cursor`.
  fromRows<T, K>(rows: T[], query: ListQuery, key: (row: T) => K): Page<T> {
    const limit = query.limit();
    if (rows.length > limit) {
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return { items, next_cursor: last === undefined ? null : encodeCursor(key(last)) };
    }
    return { items: rows, next_cursor: null };
  },

  /// A page with every item and no next page.
  of<T>(items: T[]): Page<T> {
    return { items, next_cursor: null };
  },
};

/// The cursor for a keyset key: URL-safe base64 without padding of the key's JSON, as serde_json writes it.
/// Pass keys in their serde shape: a Rust tuple is an array, a `Uuid` a string, an `i64` a number.
export function encodeCursor<K>(key: K): string {
  return Buffer.from(JSON.stringify(key), "utf8").toString("base64url");
}

/// Decodes a cursor made by [`encodeCursor`]; anything else is a 400 `invalid_cursor` (`invalid cursor: <detail>`),
/// refusing exactly what base64's `URL_SAFE_NO_PAD` and serde_json refused (the detail is the library's text).
export function decodeCursor<K>(cursor: string, check?: z.ZodType<K> | ((value: unknown) => K)): K {
  let decoded: Uint8Array;
  try {
    decoded = decodeBase64UrlNoPad(cursor);
  } catch (error) {
    if (error instanceof Base64Error) throw invalidCursor(error.message);
    throw error;
  }
  if (check !== undefined && typeof check !== "function") {
    // `serde_json::from_slice::<K>`: serde's texts with line and column, no path.
    try {
      return deserializeJson(decoded, check, { paths: false }) as K;
    } catch (error) {
      if (error instanceof SerdeError) throw invalidCursor(error.message);
      throw error;
    }
  }
  let value: unknown;
  try {
    value = parseJsonBytes(decoded);
  } catch (error) {
    if (error instanceof JsonError) throw invalidCursor(error.message);
    throw error;
  }
  if (check === undefined) return value as K;
  try {
    return check(value);
  } catch (error) {
    throw invalidCursor(error instanceof Error ? error.message : String(error));
  }
}

function invalidCursor(detail: string): OmzError {
  return OmzError.badRequest("invalid_cursor", `invalid cursor: ${detail}`);
}
