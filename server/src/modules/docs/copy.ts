/**
 * `docs.page_copy`: a page, optionally with its visible subtree, copied to a destination. Copies get new ids,
 * start from the source's stored document and inherit the destination's access, unless that would let more
 * people read a copied page (`widen`). Every decision is taken under the tree locks of both spaces.
 */
import { Hono, type Context } from "hono";
import { z } from "zod";

import { NIL_UUID, OmzError, newId, json, jsonBody, rawJson, serde, type AppState, type OmzEnv } from "../../core/index.ts";

import { Caller, Level } from "./caller.ts";
import * as acl from "./db/acl.ts";
import { audit, nullableUuid, serdeUuid, type Tx } from "./db/index.ts";
import { levelRequired, spaceNotFound } from "./error.ts";
import * as events from "./events.ts";
import { pathUuid } from "./http.ts";
import { MAX_COPY, MAX_DEPTH, MAX_TITLE } from "./limits.ts";
import { type Placement, placementIn, slot } from "./moves.ts";
import { beginSpace, busy, fitsUnder } from "./moves/lock.ts";
import * as pageReads from "./page_reads.ts";
import type { PageSummary } from "./page_reads.ts";
import { tasks as ctasks } from "./blocking_copy.ts";
import { pooled, rawRows } from "./offload.ts";
import { type Prepared, insertRow } from "./pages.ts";

export { attachmentIds, remapped } from "./blocking_copy.ts";
import * as widen from "./widen.ts";
import { Audience, type Readers } from "./widen.ts";

async function rows<T>(tx: Tx, sql: string, params: unknown[]): Promise<T[]> {
  return (await tx.unsafe(sql, params as never[])) as unknown as T[];
}

/** `struct CopyIn` (`deny_unknown_fields`) as the body arrives, serde defaults filled in. */
export const CopyInSchema = serde(
  z.strictObject({
    /** Destination space (default: the source's). */
    space_key: z.string().nullish(),
    /**
     * Destination parent; null = the top level. Absent with no `space_key`: right after the source
     * (`#[serde(default, deserialize_with = "present")] Option<Option<Uuid>>`).
     */
    parent_id: nullableUuid(),
    after_id: serdeUuid().nullish(),
    before_id: serdeUuid().nullish(),
    /** Default "Copy of <title>". */
    title: z.string().nullish(),
    /** Copy the pages under it that you can view (default false). */
    include_children: z.boolean().default(false),
    /** Default true. */
    include_attachments: z.boolean().default(true),
    /** Default true. */
    include_labels: z.boolean().default(true),
    /** Copy even though more people could read it than a copied page (needs admin on those pages). */
    widen: z.boolean().default(false),
    /** Run every check except widen and answer 200 {"widens"} without writing. */
    dry_run: z.boolean().default(false),
  }),
  { name: "CopyIn" },
);

/** A copy request. `parent_id` undefined = absent, null = the top level. */
export interface CopyIn {
  space_key: string | null;
  parent_id: string | null | undefined;
  after_id: string | null;
  before_id: string | null;
  title: string | null;
  include_children: boolean;
  include_attachments: boolean;
  include_labels: boolean;
  widen: boolean;
  dry_run: boolean;
}

/** `CopyIn` from its parsed body, serde defaults filled in. */
export function copyIn(v: z.output<typeof CopyInSchema>): CopyIn {
  return {
    space_key: v.space_key ?? null,
    parent_id: v.parent_id,
    after_id: v.after_id ?? null,
    before_id: v.before_id ?? null,
    title: v.title ?? null,
    include_children: v.include_children,
    include_attachments: v.include_attachments,
    include_labels: v.include_labels,
    widen: v.widen,
    dry_run: v.dry_run,
  };
}

/** What a dry run found. */
export interface Widens {
  /** The copy would let more people read a copied page than that page does. */
  widens: boolean;
}

/** A copy's answer: the new root (201), or a dry run's finding (200). */
export type CopyOut = PageSummary | Widens;

