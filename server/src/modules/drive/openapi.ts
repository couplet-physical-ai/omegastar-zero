/**
 * The Drive module's fragment of `/api/openapi.json`, generated from the same zod schemas the routes validate with.
 * Every operation becomes an MCP tool (`drive_<verb>`) and an `omzero drive <verb>` command. Every schema name
 * starts with `Drive`, since the merged document keeps the first schema of a name.
 */

import { z } from "zod";

import { moduleOpenApi, type OpenApi, OpenApiRegistry } from "../../core/index.ts";
import {
  AssignHandover,
  CopyItem,
  DrivePatch,
  HandoversQuery,
  InstallBody,
  ItemPatch,
  LinkPatch,
  MAX_CHUNK_BYTES,
  MemberPatch,
  NewAppToken,
  NewComment,
  NewDownloadLink,
  NewDrive,
  NewFolder,
  NewLink,
  NewMember,
  NewShare,
  NewUpload,
  PurgeBody,
  QuotaBody,
  RestoreTrash,
  SettingsPatch,
  SharePatch,
} from "./model.ts";
import { DriveLiveSaveSchema } from "./rooms/openapi.ts";
import * as s from "./schemas.ts";

const registry = new OpenApiRegistry();
const tags = ["drive"];
const BASE = "/api/v1/drive";

const bodies = {
  NewDrive: registry.register("DriveNewDrive", NewDrive),
  DrivePatch: registry.register("DriveDrivePatch", DrivePatch),
  NewMember: registry.register("DriveNewMember", NewMember),
  MemberPatch: registry.register("DriveMemberPatch", MemberPatch),
  NewFolder: registry.register("DriveNewFolder", NewFolder),
  ItemPatch: registry.register("DriveItemPatch", ItemPatch),
  CopyItem: registry.register("DriveCopyItem", CopyItem),
  NewDownloadLink: registry.register("DriveNewDownloadLink", NewDownloadLink),
  NewUpload: registry.register("DriveNewUpload", NewUpload),
  NewShare: registry.register("DriveNewShare", NewShare),
  SharePatch: registry.register("DriveSharePatch", SharePatch),
  NewLink: registry.register("DriveNewLink", NewLink),
  LinkPatch: registry.register("DriveLinkPatch", LinkPatch),
  RestoreTrash: registry.register("DriveRestoreTrash", RestoreTrash),
  NewComment: registry.register("DriveNewComment", NewComment),
  NewAppToken: registry.register("DriveNewAppToken", NewAppToken),
  InstallBody: registry.register("DriveInstallBody", InstallBody),
  PurgeBody: registry.register("DrivePurgeBody", PurgeBody),
  SettingsPatch: registry.register("DriveSettingsPatch", SettingsPatch),
  AssignHandover: registry.register("DriveHandoverAssign", AssignHandover),
  QuotaBody: registry.register("DriveQuotaBody", QuotaBody),
};

const FileForm = registry.register(
  "DriveFileForm",
  z.object({
    file: z.string().openapi({ format: "binary", description: "The file, at most 32 MiB. Bigger files go through drive.uploads_create." }),
    drive_id: z.string().optional().describe("A drive id, or `personal` (the default)."),
    parent_id: z.string().optional().describe("The folder; the drive's root when left out."),
    name: z.string().optional().describe("Defaults to the file's own name."),
    replace: z.enum(["true", "false"]).optional().describe("`true` stores a new version of a file with the same name."),
  }),
);
const ReplaceForm = registry.register(
  "DriveReplaceForm",
  z.object({
    file: z.string().openapi({ format: "binary", description: "The new content, at most 32 MiB." }),
    if_match: z.string().optional().describe("The file's `etag` when it was read; the same as the If-Match header."),
  }),
);
const ChunkForm = registry.register(
  "DriveChunkForm",
  z.object({
    offset: z.string().describe("Where the chunk starts: the upload's `offset`."),
    chunk: z.string().openapi({ format: "binary", description: `The next bytes, at most ${MAX_CHUNK_BYTES / 1024 / 1024} MiB (2 MiB over MCP).` }),
  }),
);
const PublicFileForm = registry.register(
  "DrivePublicFileForm",
  z.object({
    file: z.string().openapi({ format: "binary", description: "The file, at most 32 MiB." }),
    name: z.string().optional(),
    password: z.string().optional(),
  }),
);
const Uploaded = registry.register("DrivePublicUploaded", z.object({ name: z.string() }));
const Change = registry.register(
  "DriveChange",
  z.object({
    kind: z.enum(["items", "shares", "drives", "comments", "trash"]),
    drive_id: z.string().nullable(),
    item_id: z.string().nullable(),
  }),
);
const Bytes = z.string().openapi({ format: "binary" });

