/**
 * Attachments: upload, list, page-checked download and delete. Bytes live in the blob store (`docs.blob_store`);
 * records carry only the `/api/v1/docs/attachments/{id}/content` path, and every download checks the page again.
 */
import type { Context } from "hono";
import { Hono } from "hono";

import {
  type AppState,
  bodyLimit,
  type Field,
  json,
  type ListQuery,
  MAX_UUID,
  Multipart,
  MultipartError,
  NIL_UUID,
  type OmzEnv,
  one,
  OmzError,
  Page,
  pathTuple,
} from "../../../../core/index.ts";
import { save, sha256, type Sha256Sum } from "../../blobs.ts";
import { Caller, Level } from "../../caller.ts";
import { auditBreakGlass, page as pageAccess, type PageAccess, pageForUpdateIn } from "../../db/acl.ts";
import { audit, begin, type Tx } from "../../db/index.ts";
import { pathUuid } from "../../http.ts";
import { Paged } from "../labels/index.ts";
import { uuidKey } from "../labels/query.ts";
import * as kind from "./kind.ts";
import * as orphan from "./orphan.ts";
import { ContentQuery } from "./query.ts";
import * as serve from "./serve.ts";

export * as kind from "./kind.ts";
export * as orphan from "./orphan.ts";
export { ContentQuery } from "./query.ts";

/** Largest upload. */
export const MAX_UPLOAD_BYTES = 64 << 20;
/** Room for the multipart framing around the largest upload. */
const FORM_SLACK = 64 << 10;
/** Advisory-lock namespace of "these bytes on this page". */
const SAME_BYTES_LOCK = 0x0d0c_a77a;

export interface Attachment {
  id: string;
  page_id: string;
  /** The file id, as `files/{blob_id}` in page content */
  blob_id: string;
  filename: string;
  mime: string;
  size: number;
  /** Hex SHA-256 of the bytes */
  sha256: string;
  /** Natural pixel size (images only) */
  width: number | null;
  height: number | null;
  created_by: unknown;
  via_agent: boolean;
  created_at: string;
  /** `/api/v1/docs/attachments/{id}/content` */
  url: string;
}

export interface Attachments {
  items: Attachment[];
  next_cursor: string | null;
}

/** `multipart/form-data` with one `file` part. */
export interface UploadForm {
  /** The file, at most 64 MiB; its part's filename and Content-Type are kept (types a browser could run are not) */
  file: string;
}

/** An upload as received. */
export interface Upload {
  filename: string | null;
  content_type: string | null;
  bytes: Uint8Array;
}

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.use("/api/v1/docs/pages/:id/attachments", bodyLimit(MAX_UPLOAD_BYTES + FORM_SLACK));
  app.get("/api/v1/docs/pages/:id/attachments", (c) => attachmentsGet(c, state));
  app.post("/api/v1/docs/pages/:id/attachments", (c) => attachmentPost(c, state));
  app.get("/api/v1/docs/attachments/:id/content", (c) => contentGet(c, state));
  app.get("/api/v1/docs/attachments/:id", (c) => contentGet(c, state));
  app.delete("/api/v1/docs/attachments/:id", (c) => attachmentDelete(c, state));
  app.get("/api/v1/docs/pages/:id/files/:blob_id", (c) => fileGet(c, state));
  return app;
}

/** `GET /api/v1/docs/pages/{id}/attachments` (`docs.attachments_list`). */
export async function attachmentsGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const paged = Paged.fromQuery(c);
  caller.read();
  return json(c, await list(state, caller, id, Paged.into(paged)), 200);
}

/** `POST /api/v1/docs/pages/{id}/attachments` (`docs.attachment_upload`). */
export async function attachmentPost(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const multipart = Multipart.from(c);
  caller.write();
  (await pageAccess(state, caller, id)).require(Level.Edit);
  const upload = await readForm(multipart);
  const [created, attachment] = await insert(state, caller, id, upload);
  return json(c, attachment, created ? 201 : 200);
}

/** `GET /api/v1/docs/attachments/{id}/content` (`docs.attachment_get`), also the v0.1 path without `/content`. */
export async function contentGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const query = ContentQuery.fromQuery(c);
  const headers = c.req.raw.headers;
  caller.read();
  const opened = await serve.open(state, caller, { kind: "Attachment", id });
  return await serve.serve(state, opened, query, headers);
}

