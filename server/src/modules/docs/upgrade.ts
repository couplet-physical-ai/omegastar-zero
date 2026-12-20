/**
 * Converts v0.1 Docs data in `omz.docs_v1_*`, recorded by migration 8002, to the v0.2 schema. IDs stay the same,
 * preserving v0.1 links and notification URLs.
 *
 * The server starts conversion in the background after connecting to the database. It stops after writing [`DONE`].
 * Each batch of [`BATCH`] pages commits separately. Existing pages are skipped, so an interrupted run can resume
 * and another run is idempotent. The `docs_v1_*` tables remain unchanged.
 */
import {
  Actor,
  type AppState,
  audit,
  type Executor,
  jsonParam,
  logger,
  nowTimestamp,
  OmzError,
  rawJson,
  settings,
  sortKeys,
  type Sql,
  timestampMicros,
  type Tx,
} from "../../core/index.ts";

import { BlobStore } from "./blobs.ts";
import { Level } from "./caller.ts";
import { blobStore, StoreKind } from "./config.ts";
import { hub } from "./hub.ts";
import { type PageOut, tasks as utasks } from "./blocking_upgrade.ts";
import { pooled, rawRows, sizeOf } from "./offload.ts";
import { timeout } from "./sync.ts";
import * as content from "./upgrade/content.ts";
import type { Person, Refs } from "./upgrade/content.ts";
import * as plan from "./upgrade/plan.ts";
import { bounded, type Placed, type Shape } from "./upgrade/plan.ts";

/** The setting that records a finished conversion, with its counts. */
export const DONE = "docs.v1_converted";

/** Pages converted per transaction. */
export const BATCH = 200;

/** How long the background run waits before trying again when the database is not ready or a run failed. */
const RETRY = 30_000; // ms

const log = logger("omz_docs::upgrade");

export { yState } from "./blocking_upgrade.ts";

/** What one conversion wrote. */
export interface Report {
  spaces: number;
  pages: number;
  versions: number;
  comments: number;
  attachments: number;
  templates: number;
  stars: number;
  visits: number;
  /** Pages with blocks outside the v0.2 schema: repaired, or kept as text in a warning panel. */
  damaged: string[];
}

/** `Report::default()`. */
export function emptyReport(): Report {
  return {
    spaces: 0,
    pages: 0,
    versions: 0,
    comments: 0,
    attachments: 0,
    templates: 0,
    stars: 0,
    visits: 0,
    damaged: [],
  };
}

/** Rows of a raw query, typed. */
async function rows<T>(conn: Executor, query: string, params: unknown[] = []): Promise<T[]> {
  return (await conn.unsafe(query, params as never)) as unknown as T[];
}

/** The first column of each row (`query_scalar(..).fetch_all`). */
async function scalars<T>(conn: Executor, query: string, params: unknown[] = []): Promise<T[]> {
  const out = (await conn.unsafe(query, params as never).values()) as unknown as unknown[][];
  return out.map((row) => row[0] as T);
}

/**
 * Binds core JSON text directly to `jsonb`. This preserves `1.0`; a JavaScript number round trip would serialize it
 * as `1`.
 */
function jsonb(conn: Executor, value: unknown): never {
  return jsonParam(conn, value);
}

/** Rust `str::cmp` (code point order) for strings. */
function cmpStr(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const p = (x[i] as string).codePointAt(0) as number;
    const q = (y[i] as string).codePointAt(0) as number;
    if (p !== q) return p - q;
  }
  return x.length - y.length;
}

