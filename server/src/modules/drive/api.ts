/**
 * The `drive.*` routes people and agents use: drives, members, files and folders, sharing, links, trash, versions,
 * search, quota, comments, sync apps and hand-overs. Every call runs in the engine as the caller; OMZ checks
 * its own permission first and the engine's sharing rules apply on top.
 */

import { ContentDisposition } from "@remix-run/headers";
import { type Context, Hono } from "hono";
import { z } from "zod";

import {
  type AppState,
  ListQuery,
  OmzError,
  type OmzEnv,
  type Page,
  actorOf,
  audit,
  bodyLimit,
  encodeCursor,
  jsonBody,
  Multipart,
  newId,
  pathParam,
  queryParams,
} from "../../core/index.ts";
import { markup } from "../mentions/index.ts";
import { SYSTEM, type EngineLink, type EngineShare } from "./backend.ts";
import { comments } from "./comments.ts";
import {
  type Call,
  call,
  callerOf,
  driveIdOf,
  driveOfItem,
  groupPrincipal,
  nameOf,
  personPrincipal,
  principalView,
  rememberIdentity,
} from "./context.ts";
import { afterDelete, handoverOf, handoverRefs, handoversAssign, handoversDelete, handoversList, isHandoverFolder } from "./handover.ts";
import * as live from "./live.ts";
import * as liveRooms from "./rooms/index.ts";
import {
  ADMIN,
  BASE,
  CopyItem,
  DrivePatch,
  errors,
  ItemPatch,
  ItemsQuery,
  LinkPatch,
  MAX_UPLOAD_BYTES,
  MemberPatch,
  NewAppToken,
  NewDrive,
  NewFolder,
  NewLink,
  NewMember,
  NewShare,
  PreviewQuery,
  PREVIEW_DEFAULT,
  READ,
  RestoreTrash,
  SearchQuery,
  SHARE_PUBLIC,
  SharePatch,
  TEXT_DEFAULT_BYTES,
  TextQuery,
  WRITE,
  checkName,
  oneTarget,
  type DriveAppToken,
  type DriveItem,
  type DriveLink,
  type DriveMember,
  type DriveShare,
  type DriveSyncInfo,
} from "./model.ts";
import { driveUrl, itemUrl, quotaWatch, tell } from "./notices.ts";
import { downloadRoutes, streamed } from "./transfer.ts";

type Ctx = Context<OmzEnv>;

/** Every list here is held whole by the engine; pages cut it by position. */
export function pageOf<T>(items: readonly T[], c: Ctx): Page<T> {
  const query = ListQuery.fromQuery(c.req.query());
  const start = query.cursorKey((value) => z.number().int().min(0).parse(value)) ?? 0;
  const limit = query.limit();
  const slice = items.slice(start, start + limit);
  const more = start + limit < items.length;
  return { items: slice, next_cursor: more ? encodeCursor(start + limit) : null };
}

/** Folders first, then files, each by name without case. */
export function byKindAndName(a: DriveItem, b: DriveItem): number {
  if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
  return a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.name.localeCompare(b.name);
}

async function record(x: Call, action: string, target: string, data: unknown): Promise<void> {
  await audit.record(x.state.db().sql, x.actor, action, target, data);
}

function id(c: Ctx, name = "id"): string {
  const value = pathParam(c, name);
  if (value === "" || value.length > 512) throw errors.notFound("item");
  return value;
}