/** `GET /api/v1/docs/pages/{id}/files/{blob_id}` (`docs.file_get`). */
export async function fileGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const [id, blobId] = pathTuple(c, [
    ["id", "uuid"],
    ["blob_id", "uuid"],
  ] as const);
  const query = ContentQuery.fromQuery(c);
  const headers = c.req.raw.headers;
  caller.read();
  const opened = await serve.open(state, caller, { kind: "File", page: id, file: blobId });
  return await serve.serve(state, opened, query, headers);
}

/** `DELETE /api/v1/docs/attachments/{id}` (`docs.attachment_delete`). */
export async function attachmentDelete(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  caller.write();
  await remove(state, caller, id);
  return c.body(null, 204);
}

/** `attachment; filename="<ascii>"; filename*=UTF-8''<pct>`. */
export function disposition(filename: string): string {
  return serve.disposition(filename, "Attachment");
}

/** Unknown, deleted and hidden-page attachments all answer this. */
export function notFound(): OmzError {
  return OmzError.notFound("attachment");
}

function invalid(message: string): OmzError {
  return OmzError.domain(400, "docs_upload_invalid", message, "Send multipart/form-data with one part named file.");
}

function tooLarge(): OmzError {
  return OmzError.domain(
    413,
    "docs_upload_too_large",
    `an upload is at most ${MAX_UPLOAD_BYTES >> 20} MiB`,
    "Upload a smaller file, or link to it instead.",
  );
}

/** The one `file` part of the form; other parts are ignored. */
async function readForm(multipart: Multipart): Promise<Upload> {
  let found: Upload | null = null;
  for (;;) {
    let field: Field | null;
    try {
      field = await multipart.nextField();
    } catch (error) {
      throw formError(error);
    }
    if (field === null) {
      break;
    }
    if (field.name !== "file") {
      continue;
    }
    if (found !== null) {
      throw invalid("send one part named file");
    }
    const filename = field.fileName;
    const contentType = field.contentType;
    let bytes: Uint8Array;
    try {
      bytes = await field.bytes();
    } catch (error) {
      throw formError(error);
    }
    found = { filename, content_type: contentType, bytes };
  }
  if (found === null) {
    throw invalid("the form has no part named file");
  }
  return found;
}

function formError(error: unknown): unknown {
  if (!(error instanceof MultipartError)) {
    return error;
  }
  if (error.status() === 413) {
    return tooLarge();
  }
  return invalid(`the multipart body cannot be read: ${error.bodyText()}`);
}

const ATTACHMENT_COLUMNS =
  "a.id, a.page_id, a.blob_id, a.filename, a.mime, a.size_bytes AS size, \
encode(f.sha256, 'hex') AS sha256, a.width, a.height, omz.docs_person_json(a.created_by) AS created_by, \
a.via_agent, a.created_at, '/api/v1/docs/attachments/' || a.id || '/content' AS url";

/** An [`Attachment`] row with its fields in struct order. */
function attachmentRow(row: Attachment): Attachment {
  return {
    id: row.id,
    page_id: row.page_id,
    blob_id: row.blob_id,
    filename: row.filename,
    mime: row.mime,
    size: Number(row.size),
    sha256: row.sha256,
    width: row.width ?? null,
    height: row.height ?? null,
    created_by: row.created_by ?? null,
    via_agent: row.via_agent,
    created_at: row.created_at,
    url: row.url,
  };
}

/** The page's live attachments, newest first. */
export async function list(state: AppState, caller: Caller, page: string, query: ListQuery): Promise<Attachments> {
  const access = await pageAccess(state, caller, page);
  access.require(Level.View);
  await auditBreakGlass(state, caller, access);
  const before = query.cursorKey(uuidKey) ?? MAX_UUID;
  const rows = (await state
    .db()
    .sql.unsafe(
      `SELECT ${ATTACHMENT_COLUMNS} FROM omz.docs_page_attachments a JOIN omz.docs_files f ON f.id = a.blob_id \
WHERE a.page_id = $1 AND a.deleted_at IS NULL AND a.id < $2 ORDER BY a.id DESC LIMIT $3`,
      [page, before, query.fetch()],
    )) as unknown as Attachment[];
  const found = Page.fromRows(rows.map(attachmentRow), query, (row) => row.id);
  return { items: found.items, next_cursor: found.next_cursor };
}

async function fetch(tx: Tx, id: string): Promise<Attachment> {
  const rows = (await tx.unsafe(
    `SELECT ${ATTACHMENT_COLUMNS} FROM omz.docs_page_attachments a JOIN omz.docs_files f ON f.id = a.blob_id \
WHERE a.id = $1`,
    [id],
  )) as unknown as Attachment[];
  return attachmentRow(one(rows));
}