function tooLarge(): OmzError {
  return OmzError.domain(
    413,
    "docs_too_large",
    `a copy holds at most ${MAX_COPY} pages`,
    "Copy a smaller subtree, or copy without include_children and then copy its children one by one.",
  );
}

function refused(): OmzError {
  return widen.refused(
    "docs_copy_widens",
    "copy",
    "An admin of the page can send widen: true to copy it anyway, or copy it somewhere as restricted.",
  );
}

function moved(): OmzError {
  return OmzError.conflict(
    "docs_page_moved",
    "the page moved to another space while it was being copied; copy it again",
  );
}

/** `docs.page_copy`: copy a page, optionally with its subtree. */
export async function pageCopy(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const b = copyIn(await jsonBody(c, CopyInSchema));
  caller.write();
  if (b.title !== null && [...b.title.trim()].length > MAX_TITLE) {
    throw OmzError.field("docs_text_too_long", "title", "Use at most 500 characters");
  }
  const a = await acl.page(state, caller, id);
  const beside = b.parent_id === undefined && b.space_key === null;
  const parent = beside ? (await pageReads.summary(state, caller, id)).parent_id : (b.parent_id ?? null);
  const key = b.space_key ?? a.space_key;
  const after = beside && b.after_id === null && b.before_id === null && parent === a.parent_id ? id : b.after_id;
  const job: Job = {
    source: id,
    source_space: a.space_id,
    key,
    parent,
    neighbours: [after, b.before_id],
  };
  let root: string | null;
  try {
    root = await commit(state, caller, job, b, c.req.raw.signal);
  } catch (e) {
    throw busy(e);
  }
  if (root !== null) {
    await events.publishTreeOf(state, root, "created");
    const page: CopyOut = await pageReads.summary(state, caller, root);
    return json(c, page, 201);
  }
  let widens: boolean;
  try {
    widens = await commitDry(state, caller, job, b, c.req.raw.signal);
  } catch (e) {
    throw busy(e);
  }
  const out: CopyOut = { widens };
  return json(c, out, 200);
}

interface Job {
  source: string;
  source_space: string;
  key: string;
  parent: string | null;
  neighbours: [string | null, string | null];
}

interface SourceRow {
  id: string;
  parent_id: string | null;
  position: string;
  title: string;
  icon: string | null;
  width: string;
  /** The column's bytes, parsed in the blocking pool */
  content_json: Uint8Array;
  cover_blob_id: string | null;
  cover_position: number;
  depth: number;
  acl_id: string;
  acl_level: number;
}

interface Checked {
  at: Placement;
  rows: SourceRow[];
  widens: boolean;
}

async function checked(tx: Tx, c: Caller, space: acl.SpaceAccess, job: Job, b: CopyIn): Promise<Checked> {
  const src = await acl.pageIn(tx, c, job.source);
  if (src.space_id !== job.source_space) {
    throw moved();
  }
  const at = await placementIn(tx, c, space, job.parent);
  const found = await sources(tx, c, job.source, src.sees_all, b.include_children);
  if (found.length > MAX_COPY) {
    throw tooLarge();
  }
  await fitsUnder(
    tx,
    at.parent_id,
    found.reduce((m, r) => Math.max(m, r.depth), 0),
  );
  const wide = await widening(tx, src, at, found);
  const rootAdmin = src.sees_all || src.level === Level.Admin;
  const admin =
    rootAdmin && found.every((r) => src.sees_all || r.acl_level >= 4 || !wide.includes(r.acl_id))
      ? null
      : levelRequired(Level.Admin);
  if (!b.dry_run) {
    widen.allow(admin, wide.length > 0, b.widen, refused());
  }
  return { at, rows: found, widens: wide.length > 0 };
}

async function commit(state: AppState, c: Caller, job: Job, b: CopyIn, signal: AbortSignal): Promise<string | null> {
  if (b.dry_run) {
    return null;
  }
  return await beginSpace(
    state,
    c,
    job.key,
    job.source_space,
    async (tx, space) => {
      const ch = await checked(tx, c, space, job, b);
      const position = await slot(tx, c, ch.at, job.neighbours, null);
      return await write(tx, c, ch, position, b, signal);
    },
    signal,
  );
}

