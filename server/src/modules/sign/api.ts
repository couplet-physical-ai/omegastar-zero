// What every Sign operation starts with: the caller's permission, a running engine and their own account.

import { z } from "zod";

import type { Context } from "hono";

import {
  type Actor,
  type AppState,
  DEFAULT_BODY_LIMIT,
  type OmzEnv,
  type Multipart,
  MultipartError,
  OmzError,
  bodyLimit,
  serde,
  string,
  u32,
} from "../../core/index.ts";
import type { Documenso } from "./documenso.ts";
import { load, notInstalled, notReady, stateBase } from "./engine.ts";
import { ADMIN, READ, WRITE } from "./perms.ts";
import { type Person, invalid } from "./model.ts";
import { type Account, ensure } from "./people.ts";

/// The largest PDF people upload.
export const MAX_PDF = 20 << 20;

/// `DefaultBodyLimit::max` for `POST /documents` and `POST /templates`.
/// It allows a 20 MiB PDF plus 1 MiB for multipart boundaries, part headers and title.
/// Larger bodies get the same response as an oversized PDF.
export const MULTIPART_BODY_LIMIT = MAX_PDF + (1 << 20);

/// The upload routes' `DefaultBodyLimit::max(MULTIPART_BODY_LIMIT)`.
export const uploadBodyLimit = bodyLimit(MULTIPART_BODY_LIMIT);

/// The body limit of the route `c` runs on: the one a `bodyLimit` layer set, otherwise axum's 2 MiB default.
export function routeBodyLimit(c: Context<OmzEnv>): number | null {
  const limit = c.get("bodyLimit");
  return limit === undefined ? DEFAULT_BODY_LIMIT : limit;
}

/// A person calling the engine as themselves.
export class Caller {
  person: string;
  account: Account;
  engine: Documenso;
  publicUrl: string | null;

  constructor(init: { person: string; account: Account; engine: Documenso; publicUrl: string | null }) {
    this.person = init.person;
    this.account = init.account;
    this.engine = init.engine;
    this.publicUrl = init.publicUrl;
  }

  me(): Person {
    return this.account.person;
  }
}

/// What the caller needs for an operation.
export type Need = "Read" | "Write";

export function needPermission(need: Need): string {
  return need === "Read" ? READ : WRITE;
}

/// A person with `need`'s permission, an installed engine and the person's account.
/// The handler's `c.req.raw.signal` aborts engine calls when the client disconnects, as axum drops the handler future.
export async function caller(app: AppState, actor: Actor, need: Need, signal: AbortSignal | null = null): Promise<Caller> {
  actor.require(needPermission(need));
  const person = actor.person();
  if (person === undefined || person === null) {
    throw OmzError.forbidden("a person's sign-in or key (Sign acts as a person)");
  }
  const state = await load(app);
  switch (state.phase) {
    case "installed":
      break;
    case "absent":
      throw notInstalled();
    case "installing":
      throw notReady("Sign is still being installed");
    case "failed":
      throw notReady("the Sign installation failed; an admin installs it again");
  }
  if (!state.enabled) throw notReady("Sign is turned off");
  const base = stateBase(state);
  if (base === null || base === undefined) throw notReady("the signing engine has no address yet");
  const account = await ensure(app, person, signal);
  return new Caller({
    person,
    engine: account.client(app, base, signal),
    account,
    publicUrl: state.public_url ?? null,
  });
}

export function requireAdmin(actor: Actor): void {
  actor.require(ADMIN);
}

/// `{items}` without paging.
export interface List<T> {
  items: T[];
}

/// `limit` and `cursor`, with `q`.
export interface Paging {
  /// 1 to 100, default 50.
  limit?: number | null;
  /// The `next_cursor` of the page before.
  cursor?: string | null;
  /// Words in the title.
  q?: string | null;
}

