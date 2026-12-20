/**
 * Content conversion runs on the blocking pool, never on the async runtime.
 * It covers markdown, HTML and JSON parsing, merging and diffing.
 * At most 2 large and 8 small conversions run at once, each waiting a bounded time for its slot.
 *
 * The blocking pool is core's `runBlocking` (Bun Workers). The work is a named task of `blocking.ts`. So `f` here
 * is the call that hands it to the pool: `() => runBlocking("docs.<task>", args)`. Arguments and results cross
 * threads as structured clones: strings, JSON, `Uint8Array` (documents as `blocking.ts`'s wire text).
 */

import { F64, OmzError, formatF64, logger, runBlocking } from "../../core/index.ts";

import { type tasks, work } from "./blocking.ts";
import { internal, isDomainError } from "./room/index.ts";
import { AcquireError, type Permit, Semaphore } from "./sync.ts";

const log = logger("omz_docs::convert");

/** Inputs over this many bytes are large conversions. */
export const LARGE_INPUT = 1 << 20;
/** Large conversions at once. */
export const LARGE_SLOTS = 2;
/** Small conversions at once. */
export const SMALL_SLOTS = 8;
/** How long a conversion waits for a slot before `503 docs_busy`. */
export const SLOT_WAIT = 10_000; // ms

/** The conversion slots of one server. */
export class Gates {
  large: Semaphore;
  small: Semaphore;
  wait: number; // ms

  constructor(large: number, small: number, wait: number) {
    this.large = new Semaphore(large);
    this.small = new Semaphore(small);
    this.wait = wait;
  }

  /** `Gates::default()`. */
  static default(): Gates {
    return new Gates(LARGE_SLOTS, SMALL_SLOTS, SLOT_WAIT);
  }

  /**
   * Runs `f` (the blocking pool's task) holding a slot sized by `size` (the input's bytes).
   * The slot stays held until `f` ends, even when the request is gone.
   * No slot within `wait` is `503 docs_busy`; `signal` (the request's) ends the wait for a slot.
   */
  async run<R>(size: number, f: () => R | Promise<R>, signal?: AbortSignal): Promise<R> {
    const slot = await this.slot(size, signal);
    try {
      return await blocking(f, "content conversion failed");
    } finally {
      slot.release();
    }
  }

  /**
   * A slot sized by `size`, for blocking work its holder runs itself, releasing the slot after.
   * `signal` (the request's) takes the waiter out of the queue, as a dropped acquire.
   */
  async slot(size: number, signal?: AbortSignal): Promise<Permit> {
    const gate = size > LARGE_INPUT ? this.large : this.small;
    const deadline = AbortSignal.timeout(this.wait);
    try {
      return await gate.acquire(1, signal === undefined ? deadline : AbortSignal.any([deadline, signal]));
    } catch (e) {
      if (signal?.aborted === true) {
        throw e;
      }
      throw busyAfter(e instanceof AcquireError ? e.message : "deadline has elapsed");
    }
  }
}

/**
 * Inputs up to this many bytes are converted on the event loop. A conversion that small takes a few milliseconds,
 * less than a pool round trip. It never queues behind a large one.
 */
export const INLINE_BYTES = 64 * 1024;

/** A task of `blocking.ts`. */
export type Task = keyof typeof tasks;

/** `runBlocking`'s options (buffers to move, an abort signal). */
type RunOptions = NonNullable<Parameters<typeof runBlocking>[2]>;

/**
 * Runs `blocking.ts`'s `task` (`spawn_blocking` in Rust): in core's worker pool, or on the event loop when its input
 * (`size` bytes) is small. Errors map as [`offRuntime`]'s.
 */
export function convert<K extends Task>(
  task: K,
  size: number,
  args: Parameters<(typeof tasks)[K]>[0],
  options: RunOptions = {},
): Promise<ReturnType<(typeof tasks)[K]>> {
  return runTask(task, size > INLINE_BYTES, args, options);
}

/**
 * Runs `blocking.ts`'s `task` in core's worker pool when `pool`, else on the event loop (its own size rule, e.g.
 * a room's `offloads`). Errors map as [`offRuntime`]'s.
 */
export function runTask<K extends Task>(
  task: K,
  pool: boolean,
  args: Parameters<(typeof tasks)[K]>[0],
  options: RunOptions = {},
): Promise<ReturnType<(typeof tasks)[K]>> {
  const here = work[task] as (a: typeof args) => ReturnType<(typeof tasks)[K]>;
  return offRuntime(() => (pool ? runBlocking<ReturnType<(typeof tasks)[K]>>(`docs.${task}`, args, options) : here(args)));
}

/** Runs O(doc) work (a whole read, encode or decode of a page) off the event loop: `f` hands it to the pool. */
export async function offRuntime<R>(f: () => R | Promise<R>): Promise<R> {
  return blocking(f, "blocking job failed");
}

// `spawn_blocking(f).await`: what `f` returns as an error (an OmzError or a docmodel error, Rust's `Err` inside `R`)
// passes through; anything else is a panic, which the join turns into `docs_internal`.
async function blocking<R>(f: () => R | Promise<R>, what: string): Promise<R> {
  try {
    return await f();
  } catch (e) {
    if (isDomainError(e)) {
      throw e;
    }
    const message = e instanceof Error ? e.message : String(e);
    throw internal(`${what}: ${message}`);
  }
}

/** `503 docs_busy`: every conversion slot stayed taken (the docs router adds `Retry-After: 1`). */
function busyAfter(why: string): OmzError {
  log.debug("no conversion slot", { error: why });
  return busy();
}

export function busy(): OmzError {
  return OmzError.domain(
    503,
    "docs_busy",
    "the server is converting too many large documents right now",
    "Retry after a second; send block ops (POST /docs/pages/{id}/ops) for a local change.",
  );
}

/** The size of a content input in bytes: a markdown / HTML string's length, else JSON's serialized length. */
export function inputBytes(content: unknown): number {
  if (typeof content === "string") {
    return Buffer.byteLength(content, "utf8");
  }
  const text = serdeJson(content);
  return text === null ? Number.MAX_SAFE_INTEGER : Buffer.byteLength(text, "utf8");
}

// `serde_json::to_writer` of a `Value`: compact, floats as serde_json writes them (`F64`s and plain floats), big
// integers by their digits. Key order does not change the length.
function serdeJson(v: unknown): string | null {
  if (v === null || v === undefined) {
    return "null";
  }
  if (typeof v === "boolean") {
    return v ? "true" : "false";
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v)) {
      return "null";
    }
    return Number.isInteger(v) && Math.abs(v) < 2 ** 64 ? BigInt(v).toString() : formatF64(v);
  }
  if (typeof v === "string") {
    return JSON.stringify(v);
  }
  if (v instanceof F64) {
    return formatF64(v.value);
  }
  if (JSON.isRawJSON(v)) {
    return (v as { rawJSON: string }).rawJSON;
  }
  if (Array.isArray(v)) {
    const parts: string[] = [];
    for (const item of v) {
      const s = serdeJson(item);
      if (s === null) {
        return null;
      }
      parts.push(s);
    }
    return `[${parts.join(",")}]`;
  }
  if (typeof v === "object") {
    const parts: string[] = [];
    for (const [k, item] of Object.entries(v as Record<string, unknown>)) {
      const s = serdeJson(item);
      if (s === null) {
        return null;
      }
      parts.push(`${JSON.stringify(k)}:${s}`);
    }
    return `{${parts.join(",")}}`;
  }
  return null;
}