/** Converts v0.1 data in the background of `state`'s docs hub, retrying every 30 s until one run finishes. */
export function spawn(state: AppState): void {
  hub(state).spawn(async (stopping) => {
    for (;;) {
      try {
        if (await run(state, stopping.signal)) return;
      } catch (error) {
        // Aborted at the stop bound: tokio drops the future there (its open transaction rolls back), silently.
        if (stopping.signal.aborted) return;
        // Only an `Err` is retried; anything else was a panic in Rust, which ends the task (the hub logs it).
        const failed = OmzError.from(error);
        if (!(error instanceof OmzError) && failed.kind === "internal") throw error;
        // `%error`: omz_core::Error's Display (a database failure is "database error").
        log.warn("docs: converting v0.1 data failed; retrying", { error: failed.message });
      }
      const stopped = await timeout(RETRY, stopping.wait());
      if (stopped.ok) return;
    }
  });
}

/** One attempt: `false` while the database or the docs tables are not there yet. */
export async function run(state: AppState, signal?: AbortSignal): Promise<boolean> {
  let sql: Sql;
  try {
    sql = state.db().sql;
  } catch {
    return false;
  }
  const [ready] = await scalars<boolean>(
    sql,
    "SELECT to_regclass('omz.docs_v1_pages') IS NOT NULL AND to_regclass('omz.docs_page_versions') IS NOT NULL",
  );
  if (ready !== true) {
    return false;
  }
  const report = await fromV1(state, signal);
  if (report !== null) {
    log.info("docs: converted v0.1 data", {
      spaces: report.spaces,
      pages: report.pages,
      damaged: report.damaged.length,
    });
  }
  return true;
}

/**
 * Converts every v0.1 row not converted yet. `null` when an earlier run already finished.
 * `signal` (the hub's stop bound) ends the run at its next step, rolling back the open transaction, as tokio
 * dropping the task did.
 */
export async function fromV1(state: AppState, signal?: AbortSignal): Promise<Report | null> {
  const pool = state.db().sql;
  if ((await settings.get<unknown>(pool, DONE)) !== undefined) {
    return null;
  }
  const people = new Set(await scalars<string>(pool, "SELECT id FROM omz.people"));
  const report = emptyReport();
  await spaces(pool, people, report, signal);
  await allPages(state, people, report, signal);
  report.templates = await templates(pool, signal);
  signal?.throwIfAborted();
  report.stars = await stars(pool);
  signal?.throwIfAborted();
  report.visits = await visits(pool);
  signal?.throwIfAborted();
  await finish(pool, report);
  return report;
}

/** The `settings`/audit value of a finished run: the report as a `serde_json::Value` (keys sorted) plus `at`. */
export function doneData(report: Report, at: string): Record<string, unknown> {
  return sortKeys({ ...report, damaged: [...report.damaged], at });
}

async function finish(pool: Sql, report: Report): Promise<void> {
  const data = doneData(report, nowTimestamp());
  await pool.begin(async (tx) => {
    await settings.set(tx as Tx, DONE, data);
    await audit.record(tx as Tx, Actor.setup(), "docs.v1_converted", "docs", data);
  });
}

function known(people: ReadonlySet<string>, id: string): string | null {
  return people.has(id) ? id : null;
}

