/**
 * `PUT /pages/{id}/content`, `POST /pages/{id}/ops` and `GET /pages/{id}/state`: the REST face of the server-side
 * writers in [`content`] and of the page's live room.
 */

import type { Context } from "hono";
import { Hono } from "hono";
import * as Y from "yjs";
import { z } from "zod";

import {
  type AppState,
  Base64Error,
  OmzError,
  type OmzEnv,
  bodyBytes,
  bodyLimit,
  decodeBase64,
  json,
  queryParams,
} from "../../core/index.ts";

import { Caller } from "./caller.ts";
import * as content from "./content.ts";
import * as acl from "./db/acl.ts";
import { pathUuid } from "./http.ts";
import { MAX_BODY_BYTES } from "./limits.ts";
import * as live from "./live.ts";
import type { StateVector } from "./revs.ts";
import { runTask } from "./convert.ts";
import { type DocState, FLUSH_WAIT } from "./room/index.ts";
import type { DocRoom } from "./room/store.ts";

/** `GET state`'s query. */
export interface StateQuery {
  sv: string | null;
}

export const StateQuerySchema = z.object({ sv: z.string().nullish() }).transform((q): StateQuery => ({ sv: q.sv ?? null }));

export interface StateOut {
  /** Base64 (standard) lib0 v1 update with what you lack */
  update: string;
}

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  // `.layer(DefaultBodyLimit::max(MAX_BODY_BYTES))` on every route of this router.
  app.put("/api/v1/docs/pages/:id/content", bodyLimit(MAX_BODY_BYTES), (c) => contentPut(c, state));
  app.post("/api/v1/docs/pages/:id/ops", bodyLimit(MAX_BODY_BYTES), (c) => opsPost(c, state));
  app.get("/api/v1/docs/pages/:id/state", bodyLimit(MAX_BODY_BYTES), (c) => stateGet(c, state));
  return app;
}

/** `PUT /api/v1/docs/pages/{id}/content` (docs.page_content_put). */
export async function contentPut(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const body = await content.readContentIn(c);
  const out = await content.putContent(state, caller, id, body, c.req.raw.signal, await bodyBytes(c));
  return json(c, out, out.status());
}

/** `POST /api/v1/docs/pages/{id}/ops` (docs.page_ops). */
export async function opsPost(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const body = await content.readOpsIn(c);
  const out = await content.applyOps(state, caller, id, body, c.req.raw.signal);
  return json(c, out, out.status());
}

/** `GET /api/v1/docs/pages/{id}/state` (docs.page_state). */
export async function stateGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const query = queryParams(c, StateQuerySchema);
  caller.read();
  const out = await pageState(state, caller, id, query.sv, c.req.raw.signal);
  if (!(out instanceof Uint8Array)) {
    return json(c, out);
  }
  // The answer's JSON text, made in the blocking pool: a large page's update is never a string on the event loop.
  const response = new Response(out, { headers: { "content-type": "application/json" } });
  c.res.headers.forEach((v, k) => {
    if (!response.headers.has(k)) response.headers.set(k, v);
  });
  return response;
}

/**
 * What a holder of state vector `sv` lacks of the page's live document (view). `signal` (the request's) ends
 * the waits when the caller is gone, as a dropped Rust future.
 */
export async function pageState(
  state: AppState,
  caller: Caller,
  id: string,
  sv: string | null,
  signal?: AbortSignal,
): Promise<StateOut | Uint8Array> {
  await acl.page(state, caller, id, signal);
  const have: StateVector = sv === null ? new Map() : stateVector(sv);
  const room = live.room(state, id);
  await room.waitFlushed(FLUSH_WAIT, signal);
  const haveBytes = Y.encodeStateVector(have);
  // A large document's diff is encoded in the blocking pool, from the replica taken under the guard.
  const taken = await room.readBlocking(
    (r: DocRoom, g: DocState) => (r.offloadsDoc() ? g.replica() : Y.encodeStateAsUpdate(g.doc(), haveBytes)),
    signal,
  );
  if (taken instanceof Uint8Array) {
    return { update: Buffer.from(taken).toString("base64") };
  }
  return runTask("stateBody", true, { replica: taken, sv: haveBytes });
}

/** A base64 (standard) lib0 v1 state vector, read as yrs reads it. */
function badStateVector(message: string): OmzError {
  return OmzError.badRequest("docs_bad_state_vector", message);
}

export function stateVector(raw: string): StateVector {
  const bad = badStateVector;
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(raw);
  } catch (e) {
    if (e instanceof Base64Error) {
      throw bad(`sv must be standard base64: ${e.message}`);
    }
    throw e;
  }
  const sv = decodeStateVector(bytes);
  if (!sv.ok) {
    throw bad(`sv is not a lib0 v1 state vector: ${sv.error}`);
  }
  return sv.value;
}

type Decoded<T> = { ok: true; value: T } | { ok: false; error: string };

// yrs `StateVector::decode_v1` (small-client build: client ids are u32). The refusals are the same; their texts
// are this port's own.

class ReadError extends Error {}

// `read_var_u64` / `read_var_u32`: 7 bits a byte with wrapping shifts (the shift amount wraps at the type's width).
function readVar(buf: Uint8Array, at: { next: number }, bits: 32 | 64): bigint {
  let num = 0n;
  let len = 0;
  const width = BigInt(bits);
  for (;;) {
    const r = buf[at.next];
    if (r === undefined) {
      throw new ReadError("the state vector ends early");
    }
    at.next += 1;
    num |= BigInt.asUintN(bits, BigInt(r & 0x7f) << (BigInt(len) % width));
    len += 7;
    if (r < 0x80) {
      return num;
    }
    if (len > 70) {
      throw new ReadError("a variable-length integer is too long");
    }
  }
}

/**
 * The state vector `bytes` holds. A length past what the bytes can hold is refused when the bytes end. Rust could
 * also refuse it sooner, when the map it reserved for it did not fit in memory.
 */
export function decodeStateVector(bytes: Uint8Array): Decoded<StateVector> {
  try {
    const at = { next: 0 };
    const len = Number(readVar(bytes, at, 32));
    const sv: StateVector = new Map();
    for (let i = 0; i < len; i++) {
      const client = Number(BigInt.asUintN(32, readVar(bytes, at, 64)));
      const clock = Number(readVar(bytes, at, 32));
      sv.set(client, clock);
    }
    return { ok: true, value: sv };
  } catch (e) {
    if (e instanceof ReadError) {
      return { ok: false, error: e.message };
    }
    throw e;
  }
}
