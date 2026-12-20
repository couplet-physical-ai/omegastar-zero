/**
 * `GET /api/v1/docs/admin/health`: the Docs counters an operator reads after a deploy, as integers only (no ids, no
 * text). Other parts of the crate bump the counters through [`counters`].
 */
import type { Context } from "hono";
import { Hono } from "hono";

import { type AppState, json, OmzError, type OmzEnv, PoolTimedOut } from "../../core/index.ts";

import { Caller } from "./caller.ts";
import { live } from "./m3/events/streams.ts";

/**
 * The live counters of one server (Rust `AtomicU64`s): bump them with `+= 1`. The fields keep the Rust names;
 * camelCase accessors (`unauditedWrites`, …) read and write the same numbers.
 */
export class Counters {
  unaudited_writes = 0;
  pending_completions = 0;
  derive_failing_pages = 0;
  pool_timeouts = 0;
  readonly started_at: number = Math.floor(Date.now() / 1000);

  get unauditedWrites(): number {
    return this.unaudited_writes;
  }
  set unauditedWrites(n: number) {
    this.unaudited_writes = n;
  }
  get pendingCompletions(): number {
    return this.pending_completions;
  }
  set pendingCompletions(n: number) {
    this.pending_completions = n;
  }
  get deriveFailingPages(): number {
    return this.derive_failing_pages;
  }
  set deriveFailingPages(n: number) {
    this.derive_failing_pages = n;
  }
  get poolTimeouts(): number {
    return this.pool_timeouts;
  }
  set poolTimeouts(n: number) {
    this.pool_timeouts = n;
  }
  get startedAt(): number {
    return this.started_at;
  }
}

/** Counts `e` when it is a database acquire that timed out. */
export function notePoolTimeout(state: AppState, e: unknown): void {
  if (e instanceof OmzError && e.kind === "db" && e.cause instanceof PoolTimedOut) {
    counters(state).pool_timeouts += 1;
  }
}

// The counters' slot in the state.
const COUNTERS_KEY = Symbol("docs.health.counters");

/** The counters of `state`; the first call pins the start time, so the server calls it once at start. */
export function counters(state: AppState): Counters {
  return state.extension(COUNTERS_KEY, () => new Counters());
}

/** The Docs health counters since this server started. */
export interface Health {
  /** Writes stored without their audit row (each also logged at error) */
  unaudited_writes: number;
  /** Writes answered 202 whose audit row still waits for the store */
  pending_completions: number;
  /** Pages whose derived content failed to refresh at least once in a row */
  derive_failing_pages: number;
  /** Database acquires that timed out */
  pool_timeouts: number;
  /** Live event streams */
  event_streams: number;
  /** When this server started (Unix seconds) */
  process_started_at: number;
}

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/docs/admin/health", (c) => healthGet(c, state));
  return app;
}

/** `docs.health`: read the Docs health counters (docs admins). */
export async function healthGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  if (!caller.docsAdmin()) {
    throw OmzError.domain(
      403,
      "docs_admin_required",
      "the Docs health counters need docs:admin",
      "Ask an admin for the docs:admin permission.",
    );
  }
  return json(c, health(state));
}

/** The counters now. */
export function health(state: AppState): Health {
  const c = counters(state);
  return {
    unaudited_writes: c.unaudited_writes,
    pending_completions: c.pending_completions,
    derive_failing_pages: c.derive_failing_pages,
    pool_timeouts: c.pool_timeouts,
    event_streams: live(state),
    process_started_at: c.started_at,
  };
}
