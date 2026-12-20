/**
 * Whole-document reads off the event loop. Rust read a page's `content_json` into a `serde_json::Value`,
 * then parsed, rendered or diffed it on tokio's multi-thread runtime, where one long request never held up
 * the others. Bun has one event loop, so the same work goes to core's blocking pool:
 *
 * - [`rawRows`] runs a query with postgres.js's `raw()`, with the SQL text unchanged. It decodes every column
 *   as core's pool options would, except the JSON columns it is told to keep: those stay as their UTF-8 bytes,
 *   for a pool task to parse. postgres.js would parse them on the event loop (190 ms for a 4 MiB page).
 * - [`pooled`] runs a docs task (`runBlocking("docs.<name>")`) in the pool. A small input runs on the event loop,
 *   as in `convert.ts`: a few milliseconds, less than a pool round trip.
 */

import { setImmediate as nextTurn } from "node:timers/promises";

import type postgres from "postgres";

import { chronoNaive, chronoTimestamp, parseJsonLossless, runBlocking } from "../../core/index.ts";
import type { Executor, RunOptions } from "../../core/index.ts";

/** Inputs up to this many bytes are worked on the event loop (`convert.ts`'s `INLINE_BYTES`). */
export const INLINE_BYTES = 64 * 1024;

/** A row of [`rawRows`]: kept columns as bytes (or null), the others decoded. */
export type RawRow = Record<string, unknown>;

// postgres.js's raw values are views into the socket's chunk: copied, so a transfer or a clone moves only them.
// (`Buffer#slice` would be another view; the constructor copies.)
function bytesOf(raw: Uint8Array): Uint8Array {
  return new Uint8Array(raw);
}

/** Bytes [`ownedBytes`] copies in one turn of the event loop, unless one value is larger. */
const OWNED_STEP = 4 << 20;

/**
 * Copies of postgres.js's raw values (see `bytesOf`). Large ones are copied a turn of the event loop later.
 * The driver joined their socket chunks in the turn that answered the query: the two copies do not add up.
 * Many values (a row read in pieces) are copied [`OWNED_STEP`] bytes per turn.
 */
export async function ownedBytes(views: readonly Uint8Array[]): Promise<Uint8Array[]> {
  if (sizeOf(...views) <= INLINE_BYTES) {
    return views.map(bytesOf);
  }
  const out: Uint8Array[] = [];
  let copied = OWNED_STEP;
  for (const view of views) {
    if (copied + view.byteLength > OWNED_STEP) {
      await nextTurn();
      copied = 0;
    }
    out.push(bytesOf(view));
    copied += view.byteLength;
  }
  return out;
}

/** One column's text as core's pool options and postgres.js's defaults decode it. */
function decode(type: number, raw: Uint8Array): unknown {
  const text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8");
  switch (type) {
    case 16: // bool
      return text === "t";
    case 17: // bytea
      return Buffer.from(text.slice(2), "hex");
    case 20: // int8 (core: Number)
      return Number(text);
    case 21: // int2
    case 23: // int4
    case 26: // oid
    case 700: // float4
    case 701: // float8
      return +text;
    case 114: // json
    case 3802: // jsonb
      return parseJsonLossless(text);
    case 1114: // timestamp
      return chronoNaive(text);
    case 1184: // timestamptz
      return chronoTimestamp(text);
    case 18: // char
    case 19: // name
    case 25: // text
    case 1043: // varchar
    case 1082: // date (core: the text)
    case 2950: // uuid
      return text;
    default:
      throw new Error(`docs: no raw decoder for column type ${type}`);
  }
}

/**
 * The rows of `query` (not yet awaited). The columns named in `keep` stay as their raw UTF-8 bytes, a JSON column's
 * text. Every other column is decoded as a plain query would.
 */
export async function rawRows(query: postgres.PendingQuery<postgres.Row[]>, keep: readonly string[]): Promise<RawRow[]> {
  const result = (await query.raw()) as unknown as (Uint8Array | null)[][] & { columns: { name: string; type: number }[] };
  const columns = result.columns;
  const kept = columns.flatMap((column, i) => (keep.includes(column.name) ? result.map((values) => values[i]) : []));
  if (sizeOf(...kept) > INLINE_BYTES) {
    // A turn of the event loop between the driver's join of the chunks and the copies (see `ownedBytes`).
    await nextTurn();
  }
  const out: RawRow[] = [];
  for (const values of result) {
    const row: RawRow = {};
    columns.forEach((column, i) => {
      const raw = values[i] ?? null;
      row[column.name] = raw === null ? null : keep.includes(column.name) ? bytesOf(raw) : decode(column.type, raw);
    });
    out.push(row);
  }
  return out;
}

/**
 * Runs the docs task `name` (`tasks[name]` of its pure module) with `args`: in core's blocking pool
 * as `docs.<name>`, or here when `size` (its input's bytes) is at most [`INLINE_BYTES`].
 */
export function pooled<T extends Record<string, (args: never) => unknown>, K extends keyof T & string>(
  tasks: T,
  name: K,
  size: number,
  args: Parameters<T[K]>[0],
  options: RunOptions = {},
): Promise<ReturnType<T[K]>> {
  const run = tasks[name] as unknown as (a: typeof args) => ReturnType<T[K]>;
  if (size <= INLINE_BYTES) {
    options.signal?.throwIfAborted();
    return Promise.resolve().then(() => run(args));
  }
  return runBlocking<ReturnType<T[K]>>(`docs.${name}`, args, options);
}

/** The bytes of `values` (bytes or null) together: a task's input size. */
export function sizeOf(...values: (Uint8Array | string | null | undefined)[]): number {
  let n = 0;
  for (const v of values) {
    n += v === null || v === undefined ? 0 : typeof v === "string" ? v.length : v.byteLength;
  }
  return n;
}

/** PostgreSQL's `unknown` type. A parameter declared so takes the type its statement gives it. */
const UNKNOWN_OID = 705;

/**
 * `text`, `bytea` input text a pool task made (`byteaText` / `byteaArrayText` in `blocking.ts`), as a parameter
 * the server reads into the `bytea` (or `bytea[]`) its statement needs. postgres.js sends a `Uint8Array` as the same
 * text, but it makes the hex on the event loop. A string parameter it learns is `bytea` would be hex-encoded again.
 * A parameter declared `unknown` goes as it is.
 */
export function byteaParam(conn: Executor, text: string): postgres.Parameter<never> {
  return conn.typed(text as never, UNKNOWN_OID);
}
