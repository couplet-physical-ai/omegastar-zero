// A document's PDFs: the original, the signed copy and the signing certificate.
// OMZ keeps its own copy of the signed PDF and the certificate once a document completes,
// and shares them through links that expire.

import { createHash, randomBytes } from "node:crypto";

import { Hono, type Context } from "hono";
import { z } from "zod";

import {
  actorOf,
  type AppState,
  OmzError,
  type OmzEnv,
  chronoTimestamp,
  json,
  jsonBody,
  logger,
  i64Exact,
  nowNanos,
  pathParam,
  pathUuid,
  type Row,
  queryParams,
  serde,
  string,
  timestampFromNanos,
  toDbPrecision,
  newId,
} from "../../core/index.ts";
import { type Caller, type List, caller } from "./api.ts";
import { fetch, number } from "./documents.ts";
import { serverUrl } from "./engine.ts";
import { type Share, type StoredFile, documentStatusOf, idText, invalid } from "./model.ts";
import { get, type Int } from "./value.ts";

export const SHARED_PATH = "/api/v1/sign/shared/{token}";

const log = logger("omz_sign::files");

function titleOf(value: unknown): string {
  const title = get(value, "title");
  return typeof title === "string" ? title : "";
}

function isCompleted(value: unknown): boolean {
  const status = get(value, "status");
  return documentStatusOf(typeof status === "string" ? status : "") === "completed";
}

/** Which PDF of a document. */
export type Kind = "original" | "signed" | "certificate";

export const KindSchema = serde(z.enum(["original", "signed", "certificate"]), { name: "Kind" });

/** `Kind::default()`. */
export function kindDefault(): Kind {
  return "signed";
}

/** How the PDF comes back. */
export type Encoding = "pdf" | "base64";

export const EncodingSchema = serde(z.enum(["pdf", "base64"]), { name: "Encoding" });

/** `Encoding::default()`. */
export function encodingDefault(): Encoding {
  return "pdf";
}

export interface FileQuery {
  /** `original`, `signed` (default) or `certificate`. */
  kind?: Kind | null;
  /** `pdf` (default) answers the bytes; `base64` answers JSON, for agents. */
  encoding?: Encoding | null;
}

export const FileQuerySchema = serde(
  z.object({
    kind: KindSchema.describe("`original`, `signed` (default) or `certificate`.").nullish(),
    encoding: EncodingSchema.describe("`pdf` (default) answers the bytes; `base64` answers JSON, for agents.").nullish(),
  }),
  { name: "FileQuery" },
);