const at = (path: string): string => `${BASE}${path}`;

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();

  // Drives and members.
  app.get(at("/drives"), (c) => drivesList(c, state));
  app.post(at("/drives"), (c) => drivesCreate(c, state));
  app.get(at("/drives/:drive"), (c) => drivesGet(c, state));
  app.patch(at("/drives/:drive"), (c) => drivesUpdate(c, state));
  app.delete(at("/drives/:drive"), (c) => drivesDelete(c, state));
  app.get(at("/drives/:drive/members"), (c) => membersList(c, state));
  app.post(at("/drives/:drive/members"), (c) => membersAdd(c, state));
  app.patch(at("/drives/:drive/members/:member"), (c) => membersUpdate(c, state));
  app.delete(at("/drives/:drive/members/:member"), (c) => membersRemove(c, state));

  // Trash.
  app.get(at("/drives/:drive/trash"), (c) => trashList(c, state));
  app.delete(at("/drives/:drive/trash"), (c) => trashEmpty(c, state));
  app.post(at("/drives/:drive/trash/:entry/restore"), (c) => trashRestore(c, state));
  app.delete(at("/drives/:drive/trash/:entry"), (c) => trashDelete(c, state));

  // Files and folders.
  app.get(at("/items"), (c) => itemsList(c, state));
  app.get(at("/items/:id"), (c) => itemsGet(c, state));
  app.patch(at("/items/:id"), (c) => itemsUpdate(c, state));
  app.delete(at("/items/:id"), (c) => itemsDelete(c, state));
  app.post(at("/items/:id/copy"), (c) => itemsCopy(c, state));
  app.post(at("/folders"), (c) => foldersCreate(c, state));
  app.post(at("/files"), bodyLimit(MAX_UPLOAD_BYTES + 1024 * 1024), (c) => filesUpload(c, state));
  app.put(at("/items/:id/content"), bodyLimit(MAX_UPLOAD_BYTES + 1024 * 1024), (c) => filesReplace(c, state));
  app.get(at("/items/:id/text"), (c) => filesText(c, state));
  app.get(at("/items/:id/preview"), (c) => previewsGet(c, state));

  // Versions.
  app.get(at("/items/:id/versions"), (c) => versionsList(c, state));
  app.post(at("/items/:id/versions/:version/restore"), (c) => versionsRestore(c, state));

  // Sharing.
  app.get(at("/shared"), (c) => sharedList(c, state));
  app.get(at("/items/:id/shares"), (c) => sharesList(c, state));
  app.post(at("/items/:id/shares"), (c) => sharesCreate(c, state));
  app.patch(at("/items/:id/shares/:share"), (c) => sharesUpdate(c, state));
  app.delete(at("/items/:id/shares/:share"), (c) => sharesDelete(c, state));
  app.get(at("/items/:id/links"), (c) => linksList(c, state));
  app.post(at("/items/:id/links"), (c) => linksCreate(c, state));
  app.patch(at("/items/:id/links/:link"), (c) => linksUpdate(c, state));
  app.delete(at("/items/:id/links/:link"), (c) => linksDelete(c, state));

  // Search, quota, comments, sync apps, hand-overs, live updates.
  app.get(at("/search"), (c) => search(c, state));
  app.get(at("/quota"), (c) => quotaGet(c, state));
  app.route("/", comments(state));
  app.get(at("/sync"), (c) => syncGet(c, state));
  app.get(at("/app-tokens"), (c) => appTokensList(c, state));
  app.post(at("/app-tokens"), (c) => appTokensCreate(c, state));
  app.delete(at("/app-tokens/:token"), (c) => appTokensDelete(c, state));
  app.get(at("/handovers"), (c) => handoversList(c, state));
  app.delete(at("/handovers/:handover"), (c) => handoversDelete(c, state));
  app.post(at("/handovers/:handover/assign"), (c) => handoversAssign(c, state));
  app.get(live.PATH, (c) => live.events(c));

  // Content, uploads, download and public links.
  app.route("/", downloadRoutes(state));
  // Live editing of office files: the room socket, its base content and a save now (rooms/).
  app.route("/", liveRooms.routes(state));
  return app;
}

// ---- drives ----

async function drivesList(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, READ);
  await rememberIdentity(state, x.backend, x.person);
  const drives = (await x.backend.drives(x.who, x.signal)).toSorted((a, b) =>
    a.kind !== b.kind ? (a.kind === "personal" ? -1 : 1) : a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
  );
  return c.json(pageOf(drives, c));
}

async function drivesGet(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, READ);
  const drive = await x.backend.drive(x.who, await driveIdOf(x, pathParam(c, "drive")), x.signal);
  return c.json(drive);
}

async function drivesCreate(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const body = await jsonBody(c, NewDrive);
  const quota = body.quota ?? null;
  if (quota !== null) x.actor.require(ADMIN);
  const drive = await x.backend.createDrive(x.who, {
    name: checkName(body.name),
    description: body.description ?? null,
    quota,
  });
  await record(x, "drive.drives_create", `drive:${drive.id}`, { name: drive.name });
  live.publish({ kind: "drives", drive_id: drive.id, item_id: null }, [x.person]);
  return c.json(drive, 201);
}

