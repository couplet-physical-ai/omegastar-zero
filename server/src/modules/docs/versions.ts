/**
 * Versions: list, read, compare, and named snapshots. A hidden page answers exactly like an unknown one; version
 * numbers only grow (a per-page counter) and history is never rewritten.
 */

import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";

import {
  type AppState,
  type Executor,
  arr,
  i32,
  ListQuery,
  OmzError,
  type OmzEnv,
  Page,
  json,
  one,
  parseJson,
  pathTuple,
  rawJson,
  readJson,
  serde,
} from "../../core/index.ts";
import { type Doc, refs } from "../../lib/docmodel/index.ts";

import { Caller, Level } from "./caller.ts";
import { snapshot, type Tx } from "./db/index.ts";
import * as acl from "./db/acl.ts";
import { tasks as vtasks } from "./blocking_versions.ts";
import type { BlockChange } from "./diff.ts";
import { parseUuid, pathUuid } from "./http.ts";
import { pooled, rawRows, sizeOf } from "./offload.ts";
import {
  type DiffQuery,
  ReadFormat,
  type VersionQuery,
  type VersionsQuery,
  against as againstOf,
  diffQuery,
  listQueryOf,
  versionQuery,
  versionsQuery,
} from "./versions/query.ts";
import { versionRestore } from "./versions/restore.ts";
import { named, unname } from "./versions/snapshot.ts";

export { type DiffQuery, ReadFormat, type VersionQuery, type VersionsQuery } from "./versions/query.ts";
export { RESTORED, type Restored, restore, versionRestore } from "./versions/restore.ts";
export { type Snap, beforeWrite, named, unname } from "./versions/snapshot.ts";

/** Longest version label, in characters. */
export const MAX_LABEL = 200;

/** One immutable snapshot of a page. */
export interface Version {
  number: number;
  /** auto | named | restore | import | agent */
  kind: string;
  label: string | null;
  /** The page title when the snapshot was taken */
  title: string;
  /** Who took it; null when unknown */
  author: unknown | null;
  via_agent: boolean;
  restored_from: number | null;
  /** The page's `content_rev` when the snapshot was taken */
  content_rev: number;
  created_at: string;
}

export interface Versions {
  items: Version[];
  next_cursor: string | null;
}

/** A version with its content in the requested format (`version` flattened). */
export interface VersionDoc extends Version {
  format: ReadFormat;
  /** `ProseMirror` doc JSON (format json), else a string */
  content: unknown;
}

export interface NamedIn {
  /** 1 to 200 characters after trimming */
  label: string;
}

/** The right-hand side of a diff: a version number or "head" (serde untagged). */
export type DiffTo = number | string;

export interface Diff {
  from: number;
  /** A version number or "head" */
  to: DiffTo;
  changes: BlockChange[];
  title_changed: boolean;
}

/** `struct NamedIn` (`deny_unknown_fields`). */
export const NamedInSchema = serde(z.object({ label: z.string() }).strict(), { name: "NamedIn" });

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/docs/pages/:id/versions", (c) => versionsGet(c, state));
  app.post("/api/v1/docs/pages/:id/versions", (c) => versionCreate(c, state));
  app.get("/api/v1/docs/pages/:id/versions/:n", (c) => versionGet(c, state));
  app.delete("/api/v1/docs/pages/:id/versions/:n/label", (c) => versionUnname(c, state));
  app.get("/api/v1/docs/pages/:id/versions/:n/diff", (c) => versionDiff(c, state));
  app.post("/api/v1/docs/pages/:id/versions/:n/restore", (c) => versionRestore(c, state));
  return app;
}

/**
 * The `(id, n)` of a `Path<(Uuid, i32)>`, as axum reads a tuple: the uuid first, then `n` at index 1
 * (`Cannot parse value at index 1 with value `x` to a `i32``).
 */
export function pathPageVersion(c: Context<OmzEnv>): [string, number] {
  const [id, n] = pathTuple(c, [
    ["id", "uuid"],
    ["n", "i32"],
  ] as const);
  return [id, n];
}

/** `GET /api/v1/docs/pages/{id}/versions` (docs.revisions_list). */
export async function versionsGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const query: VersionsQuery = versionsQuery(c);
  caller.read();
  return json(c, await list(state, caller, id, listQueryOf(query)));
}

/** `POST /api/v1/docs/pages/{id}/versions` (docs.revision_create). */
export async function versionCreate(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const body: NamedIn = await readJson(c, NamedInSchema);
  caller.write();
  const name = label(body.label);
  const version = await named(state, caller, id, name);
  return json(c, version, 201);
}

/** `DELETE /api/v1/docs/pages/{id}/versions/{n}/label` (docs.revision_unname). */
export async function versionUnname(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const [id, n] = pathPageVersion(c);
  caller.write();
  return json(c, await unname(state, caller, id, n));
}