/** A PDF as JSON. */
export interface EncodedFile {
  filename: string;
  content_type: string;
  size: number;
  sha256: string;
  content_base64: string;
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Rust's `char::is_alphanumeric`: Alphabetic or Numeric (Nd, Nl, No). */
const ALPHANUMERIC = /^[\p{Alphabetic}\p{N}]$/u;

/** A file name from a title: letters, digits, spaces and dashes. */
export function fileName(title: string, kind: string): string {
  let clean = "";
  for (const c of title) {
    clean += ALPHANUMERIC.test(c) || c === " " || c === "-" ? c : "-";
  }
  clean = clean.trim().replace(/^-+|-+$/gu, "");
  const stem = clean === "" ? "document" : clean;
  switch (kind) {
    case "signed":
      return `${stem} (signed).pdf`;
    case "certificate":
      return `${stem} (certificate).pdf`;
    default:
      return `${stem}.pdf`;
  }
}

/** The engine's envelope item of a document. */
export function item(value: unknown): string {
  const items = get(value, "envelopeItems");
  if (Array.isArray(items) && items.length > 0) {
    const id = idText(items[0], "id");
    if (id !== "") return id;
  }
  throw OmzError.notFound("document file");
}

/** The bytes of `kind` from the engine. */
async function fromEngine(who: Caller, value: unknown, kind: Kind): Promise<Uint8Array> {
  if (kind === "certificate") {
    const envelope = idText(value, "envelopeId");
    return who.engine.bytes(`/envelope/${envelope}/certificate/download`, []);
  }
  return who.engine.bytes(`/envelope/item/${item(value)}/download`, [["version", kind]]);
}

function notCompleted(): OmzError {
  return OmzError.conflict(
    "sign_not_completed",
    "the document is not completed yet; everyone has to sign first",
  );
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (typeof value === "string" && value.startsWith("\\x")) return Buffer.from(value.slice(2), "hex");
  throw new TypeError("a bytea column did not come back as bytes");
}

/** Keeps the signed PDF and the certificate of completed document `value` in OMZ, once. */
export async function keep(app: AppState, who: Caller, value: unknown): Promise<void> {
  const id = number(idText(value, "id"));
  const title = titleOf(value);
  for (const kind of ["signed", "certificate"] as const) {
    const [row] = await app
      .db().sql
      .unsafe(
        "SELECT EXISTS (SELECT 1 FROM omz.sign_files WHERE document_id = $1 AND kind = $2)",
        [id, kind],
      );
    if (row?.exists === true) continue;
    const bytes = await fromEngine(who, value, kind);
    await app
      .db().sql
      .unsafe(
        "INSERT INTO omz.sign_files (document_id, kind, owner_id, title, bytes, sha256) VALUES ($1, $2, $3, $4, $5, $6) \
ON CONFLICT (document_id, kind) DO NOTHING",
        [id, kind, who.person, title, Buffer.from(bytes), sha256(bytes)],
      );
    log.info("kept a completed document's PDF", { document: id, kind, size: bytes.length });
  }
}

async function kept(app: AppState, id: number, kind: Kind): Promise<[string, Uint8Array] | null> {
  const [row] = await app
    .db().sql
    .unsafe("SELECT title, bytes FROM omz.sign_files WHERE document_id = $1 AND kind = $2", [
      id,
      kind,
    ]);
  if (row === undefined) return null;
  return [String(row.title), toBytes(row.bytes)];
}

/**
 * chrono's `DateTime<Utc>::to_rfc3339()` uses `2026-12-19T10:00:00.123456+00:00` with AutoSi fractions.
 * The fraction has 0, 3, 6 or 9 digits. Input may be chrono serde text ending in `Z` or PostgreSQL text.
 */
export function rfc3339(value: unknown): string {
  const text = String(value);
  const chrono = text.includes("T") && text.endsWith("Z") ? text : chronoTimestamp(text);
  return `${chrono.slice(0, -1)}+00:00`;
}

/** What OMZ keeps of document `id`. */
export async function stored(app: AppState, id: number): Promise<StoredFile[]> {
  const rows = await app
    .db().sql
    .unsafe(
      "SELECT kind, octet_length(bytes)::bigint AS size, sha256, stored_at FROM omz.sign_files \
WHERE document_id = $1 ORDER BY kind DESC",
      [id],
    );
  return rows.map((row: Row) => ({
    kind: String(row.kind),
    size: Number(row.size),
    sha256: String(row.sha256),
    stored_at: rfc3339(row.stored_at),
  }));
}

/** Drops what OMZ keeps of a deleted document. */
export async function forget(app: AppState, id: number): Promise<void> {
  const pool = app.db().sql;
  await pool.unsafe("DELETE FROM omz.sign_files WHERE document_id = $1", [id]);
  await pool.unsafe("DELETE FROM omz.sign_shares WHERE document_id = $1", [id]);
  await pool.unsafe("DELETE FROM omz.sign_nda_sent WHERE document_id = $1", [id]);
}

/** Shown in the browser, or saved. */
export type Disposition = "Inline" | "Attachment";

export function pdfResponse(bytes: Uint8Array, name: string, disposition: Disposition): Response {
  const text = `${disposition === "Attachment" ? "attachment" : "inline"}; filename="${name.replaceAll('"', "")}"`;
  // A header value takes only bytes. v0.2.5 sent the name's UTF-8 bytes as they are, so this does too.
  const header = Buffer.from(text, "utf8").toString("latin1");
  return new Response(bytes as Uint8Array<ArrayBuffer>, {
    status: 200,
    headers: {
      "content-type": "application/pdf",
      "content-disposition": header,
      "cache-control": "private, no-store",
    },
  });
}

async function file(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const query = queryParams(c, FileQuerySchema) as FileQuery;
  const who = await caller(app, actor, "Read", c.req.raw.signal);
  const id = number(raw);
  const kind: Kind = query.kind ?? kindDefault();
  const value = await fetch(who, id);
  const title = titleOf(value);
  const completed = isCompleted(value);
  let bytes: Uint8Array;
  if (kind === "original") {
    bytes = await fromEngine(who, value, kind);
  } else if (!completed) {
    throw notCompleted();
  } else {
    const have = await kept(app, id, kind);
    if (have !== null) {
      bytes = have[1];
    } else {
      await keep(app, who, value);
      const now = await kept(app, id, kind);
      if (now === null) throw OmzError.notFound("document file");
      bytes = now[1];
    }
  }
  const name = fileName(title, kind);
  if ((query.encoding ?? encodingDefault()) === "base64") {
    const encoded: EncodedFile = {
      filename: name,
      content_type: "application/pdf",
      size: bytes.length,
      sha256: sha256(bytes),
      content_base64: Buffer.from(bytes).toString("base64"),
    };
    return json(c, encoded, 200);
  }
  return pdfResponse(bytes, name, "Inline");
}

function shareUrl(server: string, shareToken: string): string {
  return `${server.replace(/\/+$/u, "")}/api/v1/sign/shared/${shareToken}`;
}

/** The share links of document `id`, newest first. */
export async function shares(app: AppState, id: number): Promise<Share[]> {
  const rows = await app
    .db().sql
    .unsafe(
      "SELECT s.id, s.token, s.created_at, s.expires_at, s.revoked_at, s.views, s.created_by, p.name, p.email \
FROM omz.sign_shares s LEFT JOIN omz.people p ON p.id = s.created_by \
WHERE s.document_id = $1 ORDER BY s.created_at DESC",
      [id],
    );
  const server = await serverUrl(app);
  return rows.map((row: Row) => ({
    id: String(row.id),
    url: shareUrl(server, String(row.token)),
    created_at: rfc3339(row.created_at),
    expires_at: rfc3339(row.expires_at),
    revoked_at: row.revoked_at === null || row.revoked_at === undefined ? null : rfc3339(row.revoked_at),
    created_by: {
      person_id: row.created_by === null || row.created_by === undefined ? null : String(row.created_by),
      name: row.name === null || row.name === undefined ? "" : String(row.name),
      email: row.email === null || row.email === undefined ? "" : String(row.email),
    },
    views: Number(row.views),
  }));
}

async function listShares(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const who = await caller(app, actor, "Read", c.req.raw.signal);
  const id = number(raw);
  await fetch(who, id);
  const out: List<Share> = { items: await shares(app, id) };
  return json(c, out, 200);
}

/** `{expires_in_days?}`. */
export interface ShareBody {
  /** 1 to 90; 7 when left out. */
  expires_in_days?: Int | null;
}

export const ShareBodySchema = serde(
  z
    .object({
      // `Option<i64>`: any i64 reads, and `expiryDays` refuses what is not 1 to 90.
      expires_in_days: i64Exact().nullish().describe("1 to 90; 7 when left out."),
    })
    .strict(),
  { name: "ShareBody" },
).describe("`{expires_in_days?}`.");

/** 24 random bytes, base64url without padding: 32 characters. */
export function token(): string {
  return randomBytes(24).toString("base64url");
}

/** The expiry days asked for, checked. */
export function expiryDays(asked: Int | null | undefined): number {
  const days = asked ?? 7;
  if (days >= 1 && days <= 90) return Number(days);
  throw invalid("expires_in_days", "is 1 to 90");
}

async function createShare(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const body = (await jsonBody(c, ShareBodySchema)) as ShareBody;
  const who = await caller(app, actor, "Write", c.req.raw.signal);
  const id = number(raw);
  const days = expiryDays(body.expires_in_days);
  const value = await fetch(who, id);
  if (!isCompleted(value)) throw notCompleted();
  await keep(app, who, value);
  const share = newId();
  // `.bind(Utc::now() + Days::days(days))`: sqlx sent whole microseconds.
  const expires = toDbPrecision(timestampFromNanos(nowNanos() + BigInt(days) * 86_400_000_000_000n));
  await app
    .db().sql
    .unsafe(
      "INSERT INTO omz.sign_shares (id, document_id, token, created_by, expires_at) VALUES ($1, $2, $3, $4, $5)",
      [share, id, token(), who.person, expires],
    );
  const made = (await shares(app, id)).find((s) => s.id === share);
  if (made === undefined) throw OmzError.notFound("share");
  return json(c, made, 201);
}

async function revokeShare(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const shareId = pathUuid(c, "share_id");
  const who = await caller(app, actor, "Write", c.req.raw.signal);
  const [row] = await app
    .db().sql
    .unsafe("SELECT document_id FROM omz.sign_shares WHERE id = $1", [shareId]);
  if (row === undefined) throw OmzError.notFound("share");
  await fetch(who, Number(row.document_id));
  await app
    .db().sql
    .unsafe("UPDATE omz.sign_shares SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1", [
      shareId,
    ]);
  return c.body(null, 204);
}

/** `?download=1`. */
export interface SharedQuery {
  download?: string | null;
}

export const SharedQuerySchema = serde(
  z.object({
    download: string().nullish(),
  }),
  { name: "SharedQuery" },
);

const EXPIRED = "This link has expired or was revoked. Ask the sender for a new one.\n";

/** The signed PDF behind a share token, for anyone holding it until it expires or is revoked. */
async function shared(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const tokenText = pathParam(c, "token");
  const query = queryParams(c, SharedQuerySchema) as SharedQuery;
  let found: [string, Uint8Array] | null;
  try {
    found = await openShare(app, tokenText);
  } catch (error) {
    log.warn("cannot open a shared document", { error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
  if (found === null) {
    return new Response(EXPIRED, {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  const [title, bytes] = found;
  const disposition: Disposition =
    query.download != null && query.download !== "0" ? "Attachment" : "Inline";
  return pdfResponse(bytes, fileName(title, "signed"), disposition);
}

async function openShare(app: AppState, tokenText: string): Promise<[string, Uint8Array] | null> {
  const [row] = await app
    .db().sql
    .unsafe(
      "UPDATE omz.sign_shares SET views = views + 1 WHERE token = $1 AND revoked_at IS NULL AND expires_at > now() \
RETURNING document_id",
      [tokenText],
    );
  if (row === undefined) return null;
  return kept(app, Number(row.document_id), "signed");
}

export function routes(state: AppState): Hono<OmzEnv> {
  return new Hono<OmzEnv>()
    .get("/api/v1/sign/documents/:id/file", (c) => file(state, c))
    .get("/api/v1/sign/documents/:id/shares", (c) => listShares(state, c))
    .post("/api/v1/sign/documents/:id/shares", (c) => createShare(state, c))
    .delete("/api/v1/sign/shares/:share_id", (c) => revokeShare(state, c))
    .get("/api/v1/sign/shared/:token", (c) => shared(state, c));
}