interface V1Space {
  id: string;
  key: string;
  name: string;
  description: string;
  icon: string | null;
  visibility: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

async function spaces(
  pool: Sql,
  people: ReadonlySet<string>,
  report: Report,
  signal: AbortSignal | undefined,
): Promise<void> {
  const list = await rows<V1Space>(
    pool,
    "SELECT v.id, v.key, v.name, v.description, v.icon, v.visibility, v.created_by, v.created_at, v.updated_at " +
      "FROM omz.docs_v1_spaces v " +
      "WHERE NOT EXISTS (SELECT 1 FROM omz.docs_spaces s WHERE s.id = v.id) ORDER BY v.created_at, v.id",
  );
  const taken = new Set(await scalars<string>(pool, "SELECT key FROM omz.docs_spaces"));
  for (const space of list) {
    const key = plan.spaceKey(space.key, taken);
    taken.add(key);
    signal?.throwIfAborted();
    await pool.begin(async (t) => {
      const tx = t as Tx;
      const grants = await spaceGrants(tx, space, people);
      const [acl] = await scalars<string>(tx, "INSERT INTO omz.docs_acls DEFAULT VALUES RETURNING id");
      const principals = grants.map(([p]) => p);
      const levels = grants.map(([, l]) => Level.rank(l));
      await tx.unsafe(
        "INSERT INTO omz.docs_acl_grants (acl_id, principal, level, granted_by) " +
          "SELECT $1, p, l, $4 FROM unnest($2::text[], $3::smallint[]) AS g(p, l)",
        [acl, principals, levels, known(people, space.created_by)] as never,
      );
      await insertSpace(tx, space, key, acl as string, people);
      signal?.throwIfAborted();
    });
    report.spaces += 1;
  }
}

async function insertSpace(
  tx: Tx,
  space: V1Space,
  key: string,
  acl: string,
  people: ReadonlySet<string>,
): Promise<void> {
  const name = bounded(space.name, 200) ?? key;
  const description = Array.from(space.description).slice(0, 4000).join("");
  const icon = space.icon === null ? null : bounded(space.icon, 64);
  await tx.unsafe(
    "INSERT INTO omz.docs_spaces (id, key, name, description, icon, kind, acl_id, created_by, created_at, " +
      "updated_at) VALUES ($1, $2, $3, $4, $5, 'team', $6, $7, $8, $9)",
    [
      space.id,
      key,
      name,
      description,
      icon,
      acl,
      known(people, space.created_by),
      space.created_at,
      space.updated_at,
    ] as never,
  );
  await tx.unsafe(
    "INSERT INTO omz.docs_space_aliases (old_key, space_id) VALUES ($1, $2) ON CONFLICT (old_key) DO NOTHING",
    [space.key, space.id] as never,
  );
}

/**
 * The grants of a converted space: everyone edits an `everyone` space; a members-only space gives its members
 * and groups view (`read`) or edit (`write`). Its creator administers it. People that People does not list
 * are left out. Sorted by principal (a `BTreeMap`).
 */
async function spaceGrants(tx: Tx, space: V1Space, people: ReadonlySet<string>): Promise<[string, Level][]> {
  const grants = new Map<string, Level>();
  const grant = (principal: string, level: Level) => {
    const at = grants.get(principal);
    grants.set(principal, at === undefined ? level : Level.max(at, level));
  };
  if (space.visibility === "everyone") {
    grant("everyone", Level.Edit);
  } else {
    const members = await rows<{ person_id: string; level: string }>(
      tx,
      "SELECT person_id, level FROM omz.docs_v1_space_members WHERE space_id = $1",
      [space.id],
    );
    for (const { person_id: person, level } of members) {
      if (people.has(person)) {
        grant(`person:${person}`, plan.level(level));
      }
    }
    const groups = await rows<{ group_key: string; level: string }>(
      tx,
      "SELECT group_key, level FROM omz.docs_v1_space_groups WHERE space_id = $1",
      [space.id],
    );
    for (const { group_key: group, level } of groups) {
      const role = plan.roleKey(group);
      if (role !== null) {
        grant(role, plan.level(level));
      }
    }
  }
  if (people.has(space.created_by)) {
    grant(`person:${space.created_by}`, Level.Admin);
  }
  return [...grants.entries()].toSorted((a, b) => cmpStr(a[0], b[0]));
}

/**
 * For each v0.1 space, the `@name`s that named one person who could read it in v0.1: anyone in an `everyone`
 * space, else its creator and members. A name is a lower-case email address or its part before the `@`; a name
 * two such people share is left out, so its text stays text.
 */
async function names(pool: Sql): Promise<Map<string, Map<string, Person>>> {
  const found = (await pool
    .unsafe(
      "SELECT s.id, p.id, lower(p.email), p.name FROM omz.docs_v1_spaces s JOIN omz.people p " +
        "ON s.visibility = 'everyone' OR s.created_by = p.id OR EXISTS " +
        "(SELECT 1 FROM omz.docs_v1_space_members m WHERE m.space_id = s.id AND m.person_id = p.id)",
    )
    .values()) as unknown as [string, string, string, string][];
  const seen = new Map<string, Map<string, Person | null>>();
  for (const [space, id, email, name] of found) {
    const local = email.split("@")[0] ?? "";
    let named = seen.get(space);
    if (named === undefined) {
      named = new Map();
      seen.set(space, named);
    }
    for (const key of [email, local].filter((k) => k !== "")) {
      const at = named.get(key);
      if (at === undefined) {
        named.set(key, { id, name });
      } else if (at !== null && at.id !== id) {
        named.set(key, null);
      }
    }
  }
  const out = new Map<string, Map<string, Person>>();
  for (const [space, named] of seen) {
    const kept = new Map<string, Person>();
    for (const [k, p] of named) {
      if (p !== null) kept.set(k, p);
    }
    out.set(space, kept);
  }
  return out;
}

interface V1Shape {
  id: string;
  space_id: string;
  parent_id: string | null;
  position: number;
  trashed: boolean;
}

async function allPages(
  state: AppState,
  people: ReadonlySet<string>,
  report: Report,
  signal: AbortSignal | undefined,
): Promise<void> {
  const pool = state.db().sql;
  const named = await names(pool);
  const shapes: Shape[] = (
    await rows<V1Shape>(
      pool,
      "SELECT id, space_id, parent_id, position, deleted_at IS NOT NULL AS trashed FROM omz.docs_v1_pages",
    )
  ).map((s) => ({
    id: s.id,
    space_id: s.space_id,
    parent_id: s.parent_id,
    position: Number(s.position),
    trashed: s.trashed,
  }));
  const [order, placed] = plan.place(shapes);
  const done = new Set(await scalars<string>(pool, "SELECT id FROM omz.docs_pages WHERE id = ANY($1)", [order]));
  const todo = order.filter((id) => !done.has(id));
  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    await pool.begin(async (tx) => {
      for (const id of batch) {
        signal?.throwIfAborted();
        const at = placed.get(id);
        if (at !== undefined) {
          await page(state, tx as Tx, [id, at], [people, named], report, signal);
        }
      }
      signal?.throwIfAborted();
    });
  }
}