/** `GET /api/v1/docs/pages/{id}/versions/{n}` (docs.revision_get). */
export async function versionGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const [id, n] = pathPageVersion(c);
  const query = versionQuery(c);
  caller.read();
  const w = await readWire(state, caller, id, n, query, c.req.raw.signal);
  const content = w.content.kind === "json" ? rawJson(w.content.text) : w.content.value;
  return json(c, { ...w.version, format: w.format, content });
}

/** `GET /api/v1/docs/pages/{id}/versions/{n}/diff` (docs.revision_diff). */
export async function versionDiff(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const [id, n] = pathPageVersion(c);
  const query: DiffQuery = diffQuery(c);
  caller.read();
  const to = againstOf(query.against);
  const d = await diffWire(state, caller, id, n, to, c.req.raw.signal);
  return json(c, { from: d.from, to: d.to, changes: rawJson(d.changes), title_changed: d.title_changed });
}

export const VERSION_COLUMNS =
  "v.number, v.kind, v.label, v.title, omz.docs_person_json(v.author_id) AS author, " +
  "v.via_agent, v.restored_from, v.content_rev, v.created_at";

/** A `Version` in its serde field order from a row holding [`VERSION_COLUMNS`]. */
export function versionOf(row: Record<string, unknown>): Version {
  return {
    number: Number(row["number"]),
    kind: row["kind"] as string,
    label: (row["label"] ?? null) as string | null,
    title: row["title"] as string,
    author: row["author"] ?? null,
    via_agent: row["via_agent"] as boolean,
    restored_from: row["restored_from"] === null || row["restored_from"] === undefined ? null : Number(row["restored_from"]),
    content_rev: Number(row["content_rev"]),
    created_at: row["created_at"] as string,
  };
}

/** Access decided and rows read in one snapshot (`snap` is the snapshot transaction). */
async function viewing(state: AppState, caller: Caller, page: string, snap: Tx): Promise<void> {
  const access = await acl.pageOn(snap, caller, page);
  access.require(Level.View);
  await acl.auditBreakGlass(state, caller, access);
}

/** Versions of `page`, newest first, keyset on `number`. */
export async function list(state: AppState, caller: Caller, page: string, query: ListQuery): Promise<Versions> {
  const below = query.cursorKey(i32()) ?? 2147483647;
  const rows = await snapshot(state, async (snap) => {
    await viewing(state, caller, page, snap);
    const found = await snap.unsafe(
      `SELECT ${VERSION_COLUMNS} FROM omz.docs_page_versions v ` +
        "WHERE v.page_id = $1 AND v.number < $2 ORDER BY v.number DESC LIMIT $3",
      [page, below, query.fetch()],
    );
    return found.map((row) => versionOf(row as Record<string, unknown>));
  });
  const found = Page.fromRows(rows, query, (version) => version.number);
  return { items: found.items, next_cursor: found.next_cursor };
}

// The version row with its `content_json` as raw bytes (parsed in the pool, never on the event loop).
async function oneVersion(conn: Executor, page: string, n: number): Promise<[Version, Uint8Array]> {
  const rows = await rawRows(
    conn.unsafe(
      `SELECT ${VERSION_COLUMNS}, v.content_json FROM omz.docs_page_versions v ` +
        "WHERE v.page_id = $1 AND v.number = $2",
      [page, n],
    ),
    ["content_json"],
  );
  const row = rows[0];
  if (row === undefined) {
    throw OmzError.notFound("version");
  }
  return [versionOf(row), row["content_json"] as Uint8Array];
}

/** Content worked in the pool: a rendered string, or a JSON value as core's JSON text. */
export type Worked = { kind: "string"; value: string } | { kind: "json"; text: string };

/** A version read whose content was worked in the pool (see [`readWire`]). */
export interface VersionWire {
  version: Version;
  format: ReadFormat;
  content: Worked;
}

/** [`read`] with the content as JSON text, worked in the blocking pool; `signal` (the request's) stops it. */
export async function readWire(
  state: AppState,
  caller: Caller,
  page: string,
  n: number,
  query: VersionQuery,
  signal?: AbortSignal,
): Promise<VersionWire> {
  return snapshot(state, async (snap) => {
    await viewing(state, caller, page, snap);
    const [version, stored] = await oneVersion(snap, page, n);
    const format = query.format ?? ReadFormat.default();
    const size = stored.byteLength;
    const opts = { signal };
    let content: Worked;
    switch (format) {
      case "json":
        content = { kind: "json", text: await pooled(vtasks, "versionJson", size, { content: stored }, opts) };
        break;
      case "text":
        content = { kind: "string", value: await pooled(vtasks, "versionText", size, { content: stored }, opts) };
        break;
      case "markdown":
      case "html": {
        const blockIds = query.block_ids ?? true;
        const found = await pooled(vtasks, "versionRead", size, { content: stored, format, block_ids: blockIds }, opts);
        if ("content" in found) {
          content = { kind: "string", value: found.content };
          break;
        }
        const titles = await visibleTitlesOf(snap, caller, found.page_ids);
        const args = { doc: found.doc, format, block_ids: blockIds, titles };
        content = { kind: "string", value: await pooled(vtasks, "versionRender", found.doc.length, args, opts) };
        break;
      }
    }
    return { version, format, content };
  });
}