/// `Paging` from the query string.
export const PagingSchema = serde(
  z.object({
    limit: u32().nullish().describe("1 to 100, default 50."),
    cursor: string().nullish().describe("The `next_cursor` of the page before."),
    q: string().nullish().describe("Words in the title."),
  }),
  { name: "Paging" },
);

export function pagingPerPage(paging: Paging): number {
  return Math.min(Math.max(paging.limit ?? 50, 1), 100);
}

/// The engine's 1-based page.
export function pagingPage(paging: Paging): number {
  const cursor = paging.cursor;
  if (cursor === null || cursor === undefined) return 1;
  // `str::parse::<u32>`: digits with an optional `+`, at most `u32::MAX`.
  if (!/^\+?\d+$/.test(cursor)) return 1;
  const page = Number(cursor.replace(/^\+/, ""));
  if (page > 0xffff_ffff || page < 1) return 1;
  return page;
}

/// The cursor of the next page, when the engine has more.
export function pagingNext(paging: Paging, totalPages: number | bigint): string | null {
  const page = pagingPage(paging);
  return page < totalPages ? String(page + 1) : null;
}

/// A PDF upload: `file` and an optional `title`. Only its schema is used; [`readUpload`] reads the form.
export interface UploadForm {
  /// The PDF, at most 20 MiB.
  file: string;
  /// Defaults to the file name.
  title: string | null;
}

/// What an upload carried.
export interface Upload {
  title: string;
  file_name: string;
  pdf: Uint8Array;
}

/// Rust's `read_upload` returns 422 `sign_invalid` on `name` when a multipart field breaks off.
/// Its message is axum's `MultipartError` written with `{error}`, so it never names multer's reason.
/// A body limit of at least 20 MiB returns 413 for an oversized upload, as for an oversized PDF.
async function read<T>(work: Promise<T>, name: "file" | "title", limit: number | null): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof MultipartError)) throw error;
    if (error.rejectionStatus === 413 && limit !== null && limit >= MAX_PDF) throw tooLarge();
    throw invalid(name, name === "file" ? `the upload broke off: ${error.display()}` : error.display());
  }
}

/// Reads `file` and `title` from a multipart upload (the `Multipart` extractor, whose reader stops at the route's
/// body limit, `limit` = [`routeBodyLimit`]) and checks the file is a PDF. Other fields are skipped unread.
export async function readUpload(form: Multipart, limit: number | null): Promise<Upload> {
  let pdf: Uint8Array | null = null;
  let fileName = "document.pdf";
  let title: string | null = null;
  for (;;) {
    const field = await read(form.nextField(), "file", limit);
    if (field === null) break;
    if (field.name === "file") {
      if (field.fileName !== null) fileName = field.fileName;
      pdf = await read(field.bytes(), "file", limit);
    } else if (field.name === "title") {
      title = await read(field.text(), "title", limit);
    }
  }
  if (pdf === null) throw invalid("file", "is required: a PDF");
  checkPdf(pdf);
  const trimmed = title === null ? "" : title.trim();
  return {
    title: trimmed !== "" ? trimmed : trimEndMatches(trimEndMatches(fileName, ".pdf"), ".PDF"),
    file_name: fileName,
    pdf,
  };
}

/// Rust's `str::trim_end_matches` with a string pattern: removes every trailing repeat.
function trimEndMatches(text: string, suffix: string): string {
  let out = text;
  while (out.endsWith(suffix)) out = out.slice(0, out.length - suffix.length);
  return out;
}

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

/// 413 `sign_invalid`: the PDF is over [`MAX_PDF`].
function tooLarge(): OmzError {
  return OmzError.domain(413, "sign_invalid", "file: is larger than 20 MiB", "Upload a smaller PDF.");
}

/// Checks `bytes` look like a PDF of an accepted size.
export function checkPdf(bytes: Uint8Array): void {
  if (bytes.length > MAX_PDF) throw tooLarge();
  if (bytes.length < PDF_MAGIC.length || PDF_MAGIC.some((byte, i) => bytes[i] !== byte)) {
    throw invalid("file", "is not a PDF");
  }
}