const json = <S extends z.ZodType>(schema: S) => ({ content: { "application/json": { schema } } });
const bytes = (description: string) => ({ description, content: { "application/octet-stream": { schema: Bytes } } });
const listQuery = {
  limit: z.number().int().min(1).max(200).optional().describe("Page size, 1 to 200; 50 by default."),
  cursor: z.string().optional().describe("The `next_cursor` of the previous page."),
};
const pathOf = (...names: string[]) => z.object(Object.fromEntries(names.map((name) => [name, z.string().describe(`The ${name.replace(/_/gu, " ")} id, percent-encoded.`)])));

interface Op {
  method: "get" | "post" | "put" | "patch" | "delete";
  path: string;
  id: string;
  summary: string;
  description: string;
  params?: string[];
  query?: z.ZodObject;
  headers?: z.ZodObject;
  body?: z.ZodType;
  /** The JSON body may be left out. */
  bodyOptional?: boolean;
  form?: z.ZodType;
  ok: { status: string; description: string; schema?: z.ZodType; binary?: boolean };
  errors?: Record<string, string>;
  destructive?: boolean;
  readOnly?: boolean;
  publicRoute?: boolean;
}

function op(o: Op): void {
  const responses: Record<string, unknown> = {};
  responses[o.ok.status] =
    o.ok.binary === true
      ? bytes(o.ok.description)
      : o.ok.schema === undefined
        ? { description: o.ok.description }
        : { description: o.ok.description, ...json(o.ok.schema) };
  for (const [status, text] of Object.entries(o.errors ?? {})) responses[status] = { description: text };
  const request: Record<string, unknown> = {};
  if (o.params !== undefined) request["params"] = pathOf(...o.params);
  if (o.headers !== undefined) request["headers"] = o.headers;
  if (o.query !== undefined) request["query"] = o.query;
  if (o.body !== undefined) request["body"] = { ...json(o.body), required: o.bodyOptional !== true };
  if (o.form !== undefined) request["body"] = { content: { "multipart/form-data": { schema: o.form } }, required: true };
  registry.registerPath({
    method: o.method,
    path: `${BASE}${o.path}`,
    tags,
    summary: o.summary,
    description: o.description,
    operationId: `drive.${o.id}`,
    ...(Object.keys(request).length === 0 ? {} : { request }),
    responses: responses as never,
    ...(o.destructive === true ? { "x-omz-destructive": true } : {}),
    ...(o.readOnly === true ? { "x-omz-read-only": true } : {}),
    ...(o.publicRoute === true ? { security: [] } : {}),
  });
}

const NOT_FOUND = { "404": "not_found: no such item, or you cannot see it; drive_not_installed: Drive is not installed" };
const DENIED = { "403": "forbidden: a Drive permission is missing; drive_denied: the file engine refuses the change for you" };
const TAKEN = { "409": "already_exists: the name is taken in that folder" };

// ---- drives ----

op({ method: "get", path: "/drives", id: "drives_list", summary: "List your drives", description: "Your personal drive first, then the shared drives you are a member of, by name.", query: z.object(listQuery), ok: { status: "200", description: "Drives", schema: s.DriveSpacePageSchema } });
op({ method: "get", path: "/drives/{drive}", id: "drives_get", summary: "Get a drive", description: "One drive, with its quota and your role. `personal` names your personal drive.", params: ["drive"], ok: { status: "200", description: "The drive", schema: s.DriveSpaceSchema }, errors: NOT_FOUND });
op({ method: "post", path: "/drives", id: "drives_create", summary: "Create a shared drive", description: "A new shared drive (project space); you become its manager. A quota needs drive:admin.", body: bodies.NewDrive, ok: { status: "201", description: "The new drive", schema: s.DriveSpaceSchema }, errors: { "400": "drive_invalid_name", ...DENIED } });
op({ method: "patch", path: "/drives/{drive}", id: "drives_update", summary: "Rename a shared drive or change its quota", description: "Name and description: managers. Quota (bytes, null for none): drive:admin. Personal drives answer 409 drive_personal_drive.", params: ["drive"], body: bodies.DrivePatch, ok: { status: "200", description: "The drive", schema: s.DriveSpaceSchema }, errors: { ...NOT_FOUND, ...DENIED, "409": "drive_personal_drive" } });
op({ method: "delete", path: "/drives/{drive}", id: "drives_delete", summary: "Delete a shared drive for good", description: "Deletes a shared drive and every file in it, for good. Managers or drive:admin.", params: ["drive"], ok: { status: "204", description: "Deleted" }, errors: { ...NOT_FOUND, ...DENIED, "409": "drive_personal_drive" } });
op({ method: "get", path: "/drives/{drive}/members", id: "members_list", summary: "List the members of a shared drive", description: "People and groups with their role: viewer, editor or manager.", params: ["drive"], query: z.object(listQuery), ok: { status: "200", description: "Members", schema: s.DriveMemberPageSchema }, errors: NOT_FOUND });
op({ method: "post", path: "/drives/{drive}/members", id: "members_add", summary: "Add a person or group to a shared drive", description: "Give exactly one of person_id (an OMZ person) and group_id (a People team or department). Managers only. The person is told.", params: ["drive"], body: bodies.NewMember, ok: { status: "201", description: "The member", schema: s.DriveMemberSchema }, errors: { ...NOT_FOUND, ...DENIED, "409": "drive_personal_drive; drive_group_unknown" } });
op({ method: "patch", path: "/drives/{drive}/members/{member}", id: "members_update", summary: "Change a member's role or expiry", description: "Managers only. A drive keeps at least one manager.", params: ["drive", "member"], body: bodies.MemberPatch, ok: { status: "200", description: "The member", schema: s.DriveMemberSchema }, errors: { ...NOT_FOUND, ...DENIED, "409": "drive_last_manager" } });
op({ method: "delete", path: "/drives/{drive}/members/{member}", id: "members_remove", summary: "Remove a member from a shared drive", description: "Managers only. A drive keeps at least one manager.", params: ["drive", "member"], ok: { status: "204", description: "Removed" }, errors: { ...NOT_FOUND, ...DENIED, "409": "drive_last_manager" } });

