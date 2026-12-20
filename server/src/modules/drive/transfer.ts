/**
 * Bytes in and out: downloads with ranges, short-lived download links, resumable upload sessions (tus 1.0.0
 * for the app, numbered multipart chunks for agents and the CLI) and public links. Nothing here holds a whole large
 * file in memory: downloads stream from the engine and each upload chunk goes straight on to it.
 */

import { createHash, randomBytes } from "node:crypto";

import { type Context, Hono } from "hono";

import { type AppState, OmzError, type OmzEnv, actorOf, audit, bodyLimit, jsonBody, Multipart, newId, pathParam, queryParams } from "../../core/index.ts";
import { asPerson, type Backend, type ContentRequest, type EngineUpload, SYSTEM } from "./backend.ts";
import { call, callerOf, backendOf, driveIdOf } from "./context.ts";
import * as live from "./live.ts";
import { quotaWatch } from "./notices.ts";
import * as liveRooms from "./rooms/index.ts";
import {
  BASE,
  checkName,
  type DriveDownloadLink,
  type DriveUpload,
  errors,
  LINK_TTL_SECONDS,
  MAX_CHUNK_BYTES,
  MAX_UPLOAD_BYTES,
  NewDownloadLink,
  NewUpload,
  PublicQuery,
  READ,
  UPLOAD_TTL_SECONDS,
  WRITE,
} from "./model.ts";

type Ctx = Context<OmzEnv>;

const PASSED = ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified", "content-disposition"];

/** The engine's answer as ours: its status and byte headers, with no sniffing and no scripts. */
export function streamed(engine: Response, options: { cache?: string; disposition?: string | null } = {}): Response {
  const headers = new Headers();
  for (const name of PASSED) {
    const value = engine.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (options.disposition !== undefined && options.disposition !== null) headers.set("content-disposition", options.disposition);
  if (!headers.has("accept-ranges") && engine.status !== 304) headers.set("accept-ranges", "bytes");
  headers.set("x-content-type-options", "nosniff");
  headers.set("content-security-policy", "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'");
  headers.set("cache-control", options.cache ?? "private, no-store");
  if (engine.status === 416) return new Response(null, { status: 416, headers });
  if (engine.status === 404) throw errors.notFound("item");
  if (engine.status >= 400) throw errors.engine(`the file engine answered ${engine.status}`);
  return new Response(engine.status === 304 ? null : engine.body, { status: engine.status, headers });
}

function contentRequest(c: Ctx): ContentRequest {
  return {
    range: c.req.header("range") ?? null,
    ifRange: c.req.header("if-range") ?? null,
    ifNoneMatch: c.req.header("if-none-match") ?? null,
    signal: c.req.raw.signal,
  };
}

function hashOf(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

function itemParam(c: Ctx, name = "id"): string {
  const value = pathParam(c, name);
  if (value === "" || value.length > 512) throw errors.notFound("item");
  return value;
}

const at = (path: string): string => `${BASE}${path}`;

export function downloadRoutes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get(at("/items/:id/content"), (c) => filesContent(c, state));
  app.get(at("/items/:id/versions/:version/content"), (c) => versionsContent(c, state));
  app.post(at("/items/:id/link"), (c) => filesLink(c, state));
  app.get(at("/dl/:token"), (c) => filesDownload(c, state));
  app.post(at("/uploads"), (c) => uploadsCreate(c, state));
  app.get(at("/uploads"), (c) => uploadsList(c, state));
  app.get(at("/uploads/:upload"), (c) => uploadsGet(c, state));
  app.patch(at("/uploads/:upload"), bodyLimit(MAX_CHUNK_BYTES + 1024 * 1024), (c) => uploadsPut(c, state));
  app.delete(at("/uploads/:upload"), (c) => uploadsCancel(c, state));
  app.get(at("/public/:token"), (c) => publicGet(c, state));
  app.get(at("/public/:token/content"), (c) => publicContent(c, state));
  app.post(at("/public/:token/files"), bodyLimit(MAX_UPLOAD_BYTES + 1024 * 1024), (c) => publicUpload(c, state));
  return app;
}

// ---- downloads ----

async function filesContent(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, READ);
  const itemId = itemParam(c);
  const item = await x.backend.item(x.who, itemId, x.signal);
  const { disposition } = await import("./api.ts");
  const name = item.kind === "folder" ? `${item.name}.zip` : item.name;
  return streamed(await x.backend.content(x.who, itemId, null, contentRequest(c)), { disposition: disposition(name) });
}

