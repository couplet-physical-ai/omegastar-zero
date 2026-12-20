// Lists archived channels and archives or unarchives them as the chat owner account.
// Zulip lets the owner account archive any channel.

import type { Context } from "hono";
import { z } from "zod";

import {
  type Actor,
  actorOf,
  type AppState,
  audit,
  bool,
  deserializeValue,
  i64Exact,
  jsonText,
  OmzError,
  type OmzEnv,
  pathI64,
  pathParam,
  serde,
  string,
} from "../../core/index.ts";
import { authenticatedRequest, replyJson, upstream } from "./api.ts";
import { ownerAccount } from "./storage.ts";
import { jsonResponse, sendForm } from "./zulip.ts";

const ADMIN = "chat:admin";

/** An archived Zulip channel, as `GET /api/v1/chat-channels/archived` lists it. */
export const ArchivedChannel = serde(
  z.object({
    stream_id: i64Exact(),
    name: string(),
    description: serde(string(), { default: true }),
    invite_only: serde(bool(), { default: true }),
  }),
  { name: "ArchivedChannel" },
);
export type ArchivedChannel = z.output<typeof ArchivedChannel>;

/** `ListedChannel`: the channel flattened, `is_archived` defaulted. */
const ListedChannel = serde(
  z.object({
    channel: serde(ArchivedChannel, { flatten: true }),
    is_archived: serde(bool(), { default: true }),
  }),
  { name: "ListedChannel" },
);
type ListedChannel = z.output<typeof ListedChannel>;

const ListedChannels = serde(z.object({ streams: z.array(ListedChannel) }), { name: "ListedChannels" });

/** GET /api/v1/chat-channels/archived (`chat.channels_archived`). */
export async function archived(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  const owner = await ownerAccount(state);
  const query = "include_all=true&exclude_archived=false";
  const request = (await authenticatedRequest(state, owner, "GET", "/api/v1/streams", query)).abortOn(c.req.raw.signal);
  const [, body] = await jsonResponse(await send(request.send()));
  const channels = listedChannels(body)
    .filter((listed) => listed.is_archived)
    .map((listed) => listed.channel)
    .toSorted((a, b) => compareCodePoints(a.name, b.name));
  return replyJson(jsonText(channels));
}

/** DELETE /api/v1/chat-channels/{id} (`chat.channel_archive`). */
export async function archive(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const id = channelId(c);
  actor.require(ADMIN);
  const owner = await ownerAccount(state);
  const request = (await authenticatedRequest(state, owner, "DELETE", `/api/v1/streams/${id}`, null)).abortOn(
    c.req.raw.signal,
  );
  await jsonResponse(await send(request.send()));
  await record(state, actor, "chat.channel_archive", id);
  return new Response(null, { status: 204 });
}

/** POST /api/v1/chat-channels/{id}/unarchive (`chat.channel_unarchive`). */
export async function unarchive(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const id = channelId(c);
  actor.require(ADMIN);
  const owner = await ownerAccount(state);
  const request = (await authenticatedRequest(state, owner, "PATCH", `/api/v1/streams/${id}`, null)).abortOn(
    c.req.raw.signal,
  );
  await sendForm(request, [["is_archived", "false"]]);
  await record(state, actor, "chat.channel_unarchive", id);
  return new Response(null, { status: 204 });
}

/**
 * Core's `Path<i64>` extractor returns 400 for an invalid segment.
 * The id is read from decoded text because a JavaScript number rounds values beyond 2^53.
 */
function channelId(c: Context<OmzEnv>): bigint {
  pathI64(c, "id");
  return BigInt(pathParam(c, "id"));
}

async function record(state: AppState, actor: Actor, action: string, id: bigint): Promise<void> {
  // `json!({ "stream_id": id })`: an i64, written exactly.
  await audit.record(state.db().pool(), actor, action, `chat/channel:${id}`, { stream_id: id });
}

async function send(response: Promise<Response>): Promise<Response> {
  try {
    return await response;
  } catch (error) {
    throw upstream(error);
  }
}

/**
 * `serde_json::from_value::<ListedChannels>` requires `streams`, and each channel needs `stream_id` and `name`.
 * `description`, `invite_only` and `is_archived` default when absent. Null values do not default.
 * Mismatches return 500 `internal_error`, as `Error::Json` did.
 */
export function listedChannels(body: unknown): ListedChannel[] {
  try {
    return deserializeValue(body, ListedChannels).streams;
  } catch (error) {
    throw OmzError.json(error);
  }
}

/** Rust `String` order: by code point (the same as by UTF-8 bytes). */
function compareCodePoints(a: string, b: string): number {
  return a === b ? 0 : Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** The request path exactly as sent, without the query. */
export function rawPath(url: string): string {
  const start = url.indexOf("/", url.indexOf("//") + 2);
  if (start === -1) return "/";
  const end = url.indexOf("?", start);
  return url.slice(start, end === -1 ? undefined : end);
}