// ---- files and folders ----

op({ method: "get", path: "/items", id: "items_list", summary: "List a folder", description: "A folder's content: folders first, then files, by name, with the folder and its breadcrumbs. No parent_id: the root of drive_id (default your personal drive). In your personal root, folders of deleted people's files you received come first (handover set).", query: z.object({ drive_id: z.string().optional().describe("A drive id or `personal`."), parent_id: z.string().optional().describe("A folder id."), ...listQuery }), ok: { status: "200", description: "The folder's content", schema: s.DriveFolderPageSchema }, errors: NOT_FOUND });
op({ method: "get", path: "/items/{id}", id: "items_get", summary: "Get a file or folder", description: "One item: name, path, size, type, dates and what you may do with it.", params: ["id"], ok: { status: "200", description: "The item", schema: s.DriveItemSchema }, errors: NOT_FOUND });
op({ method: "post", path: "/folders", id: "folders_create", summary: "Create a folder", description: "A new folder in parent_id, or at the root of drive_id (default your personal drive).", body: bodies.NewFolder, ok: { status: "201", description: "The new folder", schema: s.DriveItemSchema }, errors: { "400": "drive_invalid_name", ...NOT_FOUND, ...DENIED, ...TAKEN } });
op({ method: "patch", path: "/items/{id}", id: "items_update", summary: "Rename or move a file or folder", description: "name renames; parent_id moves into another folder of the same drive. Between drives: copy (drive.items_copy), then delete.", params: ["id"], body: bodies.ItemPatch, ok: { status: "200", description: "The item after the change", schema: s.DriveItemSchema }, errors: { "400": "drive_invalid_name", ...NOT_FOUND, ...DENIED, "409": "already_exists; drive_cross_drive_move" } });
op({ method: "post", path: "/items/{id}/copy", id: "items_copy", summary: "Copy a file or folder", description: "Copies into parent_id, in any drive you can write to; name defaults to the item's own.", params: ["id"], body: bodies.CopyItem, ok: { status: "201", description: "The copy", schema: s.DriveItemSchema }, errors: { ...NOT_FOUND, ...DENIED, ...TAKEN, "507": "drive_quota" } });
op({ method: "delete", path: "/items/{id}", id: "items_delete", summary: "Move a file or folder to the trash", description: "The item goes to its drive's trash (drive.trash_restore brings it back). Deleting a folder of a deleted person's files you received deletes it and that person's drive for good.", params: ["id"], ok: { status: "204", description: "In the trash" }, errors: { ...NOT_FOUND, ...DENIED } });
op({ method: "post", path: "/files", id: "files_upload", summary: "Upload a small file", description: "Uploads one file of at most 32 MiB (about 3 MiB over MCP, whose calls are capped at 4 MiB of JSON). Bigger files: drive.uploads_create, then drive.uploads_put chunks. Same name: 409 unless replace is true, which stores a new version.", form: FileForm, ok: { status: "201", description: "The file", schema: s.DriveItemSchema }, errors: { "400": "drive_invalid_name", ...NOT_FOUND, ...DENIED, ...TAKEN, "413": "drive_too_large", "507": "drive_quota" } });
op({ method: "put", path: "/items/{id}/content", id: "files_replace", summary: "Replace a file's content", description: "New content for a file (at most 32 MiB); the old content becomes a version. In-app editors save this way. With If-Match (or `if_match`) set to the `etag` read before, the save happens only while the file is still that version; otherwise 412 drive_changed and nothing is written.", params: ["id"], headers: z.object({ "If-Match": z.string().optional().describe("The file's `etag` when it was read.") }), form: ReplaceForm, ok: { status: "200", description: "The file", schema: s.DriveItemSchema }, errors: { ...NOT_FOUND, ...DENIED, "412": "drive_changed", "413": "drive_too_large", "507": "drive_quota" }, destructive: true });
op({ method: "get", path: "/items/{id}/live/base", id: "live_base", summary: "Get the content a live file's room is built on", description: "The file content an in-app editor opens before it joins the file's live room (GET /items/{id}/live, a y-websocket room like a Docs page's). X-Live-Epoch names the room's document, X-Live-Kind its kind (docx, xlsx, csv, pptx or pdf) and X-Live-Etag the file version it was built from.", params: ["id"], ok: { status: "200", description: "The bytes", binary: true }, errors: { ...NOT_FOUND, "413": "drive_too_large_to_edit", "415": "drive_not_live" }, readOnly: true });
op({ method: "post", path: "/items/{id}/live/save", id: "live_save", summary: "Save a live file now", description: "Writes the file's live room into the file as a new version now; rooms also save after 30 s without changes, at least every 3 minutes while people edit, and when the last person leaves. No body. If the file changed outside the room, the room's content is kept as a copy file named for you, the file stays as it is and the room starts over from it (saved false, copy set).", params: ["id"], ok: { status: "200", description: "What was saved", schema: DriveLiveSaveSchema }, errors: { ...NOT_FOUND, ...DENIED, "409": "drive_live_closed" } });
op({ method: "get", path: "/items/{id}/content", id: "files_content", summary: "Download a file", description: "The file's bytes, with Range, If-None-Match and If-Range support (206, 304). A folder downloads as a zip. Agents: use drive.files_text for text, drive.files_link for anything else.", params: ["id"], ok: { status: "200", description: "The bytes", binary: true }, errors: NOT_FOUND });
op({ method: "get", path: "/items/{id}/text", id: "files_text", summary: "Read a text file", description: "The text of a text file (Markdown, CSV, JSON, code, plain text), up to max_bytes (1 MiB by default, 4 MiB at most).", params: ["id"], query: z.object({ max_bytes: z.number().int().min(1).max(4 * 1024 * 1024).optional() }), ok: { status: "200", description: "The text", schema: s.DriveTextFileSchema }, errors: { ...NOT_FOUND, "415": "drive_not_text" } });
op({ method: "post", path: "/items/{id}/link", id: "files_link", summary: "Get a short-lived download link", description: "A link anyone holding it can download the file (or a folder as zip, or one version) from for 5 minutes, with Range support. For big files, browsers and agents.", params: ["id"], body: bodies.NewDownloadLink, bodyOptional: true, ok: { status: "201", description: "The link", schema: s.DriveDownloadLinkSchema }, errors: NOT_FOUND });
op({ method: "get", path: "/dl/{token}", id: "files_download", summary: "Download through a short-lived link", description: "No sign-in: the token is the permission. Range and If-None-Match work.", params: ["token"], ok: { status: "200", description: "The bytes", binary: true }, errors: { "410": "drive_link_expired" }, publicRoute: true });
op({ method: "get", path: "/items/{id}/preview", id: "previews_get", summary: "Get a preview image", description: "A preview (thumbnail) the engine made of an image, PDF, text or office file, size pixels wide (32 to 1024, 256 by default).", params: ["id"], query: z.object({ size: z.number().int().min(32).max(1024).optional() }), ok: { status: "200", description: "An image", binary: true }, errors: NOT_FOUND });