interface V1Page {
  id: string;
  space_id: string;
  title: string;
  /** The column's bytes, converted in the pool */
  content: Uint8Array;
  plain_text: string;
  created_by: string;
  updated_by: string;
  updated_at: string;
  version: number;
  deleted_at: string | null;
  acl_id: string | null;
  first_at: string | null;
}

async function page(
  state: AppState,
  tx: Tx,
  [id, at]: [string, Placed],
  [people, named]: [ReadonlySet<string>, Map<string, Map<string, Person>>],
  report: Report,
  signal: AbortSignal | undefined,
): Promise<void> {
  const [row] = (await rawRows(
    tx.unsafe(
    "SELECT p.id, p.space_id, p.title, p.content, p.plain_text, p.created_by, p.updated_by, p.updated_at, " +
      "p.version, p.deleted_at, s.acl_id, " +
      "(SELECT min(r.created_at) FROM omz.docs_v1_revisions r WHERE r.page_id = p.id) AS first_at " +
      "FROM omz.docs_v1_pages p LEFT JOIN omz.docs_spaces s ON s.id = p.space_id " +
      "WHERE p.id = $1 AND NOT EXISTS (SELECT 1 FROM omz.docs_pages d WHERE d.id = p.id)",
    [id],
    ),
    ["content"],
  )) as unknown as V1Page[];
  if (row === undefined) {
    return;
  }
  const acl = row.acl_id;
  if (acl === null) {
    return;
  }
  const saved = await files(state, tx, row.id, people);
  const refs: Refs = {
    files: new Map(saved.map((f) => [f.id, f.file])),
    names: new Map(named.get(row.space_id) ?? []),
  };
  // Conversion, `prepare` (a refused document falls back to its plain text), the Yjs state and the mentions run
  // in the blocking pool.
  const args = { content: row.content, refs, plain_text: row.plain_text };
  const converted = await pooled(utasks, "upgradePage", sizeOf(row.content, row.plain_text), args, { signal });
  if (converted.damaged) {
    report.damaged.push(row.id);
  }
  await insertPage(tx, row, [at, acl], converted, people);
  await tx.unsafe("INSERT INTO omz.docs_page_state (page_id, seq, state) VALUES ($1, 0, $2)", [
    row.id,
    converted.state,
  ] as never);
  await attach(tx, row.id, saved);
  report.attachments += saved.length;
  await mention(tx, [row.id, null], converted.mentions, known(people, row.updated_by));
  report.versions += await versions(tx, row.id, refs, people, signal);
  report.comments += await comments(tx, row.id, refs, people, signal);
  report.pages += 1;
}