async function drivesUpdate(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const driveId = await driveIdOf(x, pathParam(c, "drive"));
  const body = await jsonBody(c, DrivePatch);
  const current = await x.backend.drive(x.who, driveId).catch((error: unknown) => {
    if (x.actor.can(ADMIN)) return x.backend.drive(SYSTEM, driveId);
    throw error;
  });
  if (current.kind === "personal") throw errors.personalDrive();
  let drive = current;
  const named = body.name !== undefined && body.name !== null;
  if (named || body.description !== undefined) {
    if (current.role !== "manager" && !x.actor.can(ADMIN)) throw errors.denied("only managers change a shared drive");
    const patch: { name?: string; description?: string | null } = {};
    if (named) patch.name = checkName(body.name as string);
    if (body.description !== undefined) patch.description = body.description;
    drive = await x.backend.updateDrive(current.role === "manager" ? x.who : SYSTEM, driveId, patch);
  }
  if (body.quota !== undefined) {
    x.actor.require(ADMIN);
    drive = await x.backend.updateDrive(SYSTEM, driveId, { quota: body.quota });
    drive = await x.backend.drive(x.who, driveId).catch(() => drive);
  }
  await record(x, "drive.drives_update", `drive:${driveId}`, { name: body.name ?? null, quota: body.quota ?? null });
  live.publish({ kind: "drives", drive_id: driveId, item_id: null });
  return c.json(drive);
}

async function drivesDelete(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const driveId = await driveIdOf(x, pathParam(c, "drive"));
  const current = await x.backend.drive(x.who, driveId).catch((error: unknown) => {
    if (x.actor.can(ADMIN)) return null;
    throw error;
  });
  if (current !== null && current.kind === "personal") throw errors.personalDrive();
  const asManager = current !== null && current.role === "manager";
  if (!asManager) x.actor.require(ADMIN);
  await x.backend.deleteDrive(asManager ? x.who : SYSTEM, driveId);
  await record(x, "drive.drives_delete", `drive:${driveId}`, null);
  live.publish({ kind: "drives", drive_id: driveId, item_id: null });
  return c.body(null, 204);
}

async function memberView(state: AppState, member: { id: string; drive_id: string; target: Parameters<typeof principalView>[1]; role: DriveMember["role"]; expires_at: string | null }): Promise<DriveMember> {
  return { id: member.id, drive_id: member.drive_id, target: await principalView(state, member.target), role: member.role, expires_at: member.expires_at };
}

async function membersList(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, READ);
  const driveId = await driveIdOf(x, pathParam(c, "drive"));
  const members = await x.backend.members(x.who, driveId);
  return c.json(pageOf(await Promise.all(members.map((m) => memberView(state, m))), c));
}

async function membersAdd(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const driveId = await driveIdOf(x, pathParam(c, "drive"));
  const body = await jsonBody(c, NewMember);
  const target = oneTarget(body);
  const principal = target.kind === "person" ? await personPrincipal(x, target.id) : await groupPrincipal(x, target.id);
  const drive = await x.backend.drive(x.who, driveId);
  if (drive.kind === "personal") throw errors.personalDrive();
  const member = await x.backend.addMember(x.who, driveId, principal, body.role, body.expires_at ?? null);
  await record(x, "drive.members_add", `drive:${driveId}`, { target: target.id, role: body.role });
  const view = await memberView(state, member);
  // A team or department: each of its people is told.
  const told = view.target.kind === "person" ? [view.target.id] : await groupMembers(state, target.id);
  await tell(state, told, {
    kind: "drive.share",
    title: `${await nameOf(state, x.person)} added you to ${drive.name}`,
    body: `You can now open the shared drive ${drive.name}.`,
    url: driveUrl(driveId),
    item_id: null,
    actor: x.person,
  });
  live.publish({ kind: "drives", drive_id: driveId, item_id: null }, told);
  void liveRooms.recheck(state, null);
  return c.json(view, 201);
}

async function managers(x: Call, driveId: string): Promise<{ id: string }[]> {
  return (await x.backend.members(x.who, driveId)).filter((m) => m.role === "manager");
}