/** What an upload did to the page's attachment for its bytes. */
type Outcome = "Created" | "Restored" | "Unchanged";

/**
 * Attaches `upload` to `page` (edit); `true` when the attachment is new.
 * Access is decided under the page row, and two uploads of the same bytes to one page take turns.
 */
export async function insert(
  state: AppState,
  caller: Caller,
  page: string,
  upload: Upload,
): Promise<[boolean, Attachment]> {
  if (upload.bytes.length > MAX_UPLOAD_BYTES) {
    throw tooLarge();
  }
  return await begin(state, async (tx) => {
    const access = await pageForUpdateIn(tx, caller, page);
    access.require(Level.Edit);
    await orphan.holdShared(tx);
    const sum = sha256(upload.bytes);
    await tx.unsafe("SELECT pg_advisory_xact_lock($1, hashtext($2::text || encode($3, 'hex')))", [
      SAME_BYTES_LOCK,
      page,
      Buffer.from(sum),
    ]);
    const same = await sameBytes(tx, page, sum);
    const [id, outcome]: [string, Outcome] = same ?? [await attach(tx, state, caller, page, upload), "Created"];
    const attachment = await fetch(tx, id);
    const action =
      outcome === "Created" ? "docs.attachment_created" : outcome === "Restored" ? "docs.attachment_restored" : null;
    if (action !== null) {
      await audit(tx, caller, action, `attachment:${id}`, { page, size: attachment.size });
    }
    return [outcome === "Created", attachment] as [boolean, Attachment];
  });
}

// The page's attachment for these bytes, live first; a deleted one comes back.
async function sameBytes(tx: Tx, page: string, sum: Sha256Sum): Promise<[string, Outcome] | null> {
  const rows = (await tx.unsafe(
    "SELECT a.id, a.deleted_at IS NOT NULL AS deleted FROM omz.docs_page_attachments a \
JOIN omz.docs_files f ON f.id = a.blob_id WHERE a.page_id = $1 AND f.sha256 = $2 \
ORDER BY (a.deleted_at IS NULL) DESC, a.id DESC LIMIT 1",
    [page, Buffer.from(sum)],
  )) as unknown as { id: string; deleted: boolean }[];
  const found = rows[0];
  if (found === undefined) {
    return null;
  }
  if (!found.deleted) {
    return [found.id, "Unchanged"];
  }
  await tx.unsafe("UPDATE omz.docs_page_attachments SET deleted_at = NULL WHERE id = $1", [found.id]);
  return [found.id, "Restored"];
}

async function attach(tx: Tx, state: AppState, caller: Caller, page: string, upload: Upload): Promise<string> {
  const typed = await kind.classifyBytes(upload.bytes, upload.content_type);
  const file = await save(tx, state, caller, typed.mime, upload.bytes);
  const rows = (await tx.unsafe(
    "INSERT INTO omz.docs_page_attachments \
(page_id, blob_id, filename, mime, size_bytes, width, height, created_by, api_key_id, via_agent) \
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id",
    [
      page,
      file.id,
      kind.filename(upload.filename),
      typed.mime,
      file.size_bytes,
      typed.width,
      typed.height,
      caller.personId(),
      caller.apiKeyId(),
      caller.viaAgent(),
    ],
  )) as unknown as { id: string }[];
  return one(rows).id;
}

/** Soft-deletes attachment `id` (edit on its page). */
export async function remove(state: AppState, caller: Caller, id: string): Promise<void> {
  const rows = (await state
    .db()
    .sql.unsafe("SELECT page_id FROM omz.docs_page_attachments WHERE id = $1 AND deleted_at IS NULL", [
      id,
    ])) as unknown as { page_id: string }[];
  const page = rows[0]?.page_id ?? NIL_UUID;
  await begin(state, async (tx) => {
    let access: PageAccess;
    try {
      access = await pageForUpdateIn(tx, caller, page);
    } catch (error) {
      throw hidden(error);
    }
    access.require(Level.Edit);
    const done = await tx.unsafe(
      "UPDATE omz.docs_page_attachments SET deleted_at = now() \
WHERE id = $1 AND page_id = $2 AND deleted_at IS NULL",
      [id, access.page_id],
    );
    if (done.count === 0) {
      throw notFound();
    }
    await audit(tx, caller, "docs.attachment_deleted", `attachment:${id}`, { page: access.page_id });
  });
}

/** A page the caller cannot see answers exactly like a missing attachment. */
export function hidden(error: unknown): unknown {
  if (error instanceof OmzError && error.kind === "not_found") {
    return notFound();
  }
  return error;
}