/** The earlier of two chrono timestamps. */
function minTime(a: string, b: string): string {
  return timestampMicros(b) < timestampMicros(a) ? b : a;
}

async function insertPage(
  tx: Tx,
  row: V1Page,
  [at, acl]: [Placed, string],
  p: PageOut,
  people: ReadonlySet<string>,
): Promise<void> {
  const trashRoot = row.deleted_at === null ? null : (at.trash_root ?? row.id);
  const title = bounded(row.title, 500) ?? "";
  await tx.unsafe(
    "INSERT INTO omz.docs_pages (id, space_id, parent_id, position, title, acl_id, owner_id, created_by, " +
      "updated_by, content_rev, content_json, content_text, outline, edited_at, deleted_at, trash_root, " +
      "created_at, updated_at) " +
      "VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $13)",
    [
      row.id,
      row.space_id,
      at.parent_id,
      at.position,
      title,
      acl,
      known(people, row.created_by),
      known(people, row.updated_by),
      row.version,
      jsonb(tx, rawJson(p.json)),
      p.text,
      jsonb(tx, rawJson(p.outline)),
      row.updated_at,
      row.deleted_at,
      trashRoot,
      row.first_at === null ? row.updated_at : minTime(row.first_at, row.updated_at),
    ] as never,
  );
}

/** The active people of `ids` as mentioned on `page` (in its body, or in comment `comment`). */
async function mention(
  tx: Tx,
  [pageId, comment]: [string, string | null],
  ids: readonly string[],
  by: string | null,
): Promise<void> {
  await tx.unsafe(
    "INSERT INTO omz.docs_mentions (page_id, comment_id, person_id, mentioned_by) " +
      "SELECT $1, $2, p.id, $4 FROM omz.people p WHERE p.id = ANY($3) AND p.active ON CONFLICT DO NOTHING",
    [pageId, comment, [...ids], by] as never,
  );
}

interface V1Attachment {
  id: string;
  file_name: string;
  content_type: string;
  bytes: Uint8Array;
  uploaded_by: string;
  created_at: string;
}

/** A v0.1 attachment saved as a v0.2 file. */
interface Saved {
  id: string;
  file: string;
  name: string;
  mime: string;
  size: number;
  by: string | null;
  at: string;
}