// ---- uploads ----

op({ method: "post", path: "/uploads", id: "uploads_create", summary: "Start a large or resumable upload", description: "Opens an upload of size bytes into parent_id (or the root of drive_id). Then send the bytes in order with drive.uploads_put (2 MiB chunks over MCP, up to 8 MiB otherwise); the answer has done and the item after the last one. The app speaks tus 1.0.0 to the same address. Unfinished uploads go after a day.", body: bodies.NewUpload, ok: { status: "201", description: "The upload", schema: s.DriveUploadSchema }, errors: { "400": "drive_invalid_name", ...NOT_FOUND, ...DENIED, ...TAKEN, "507": "drive_quota" } });
op({ method: "get", path: "/uploads", id: "uploads_list", summary: "List your unfinished uploads", description: "Uploads you started and have not finished, newest first.", query: z.object(listQuery), ok: { status: "200", description: "Uploads", schema: s.DriveUploadPageSchema } });
op({ method: "get", path: "/uploads/{upload}", id: "uploads_get", summary: "Get an upload", description: "Where an upload stands: offset is where the next chunk starts. HEAD answers the tus headers.", params: ["upload"], ok: { status: "200", description: "The upload", schema: s.DriveUploadSchema }, errors: { "404": "not_found" } });
op({ method: "patch", path: "/uploads/{upload}", id: "uploads_put", summary: "Send the next chunk of an upload", description: "Multipart offset and chunk (at most 8 MiB; 2 MiB over MCP). The offset must be the upload's current one (409 drive_upload_offset otherwise). The app sends tus PATCH requests (application/offset+octet-stream) here instead.", params: ["upload"], form: ChunkForm, ok: { status: "200", description: "The upload; done and item after the last chunk", schema: s.DriveUploadSchema }, errors: { "404": "not_found", "409": "drive_upload_offset", "413": "drive_too_large", "507": "drive_quota" } });
op({ method: "delete", path: "/uploads/{upload}", id: "uploads_cancel", summary: "Cancel an upload", description: "Drops an unfinished upload and what it received.", params: ["upload"], ok: { status: "204", description: "Cancelled" }, errors: { "404": "not_found" } });

