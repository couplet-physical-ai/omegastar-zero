/**
 * Labels: label lists with visible counts, pages by label, and set, add or remove a page's labels. Counts and page
 * lists are filtered by access in SQL, so a label used only on pages the caller cannot view is never listed.
 */
import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";

import {
  type AppState,
  json,
  type ListQuery,
  MAX_UUID,
  type OmzEnv,
  OmzError,
  Page,
  pathTuple,
  readJson,
  serde,
} from "../../../../core/index.ts";
import { Caller, Level } from "../../caller.ts";
import { pageForUpdateIn } from "../../db/acl.ts";
import { audit, begin, type Tx } from "../../db/index.ts";
import { pathString, pathUuid } from "../../http.ts";
import { likeEscape } from "../../principals.ts";
import { LabelFilter, Paged, stringKey, uuidKey } from "./query.ts";

export { LabelFilter, Paged } from "./query.ts";

/** Most labels one page carries. */
export const MAX_LABELS = 100;
/** Longest label, in characters. */
export const MAX_LABEL_CHARS = 64;
/** Visible pages counted per label in `GET /api/v1/docs/labels`; more reads as `count_capped`. */
export const COUNT_CAP = 100;

export interface LabelCount {
  name: string;
  /** Pages with the label that you can view, at most 100 */
  count: number;
  /** More than 100 such pages (show "100+") */
  count_capped: boolean;
}

export interface LabelsIn {
  /** The page's new labels (replaces them); trimmed, lower-cased, `^[^\s,]{1,64}$`, at most 100 */
  labels: string[];
}

export interface LabelIn {
  name: string;
}

export interface LabelsOut {
  /** The page's labels, sorted */
  labels: string[];
}

/** A page in a list: where it lives and when its content last changed. */
export interface PageRef {
  id: string;
  title: string;
  icon: string | null;
  space_key: string;
  parent_id: string | null;
  status: string;
  edited_at: string;
}

/** One page of [`PageRef`]s. */
export interface PageRefs {
  items: PageRef[];
  next_cursor: string | null;
}

/** One page of [`LabelCount`]s. */
export interface LabelCounts {
  items: LabelCount[];
  next_cursor: string | null;
}

/** `struct LabelsIn` (`deny_unknown_fields`). */
export const LABELS_IN = serde(z.strictObject({ labels: z.array(z.string()) }), { name: "LabelsIn" });
/** `struct LabelIn` (`deny_unknown_fields`). */
export const LABEL_IN = serde(z.strictObject({ name: z.string() }), { name: "LabelIn" });

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/docs/labels", (c) => labelsGet(c, state));
  app.get("/api/v1/docs/labels/:name/pages", (c) => labelPagesGet(c, state));
  app.put("/api/v1/docs/pages/:id/labels", (c) => labelsPut(c, state));
  app.post("/api/v1/docs/pages/:id/labels", (c) => labelPost(c, state));
  app.delete("/api/v1/docs/pages/:id/labels/:name", (c) => labelDelete(c, state));
  return app;
}

/** `GET /api/v1/docs/labels` (`docs.labels_list`). */
export async function labelsGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const paged = Paged.fromQuery(c);
  const filter = LabelFilter.fromQuery(c);
  caller.read();
  return json(c, await labels(state, caller, Paged.into(paged), filter), 200);
}

/** `GET /api/v1/docs/labels/{name}/pages` (`docs.label_pages`). */
export async function labelPagesGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const name = pathString(c, "name");
  const paged = Paged.fromQuery(c);
  caller.read();
  return json(c, await labelPages(state, caller, name, Paged.into(paged)), 200);
}

/** `PUT /api/v1/docs/pages/{id}/labels` (`docs.page_labels_set`). */
export async function labelsPut(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const body: LabelsIn = await readJson(c, LABELS_IN);
  caller.write();
  const wanted = normalizeAll(body.labels);
  return json(c, await write(state, caller, id, { kind: "Replace", names: wanted }), 200);
}

/** `POST /api/v1/docs/pages/{id}/labels` (`docs.page_labels_add`). */
export async function labelPost(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const body: LabelIn = await readJson(c, LABEL_IN);
  caller.write();
  const name = normalize(body.name);
  return json(c, await write(state, caller, id, { kind: "Add", name }), 200);
}

