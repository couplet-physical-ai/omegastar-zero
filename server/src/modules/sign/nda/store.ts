// Where the NDA and MNDA wording, the NDA settings and the frozen copy of each sent NDA live (`omz.sign_nda_*`).

import { type Executor, OmzError, jsonParam, settings } from "../../../core/index.ts";
import { type FieldKey } from "./body.ts";
import { type NdaKind, KINDS, starterOf } from "./starters.ts";

/** One NDA or MNDA document as stored. */
export interface NdaRow {
  kind: NdaKind;
  title: string;
  html: string;
  starter: string | null;
  version: number;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

/** The frozen copy of a sent NDA. */
export interface SentRow {
  document_id: number;
  kind: NdaKind;
  title: string;
  html: string;
  field_values: Record<FieldKey, string>;
  starter: string | null;
  modified: boolean;
  version: number;
  pages: number;
  pdf_sha256: string;
  sent_by: string;
  sent_at: string;
}

/** What an admin sets for sending NDAs. */
export interface NdaSettings {
  /** "Our company" on every NDA; the workspace name when unset. */
  company: string | null;
  /** Who signs for us; the person sending when unset. */
  signer_name: string | null;
  signer_email: string | null;
}

export const SETTINGS_KEY = "sign.nda";
/** The platform's workspace name, the default for our company. */
export const WORKSPACE_NAME_KEY = "platform.workspace.name";

const COLUMNS = "kind, title, html, starter, version, updated_by, created_at, updated_at";

function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function row(raw: Record<string, unknown>): NdaRow {
  return {
    kind: raw["kind"] as NdaKind,
    title: String(raw["title"]),
    html: String(raw["html"]),
    starter: (raw["starter"] as string | null) ?? null,
    version: Number(raw["version"]),
    updated_by: (raw["updated_by"] as string | null) ?? null,
    created_at: iso(raw["created_at"]),
    updated_at: iso(raw["updated_at"]),
  };
}

async function query(conn: Executor, sql: string, params: unknown[]): Promise<Record<string, unknown>[]> {
  try {
    return (await conn.unsafe(sql, params as never[])) as unknown as Record<string, unknown>[];
  } catch (error) {
    throw OmzError.from(error);
  }
}

/** Loads each kind's starter the first time Sign is asked about NDAs, never again after an admin deleted it. */
export async function seed(conn: Executor): Promise<void> {
  for (const kind of KINDS) {
    const starter = starterOf(kind);
    await query(
      conn,
      `WITH fresh AS (
         INSERT INTO omz.sign_nda_seeded (kind) VALUES ($1) ON CONFLICT (kind) DO NOTHING RETURNING kind
       )
       INSERT INTO omz.sign_nda_documents (kind, title, html, starter)
       SELECT $1, $2, $3, $4 FROM fresh
       ON CONFLICT (kind) DO NOTHING`,
      [kind, starter.manifest.title, starter.html, starter.manifest.id],
    );
  }
}

export async function list(conn: Executor): Promise<NdaRow[]> {
  await seed(conn);
  const rows = await query(conn, `SELECT ${COLUMNS} FROM omz.sign_nda_documents ORDER BY kind DESC`, []);
  return rows.map(row);
}

export async function find(conn: Executor, kind: NdaKind): Promise<NdaRow | null> {
  await seed(conn);
  const rows = await query(conn, `SELECT ${COLUMNS} FROM omz.sign_nda_documents WHERE kind = $1`, [kind]);
  const first = rows[0];
  return first === undefined ? null : row(first);
}

export function missing(kind: NdaKind): OmzError {
  return OmzError.domain(
    404,
    "sign_nda_missing",
    `there is no ${kind === "nda" ? "NDA" : "MNDA"} document`,
    "An admin creates it, from the starter or with their own wording.",
  );
}

export async function get(conn: Executor, kind: NdaKind): Promise<NdaRow> {
  const found = await find(conn, kind);
  if (found === null) throw missing(kind);
  return found;
}

/** Adds the document of `kind`; a conflict when there is one. */
export async function create(
  conn: Executor,
  kind: NdaKind,
  title: string,
  html: string,
  starter: string | null,
  by: string | null,
): Promise<NdaRow> {
  await seed(conn);
  const rows = await query(
    conn,
    `INSERT INTO omz.sign_nda_documents (kind, title, html, starter, updated_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (kind) DO NOTHING RETURNING ${COLUMNS}`,
    [kind, title, html, starter, by],
  );
  const first = rows[0];
  if (first === undefined) {
    throw OmzError.conflict("sign_nda_exists", `there is already an ${kind === "nda" ? "NDA" : "MNDA"} document; edit it or delete it first`);
  }
  return row(first);
}

/** Saves new wording or title; `starter` stays unless given. */
export async function update(
  conn: Executor,
  kind: NdaKind,
  change: { title: string; html: string; starter: string | null },
  by: string | null,
): Promise<NdaRow> {
  const rows = await query(
    conn,
    `UPDATE omz.sign_nda_documents
     SET title = $2, html = $3, starter = $4, updated_by = $5, version = version + 1, updated_at = now()
     WHERE kind = $1 RETURNING ${COLUMNS}`,
    [kind, change.title, change.html, change.starter, by],
  );
  const first = rows[0];
  if (first === undefined) throw missing(kind);
  return row(first);
}

/** Deletes the document of `kind`; false when there was none. */
export async function remove(conn: Executor, kind: NdaKind): Promise<boolean> {
  await seed(conn);
  const rows = await query(conn, "DELETE FROM omz.sign_nda_documents WHERE kind = $1 RETURNING kind", [kind]);
  return rows.length > 0;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

export async function readSettings(conn: Executor): Promise<NdaSettings> {
  const raw = (await settings.get(conn, SETTINGS_KEY)) as Record<string, unknown> | undefined;
  return {
    company: text(raw?.["company"]),
    signer_name: text(raw?.["signer_name"]),
    signer_email: text(raw?.["signer_email"]),
  };
}

export async function writeSettings(conn: Executor, value: NdaSettings): Promise<void> {
  await settings.set(conn, SETTINGS_KEY, value);
}

/** The workspace name an admin set on the platform, if any. */
export async function workspaceName(conn: Executor): Promise<string | null> {
  return text(await settings.get(conn, WORKSPACE_NAME_KEY));
}

export async function saveSent(conn: Executor, sent: Omit<SentRow, "sent_at">): Promise<void> {
  await query(
    conn,
    `INSERT INTO omz.sign_nda_sent
       (document_id, kind, title, html, field_values, starter, modified, version, pages, pdf_sha256, sent_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      sent.document_id,
      sent.kind,
      sent.title,
      sent.html,
      jsonParam(conn, sent.field_values),
      sent.starter,
      sent.modified,
      sent.version,
      sent.pages,
      sent.pdf_sha256,
      sent.sent_by,
    ],
  );
}

export async function findSent(conn: Executor, documentId: number): Promise<SentRow | null> {
  const rows = await query(
    conn,
    `SELECT document_id, kind, title, html, field_values, starter, modified, version, pages, pdf_sha256, sent_by, sent_at
     FROM omz.sign_nda_sent WHERE document_id = $1`,
    [documentId],
  );
  const raw = rows[0];
  if (raw === undefined) return null;
  const values = typeof raw["field_values"] === "string" ? JSON.parse(raw["field_values"]) : raw["field_values"];
  return {
    document_id: Number(raw["document_id"]),
    kind: raw["kind"] as NdaKind,
    title: String(raw["title"]),
    html: String(raw["html"]),
    field_values: values as Record<FieldKey, string>,
    starter: (raw["starter"] as string | null) ?? null,
    modified: raw["modified"] === true,
    version: Number(raw["version"]),
    pages: Number(raw["pages"]),
    pdf_sha256: String(raw["pdf_sha256"]),
    sent_by: String(raw["sent_by"]),
    sent_at: iso(raw["sent_at"]),
  };
}

export async function forgetSent(conn: Executor, documentId: number): Promise<void> {
  await query(conn, "DELETE FROM omz.sign_nda_sent WHERE document_id = $1", [documentId]);
}