// ---- sharing ----

op({ method: "get", path: "/shared", id: "shared_list", summary: "List what others shared with you", description: "Files and folders people shared with you or your groups, newest first.", query: z.object(listQuery), ok: { status: "200", description: "Shared items", schema: s.DriveSharedItemPageSchema } });
op({ method: "get", path: "/items/{id}/shares", id: "shares_list", summary: "List who an item is shared with", description: "People and groups with access to the item, and their role.", params: ["id"], query: z.object(listQuery), ok: { status: "200", description: "Shares", schema: s.DriveSharePageSchema }, errors: NOT_FOUND });
op({ method: "post", path: "/items/{id}/shares", id: "shares_create", summary: "Share a file or folder with a person or group", description: "Give exactly one of person_id and group_id; role viewer or editor; optional expiry. The people are told.", params: ["id"], body: bodies.NewShare, ok: { status: "201", description: "The share", schema: s.DriveShareSchema }, errors: { ...NOT_FOUND, ...DENIED, "409": "drive_group_unknown", "422": "invalid_reference" } });
op({ method: "patch", path: "/items/{id}/shares/{share}", id: "shares_update", summary: "Change a share's role or expiry", description: "role viewer or editor; expires_at null removes the expiry.", params: ["id", "share"], body: bodies.SharePatch, ok: { status: "200", description: "The share", schema: s.DriveShareSchema }, errors: { ...NOT_FOUND, ...DENIED } });
op({ method: "delete", path: "/items/{id}/shares/{share}", id: "shares_delete", summary: "Stop sharing with a person or group", description: "Takes the access away.", params: ["id", "share"], ok: { status: "204", description: "Removed" }, errors: { ...NOT_FOUND, ...DENIED } });
op({ method: "get", path: "/items/{id}/links", id: "links_list", summary: "List an item's public links", description: "Links anyone holding them can open, with their role, expiry and whether they need a password.", params: ["id"], query: z.object(listQuery), ok: { status: "200", description: "Links", schema: s.DriveLinkPageSchema }, errors: NOT_FOUND });
op({ method: "post", path: "/items/{id}/links", id: "links_create", summary: "Make a public link", description: "role view, edit or upload (folders: people add files but do not see them), with an optional password and expiry. Needs drive:share_public. The url opens OMZ's public link page.", params: ["id"], body: bodies.NewLink, ok: { status: "201", description: "The link", schema: s.DriveLinkSchema }, errors: { ...NOT_FOUND, ...DENIED } });
op({ method: "patch", path: "/items/{id}/links/{link}", id: "links_update", summary: "Change a public link", description: "Role, password, expiry or name; null clears password and expiry. Needs drive:share_public.", params: ["id", "link"], body: bodies.LinkPatch, ok: { status: "200", description: "The link", schema: s.DriveLinkSchema }, errors: { ...NOT_FOUND, ...DENIED } });
op({ method: "delete", path: "/items/{id}/links/{link}", id: "links_delete", summary: "Delete a public link", description: "The link stops working at once.", params: ["id", "link"], ok: { status: "204", description: "Deleted" }, errors: { ...NOT_FOUND, ...DENIED } });
op({ method: "get", path: "/public/{token}", id: "public_get", summary: "Open a public link", description: "No sign-in. The link's item and, for a folder, the content at path. A password goes in X-Drive-Password (or password).", params: ["token"], query: z.object({ path: z.string().optional(), password: z.string().optional() }), ok: { status: "200", description: "The link", schema: s.DrivePublicLinkSchema }, errors: { "401": "drive_password_required", "410": "drive_link_expired" }, publicRoute: true });
op({ method: "get", path: "/public/{token}/content", id: "public_content", summary: "Download through a public link", description: "No sign-in. The bytes of the linked file, or of the file at path in a linked folder. Range works.", params: ["token"], query: z.object({ path: z.string().optional(), password: z.string().optional() }), ok: { status: "200", description: "The bytes", binary: true }, errors: { "401": "drive_password_required", "410": "drive_link_expired" }, publicRoute: true });
op({ method: "post", path: "/public/{token}/files", id: "public_upload", summary: "Upload through a public link", description: "No sign-in. Adds a file (at most 32 MiB) to a folder whose link allows it (edit or upload).", params: ["token"], form: PublicFileForm, ok: { status: "201", description: "Added", schema: Uploaded }, errors: { "401": "drive_password_required", "403": "drive_denied", "409": "already_exists", "410": "drive_link_expired" }, publicRoute: true });