/** Saves the bytes of every attachment of `page` in the configured store. */
async function files(state: AppState, tx: Tx, pageId: string, people: ReadonlySet<string>): Promise<Saved[]> {
  const list = await rows<V1Attachment>(
    tx,
    "SELECT id, file_name, content_type, bytes, uploaded_by, created_at FROM omz.docs_v1_attachments " +
      "WHERE page_id = $1 ORDER BY created_at, id",
    [pageId],
  );
  if (list.length === 0) {
    return [];
  }
  const store = BlobStore.of(state, await blobStore(tx));
  const saved: Saved[] = [];
  for (const row of list) {
    const bytes = new Uint8Array(row.bytes);
    const sum = await store.put(tx, bytes);
    const size = bytes.length;
    const by = known(people, row.uploaded_by);
    const [file] = await scalars<string>(
      tx,
      "INSERT INTO omz.docs_files (sha256, size_bytes, content_type, store, person_id, created_at) " +
        "VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
      [new Uint8Array(sum), size, row.content_type, StoreKind.name(store.kind()), by, row.created_at],
    );
    saved.push({
      id: row.id,
      file: file as string,
      name: bounded(row.file_name, 255) ?? "file",
      mime: row.content_type,
      size,
      by,
      at: row.created_at,
    });
  }
  return saved;
}

async function attach(tx: Tx, pageId: string, saved: readonly Saved[]): Promise<void> {
  for (const f of saved) {
    await tx.unsafe(
      "INSERT INTO omz.docs_page_attachments (id, page_id, blob_id, filename, mime, size_bytes, created_by, " +
        "created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)",
      [f.id, pageId, f.file, f.name, f.mime, f.size, f.by, f.at] as never,
    );
  }
}

interface V1Revision {
  version: number;
  title: string;
  /** The column's bytes, converted in the pool */
  content: Uint8Array;
  author_id: string;
  created_at: string;
}

/** Each v0.1 revision of `page` as an automatic version with the same number, author and time. */
async function versions(
  tx: Tx,
  pageId: string,
  refs: Refs,
  people: ReadonlySet<string>,
  signal: AbortSignal | undefined,
): Promise<number> {
  const list = (await rawRows(
    tx.unsafe(
      "SELECT version, title, content, author_id, created_at FROM omz.docs_v1_revisions " +
        "WHERE page_id = $1 ORDER BY version",
      [pageId],
    ),
    ["content"],
  )) as unknown as V1Revision[];
  let last = 0;
  for (const row of list) {
    const doc = await pooled(utasks, "upgradeVersion", row.content.byteLength, { content: row.content, refs }, { signal });
    await tx.unsafe(
      "INSERT INTO omz.docs_page_versions (page_id, number, kind, title, content_json, state, content_rev, " +
        "author_id, contributors, created_at) " +
        "VALUES ($1, $2, 'auto', $3, $4, $5, $6, $7, CASE WHEN $7::uuid IS NULL THEN '{}'::uuid[] ELSE ARRAY[$7::uuid] END, $8)",
      [
        pageId,
        row.version,
        bounded(row.title, 500) ?? "",
        jsonb(tx, rawJson(doc.json)),
        doc.state,
        row.version,
        known(people, row.author_id),
        row.created_at,
      ] as never,
    );
    last = Math.max(last, row.version);
  }
  if (last > 0) {
    await tx.unsafe("INSERT INTO omz.docs_page_version_counters (page_id, counter) VALUES ($1, $2)", [
      pageId,
      last,
    ] as never);
  }
  return list.length;
}

interface V1Comment {
  id: string;
  anchor_text: string | null;
  body: string;
  author_id: string;
  resolved: boolean;
  created_at: string;
}

/**
 * Each v0.1 comment of `page` as a page-level thread of its own; its quoted text is kept as the quote.
 * `@name` and `[@Name](person:<uuid>)` mentions become mention nodes.
 */