async function versionsContent(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, READ);
  const itemId = itemParam(c);
  const version = itemParam(c, "version");
  const item = await x.backend.item(x.who, itemId, x.signal);
  const { disposition } = await import("./api.ts");
  return streamed(await x.backend.content(x.who, itemId, version, contentRequest(c)), { disposition: disposition(item.name) });
}

async function filesLink(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, READ);
  const itemId = itemParam(c);
  const body = c.req.header("content-type")?.includes("json") === true ? await jsonBody(c, NewDownloadLink) : {};
  const item = await x.backend.item(x.who, itemId);
  const token = randomBytes(32).toString("base64url");
  const rows = await state
    .db()
    .sql.unsafe<{ expires_at: string }[]>(
      "INSERT INTO omz.drive_links (id, token_hash, person_id, item_id, version_id, name, is_folder, expires_at) " +
        "VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8)) " +
        `RETURNING to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS expires_at`,
      [newId(), hashOf(token), x.person, itemId, body.version_id ?? null, item.name, item.kind === "folder", LINK_TTL_SECONDS],
    );
  await state.db().sql.unsafe("DELETE FROM omz.drive_links WHERE expires_at < now() - interval '1 day'");
  const { serverUrl } = await import("./engine.ts");
  const base = (await serverUrl(state)).replace(/\/+$/u, "");
  const answer: DriveDownloadLink = { url: `${base}${BASE}/dl/${token}`, expires_at: rows[0]?.expires_at ?? "" };
  return c.json(answer, 201);
}

async function filesDownload(c: Ctx, state: AppState): Promise<Response> {
  const token = pathParam(c, "token");
  const rows = await state.db().sql.unsafe<{ person_id: string; item_id: string; version_id: string | null; name: string; is_folder: boolean }[]>(
    "SELECT person_id::text AS person_id, item_id, version_id, name, is_folder FROM omz.drive_links " +
      "WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()",
    [hashOf(token)],
  );
  const link = rows[0];
  if (link === undefined) throw errors.linkExpired();
  const backend = await backendOf(state, c.req.raw.signal);
  const { disposition } = await import("./api.ts");
  const name = link.is_folder ? `${link.name}.zip` : link.name;
  return streamed(await backend.content(asPerson(link.person_id), link.item_id, link.version_id, contentRequest(c)), {
    disposition: disposition(name),
  });
}

// ---- uploads ----

interface UploadRow {
  id: string;
  person_id: string;
  drive_id: string;
  parent_id: string;
  name: string;
  size: string | number;
  offset: string | number;
  replace: boolean;
  engine_url: string;
  item_id: string | null;
  expires_at: string;
  created_at: string;
}

const UPLOAD_COLUMNS =
  'id::text AS id, person_id::text AS person_id, drive_id, parent_id, name, size, "offset", replace, engine_url, item_id, ' +
  `to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS expires_at, ` +
  `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at`;

async function uploadView(c: Ctx, state: AppState, row: UploadRow): Promise<DriveUpload> {
  const size = Number(row.size);
  const offset = Number(row.offset);
  let item = null;
  if (row.item_id !== null) {
    const backend = await backendOf(state, c.req.raw.signal);
    item = await backend.item(asPerson(row.person_id), row.item_id).catch(() => null);
  }
  return {
    id: row.id,
    drive_id: row.drive_id,
    parent_id: row.parent_id,
    name: row.name,
    size,
    offset,
    done: offset === size && row.item_id !== null,
    item,
    expires_at: row.expires_at,
    created_at: row.created_at,
  };
}