// ---- trash and versions ----

op({ method: "get", path: "/drives/{drive}/trash", id: "trash_list", summary: "List a drive's trash", description: "Deleted items, newest first, with where they were.", params: ["drive"], query: z.object(listQuery), ok: { status: "200", description: "Trash", schema: s.DriveTrashPageSchema }, errors: NOT_FOUND });
op({ method: "post", path: "/drives/{drive}/trash/{entry}/restore", id: "trash_restore", summary: "Restore from the trash", description: "Puts an item back where it was, or into parent_id, or under another name.", params: ["drive", "entry"], body: bodies.RestoreTrash, bodyOptional: true, ok: { status: "200", description: "The restored item", schema: s.DriveItemSchema }, errors: { ...NOT_FOUND, ...DENIED, ...TAKEN } });
op({ method: "delete", path: "/drives/{drive}/trash/{entry}", id: "trash_delete", summary: "Delete one item from the trash for good", description: "Gone for good, with its comments.", params: ["drive", "entry"], ok: { status: "204", description: "Deleted" }, errors: { ...NOT_FOUND, ...DENIED } });
op({ method: "delete", path: "/drives/{drive}/trash", id: "trash_empty", summary: "Empty a drive's trash", description: "Deletes everything in the trash for good.", params: ["drive"], ok: { status: "204", description: "Emptied" }, errors: { ...NOT_FOUND, ...DENIED } });
op({ method: "get", path: "/items/{id}/versions", id: "versions_list", summary: "List a file's versions", description: "Earlier contents of a file, newest first; the current content is not one.", params: ["id"], query: z.object(listQuery), ok: { status: "200", description: "Versions", schema: s.DriveVersionPageSchema }, errors: NOT_FOUND });
op({ method: "post", path: "/items/{id}/versions/{version}/restore", id: "versions_restore", summary: "Restore a version", description: "Makes a version the current content; the content before becomes a version.", params: ["id", "version"], ok: { status: "200", description: "The file", schema: s.DriveItemSchema }, errors: { ...NOT_FOUND, ...DENIED } });
op({ method: "get", path: "/items/{id}/versions/{version}/content", id: "versions_content", summary: "Download a version", description: "The bytes of one version. Range works.", params: ["id", "version"], ok: { status: "200", description: "The bytes", binary: true }, errors: NOT_FOUND });

// ---- search, quota, comments ----

op({ method: "get", path: "/search", id: "search", summary: "Search files by name and content", description: "Files and folders you can read whose name, or (content true, the default) text inside, matches q.", query: z.object({ q: z.string().describe("Words to find."), drive_id: z.string().optional(), content: z.enum(["true", "false"]).optional(), limit: listQuery.limit }), ok: { status: "200", description: "Hits", schema: s.DriveSearchPageSchema } });
op({ method: "get", path: "/quota", id: "quota_get", summary: "Your personal drive's quota", description: "Bytes used and left in your personal drive.", ok: { status: "200", description: "The quota", schema: s.DriveQuotaSchema } });
op({ method: "get", path: "/items/{id}/comments", id: "comments_list", summary: "List comments on a file or folder", description: "Oldest first. Anyone who can read the item reads its comments.", params: ["id"], query: z.object(listQuery), ok: { status: "200", description: "Comments", schema: s.DriveCommentPageSchema }, errors: NOT_FOUND });
op({ method: "post", path: "/items/{id}/comments", id: "comments_create", summary: "Comment on a file or folder", description: "Plain text, 1 to 10 000 characters; mention people as @[Name](person:<id>). Mentioned people who can read the item are told.", params: ["id"], body: bodies.NewComment, ok: { status: "201", description: "The comment", schema: s.DriveCommentSchema }, errors: { "400": "invalid_body", ...NOT_FOUND } });
op({ method: "patch", path: "/items/{id}/comments/{comment}", id: "comments_update", summary: "Edit your comment", description: "Only the author. Newly mentioned people are told.", params: ["id", "comment"], body: bodies.NewComment, ok: { status: "200", description: "The comment", schema: s.DriveCommentSchema }, errors: { ...NOT_FOUND, "403": "forbidden" } });
op({ method: "delete", path: "/items/{id}/comments/{comment}", id: "comments_delete", summary: "Delete a comment", description: "The author, or drive:admin.", params: ["id", "comment"], ok: { status: "204", description: "Deleted" }, errors: { ...NOT_FOUND, "403": "forbidden" } });