async function membersUpdate(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const driveId = await driveIdOf(x, pathParam(c, "drive"));
  const memberId = id(c, "member");
  const body = await jsonBody(c, MemberPatch);
  const patch: { role?: DriveMember["role"]; expires_at?: string | null } = {};
  if (body.role !== undefined && body.role !== null) patch.role = body.role;
  if (body.expires_at !== undefined) patch.expires_at = body.expires_at;
  if (patch.role !== undefined && patch.role !== "manager") {
    const current = await managers(x, driveId);
    if (current.length === 1 && current[0]?.id === memberId) throw errors.lastManager();
  }
  const member = await x.backend.updateMember(x.who, driveId, memberId, patch);
  await record(x, "drive.members_update", `drive:${driveId}`, { member: memberId, role: patch.role ?? null });
  live.publish({ kind: "drives", drive_id: driveId, item_id: null });
  void liveRooms.recheck(state, null);
  return c.json(await memberView(state, member));
}

async function membersRemove(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const driveId = await driveIdOf(x, pathParam(c, "drive"));
  const memberId = id(c, "member");
  const current = await managers(x, driveId);
  if (current.length === 1 && current[0]?.id === memberId) throw errors.lastManager();
  await x.backend.removeMember(x.who, driveId, memberId);
  await record(x, "drive.members_remove", `drive:${driveId}`, { member: memberId });
  live.publish({ kind: "drives", drive_id: driveId, item_id: null });
  void liveRooms.recheck(state, null);
  return c.body(null, 204);
}

// ---- files and folders ----

async function itemsList(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, READ);
  const query = queryParams(c, ItemsQuery);
  let folderId = query.parent_id;
  let driveId: string;
  if (folderId === undefined) {
    driveId = await driveIdOf(x, query.drive_id);
    folderId = (await x.backend.drive(x.who, driveId, x.signal)).root_id;
  } else {
    driveId = driveOfItem(folderId);
  }
  const listing = await x.backend.list(x.who, folderId, x.signal);
  live.watch(x.person, listing.folder.drive_id);
  // The folder's own hand-over and, at the personal root, the received ones are read at once.
  const atRoot = listing.folder.parent_id === null;
  const [opened, received] = await Promise.all([
    handoverOf(x, listing.folder.id),
    atRoot ? driveIdOf(x, null).then((own) => (own === listing.folder.drive_id ? handoverRefs(x) : null)) : null,
  ]);
  if (opened !== null) listing.folder = { ...listing.folder, handover: opened };
  let children = listing.children.toSorted(byKindAndName);
  if (received !== null) {
    children = [...received, ...children];
  }
  void driveId;
  const page = pageOf(children, c);
  return c.json({ ...page, folder: listing.folder, crumbs: listing.crumbs });
}

async function itemsGet(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, READ);
  return c.json(await x.backend.item(x.who, id(c), x.signal));
}

async function foldersCreate(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const body = await jsonBody(c, NewFolder);
  const name = checkName(body.name);
  const parent = body.parent_id ?? (await x.backend.drive(x.who, await driveIdOf(x, body.drive_id))).root_id;
  const folder = await x.backend.createFolder(x.who, parent, name);
  await record(x, "drive.folders_create", `drive_item:${folder.id}`, { name });
  live.publish({ kind: "items", drive_id: folder.drive_id, item_id: folder.id });
  return c.json(folder, 201);
}

async function itemsUpdate(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const itemId = id(c);
  const body = await jsonBody(c, ItemPatch);
  const to: { parent_id?: string | null; name?: string | null } = {};
  if (body.name !== undefined && body.name !== null) to.name = checkName(body.name);
  if (body.parent_id !== undefined && body.parent_id !== null) {
    if (driveOfItem(body.parent_id) !== driveOfItem(itemId)) throw errors.crossDriveMove();
    to.parent_id = body.parent_id;
  }
  const before = await x.backend.item(x.who, itemId);
  const item = to.name === undefined && to.parent_id === undefined ? before : await x.backend.move(x.who, itemId, to);
  await record(x, "drive.items_update", `drive_item:${itemId}`, { name: to.name ?? null, parent_id: to.parent_id ?? null });
  live.publish({ kind: "items", drive_id: item.drive_id, item_id: itemId });
  if (before.parent_id !== null && before.parent_id !== item.parent_id) await afterDelete(x, before.parent_id);
  return c.json(item);
}