/** Version `n` with its content rendered for `caller`. */
export async function read(
  state: AppState,
  caller: Caller,
  page: string,
  n: number,
  query: VersionQuery,
  signal?: AbortSignal,
): Promise<VersionDoc> {
  const w = await readWire(state, caller, page, n, query, signal);
  return { ...w.version, format: w.format, content: w.content.kind === "json" ? parseJson(w.content.text) : w.content.value };
}

/** Titles of the pages `doc` links to that `caller` can view, by id. */
export async function visibleTitles(conn: Executor, caller: Caller, doc: Doc): Promise<Record<string, unknown>> {
  return visibleTitlesOf(conn, caller, [...refs(doc).pageIds]);
}

/** [`visibleTitles`] of the page ids a document links to (`refs(doc).page_ids`). */
export async function visibleTitlesOf(
  conn: Executor,
  caller: Caller,
  pageIds: readonly string[],
): Promise<Record<string, unknown>> {
  const ids: string[] = [];
  for (const id of pageIds) {
    const parsed = parseUuid(id);
    if (parsed.ok) {
      ids.push(parsed.uuid);
    }
  }
  if (ids.length === 0) {
    return {};
  }
  const rows = await conn.unsafe(
    "SELECT p.id, p.title FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id " +
      "LEFT JOIN omz.docs_acl_levels($1) m ON m.acl_id = p.acl_id " +
      "LEFT JOIN omz.docs_acl_levels($1) sl ON sl.acl_id = s.acl_id " +
      "WHERE p.id = ANY($4) AND p.deleted_at IS NULL AND s.deleted_at IS NULL " +
      "AND ($2 OR m.level IS NOT NULL OR sl.level = 4) AND (s.shared OR s.owner_id = $3)",
    [[...caller.keys()], caller.superAdmin(), caller.personId(), arr(ids, "uuid")],
  );
  const out: Record<string, unknown> = {};
  for (const row of rows as unknown as { id: string; title: string }[]) {
    out[row.id] = row.title;
  }
  return out;
}

/** The right-hand side of a comparison. */
export type Against = { kind: "Head" } | { kind: "Version"; version: number };
export const Against = {
  Head: { kind: "Head" } as Against,
  Version(version: number): Against {
    return { kind: "Version", version };
  },
} as const;

/** A diff whose `changes` are serde_json text. */
export interface DiffWire {
  from: number;
  to: DiffTo;
  /** The `changes` array's JSON text */
  changes: string;
  title_changed: boolean;
}

/** [`diff`] with the changes as JSON text, compared in the blocking pool; `signal` (the request's) stops it. */
export async function diffWire(
  state: AppState,
  caller: Caller,
  page: string,
  n: number,
  to: Against,
  signal?: AbortSignal,
): Promise<DiffWire> {
  const [from, fromJson, side, title, toJson] = await snapshot(state, async (snap) => {
    await viewing(state, caller, page, snap);
    const [fromVersion, fromContent] = await oneVersion(snap, page, n);
    if (to.kind === "Version") {
      const [version, other] = await oneVersion(snap, page, to.version);
      return [fromVersion, fromContent, to.version as DiffTo, version.title, other] as const;
    }
    const row = one(
      await rawRows(snap.unsafe("SELECT title, content_json FROM omz.docs_pages WHERE id = $1", [page]), [
        "content_json",
      ]),
    ) as { title: string; content_json: Uint8Array };
    return [fromVersion, fromContent, "head" as DiffTo, row.title, row.content_json] as const;
  });
  const args = { from: fromJson, to: toJson };
  const changed = await pooled(vtasks, "versionDiff", sizeOf(fromJson, toJson), args, { signal });
  return { from: n, to: side, changes: changed, title_changed: from.title !== title };
}

/** Version `n` against version `m` or the current content. */
export async function diff(
  state: AppState,
  caller: Caller,
  page: string,
  n: number,
  to: Against,
  signal?: AbortSignal,
): Promise<Diff> {
  const d = await diffWire(state, caller, page, n, to, signal);
  return { from: d.from, to: d.to, changes: parseJson(d.changes) as BlockChange[], title_changed: d.title_changed };
}

/** A label trimmed to 1 to [`MAX_LABEL`] characters. */
export function label(raw: string): string {
  const trimmed = raw.trim();
  const n = [...trimmed].length;
  if (n === 0 || n > MAX_LABEL) {
    throw OmzError.field("docs_version_label", "label", "Use 1 to 200 characters");
  }
  return trimmed;
}