async function ownUpload(c: Ctx, state: AppState, person: string): Promise<UploadRow> {
  const id = pathParam(c, "upload");
  const rows = await state
    .db()
    .sql.unsafe<UploadRow[]>(
      `SELECT ${UPLOAD_COLUMNS} FROM omz.drive_uploads WHERE id::text = $1 AND person_id = $2 AND expires_at > now()`,
      [id.toLowerCase(), person],
    );
  const row = rows[0];
  if (row === undefined) throw errors.notFound("upload");
  return row;
}

async function uploadsCreate(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const body = await jsonBody(c, NewUpload);
  const name = checkName(body.name);
  const driveRoot = body.parent_id === undefined || body.parent_id === null;
  const driveId = await driveIdOf(x, body.drive_id);
  const parent = driveRoot ? (await x.backend.drive(x.who, driveId)).root_id : (body.parent_id as string);
  const existing = await x.backend.childByName(x.who, parent, name);
  if (existing !== null && (existing.kind === "folder" || body.replace !== true)) throw errors.nameTaken(name);
  const target = existing?.drive_id ?? (driveRoot ? driveId : (await x.backend.item(x.who, parent)).drive_id);
  // A folder someone shared sits in a drive the caller cannot see whole; the engine checks its quota itself.
  const quota = await x.backend.drive(x.who, target).then((found) => found.quota, () => null);
  if (quota !== null && quota.remaining !== null && body.size > quota.remaining + (existing?.size ?? 0)) throw errors.quota();
  const engine = await x.backend.uploadStart(x.who, parent, name, body.size);
  const id = newId();
  const rows = await state
    .db()
    .sql.unsafe<UploadRow[]>(
      'INSERT INTO omz.drive_uploads (id, person_id, drive_id, parent_id, name, size, "offset", replace, engine_url, expires_at) ' +
        "VALUES ($1, $2, $3, $4, $5, $6, 0, $7, $8, now() + make_interval(secs => $9)) " +
        `RETURNING ${UPLOAD_COLUMNS}`,
      [id, x.person, target, parent, name, body.size, body.replace === true, engine.url, UPLOAD_TTL_SECONDS],
    );
  await audit.record(state.db().sql, x.actor, "drive.uploads_create", `drive_upload:${id}`, { name, size: body.size });
  const row = rows[0] as UploadRow;
  if (body.size === 0) return c.json(await finish(c, state, row, engine), 201);
  return c.json(await uploadView(c, state, row), 201);
}

/** Records the finished file of an upload and tells open screens. */
async function finish(c: Ctx, state: AppState, row: UploadRow, engine: EngineUpload): Promise<DriveUpload> {
  void engine;
  const backend = await backendOf(state, c.req.raw.signal);
  const who = asPerson(row.person_id);
  const item = await backend.childByName(who, row.parent_id, row.name);
  if (item === null) throw errors.engine("the finished upload is missing");
  await state
    .db()
    .sql.unsafe('UPDATE omz.drive_uploads SET "offset" = size, item_id = $2, updated_at = now() WHERE id::text = $1', [row.id, item.id]);
  live.publish({ kind: "items", drive_id: item.drive_id, item_id: item.id });
  // An upload over a file open in an editor: the room starts over from the new content.
  liveRooms.fileRoom(state, item.id)?.noteEtag(item.etag, row.person_id);
  await quotaWatch(state, backend, who, item.drive_id);
  return { ...(await uploadView(c, state, { ...row, offset: row.size, item_id: item.id })), item, done: true };
}