/** `DELETE /api/v1/docs/pages/{id}/labels/{name}` (`docs.page_label_remove`). */
export async function labelDelete(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const [id, raw] = pathTuple(c, [
    ["id", "uuid"],
    ["name", "string"],
  ] as const);
  caller.write();
  const name = normalize(raw);
  return json(c, await write(state, caller, id, { kind: "Remove", name }), 200);
}

/** Labels by name with visible counts capped at [`COUNT_CAP`]; a label with no visible page is left out. */
export async function labels(
  state: AppState,
  caller: Caller,
  list: ListQuery,
  filter: LabelFilter,
): Promise<LabelCounts> {
  const after = list.cursorKey(stringKey) ?? "";
  const prefix = filter.q === null ? "" : filter.q.trim();
  const rows = (await state.db().sql.unsafe(
      "SELECT l.name, c.n FROM omz.docs_labels l CROSS JOIN LATERAL ( \
SELECT count(*) AS n FROM (SELECT 1 FROM omz.docs_page_labels pl \
JOIN omz.docs_pages p ON p.id = pl.page_id JOIN omz.docs_spaces s ON s.id = p.space_id \
LEFT JOIN omz.docs_acl_levels($1) m ON m.acl_id = p.acl_id \
LEFT JOIN omz.docs_acl_levels($1) sl ON sl.acl_id = s.acl_id \
WHERE pl.label_id = l.id AND p.deleted_at IS NULL AND s.deleted_at IS NULL \
AND ($2 OR m.level IS NOT NULL OR sl.level = 4) AND (s.shared OR s.owner_id = $3) \
LIMIT $4) v) c \
WHERE l.name > $5 AND l.name LIKE $6 || '%' AND c.n > 0 \
ORDER BY l.name LIMIT $7",
      [
        [...caller.keys()],
        caller.superAdmin(),
        caller.personId(),
        COUNT_CAP + 1,
        after,
        likeEscape(prefix.toLowerCase()),
        list.fetch(),
      ],
    )) as unknown as { name: string; n: number }[];
  const pairs: [string, number][] = rows.map((row) => [row.name, Number(row.n)]);
  const page = Page.fromRows(pairs, list, ([name]) => name);
  return {
    items: page.items.map(([name, n]) => ({
      name,
      count: Math.min(n, COUNT_CAP),
      count_capped: n > COUNT_CAP,
    })),
    next_cursor: page.next_cursor,
  };
}

/** Visible pages labelled `name`, newest page first. */
export async function labelPages(state: AppState, caller: Caller, name: string, list: ListQuery): Promise<PageRefs> {
  const before = list.cursorKey(uuidKey) ?? MAX_UUID;
  const rows = (await state.db().sql.unsafe(
      `SELECT ${PAGE_REF} FROM omz.docs_labels l \
JOIN omz.docs_page_labels pl ON pl.label_id = l.id \
JOIN omz.docs_pages p ON p.id = pl.page_id JOIN omz.docs_spaces s ON s.id = p.space_id \
${VISIBLE_JOINS} \
WHERE l.name = $3 AND pl.page_id < $4 AND ${VISIBLE} \
ORDER BY pl.page_id DESC LIMIT $5`,
      [
        [...caller.keys()],
        caller.superAdmin(),
        name.trim().toLowerCase(),
        before,
        list.fetch(),
        caller.personId(),
      ],
    )) as unknown as PageRef[];
  const page = Page.fromRows(rows.map(pageRef), list, (row) => row.id);
  return { items: page.items, next_cursor: page.next_cursor };
}

/** A [`PageRef`] row with its fields in struct order. */
export function pageRef(row: PageRef): PageRef {
  return {
    id: row.id,
    title: row.title,
    icon: row.icon ?? null,
    space_key: row.space_key,
    parent_id: row.parent_id ?? null,
    status: row.status,
    edited_at: row.edited_at,
  };
}

/** The [`PageRef`] columns of `p` in space `s`. */
export const PAGE_REF = "p.id, p.title, p.icon, s.key AS space_key, p.parent_id, p.status, p.edited_at";
/** Joins `m` (page level) and `sl` (space level) for caller keys `$1`. */
export const VISIBLE_JOINS =
  "LEFT JOIN omz.docs_acl_levels($1) m ON m.acl_id = p.acl_id \
LEFT JOIN omz.docs_acl_levels($1) sl ON sl.acl_id = s.acl_id";
/** `p` is live and the caller (keys `$1`, server admin `$2`, person `$6`) can view it. */
export const VISIBLE =
  "p.deleted_at IS NULL AND s.deleted_at IS NULL \
AND ($2 OR m.level IS NOT NULL OR sl.level = 4) AND (s.shared OR s.owner_id = $6)";

