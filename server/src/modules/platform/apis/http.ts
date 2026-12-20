// Handlers for the generated `/api/v1/x/<slug>` record routes.
//
// Handlers follow the module convention `(c, state) => Promise<Response>` and throw core's `OmzError`.
// Extractors run in the Rust argument order (path, query, body) before the permission check, as in axum;
// then each handler checks and loads in the order the Rust body does.

import type { Context } from "hono";
import { z } from "zod";

import {
  type AppState,
  actorOf,
  json,
  nowTimestamp,
  type OmzEnv,
  pathParam,
  pathTuple,
  queryParams,
  value as anyValue,
} from "../../../core/index.ts";
import { body } from "../body.ts";
import { maxBatchOps } from "../settings.ts";
import { BatchBodySchema, batchBody, run as runBatch } from "./batch.ts";
import { fromParams, page, type QueryBody, QueryBodySchema, queryBody, select } from "./query.ts";
import { type Api, get as getRecord, Hold, type JsonMap, load, parseId, rows, Writer } from "./records.ts";

function permission(slug: string, access: string): string {
  return `x.${slug}:${access}`;
}

/**
 * A record body is `serde_json::Map<String, Value>`.
 * Its keys use byte order. Values keep serde_json's representation, so `5.0` stays a float.
 * Other inputs are rejected as non-maps.
 */
export const MapSchema = z.record(z.string(), anyValue());

/** `Query<BTreeMap<String, String>>`: every query parameter, the last value of a repeated key wins. */
const ParamsSchema = z.record(z.string(), z.string());

/** `Path<(String, String)>`. */
function slugAndId(c: Context<OmzEnv>): [string, string] {
  const [slug, id] = pathTuple(c, [
    ["slug", "string"],
    ["id", "string"],
  ] as const);
  return [slug, id];
}

async function runQuery(c: Context<OmzEnv>, state: AppState, api: Api, input: QueryBody): Promise<Response> {
  const [sql, sort] = select(api.slug, api.spec, input);
  const found = await rows(state.db().pool(), sql);
  return json(c, page(found, input, sort));
}

/** `GET /api/v1/x/{slug}`: a page of records; `?<field>=<value>` filters by equality. */
export async function list(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  const params = queryParams(c, ParamsSchema);
  actor.require(permission(slug, "read"));
  const api = await load(state.db().pool(), slug, Hold.Read);
  const input = fromParams(api.spec, params);
  return runQuery(c, state, api, input);
}

/** `POST /api/v1/x/{slug}/_query`: conditions, text search, sort and a keyset page. */
export async function query(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  const input = queryBody(await body(c, QueryBodySchema));
  actor.require(permission(slug, "read"));
  const api = await load(state.db().pool(), slug, Hold.Read);
  return runQuery(c, state, api, input);
}

/** `GET /api/v1/x/{slug}/{id}`: one record (the API is looked up before the id is checked). */
export async function get(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const [slug, id] = slugAndId(c);
  actor.require(permission(slug, "read"));
  const pool = state.db().pool();
  const api = await load(pool, slug, Hold.Read);
  return json(c, await getRecord(pool, api, parseId(id)));
}

/** `POST /api/v1/x/{slug}`: creates a record (201). */
export async function create(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  const input: JsonMap = await body(c, MapSchema);
  actor.require(permission(slug, "write"));
  const row = await state.db().transaction(async (tx) => {
    const api = await load(tx, slug, Hold.Write);
    const writer = new Writer({ api, actor, now: nowTimestamp() });
    return writer.create(tx, input);
  });
  return json(c, row, 201);
}

/** `PATCH /api/v1/x/{slug}/{id}`: applies a patch to a record. */
export async function update(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const [slug, rawId] = slugAndId(c);
  const patch: JsonMap = await body(c, MapSchema);
  actor.require(permission(slug, "write"));
  const id = parseId(rawId);
  const row = await state.db().transaction(async (tx) => {
    const api = await load(tx, slug, Hold.Write);
    const writer = new Writer({ api, actor, now: nowTimestamp() });
    return writer.update(tx, id, patch, undefined);
  });
  return json(c, row);
}

/** `DELETE /api/v1/x/{slug}/{id}`: deletes a record (204). */
export async function del(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const [slug, rawId] = slugAndId(c);
  actor.require(permission(slug, "write"));
  const id = parseId(rawId);
  await state.db().transaction(async (tx) => {
    const api = await load(tx, slug, Hold.Write);
    const writer = new Writer({ api, actor, now: nowTimestamp() });
    await writer.delete(tx, id, undefined);
  });
  return c.body(null, 204);
}

/** `POST /api/v1/x/{slug}/_batch`: up to `apis.max_batch_ops` writes in one transaction, all or nothing. */
export async function batch(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  const input = batchBody(await body(c, BatchBodySchema));
  actor.require(permission(slug, "write"));
  const result = await state.db().transaction(async (tx) => {
    const maxOps = await maxBatchOps(tx);
    const api = await load(tx, slug, Hold.Write);
    const writer = new Writer({ api, actor, now: nowTimestamp() });
    return runBatch(tx, writer, input, maxOps);
  });
  return json(c, result);
}