async function uploadsList(c: Ctx, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(READ);
  const { person } = callerOf(actor);
  const rows = await state
    .db()
    .sql.unsafe<UploadRow[]>(
      `SELECT ${UPLOAD_COLUMNS} FROM omz.drive_uploads WHERE person_id = $1 AND item_id IS NULL AND expires_at > now() ORDER BY id DESC`,
      [person],
    );
  const { pageOf } = await import("./api.ts");
  return c.json(pageOf(await Promise.all(rows.map((row) => uploadView(c, state, row))), c));
}

function tusHeaders(row: UploadRow): Record<string, string> {
  return {
    "tus-resumable": "1.0.0",
    "upload-offset": String(Number(row.offset)),
    "upload-length": String(Number(row.size)),
    "cache-control": "no-store",
  };
}

async function uploadsGet(c: Ctx, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(READ);
  const { person } = callerOf(actor);
  const row = await ownUpload(c, state, person);
  const view = await uploadView(c, state, row);
  if (c.req.method === "HEAD") return new Response(null, { status: 200, headers: tusHeaders(row) });
  return c.json(view, 200, tusHeaders(row));
}

async function uploadsPut(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const row = await ownUpload(c, state, x.person);
  const engine: EngineUpload = { url: row.engine_url };
  const offset = Number(row.offset);
  const size = Number(row.size);
  const type = c.req.header("content-type") ?? "";
  const tus = type.toLowerCase().startsWith("application/offset+octet-stream");
  let from: number;
  let sent: number;
  if (tus) {
    from = Number(c.req.header("upload-offset") ?? Number.NaN);
    const length = Number(c.req.header("content-length") ?? Number.NaN);
    if (!Number.isInteger(from) || from !== offset) return conflict(offset);
    if (!Number.isInteger(length) || length < 0 || length > MAX_CHUNK_BYTES) throw errors.tooLarge(MAX_CHUNK_BYTES);
    if (from + length > size) throw OmzError.badRequest("bad_request", "the chunk runs past the upload's size");
    const body = c.req.raw.body ?? new Uint8Array();
    sent = (await x.backend.uploadChunk(x.who, engine, from, body, length, x.signal)) - from;
  } else {
    const form = Multipart.from(c);
    let chunk: Uint8Array | null = null;
    let given: string | null = null;
    for (;;) {
      const field = await form.nextField();
      if (field === null) break;
      if (field.name === "chunk") chunk = await field.bytes();
      else if (field.name === "offset") given = new TextDecoder().decode(await field.bytes()).trim();
    }
    if (chunk === null) throw OmzError.field("invalid_body", "chunk", "Send the bytes as the chunk part.");
    if (chunk.length > MAX_CHUNK_BYTES) throw errors.tooLarge(MAX_CHUNK_BYTES);
    from = given === null || given === "" ? offset : Number(given);
    if (!Number.isInteger(from) || from !== offset) throw errors.uploadOffset(offset);
    if (from + chunk.length > size) throw OmzError.badRequest("bad_request", "the chunk runs past the upload's size");
    sent = (await x.backend.uploadChunk(x.who, engine, from, chunk, chunk.length, x.signal)) - from;
  }
  const next = from + sent;
  await state
    .db()
    .sql.unsafe(
      'UPDATE omz.drive_uploads SET "offset" = $2, updated_at = now(), expires_at = now() + make_interval(secs => $3) WHERE id::text = $1',
      [row.id, next, UPLOAD_TTL_SECONDS],
    );
  let view: DriveUpload;
  if (next === size) {
    view = await finish(c, state, { ...row, offset: next }, engine);
    await audit.record(state.db().sql, x.actor, "drive.uploads_finish", `drive_item:${view.item?.id ?? ""}`, { name: row.name, size });
  } else {
    view = await uploadView(c, state, { ...row, offset: next });
  }
  if (tus) {
    const headers: Record<string, string> = { "tus-resumable": "1.0.0", "upload-offset": String(next) };
    if (view.item !== null) headers["x-drive-item-id"] = view.item.id;
    return new Response(null, { status: 204, headers });
  }
  return c.json(view);
}