// ---- sync apps, hand-overs, live updates ----

op({ method: "get", path: "/sync", id: "sync_get", summary: "How to connect the desktop and phone apps", description: "The address to enter in the OpenCloud desktop, Android and iOS apps; they sign in with your OMZ account. needs_domain: phone apps need the server to have a domain.", ok: { status: "200", description: "Sync details", schema: s.DriveSyncInfoSchema } });
op({ method: "get", path: "/app-tokens", id: "app_tokens_list", summary: "List your app tokens", description: "Tokens for command-line sync (opencloudcmd). The token values are never shown again.", query: z.object(listQuery), ok: { status: "200", description: "Tokens", schema: s.DriveAppTokenPageSchema } });
op({ method: "post", path: "/app-tokens", id: "app_tokens_create", summary: "Make an app token for command-line sync", description: "A password for opencloudcmd: user name from drive.sync_get, this token as the password. Shown once. Lasts expires_in_days (30 by default).", body: bodies.NewAppToken, ok: { status: "201", description: "The token", schema: s.DriveAppTokenSchema } });
op({ method: "delete", path: "/app-tokens/{token}", id: "app_tokens_delete", summary: "Delete an app token", description: "Sync with that token stops.", params: ["token"], ok: { status: "204", description: "Deleted" }, errors: { "404": "not_found" } });
const ADMIN_ERRORS = { "403": "forbidden: needs drive:admin" };
op({ method: "get", path: "/handovers", id: "handovers_list", summary: "List files you received from deleted people", description: "Hand-overs you received that are still open. all=true (drive:admin) lists everyone's. status=pending (drive:admin) lists instead the ones waiting for a receiver: people deleted without one while Drive could not hand their files over.", query: HandoversQuery.extend(listQuery).extend({ all: z.enum(["true", "false"]).optional(), status: z.enum(["pending", "open"]).optional() }), ok: { status: "200", description: "Hand-overs", schema: s.DriveHandoverPageSchema } });
op({ method: "post", path: "/handovers/{handover}/assign", id: "handovers_assign", summary: "Hand a deleted person's files to someone", description: "For a pending hand-over (drive:admin): moves the deleted person's files into a folder named after them and shares it with receiver as editor, as the delete does. Answers the hand-over, open now (or removed when there were no files).", params: ["handover"], body: bodies.AssignHandover, ok: { status: "200", description: "The hand-over", schema: s.DriveHandoverSchema }, errors: { ...ADMIN_ERRORS, "400": "drive_receiver_invalid", "404": "not_found", "409": "drive_handover_open; drive_off; drive_not_ready", "502": "drive_handover_failed" } });
op({ method: "delete", path: "/handovers/{handover}", id: "handovers_delete", summary: "Delete a deleted person's files for good", description: "Deletes the hand-over folder and the deleted person's drive for good; for a pending hand-over (drive:admin), their drive. The receiver or drive:admin.", params: ["handover"], ok: { status: "204", description: "Deleted" }, errors: { "404": "not_found" } });
registry.registerPath({
  method: "get",
  path: `${BASE}/events`,
  tags,
  summary: "Follow changes as server-sent events",
  description: "Event change with {kind, drive_id, item_id} whenever a change made through OMZ touches something you can see; a comment every 25 seconds keeps the stream open.",
  operationId: "drive.events",
  responses: { "200": { description: "The events", content: { "text/event-stream": { schema: Change } } } },
});

// ---- admin ----