async function comments(
  tx: Tx,
  pageId: string,
  refs: Refs,
  people: ReadonlySet<string>,
  signal: AbortSignal | undefined,
): Promise<number> {
  const list = await rows<V1Comment>(
    tx,
    "SELECT id, anchor_text, body, author_id, resolved, created_at FROM omz.docs_v1_comments " +
      "WHERE page_id = $1 ORDER BY created_at, id",
    [pageId],
  );
  for (const row of list) {
    const doc = await pooled(utasks, "upgradeComment", row.body.length, { body: row.body, refs }, { signal });
    const author = known(people, row.author_id);
    const imported = author === null ? sortKeys({ source: "omz-v0.1", author_id: row.author_id }) : null;
    await tx.unsafe(
      "INSERT INTO omz.docs_comments (id, page_id, thread_id, kind, body_json, body_text, quote, resolved_at, " +
        "resolved_by, author_id, imported_from, created_at, updated_at) " +
        "VALUES ($1, $2, $1, 'page', $3, $4, $5, $6, $7, $8, $9, $10, $10)",
      [
        row.id,
        pageId,
        jsonb(tx, rawJson(doc.json)),
        doc.text,
        row.anchor_text === null ? null : bounded(row.anchor_text, 4000),
        row.resolved ? row.created_at : null,
        row.resolved ? author : null,
        author,
        imported === null ? null : jsonb(tx, imported),
        row.created_at,
      ] as never,
    );
    await mention(tx, [pageId, row.id], doc.mentions, author);
  }
  return list.length;
}

interface V1Template {
  id: string;
  space_id: string;
  title: string;
  description: string;
  /** The column's bytes, converted in the pool */
  content: Uint8Array;
  created_by: string;
  created_at: string;
}

/** Each v0.1 template as a template of its converted space. */
async function templates(pool: Sql, signal: AbortSignal | undefined): Promise<number> {
  const list = (await rawRows(
    pool.unsafe(
      "SELECT t.id, t.space_id, t.title, t.description, t.content, t.created_by, t.created_at " +
        "FROM omz.docs_v1_templates t " +
        "WHERE EXISTS (SELECT 1 FROM omz.docs_spaces s WHERE s.id = t.space_id) " +
        "AND NOT EXISTS (SELECT 1 FROM omz.docs_templates d WHERE d.id = t.id)",
    ),
    ["content"],
  )) as unknown as V1Template[];
  await pool.begin(async (t) => {
    const tx = t as Tx;
    for (const row of list) {
      signal?.throwIfAborted();
      const args = { content: row.content, refs: content.emptyRefs() };
      const json = await pooled(utasks, "upgradeTemplate", row.content.byteLength, args, { signal });
      await tx.unsafe(
        "INSERT INTO omz.docs_templates (id, space_id, name, description, content_json, created_by, created_at, " +
          "updated_at) " +
          "SELECT $1, $2, $3, $4, $5, (SELECT p.id FROM omz.people p WHERE p.id = $6), $7, $7",
        [
          row.id,
          row.space_id,
          bounded(row.title, 200) ?? "Untitled",
          Array.from(row.description).slice(0, 2000).join(""),
          jsonb(tx, rawJson(json)),
          row.created_by,
          row.created_at,
        ] as never,
      );
    }
  });
  return list.length;
}

/** v0.1 favorites as page stars of people People still lists. */
async function stars(pool: Sql): Promise<number> {
  const done = await pool.unsafe(
    "INSERT INTO omz.docs_stars (person_id, target_kind, target_id, created_at) " +
      "SELECT f.person_id, 'page', f.page_id, f.created_at FROM omz.docs_v1_favorites f " +
      "JOIN omz.people p ON p.id = f.person_id JOIN omz.docs_pages d ON d.id = f.page_id " +
      "ON CONFLICT DO NOTHING",
  );
  return done.count;
}

/** v0.1 recent views as visits. */
async function visits(pool: Sql): Promise<number> {
  const done = await pool.unsafe(
    "INSERT INTO omz.docs_visits (person_id, page_id, visited_at) " +
      "SELECT r.person_id, r.page_id, r.viewed_at FROM omz.docs_v1_recent_views r " +
      "JOIN omz.people p ON p.id = r.person_id JOIN omz.docs_pages d ON d.id = r.page_id " +
      "ON CONFLICT DO NOTHING",
  );
  return done.count;
}