function conflict(offset: number): Response {
  const response = errors.uploadOffset(offset).toResponse();
  response.headers.set("upload-offset", String(offset));
  response.headers.set("tus-resumable", "1.0.0");
  return response;
}

async function uploadsCancel(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const row = await ownUpload(c, state, x.person);
  if (row.item_id === null) await x.backend.uploadCancel(x.who, { url: row.engine_url }).catch(() => undefined);
  await state.db().sql.unsafe("DELETE FROM omz.drive_uploads WHERE id::text = $1", [row.id]);
  await audit.record(state.db().sql, x.actor, "drive.uploads_cancel", `drive_upload:${row.id}`, null);
  return c.body(null, 204);
}

/** Drops upload sessions a day after their last chunk; the engine drops its own half. */
export async function sweepUploads(state: AppState): Promise<void> {
  await state.db().sql.unsafe("DELETE FROM omz.drive_uploads WHERE expires_at < now()");
  await state.db().sql.unsafe("DELETE FROM omz.drive_links WHERE expires_at < now() - interval '1 day'");
}

// ---- public links ----

function linkPassword(c: Ctx, given: string | undefined): string | null {
  return c.req.header("x-drive-password") ?? given ?? null;
}

async function publicGet(c: Ctx, state: AppState): Promise<Response> {
  const token = pathParam(c, "token");
  const query = queryParams(c, PublicQuery);
  const backend = await backendOf(state, c.req.raw.signal);
  const { root, ...listing } = await backend.publicListing(token, linkPassword(c, query.password), query.path ?? "");
  // The engine names a link's top folder after the token; the visitor sees the folder's own name.
  if (listing.name === token || listing.name === "") listing.name = await sharedName(state, backend, root ?? null, listing.kind);
  return c.json(listing, 200, { "cache-control": "no-store" });
}

/** The name of a link's shared item, read as its drive's owner (or as Drive itself for a shared drive). */
async function sharedName(state: AppState, backend: Backend, root: { id: string; drive_id: string } | null, kind: string): Promise<string> {
  const fallback = kind === "folder" ? "Shared folder" : "Shared file";
  if (root === null) return fallback;
  try {
    const rows = await state.db().sql.unsafe<{ person_id: string }[]>("SELECT person_id::text AS person_id FROM omz.drive_people WHERE personal_drive_id = $1", [root.drive_id]);
    const owner = rows[0]?.person_id;
    if (owner !== undefined) return (await backend.item(asPerson(owner), root.id)).name;
    const drive = await backend.drive(SYSTEM, root.drive_id);
    return drive.root_id === root.id ? drive.name : (await backend.item(SYSTEM, root.id)).name;
  } catch {
    return fallback;
  }
}

async function publicContent(c: Ctx, state: AppState): Promise<Response> {
  const token = pathParam(c, "token");
  const query = queryParams(c, PublicQuery);
  const backend = await backendOf(state, c.req.raw.signal);
  let path = query.path ?? "";
  if (path === "") {
    // A link to one file downloads that file.
    const listing = await backend.publicListing(token, linkPassword(c, query.password), "");
    if (listing.kind === "file" && listing.items[0] !== undefined) path = listing.items[0].path;
  }
  const name = path.split("/").findLast((part) => part !== "") ?? "download";
  const { disposition } = await import("./api.ts");
  return streamed(await backend.publicContent(token, linkPassword(c, query.password), path, contentRequest(c)), {
    disposition: path === "" ? null : disposition(name),
  });
}

async function publicUpload(c: Ctx, state: AppState): Promise<Response> {
  const token = pathParam(c, "token");
  const backend = await backendOf(state, c.req.raw.signal);
  const { readUpload } = await import("./api.ts");
  const upload = await readUpload(c);
  const name = checkName(upload.fields["name"] ?? upload.name ?? "");
  await backend.publicUpload(token, linkPassword(c, upload.fields["password"]), name, upload.bytes);
  return c.json({ name }, 201);
}