async function itemsCopy(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const itemId = id(c);
  const body = await jsonBody(c, CopyItem);
  const source = await x.backend.item(x.who, itemId);
  const name = body.name === undefined || body.name === null ? source.name : checkName(body.name);
  const copy = await x.backend.copy(x.who, itemId, body.parent_id, name);
  await record(x, "drive.items_copy", `drive_item:${copy.id}`, { from: itemId, name });
  live.publish({ kind: "items", drive_id: copy.drive_id, item_id: copy.id });
  await quotaWatch(state, x.backend, x.who, copy.drive_id);
  return c.json(copy, 201);
}

async function itemsDelete(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const itemId = id(c);
  if (await isHandoverFolder(x, itemId)) {
    return await handoversDelete(c, state, itemId);
  }
  const item = await x.backend.item(x.who, itemId);
  // A file open in an editor: its room closes (4404) and is forgotten before the file goes to the trash.
  await liveRooms.fileGone(state, itemId);
  await x.backend.remove(x.who, itemId);
  await record(x, "drive.items_delete", `drive_item:${itemId}`, { name: item.name });
  live.publish({ kind: "items", drive_id: item.drive_id, item_id: itemId });
  if (item.parent_id !== null) await afterDelete(x, item.parent_id);
  return c.body(null, 204);
}

/** The `file` part and the text fields of a multipart upload, the file at most `MAX_UPLOAD_BYTES`. */
export async function readUpload(c: Ctx, fileField = "file"): Promise<{ name: string | null; bytes: Uint8Array; fields: Record<string, string> }> {
  const form = Multipart.from(c);
  const fields: Record<string, string> = {};
  let file: { name: string | null; bytes: Uint8Array } | null = null;
  for (;;) {
    const field = await form.nextField();
    if (field === null) break;
    if (field.name === fileField) {
      const bytes = await field.bytes();
      if (bytes.length > MAX_UPLOAD_BYTES) throw errors.tooLarge(MAX_UPLOAD_BYTES);
      file = { name: field.fileName, bytes };
    } else if (field.name !== null) {
      fields[field.name] = new TextDecoder().decode(await field.bytes());
    }
  }
  if (file === null) throw OmzError.field("invalid_body", fileField, `Send the file as the ${fileField} part.`);
  return { ...file, fields };
}

async function filesUpload(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const upload = await readUpload(c);
  const name = checkName(upload.fields["name"] ?? upload.name ?? "");
  const parent =
    upload.fields["parent_id"] ?? (await x.backend.drive(x.who, await driveIdOf(x, upload.fields["drive_id"]))).root_id;
  const replace = upload.fields["replace"] === "true";
  const item = await x.backend.put(x.who, parent, name, upload.bytes, replace);
  await record(x, "drive.files_upload", `drive_item:${item.id}`, { name, size: upload.bytes.length });
  // Over a file open in an editor: the room starts over from the new content.
  if (replace) liveRooms.fileRoom(state, item.id)?.noteEtag(item.etag, x.person);
  live.publish({ kind: "items", drive_id: item.drive_id, item_id: item.id });
  await quotaWatch(state, x.backend, x.who, item.drive_id);
  return c.json(item, 201);
}

async function filesReplace(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const itemId = id(c);
  const upload = await readUpload(c);
  // The header for apps, the form field for agents (an MCP call sends form fields, not headers).
  const ifMatch = c.req.header("if-match")?.trim() || upload.fields["if_match"]?.trim() || null;
  const item = await x.backend.replaceContent(x.who, itemId, upload.bytes, ifMatch);
  await record(x, "drive.files_replace", `drive_item:${itemId}`, { size: upload.bytes.length });
  liveRooms.fileRoom(state, itemId)?.noteEtag(item.etag, x.person);
  live.publish({ kind: "items", drive_id: item.drive_id, item_id: itemId });
  await quotaWatch(state, x.backend, x.who, item.drive_id);
  return c.json(item);
}

