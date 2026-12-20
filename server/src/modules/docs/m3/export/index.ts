/**
 * Export: a page as markdown, HTML or print HTML, or the visible part of its subtree as a `.zip`. Reads only (no
 * audit row); page links carry titles only for pages the reader can view.
 */

import type { Context } from "hono";
import { Hono } from "hono";

import { type AppState, OmzError, type OmzEnv } from "../../../../core/index.ts";

import { Caller, Level } from "../../caller.ts";
import * as acl from "../../db/acl.ts";
import { snapshot } from "../../db/index.ts";
import { pageNotFound } from "../../error.ts";
import { pathUuid } from "../../http.ts";
import { type ReadPage, type Rendered, tasks as xtasks } from "../../blocking_export.ts";
import { pooled, rawRows, sizeOf } from "../../offload.ts";
import { visibleTitlesOf } from "../../versions.ts";
import { disposition } from "../attachments/index.ts";
import { type ExportQuery, exportQuery } from "./query.ts";
import * as render from "./render.ts";
import { Format, Page } from "./render.ts";
import * as tree from "./tree.ts";

export { type ExportQuery } from "./query.ts";
export { Format } from "./render.ts";
export * as render from "./render.ts";

/** Most pages one `.zip` export carries (the page included). */
export const MAX_PAGES = 500;
/** Largest `.zip` an export builds in memory. */
export const MAX_ZIP_BYTES = 64 << 20;

const CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:";

/** One export file. */
export interface Exported {
  filename: string;
  content_type: string;
  bytes: Uint8Array;
  /** Some page was over the read budget; its file ends with a visible marker */
  cut: boolean;
}

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/docs/pages/:id/export", (c) => exportGet(c, state));
  return app;
}

/** `GET /api/v1/docs/pages/{id}/export` (docs.page_export). */
export async function exportGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const query = exportQuery(c);
  caller.read();
  // axum dropped the export when the client went away; the build stops at its next step instead.
  return respond(await exportPage(state, caller, id, query, c.req.raw.signal));
}

/** The file `GET /api/v1/docs/pages/{id}/export` serves (view). Rust `export` (a reserved word in TS). */
export async function exportPage(
  state: AppState,
  caller: Caller,
  id: string,
  query: ExportQuery,
  signal?: AbortSignal,
): Promise<Exported> {
  const access = await acl.page(state, caller, id);
  access.require(Level.View);
  await acl.auditBreakGlass(state, caller, access);
  const format = query.format ?? Format.default();
  let kind: Page;
  let wholeTree: boolean;
  switch (format) {
    case "markdown":
      [kind, wholeTree] = [Page.Markdown, query.children === true];
      break;
    case "html":
      [kind, wholeTree] = [Page.Html, query.children === true];
      break;
    case "print":
      [kind, wholeTree] = [Page.Print, query.children === true];
      break;
    case "zip":
      [kind, wholeTree] = [Page.Markdown, true];
      break;
  }
  if (wholeTree) {
    return tree.zip(state, caller, id, kind, signal);
  }
  return single(state, caller, id, kind, signal);
}

export { exportPage as export };

async function single(state: AppState, caller: Caller, id: string, kind: Page, signal?: AbortSignal): Promise<Exported> {
  const [page, read, titles] = await snapshot(state, async (snap) => {
    await acl.pageOn(snap, caller, id);
    const rows = await rawRows(
      snap.unsafe("SELECT title, width, content_json, damage FROM omz.docs_pages WHERE id = $1 AND deleted_at IS NULL", [
        id,
      ]),
      ["content_json", "damage"],
    );
    const row = rows[0] as { title: string; width: string; content_json: Uint8Array; damage: Uint8Array } | undefined;
    if (row === undefined) {
      throw pageNotFound();
    }
    // Load the source and linked titles from one snapshot, then render in the blocking pool.
    const one: ReadPage = {
      kind,
      id,
      title: row.title,
      width: row.width,
      content: row.content_json,
      damage: row.damage,
      deflate: false,
    };
    const found = await pooled(xtasks, "exportRead", sizeOf(row.content_json, row.damage), one, { signal });
    const linked = "linked" in found ? await visibleTitlesOf(snap, caller, found.linked.page_ids) : {};
    return [one, found, linked] as const;
  });
  let out: Rendered;
  if ("done" in read) {
    out = read.done;
  } else {
    signal?.throwIfAborted();
    const { doc, cut } = read.linked;
    const args = { kind, id, title: page.title, width: page.width, doc, cut, titles, deflate: false };
    out = await pooled(xtasks, "exportRender", doc.length, args, { signal });
  }
  const title = page.title;
  return {
    filename: `${render.slug(title)}.${Page.ext(kind)}`,
    content_type: Page.contentType(kind),
    bytes: out.bytes,
    cut: out.cut,
  };
}

/** 413 `docs_too_large`: the export would pass a page or size limit. */
export function tooLarge(what: string): OmzError {
  return OmzError.domain(
    413,
    "docs_too_large",
    what,
    "Export a smaller part of the tree: a page lower down, or one page without children.",
  );
}

function respond(file: Exported): Response {
  const html = file.content_type.startsWith("text/html");
  const headers = new Headers();
  headers.set("content-type", file.content_type);
  headers.set("content-disposition", disposition(file.filename));
  headers.set("x-content-type-options", "nosniff");
  headers.set("cache-control", "private, no-store");
  headers.set("x-docs-export-cut", file.cut ? "true" : "false");
  if (html) {
    headers.set("content-security-policy", CSP);
  }
  return new Response(file.bytes, { status: 200, headers });
}