type Change = { kind: "Replace"; names: string[] } | { kind: "Add"; name: string } | { kind: "Remove"; name: string };

// One transaction, access decided with the page row held. Adding or removing nothing writes no audit row.
async function write(state: AppState, caller: Caller, id: string, change: Change): Promise<LabelsOut> {
  return await begin(state, async (tx) => {
    const access = await pageForUpdateIn(tx, caller, id);
    access.require(Level.Edit);
    const [added, removed] = await apply(tx, caller, id, change);
    const now = await current(tx, id);
    if (now.length > MAX_LABELS) {
      throw tooMany();
    }
    if (added + removed > 0) {
      await audit(tx, caller, "docs.page_labels_changed", `page:${id}`, { added, removed });
    }
    return { labels: now };
  });
}

async function apply(tx: Tx, caller: Caller, page: string, change: Change): Promise<[number, number]> {
  switch (change.kind) {
    case "Replace": {
      const removed = await unlink(tx, page, change.names, "Others");
      return [await link(tx, caller, page, change.names), removed];
    }
    case "Add":
      return [await link(tx, caller, page, [change.name]), 0];
    case "Remove":
      return [0, await unlink(tx, page, [change.name], "Named")];
  }
}

async function link(tx: Tx, caller: Caller, page: string, names: string[]): Promise<number> {
  await tx.unsafe(
    "INSERT INTO omz.docs_labels (name) SELECT unnest($1::text[]) ON CONFLICT (name) DO NOTHING",
    [names],
  );
  const done = await tx.unsafe(
    "INSERT INTO omz.docs_page_labels (page_id, label_id, added_by) \
SELECT $1, l.id, $3 FROM omz.docs_labels l WHERE l.name = ANY($2) ON CONFLICT DO NOTHING",
    [page, names, caller.personId()],
  );
  return done.count;
}

/** Deletes the page's labels named in `names`, or every label not named. */
type Unlink = "Named" | "Others";

async function unlink(tx: Tx, page: string, names: string[], which: Unlink): Promise<number> {
  const others = which === "Others";
  const done = await tx.unsafe(
    "DELETE FROM omz.docs_page_labels pl USING omz.docs_labels l \
WHERE pl.label_id = l.id AND pl.page_id = $1 AND (l.name = ANY($2)) <> $3",
    [page, names, others],
  );
  return done.count;
}

async function current(tx: Tx, page: string): Promise<string[]> {
  const rows = (await tx.unsafe(
    "SELECT l.name FROM omz.docs_page_labels pl JOIN omz.docs_labels l ON l.id = pl.label_id \
WHERE pl.page_id = $1 ORDER BY l.name",
    [page],
  )) as unknown as { name: string }[];
  return rows.map((row) => row.name);
}

/** A label as stored: trimmed and lower-cased, 1 to 64 characters, no whitespace, comma or control character. */
export function normalize(raw: string): string {
  const name = raw.trim().toLowerCase();
  const chars = [...name];
  const len = chars.length;
  if (len === 0 || len > MAX_LABEL_CHARS || /[\s\p{Cc},]/u.test(name)) {
    throw invalid();
  }
  return name;
}

/** Rust's `str` ordering: by UTF-8 bytes (code points), not UTF-16 units. */
function byCodePoint(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i += 1) {
    const d = (x[i]?.codePointAt(0) ?? 0) - (y[i]?.codePointAt(0) ?? 0);
    if (d !== 0) {
      return d;
    }
  }
  return x.length - y.length;
}

/** Every label normalized, sorted and deduplicated; more than [`MAX_LABELS`] is refused. */
export function normalizeAll(raw: string[]): string[] {
  const names = raw.map((name) => normalize(name));
  names.sort(byCodePoint);
  const deduped = names.filter((name, i) => i === 0 || names[i - 1] !== name);
  if (deduped.length > MAX_LABELS) {
    throw tooMany();
  }
  return deduped;
}

function invalid(): OmzError {
  return OmzError.domain(
    400,
    "docs_label_invalid",
    "labels are 1-64 characters with no whitespace, commas or control characters",
    'Use something like "release-notes".',
  );
}

function tooMany(): OmzError {
  return OmzError.domain(
    400,
    "docs_label_invalid",
    `a page carries at most ${MAX_LABELS} labels`,
    "Remove labels first (DELETE /api/v1/docs/pages/{id}/labels/{name}), or send fewer.",
  );
}