/** Whether a file of this type and name reads as text. */
export function isText(mime: string | null, name: string): boolean {
  if (mime !== null) {
    const base = mime.split(";")[0]?.trim().toLowerCase() ?? "";
    if (base.startsWith("text/")) return true;
    if (["application/json", "application/xml", "application/javascript", "application/x-yaml", "application/yaml"].includes(base)) return true;
  }
  return /\.(txt|md|markdown|csv|tsv|json|xml|ya?ml|log|ini|toml|html?|css|js|ts|tsx|jsx|py|rs|go|sh|sql)$/iu.test(name);
}

async function filesText(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, READ);
  const itemId = id(c);
  const { max_bytes } = queryParams(c, TextQuery);
  const max = max_bytes ?? TEXT_DEFAULT_BYTES;
  const item = await x.backend.item(x.who, itemId);
  if (item.kind !== "file" || !isText(item.mime_type, item.name)) throw errors.notText();
  const response = await x.backend.content(x.who, itemId, null, { range: item.size > max ? `bytes=0-${max - 1}` : null, signal: x.signal });
  const bytes = new Uint8Array(await response.arrayBuffer());
  const kept = bytes.slice(0, max);
  return c.json({
    item_id: itemId,
    text: new TextDecoder("utf-8", { fatal: false }).decode(kept).replace(/\uFFFD$/u, ""),
    truncated: item.size > kept.length,
    size: item.size,
    mime_type: item.mime_type,
  });
}

async function previewsGet(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, READ);
  const { size } = queryParams(c, PreviewQuery);
  const found = await x.backend.preview(x.who, id(c), size ?? PREVIEW_DEFAULT, x.signal);
  if (found === null) throw errors.notFound("preview");
  return streamed(found, { cache: "private, max-age=300" });
}

// ---- versions ----

async function versionsList(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, READ);
  return c.json(pageOf(await x.backend.versions(x.who, id(c)), c));
}

async function versionsRestore(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const itemId = id(c);
  const version = id(c, "version");
  const item = await x.backend.restoreVersion(x.who, itemId, version);
  await record(x, "drive.versions_restore", `drive_item:${itemId}`, { version });
  liveRooms.fileRoom(state, itemId)?.noteEtag(item.etag, x.person);
  live.publish({ kind: "items", drive_id: item.drive_id, item_id: itemId });
  return c.json(item);
}

// ---- trash ----

async function trashList(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, READ);
  const driveId = await driveIdOf(x, pathParam(c, "drive"));
  return c.json(pageOf(await x.backend.trash(x.who, driveId), c));
}

async function trashRestore(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const driveId = await driveIdOf(x, pathParam(c, "drive"));
  const entry = id(c, "entry");
  const body = c.req.header("content-type")?.includes("json") === true ? await jsonBody(c, RestoreTrash) : {};
  const to: { parent_id?: string | null; name?: string | null } = {};
  if (body.parent_id !== undefined && body.parent_id !== null) to.parent_id = body.parent_id;
  if (body.name !== undefined && body.name !== null) to.name = checkName(body.name);
  const item = await x.backend.restore(x.who, driveId, entry, to);
  await record(x, "drive.trash_restore", `drive_item:${item.id}`, { entry });
  live.publish({ kind: "trash", drive_id: driveId, item_id: item.id });
  return c.json(item);
}

async function trashDelete(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const driveId = await driveIdOf(x, pathParam(c, "drive"));
  const entry = id(c, "entry");
  await x.backend.trashDelete(x.who, driveId, entry);
  await purgeComments(state, entry);
  await record(x, "drive.trash_delete", `drive:${driveId}`, { entry });
  live.publish({ kind: "trash", drive_id: driveId, item_id: null });
  return c.body(null, 204);
}

async function trashEmpty(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const driveId = await driveIdOf(x, pathParam(c, "drive"));
  const entries = await x.backend.trash(x.who, driveId);
  await x.backend.trashEmpty(x.who, driveId);
  for (const entry of entries) await purgeComments(state, entry.id);
  await record(x, "drive.trash_empty", `drive:${driveId}`, { entries: entries.length });
  live.publish({ kind: "trash", drive_id: driveId, item_id: null });
  return c.body(null, 204);
}

/** Comments go with an item deleted for good. Trash entries carry the node part of the item id. */
async function purgeComments(state: AppState, entry: string): Promise<void> {
  await state.db().sql.unsafe("DELETE FROM omz.drive_comments WHERE item_id = $1 OR item_id LIKE $2", [entry, `%!${entry}`]);
}