/** A private sentinel: the dry run's transaction ends in a rollback (`tx.rollback()`), never a commit. */
class DryRun extends Error {
  constructor(readonly widens: boolean) {
    super("docs copy dry run: roll back");
  }
}

async function commitDry(state: AppState, c: Caller, job: Job, b: CopyIn, signal: AbortSignal): Promise<boolean> {
  try {
    await beginSpace(
      state,
      c,
      job.key,
      job.source_space,
      async (tx, space) => {
        const ch = await checked(tx, c, space, job, b);
        await slot(tx, c, ch.at, job.neighbours, null);
        throw new DryRun(ch.widens);
      },
      signal,
    );
  } catch (e) {
    if (e instanceof DryRun) {
      return e.widens;
    }
    throw e;
  }
  return false;
}

async function sources(
  tx: Tx,
  c: Caller,
  root: string,
  seesAll: boolean,
  children: boolean,
): Promise<SourceRow[]> {
  return (await rawRows(
    tx.unsafe(
    "WITH RECURSIVE down AS ( SELECT $1::uuid AS id, 0 AS depth UNION ALL SELECT p.id, down.depth + 1 FROM omz.docs_pages p JOIN down ON p.parent_id = down.id LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id WHERE $4 AND p.deleted_at IS NULL AND ($3 OR m.level IS NOT NULL) AND down.depth < $6) SELECT p.id, p.parent_id, p.position, p.title, p.icon, p.width, p.content_json, p.cover_blob_id, p.cover_position, down.depth, p.acl_id, coalesce((SELECT l.level FROM omz.docs_acl_levels($2) l WHERE l.acl_id = p.acl_id), 0)::int2 AS acl_level FROM down JOIN omz.docs_pages p ON p.id = down.id ORDER BY down.depth, p.position, p.id LIMIT $5",
    [root, c.keys(), seesAll, children, MAX_COPY + 1, MAX_DEPTH] as never[],
    ),
    ["content_json"],
  )) as unknown as SourceRow[];
}

async function widening(tx: Tx, src: acl.PageAccess, at: Placement, found: SourceRow[]): Promise<string[]> {
  const srcSpace = await spaceAcl(tx, src.space_id);
  const dstSpace = await spaceAcl(tx, at.space_id);
  const acls = [...new Set(found.map((r) => r.acl_id))].toSorted();
  const held = [...acls, srcSpace, at.acl_id, dstSpace];
  await acl.holdAcls(tx, held);
  const from: Readers[] = acls.map((aclId) => ({ acl_id: aclId, space_acl: srcSpace }));
  const to = Audience.Readers({ acl_id: at.acl_id, space_acl: dstSpace });
  const wide = await widen.widening(tx, from, to);
  return wide.map((r) => r.acl_id);
}

async function spaceAcl(tx: Tx, id: string): Promise<string> {
  const r = await widen.spaceReaders(tx, id);
  if (r === null) {
    throw spaceNotFound();
  }
  return r.space_acl;
}

/** The root's title: the given one, else "Copy of <title>" cut to 500 characters. */
export function rootTitle(given: string | null, source: string): string {
  const t = given === null ? "" : given.trim();
  if (given !== null && t !== "") {
    return t;
  }
  return [...`Copy of ${source.trim()}`].slice(0, MAX_TITLE).join("").trimEnd();
}