op({ method: "get", path: "/admin/status", id: "admin_status", summary: "Drive's engine and storage", description: "Phase, whether it runs and answers, the sync address, the data volume and the default quota.", ok: { status: "200", description: "Status", schema: s.DriveStatusSchema }, errors: ADMIN_ERRORS });
op({ method: "post", path: "/admin/install", id: "admin_install", summary: "Install Drive; it runs in the background", description: "Starts the file engine on K3s with its volumes (storage_class: a class whose directory is on a data disk; size_gib in GiB, 100 by default), its sign-in clients and the Drive host. drive.admin_status follows it.", body: bodies.InstallBody, bodyOptional: true, ok: { status: "202", description: "Installing", schema: s.DriveStatusSchema }, errors: { ...ADMIN_ERRORS, "409": "already_exists; drive_busy" } });
op({ method: "post", path: "/admin/enable", id: "admin_enable", summary: "Turn Drive's engine on", description: "Starts the engine again; files are as they were.", ok: { status: "200", description: "Status", schema: s.DriveStatusSchema }, errors: { ...ADMIN_ERRORS, "404": "drive_not_installed" } });
op({ method: "post", path: "/admin/disable", id: "admin_disable", summary: "Turn Drive's engine off", description: "Stops the engine; files and settings stay. People see Drive is off.", ok: { status: "200", description: "Status", schema: s.DriveStatusSchema }, errors: { ...ADMIN_ERRORS, "404": "drive_not_installed" }, destructive: true });
op({ method: "post", path: "/admin/reconfigure", id: "admin_reconfigure", summary: "Apply the domain and settings again", description: "Re-applies the domain, sign-in clients, default quota and host.", ok: { status: "200", description: "Status", schema: s.DriveStatusSchema }, errors: { ...ADMIN_ERRORS, "404": "drive_not_installed" } });
op({ method: "post", path: "/admin/remove", id: "admin_remove", summary: "Remove Drive's engine, keeping the files", description: "Removes the engine, its host and sign-in clients. The volumes with every file stay, so installing again finds them.", ok: { status: "200", description: "Status", schema: s.DriveStatusSchema }, errors: ADMIN_ERRORS, destructive: true });
op({ method: "post", path: "/admin/purge", id: "admin_purge", summary: "Delete Drive and every file for good", description: "Removes the engine and deletes its volumes with every file, its secrets, sign-in clients and every Drive record. Send {\"confirm\": \"drive\"}.", body: bodies.PurgeBody, ok: { status: "200", description: "Status", schema: s.DriveStatusSchema }, errors: { ...ADMIN_ERRORS, "400": "drive_confirm" }, destructive: true });
op({ method: "get", path: "/admin/settings", id: "admin_settings_get", summary: "Drive's settings", description: "Default quota of personal drives, storage class and size of the data volume.", ok: { status: "200", description: "Settings", schema: s.DriveSettingsSchema }, errors: ADMIN_ERRORS });
op({ method: "patch", path: "/admin/settings", id: "admin_settings_set", summary: "Change Drive's settings", description: "default_quota (bytes, null for none) applies to personal drives Drive sees for the first time after the change, with no engine restart; storage_class and size_gib at the next install.", body: bodies.SettingsPatch, ok: { status: "200", description: "Settings", schema: s.DriveSettingsSchema }, errors: ADMIN_ERRORS });
op({ method: "get", path: "/admin/quota/{person}", id: "admin_quota_get", summary: "A person's quota", description: "Bytes used and allowed in a person's personal drive.", params: ["person"], ok: { status: "200", description: "The quota", schema: s.DriveQuotaSchema }, errors: { ...ADMIN_ERRORS, "404": "not_found" } });
op({ method: "put", path: "/admin/quota/{person}", id: "admin_quota_set", summary: "Set a person's quota", description: "total in bytes, or null for no limit.", params: ["person"], body: bodies.QuotaBody, ok: { status: "200", description: "The quota", schema: s.DriveQuotaSchema }, errors: { ...ADMIN_ERRORS, "404": "not_found" } });
op({ method: "post", path: "/admin/secrets/rotate", id: "admin_secret_rotate", summary: "Rotate Drive's sign-in secret", description: "A new secret for the server's Drive client; the engine picks it up at once.", ok: { status: "200", description: "Status", schema: s.DriveStatusSchema }, errors: { ...ADMIN_ERRORS, "404": "drive_not_installed" } });
op({ method: "post", path: "/admin/sync", id: "admin_sync", summary: "Re-apply sign-in clients, roles and people", description: "Applies the sign-in clients and roles again and refreshes the engine ids of the people Drive knows.", ok: { status: "200", description: "Status", schema: s.DriveStatusSchema }, errors: { ...ADMIN_ERRORS, "404": "drive_not_installed" } });

/** The module's fragment of `/api/openapi.json`. */
export function openapi(): OpenApi {
  return moduleOpenApi(registry, {
    title: "drive",
    description: "Drive: files, folders, shared drives, sharing, trash, versions and search, on a bundled file engine",
    version: "0.1.0",
    tags: [{ name: "drive", description: "Files and folders" }],
  });
}