// ---- sharing ----

async function sharedList(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, READ);
  return c.json(pageOf(await x.backend.sharedWithMe(x.who), c));
}

async function shareView(state: AppState, share: EngineShare): Promise<DriveShare> {
  return {
    id: share.id,
    item_id: share.item_id,
    target: await principalView(state, share.target),
    role: share.role,
    expires_at: share.expires_at,
    created_at: share.created_at,
  };
}

/** Where OMZ's public link page opens a link. */
async function linkView(state: AppState, link: EngineLink): Promise<DriveLink> {
  const { serverUrl } = await import("./engine.ts");
  const base = (await serverUrl(state)).replace(/\/+$/u, "");
  return {
    id: link.id,
    item_id: link.item_id,
    url: `${base}/drive/s/${encodeURIComponent(link.token)}`,
    role: link.role,
    has_password: link.has_password,
    expires_at: link.expires_at,
    name: link.name,
    created_at: link.created_at,
  };
}

async function sharesList(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, READ);
  const { shares } = await x.backend.shares(x.who, id(c));
  return c.json(pageOf(await Promise.all(shares.map((s) => shareView(state, s))), c));
}

async function sharesCreate(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const itemId = id(c);
  const body = await jsonBody(c, NewShare);
  const target = oneTarget(body);
  const principal = target.kind === "person" ? await personPrincipal(x, target.id) : await groupPrincipal(x, target.id);
  const item = await x.backend.item(x.who, itemId);
  const share = await x.backend.share(x.who, itemId, principal, body.role, body.expires_at ?? null);
  await record(x, "drive.shares_create", `drive_item:${itemId}`, { target: target.id, role: body.role });
  const view = await shareView(state, share);
  const told = view.target.kind === "person" ? [view.target.id] : await groupMembers(state, target.id);
  await tell(state, told, {
    kind: "drive.share",
    title: `${await nameOf(state, x.person)} shared ${item.name} with you`,
    body: body.role === "editor" ? "You can edit it." : "You can view it.",
    url: itemUrl(itemId),
    item_id: itemId,
    actor: x.person,
  });
  live.publish({ kind: "shares", drive_id: item.drive_id, item_id: itemId }, told);
  void liveRooms.recheck(state, null);
  return c.json(view, 201);
}

/** The people in a People team or department. */
async function groupMembers(state: AppState, group: string): Promise<string[]> {
  try {
    const { kc } = await import("../identity/index.ts");
    const keycloak = await kc.Keycloak.new(state);
    return (await keycloak.groupMembers(group)).map((user) => user.id);
  } catch {
    return [];
  }
}

async function sharesUpdate(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const itemId = id(c);
  const shareId = id(c, "share");
  const body = await jsonBody(c, SharePatch);
  const patch: { role?: DriveShare["role"]; expires_at?: string | null } = {};
  if (body.role !== undefined && body.role !== null) patch.role = body.role;
  if (body.expires_at !== undefined) patch.expires_at = body.expires_at;
  const share = await x.backend.updateShare(x.who, itemId, shareId, patch);
  await record(x, "drive.shares_update", `drive_item:${itemId}`, { share: shareId, role: patch.role ?? null });
  live.publish({ kind: "shares", drive_id: driveOfItem(itemId), item_id: itemId });
  void liveRooms.recheck(state, null);
  return c.json(await shareView(state, share));
}

async function sharesDelete(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const itemId = id(c);
  const shareId = id(c, "share");
  await x.backend.unshare(x.who, itemId, shareId);
  await record(x, "drive.shares_delete", `drive_item:${itemId}`, { share: shareId });
  live.publish({ kind: "shares", drive_id: driveOfItem(itemId), item_id: itemId });
  void liveRooms.recheck(state, null);
  return c.body(null, 204);
}

async function linksList(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, READ);
  const { links } = await x.backend.shares(x.who, id(c));
  return c.json(pageOf(await Promise.all(links.map((l) => linkView(state, l))), c));
}