async function write(
  tx: Tx,
  c: Caller,
  ch: Checked,
  rootPosition: string,
  b: CopyIn,
  signal: AbortSignal,
): Promise<string> {
  const ids = new Map<string, string>(ch.rows.map((r) => [r.id, newId()]));
  const attachments = b.include_attachments ? await attachmentPlan(tx, ids) : [];
  const remap = new Map<string, string>(attachments.map((x) => [x[0], x[1]]));
  let root: [string, string] | null = null;
  for (const [i, r] of ch.rows.entries()) {
    const next = ids.get(r.id) ?? newId();
    let parent: string | null;
    let position: string;
    let title: string;
    if (i === 0) {
      root = [r.id, next];
      parent = ch.at.parent_id;
      position = rootPosition;
      title = rootTitle(b.title, r.title);
    } else {
      parent = r.parent_id === null ? null : (ids.get(r.parent_id) ?? null);
      position = r.position;
      title = r.title;
    }
    // `lenient`, `remapped` and `prepare` in the blocking pool (a copy reads up to MAX_COPY whole pages).
    const args = { content: r.content_json, remap };
    const made = await pooled(ctasks, "copyPage", r.content_json.byteLength, args, { signal });
    const at: Placement = { ...ch.at, parent_id: parent };
    const p: Prepared = { json: rawJson(made.json), text: made.text, outline: rawJson(made.outline) };
    await insertRow(tx, c, at, [next, title, r.icon, r.width, position], p);
    if (r.cover_blob_id !== null && b.include_attachments) {
      await tx.unsafe("UPDATE omz.docs_pages SET cover_blob_id = $2, cover_position = $3 WHERE id = $1", [
        next,
        r.cover_blob_id,
        r.cover_position,
      ]);
    }
  }
  const nAttachments = await copyAttachments(tx, c, attachments);
  const labels = b.include_labels ? await copyLabels(tx, c, ids) : 0;
  const [from, made] = root ?? [NIL_UUID, NIL_UUID];
  await audit(tx, c, "docs.page_copied", `page:${made}`, {
    attachments: nAttachments,
    labels,
    pages: ch.rows.length,
    source_id: from,
  });
  return made;
}

async function attachmentPlan(tx: Tx, pages: Map<string, string>): Promise<[string, string, string][]> {
  const from = [...pages.keys()];
  const found = await rows<{ id: string; page_id: string }>(
    tx,
    "SELECT id, page_id FROM omz.docs_page_attachments WHERE page_id = ANY($1) AND deleted_at IS NULL ORDER BY id",
    [from],
  );
  const out: [string, string, string][] = [];
  for (const r of found) {
    const p = pages.get(r.page_id);
    if (p !== undefined) {
      out.push([r.id, newId(), p]);
    }
  }
  return out;
}

async function copyAttachments(tx: Tx, c: Caller, plan: [string, string, string][]): Promise<number> {
  const done = await tx.unsafe(
    "INSERT INTO omz.docs_page_attachments (id, page_id, blob_id, filename, mime, size_bytes, width, height, created_by, api_key_id, via_agent) SELECT m.new, m.page, a.blob_id, a.filename, a.mime, a.size_bytes, a.width, a.height, $4, $5, $6 FROM unnest($1::uuid[], $2::uuid[], $3::uuid[]) AS m(old, new, page) JOIN omz.docs_page_attachments a ON a.id = m.old ON CONFLICT (page_id, blob_id) DO NOTHING",
    [
      plan.map((r) => r[0]),
      plan.map((r) => r[1]),
      plan.map((r) => r[2]),
      c.personId(),
      c.apiKeyId(),
      c.viaAgent(),
    ] as never[],
  );
  return done.count;
}

async function copyLabels(tx: Tx, c: Caller, ids: Map<string, string>): Promise<number> {
  const from = [...ids.keys()];
  const next = from.flatMap((f) => {
    const n = ids.get(f);
    return n === undefined ? [] : [n];
  });
  const done = await tx.unsafe(
    "INSERT INTO omz.docs_page_labels (page_id, label_id, added_by) SELECT m.new, l.label_id, $3 FROM unnest($1::uuid[], $2::uuid[]) AS m(old, new) JOIN omz.docs_page_labels l ON l.page_id = m.old ON CONFLICT DO NOTHING",
    [from, next, c.personId()] as never[],
  );
  return done.count;
}

/** The copy route. */
export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.post("/api/v1/docs/pages/:id/copy", (c) => pageCopy(c, state));
  return app;
}