async function linksCreate(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  x.actor.require(SHARE_PUBLIC);
  const itemId = id(c);
  const body = await jsonBody(c, NewLink);
  const item = await x.backend.item(x.who, itemId);
  if (body.role === "upload" && item.kind !== "folder") {
    throw OmzError.field("invalid_body", "role", "Upload links are for folders.");
  }
  const link = await x.backend.createLink(x.who, itemId, {
    role: body.role,
    password: body.password ?? null,
    expires_at: body.expires_at ?? null,
    name: body.name ?? null,
  });
  await record(x, "drive.links_create", `drive_item:${itemId}`, { link: link.id, role: link.role, has_password: link.has_password });
  live.publish({ kind: "shares", drive_id: item.drive_id, item_id: itemId });
  return c.json(await linkView(state, link), 201);
}

async function linksUpdate(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  x.actor.require(SHARE_PUBLIC);
  const itemId = id(c);
  const linkId = id(c, "link");
  const body = await jsonBody(c, LinkPatch);
  const patch: { role?: DriveLink["role"]; password?: string | null; expires_at?: string | null; name?: string | null } = {};
  if (body.role !== undefined && body.role !== null) patch.role = body.role;
  if (body.password !== undefined) patch.password = body.password;
  if (body.expires_at !== undefined) patch.expires_at = body.expires_at;
  if (body.name !== undefined) patch.name = body.name;
  const link = await x.backend.updateLink(x.who, itemId, linkId, patch);
  await record(x, "drive.links_update", `drive_item:${itemId}`, { link: linkId });
  live.publish({ kind: "shares", drive_id: driveOfItem(itemId), item_id: itemId });
  return c.json(await linkView(state, link));
}

async function linksDelete(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const itemId = id(c);
  const linkId = id(c, "link");
  await x.backend.deleteLink(x.who, itemId, linkId);
  await record(x, "drive.links_delete", `drive_item:${itemId}`, { link: linkId });
  live.publish({ kind: "shares", drive_id: driveOfItem(itemId), item_id: itemId });
  return c.body(null, 204);
}

// ---- search and quota ----

async function search(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, READ);
  const query = queryParams(c, SearchQuery);
  const driveId = query.drive_id === undefined ? null : await driveIdOf(x, query.drive_id);
  const limit = ListQuery.fromQuery(c.req.query()).limit();
  const hits = await x.backend.search(x.who, { q: query.q, drive_id: driveId, content: query.content ?? true, limit });
  return c.json({ items: hits, next_cursor: null });
}

async function quotaGet(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, READ);
  const drive = await x.backend.drive(x.who, await driveIdOf(x, null), x.signal);
  return c.json(drive.quota);
}

// ---- sync apps ----

async function syncGet(c: Ctx, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(READ);
  const { person } = callerOf(actor);
  const { syncInfo } = await import("./engine.ts");
  const info: DriveSyncInfo = await syncInfo(state, person);
  return c.json(info);
}

async function appTokensList(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const tokens = await x.backend.appTokens(x.who);
  const out: DriveAppToken[] = tokens.map((t) => ({ ...t, token: null }));
  return c.json(pageOf(out, c));
}

async function appTokensCreate(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const body = await jsonBody(c, NewAppToken);
  const made = await x.backend.createAppToken(x.who, body.expires_in_days ?? 30, body.label ?? null);
  await record(x, "drive.app_tokens_create", `drive_app_token:${made.id}`, { label: made.label });
  const out: DriveAppToken = { id: made.id, label: made.label, created_at: made.created_at, expires_at: made.expires_at, token: made.token };
  return c.json(out, 201);
}

async function appTokensDelete(c: Ctx, state: AppState): Promise<Response> {
  const x = await call(c, state, WRITE);
  const tokenId = id(c, "token");
  await x.backend.deleteAppToken(x.who, tokenId);
  await record(x, "drive.app_tokens_delete", `drive_app_token:${tokenId}`, null);
  return c.body(null, 204);
}

/** `Content-Disposition` for a download of `name`: an ASCII fallback and the RFC 8187 UTF-8 name. */
export function disposition(name: string, kind: "attachment" | "inline" = "attachment"): string {
  const ascii = name.replace(/[^\x20-\x7e]/gu, "_").replace(/["\\]/gu, "_");
  return new ContentDisposition({ type: kind, filename: ascii, filenameSplat: `UTF-8''${encodeURIComponent(name)}` }).toString();
}

/** Mentions of people in a comment body. */
export function mentioned(body: string): string[] {
  return markup.people(body);
}

export { newId };
