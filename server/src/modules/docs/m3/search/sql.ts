/**
 * The search statements, in one read-only snapshot under a statement timeout.
 * They read the caller's access keys, then the visible candidates (words, else title typos),
 * then the ranked page with highlights.
 *
 * Candidates come from an index (migration 8011).
 * It is probed once per group of access keys,
 * and its value holds each page's words or title trigrams plus its access lexemes, so hidden pages are never read.
 * Without `pg_trgm` the typo stage is a plain title match over the pages the same keys reach.
 * With a query embedding (pgvector, migration 8020) each candidate's score adds 0.3 times its cosine similarity.
 */

import { type AppState, type Executor, logger, OmzError, type Reserved, sqlState } from "../../../../core/index.ts";

import type { Caller } from "../../caller.ts";
import { likeEscape } from "../../principals.ts";
import type { Meaning } from "./embed.ts";
import type { Plan } from "./params.ts";

const log = logger("omz_docs::m3::search::sql");

/** Most word matches one search ranks; past it the response says `partial`. */
export const CANDIDATE_CAP = 5000;
/** Most typo candidates one search ranks; past it the response says `partial`. */
export const TYPO_CAP = 500;
/** Bound on each search statement; past it the answer is 503 `docs_search_busy`. */
export const STATEMENT_TIMEOUT = "2s";

// The oid of `text`, for binds the statement may not use (PostgreSQL cannot infer their type).
const TEXT_OID = 25;

/** How the database matches title typos. */
export class Trigrams {
  private constructor(
    /** `pg_trgm`'s (quoted) schema, with the title trigram index of migration 8011; `null` = `Ilike`. */
    readonly schema: string | null,
  ) {}

  /** `pg_trgm`, installed in this (quoted) schema, with the title trigram index of migration 8011. */
  static Schema(schema: string): Trigrams {
    return new Trigrams(schema);
  }

  /** No `pg_trgm`: titles containing the text. */
  static readonly Ilike: Trigrams = new Trigrams(null);

  name(): string {
    return this.schema === null ? "ilike" : "trigram";
  }

  equals(other: Trigrams): boolean {
    return this.schema === other.schema;
  }

  /** What this database offers, read from `pg_extension` and the migrated objects. */
  static async detect(conn: Executor): Promise<Trigrams> {
    const rows = (await conn
      .unsafe(
        "SELECT quote_ident(omz.docs_trgm_schema()), " +
          "to_regprocedure('omz.docs_title_trigrams(text,uuid,uuid)') IS NOT NULL",
      )
      .values()) as unknown as [string | null, boolean][];
    const [schema, indexed] = rows[0] ?? [null, false];
    return schema !== null && indexed ? Trigrams.Schema(schema) : Trigrams.Ilike;
  }
}

/** One ranked hit; `*_marked` carry `ts_headline`'s sentinels. */
export interface Row {
  id: string;
  score: number;
  title: string;
  icon: string | null;
  space_key: string;
  space_name: string;
  parent_id: string | null;
  status: string;
  edited_at: string;
  created_by: string | null;
  title_marked: string;
  body_marked: string;
  matched: string;
}

/** Up to `limit + 1` ranked rows and whether candidates were cut at a cap. */
export interface Found {
  rows: Row[];
  partial: boolean;
  trigrams: Trigrams;
}

export interface Cand {
  id: string;
  score: number;
}

/** The caller's access keys, sorted, so a capped candidate list repeats across the pages of one search. */
interface Keys {
  /** Every access list the caller holds a grant on (none for a server admin), deleted spaces' lists left out */
  acls: string[];
  /** Spaces the caller administers (every live space for a server admin) */
  spaces: string[];
  /** Live spaces the search may return pages from (all, or those named by `space=`) */
  live: string[];
}

type Conn = Reserved;

/**
 * Runs `query` unless `signal` aborts the request. Cancelling the query prevents it from outliving its handler.
 */
export function cancellable<T>(query: Promise<T> & { cancel?: () => void }, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return query;
  // A postgres.js query starts when awaited: one never awaited never runs.
  if (signal.aborted) return Promise.reject(signal.reason);
  const cancel = () => query.cancel?.();
  signal.addEventListener("abort", cancel, { once: true });
  return query.finally(() => signal.removeEventListener("abort", cancel));
}

export async function run(
  state: AppState,
  caller: Caller,
  plan: Plan,
  meaning: Meaning | null,
  signal?: AbortSignal,
): Promise<Found> {
  const conn = (await state.db().sql.reserve()) as unknown as Conn;
  let open = false;
  try {
    signal?.throwIfAborted();
    await bounded(conn);
    open = true;
    let found: Found;
    try {
      found = await search(conn, caller, plan, meaning, signal);
    } catch (error) {
      // A client that went away cancelled the statement: that is no timeout, and nobody reads the answer.
      if (signal?.aborted === true) throw signal.reason;
      throw busy(error);
    }
    open = false;
    await conn.unsafe("COMMIT");
    return found;
  } finally {
    if (open) await conn.unsafe("ROLLBACK").catch(() => undefined);
    conn.release();
  }
}

/** A read-only snapshot whose statements stop at [`STATEMENT_TIMEOUT`]; serial, without JIT. */
async function bounded(conn: Conn): Promise<void> {
  await conn.unsafe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await conn.unsafe(
      "SELECT set_config('statement_timeout', $1, true), " +
        "set_config('max_parallel_workers_per_gather', '0', true), " +
        "set_config('jit', 'off', true)",
      [STATEMENT_TIMEOUT],
    );
  } catch (error) {
    await conn.unsafe("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

/** 503 `docs_search_busy`: a statement ran past the timeout. */
export function searchBusy(): OmzError {
  return OmzError.domain(
    503,
    "docs_search_busy",
    "the search took longer than its time limit",
    "Retry in a second; more words, a space or a label make the search cheaper.",
  );
}

/** A statement cancelled by the timeout (SQLSTATE 57014) becomes [`searchBusy`]; anything else is unchanged. */
export function busy(error: unknown): OmzError {
  const known = OmzError.from(error);
  if (known.kind !== "db" || sqlState(known.cause) !== "57014") return known;
  log.warn("docs: search statement timed out", { timeout: STATEMENT_TIMEOUT });
  return searchBusy();
}

async function search(
  conn: Conn,
  caller: Caller,
  plan: Plan,
  meaning: Meaning | null,
  signal: AbortSignal | undefined,
): Promise<Found> {
  const trigrams = await cancellable(Trigrams.detect(conn), signal);
  const access = await keys(conn, caller, plan, signal);
  const matched = await words(conn, access, plan, meaning, CANDIDATE_CAP + 1, signal);
  let found: Cand[];
  let partial: boolean;
  let typo: boolean;
  if (matched.length > 0 || plan.fuzzy === null) {
    [found, partial] = capped(matched, CANDIDATE_CAP);
    typo = false;
  } else {
    const typoed = await typos(conn, trigrams, access, plan, [meaning, TYPO_CAP + 1], signal);
    [found, partial] = capped(typoed, TYPO_CAP);
    typo = true;
  }
  if (found.length === 0) return { rows: [], partial, trigrams };
  const fuzzy = typo ? plan.fuzzy : null;
  const rows = await ranked(conn, trigrams, plan, found, fuzzy, signal);
  return { rows, partial, trigrams };
}

export function capped(found: Cand[], cap: number): [Cand[], boolean] {
  const partial = found.length > cap;
  return [found.slice(0, cap), partial];
}

async function keys(conn: Conn, caller: Caller, plan: Plan, signal: AbortSignal | undefined): Promise<Keys> {
  const rows = (await cancellable(conn.unsafe(
    "SELECT (SELECT coalesce(array_agg(l.acl_id ORDER BY l.acl_id), '{}') FROM omz.docs_acl_levels($1) l " +
      "WHERE NOT $2 AND l.acl_id NOT IN " +
      "(SELECT d.acl_id FROM omz.docs_spaces d WHERE d.deleted_at IS NOT NULL)) AS acls, " +
      "(SELECT coalesce(array_agg(s.id ORDER BY s.id), '{}') FROM omz.docs_spaces s " +
      "WHERE s.deleted_at IS NULL AND (s.shared OR s.owner_id = $4) " +
      "AND ($2 OR s.acl_id IN (SELECT l.acl_id FROM omz.docs_acl_levels($1) l WHERE l.level = 4))) " +
      "AS spaces, " +
      "(SELECT coalesce(array_agg(s.id ORDER BY s.id), '{}') FROM omz.docs_spaces s " +
      "WHERE s.deleted_at IS NULL AND (s.shared OR s.owner_id = $4) " +
      "AND (cardinality($3::text[]) = 0 " +
      "OR s.key IN (SELECT omz.docs_space_key(k) FROM unnest($3::text[]) k))) AS live",
    [caller.keys(), caller.superAdmin(), plan.spaces, caller.personId()] as never[],
  ), signal)) as unknown as Keys[];
  const row = rows[0];
  if (row === undefined) throw OmzError.db(new Error("no rows returned"));
  return row;
}

// The access probe: quoted literals of stored ids (never query text), at most 64 per group.
const ACCESS_GROUPS =
  "k AS (SELECT g.by_space, " +
  "string_agg(quote_literal(CASE WHEN g.by_space THEN 'spc ' ELSE 'acl ' END || g.id::text), ' | ' " +
  "ORDER BY g.n)::tsquery AS aq " +
  "FROM (SELECT a.id, a.n, false AS by_space FROM unnest($3::uuid[]) WITH ORDINALITY a(id, n) " +
  "UNION ALL SELECT b.id, b.n, true FROM unnest($4::uuid[]) WITH ORDINALITY b(id, n)) g " +
  "GROUP BY g.by_space, (g.n - 1) / 64 ORDER BY g.by_space, (g.n - 1) / 64)";

// Filters wrapped in `IS TRUE`, so no other index (labels, author, space, edit time) drives the scan from hidden
// pages. An unknown or inactive author matches nothing, by the same path as a known one.
const FILTERS =
  "AND (p.space_id = ANY($5)) IS TRUE " +
  "AND (cardinality($6::text[]) = 0 OR (EXISTS (SELECT 1 FROM omz.docs_page_labels pl " +
  "JOIN omz.docs_labels l ON l.id = pl.label_id WHERE pl.page_id = p.id AND l.name = ANY($6))) IS TRUE) " +
  "AND (($7::uuid IS NULL AND $8::text IS NULL) " +
  "OR (p.created_by = (SELECT pe.id FROM omz.people pe " +
  "WHERE pe.id = coalesce($7, (SELECT e.id FROM omz.people e WHERE lower(e.email) = $8)) " +
  "AND pe.active)) IS TRUE) " +
  "AND ($9::timestamptz IS NULL OR (p.edited_at > $9) IS TRUE)";

const WORDS_QUERY =
  "WITH q AS NOT MATERIALIZED ( " +
  "SELECT CASE WHEN $2 = 'body' THEN regexp_replace(b::text, '(''(?:[^'']|'''')*'')', '\\1:B', 'g')::tsquery " +
  "ELSE b END AS tq " +
  "FROM (SELECT CASE WHEN numnode(e) > 0 THEN e ELSE s END AS b " +
  "FROM (SELECT websearch_to_tsquery('english', $1) AS e, websearch_to_tsquery('simple', $1) AS s) w0) w)";

/** The statement of the word stage. */
export function wordsSql(term: string): string {
  return (
    `${WORDS_QUERY}, ${ACCESS_GROUPS} ` +
    "SELECT x.id, x.score FROM k CROSS JOIN LATERAL ( " +
    "SELECT p.id, round((CASE WHEN $2 = 'title' THEN ts_rank_cd(setweight(to_tsvector('simple', p.title), 'A') " +
    "|| setweight(to_tsvector('english', p.title), 'A'), q.tq, 32) " +
    `ELSE ts_rank_cd(p.search, q.tq, 32) END${term})::numeric, 6)::float8 AS score ` +
    "FROM omz.docs_pages p CROSS JOIN q " +
    "WHERE (p.search || omz.docs_access_lexemes(p.acl_id, p.space_id)) @@ (q.tq && k.aq) " +
    "AND numnode(q.tq) > 0 AND p.deleted_at IS NULL AND NOT (k.by_space AND p.acl_id = ANY($3)) " +
    "AND ($2 <> 'title' OR (setweight(to_tsvector('simple', p.title), 'A') " +
    "|| setweight(to_tsvector('english', p.title), 'A')) @@ q.tq) " +
    `${FILTERS} ` +
    "OFFSET 0) x " +
    "LIMIT $10"
  );
}

async function words(
  conn: Conn,
  access: Keys,
  plan: Plan,
  meaning: Meaning | null,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<Cand[]> {
  const sql = wordsSql(near(meaning));
  return fetchCands(conn, sql, [plan.q, ...filterBinds(access, plan, limit)], meaning, signal);
}

// $2 to $10 of the candidate statements.
function filterBinds(access: Keys, plan: Plan, limit: number): unknown[] {
  return [
    plan.scope,
    access.acls,
    access.spaces,
    access.live,
    plan.labels,
    plan.authorId(),
    plan.authorEmail(),
    plan.after,
    limit,
  ];
}

// The meaning term of a candidate's score (parameter $11), or nothing without an embedding.
function near(meaning: Meaning | null): string {
  return meaning === null ? "" : meaning.term(11);
}

async function fetchCands(
  conn: Conn,
  sql: string,
  binds: unknown[],
  meaning: Meaning | null,
  signal: AbortSignal | undefined,
): Promise<Cand[]> {
  const all = meaning === null ? binds : [...binds, meaning.vector];
  const rows = (await cancellable(conn.unsafe(sql, all as never[]), signal)) as unknown as Cand[];
  return rows.map((row) => ({ id: row.id, score: row.score }));
}

async function typos(
  conn: Conn,
  trigrams: Trigrams,
  access: Keys,
  plan: Plan,
  [meaning, limit]: [Meaning | null, number],
  signal: AbortSignal | undefined,
): Promise<Cand[]> {
  const text = plan.fuzzy ?? "";
  const term = near(meaning);
  const sql = trigrams.schema === null ? ilikeTypos(term) : trigramTypos(trigrams.schema, term);
  const needle = trigrams.schema === null ? likeEscape(text) : text;
  return fetchCands(conn, sql, [needle, ...filterBinds(access, plan, limit)], meaning, signal);
}

// `cover` needs, from every group of n-k+1 of the text's n trigrams, one in the title: a title sharing k of them
// (word_similarity at or above the threshold) always passes. `<%` itself is only rechecked.
export function trigramTypos(s: string, term: string): string {
  return (
    "WITH t AS MATERIALIZED ( " +
    "SELECT g, greatest(cardinality(g) - need + 1, 1) AS w FROM ( " +
    "SELECT g, greatest(floor(coalesce(current_setting('pg_trgm.word_similarity_threshold', true)::float8, 0.6) " +
    "* cardinality(g)), 1)::int AS need " +
    `FROM (SELECT ${s}.show_trgm($1) AS g) t0) t1), ` +
    "cover AS MATERIALIZED ( " +
    "SELECT string_agg('(' || (SELECT string_agg(quote_literal(t.g[1 + (i * t.w + j) % cardinality(t.g)]), ' | ') " +
    "FROM generate_series(0, t.w - 1) j) || ')', ' & ')::tsquery AS tq " +
    "FROM t, generate_series(0, (cardinality(t.g) + t.w - 1) / t.w - 1) i), " +
    `${ACCESS_GROUPS} ` +
    "SELECT x.id, x.score FROM k CROSS JOIN LATERAL ( " +
    `SELECT p.id, round((0.6 * ${s}.word_similarity($1, p.title)${term})::numeric, 6)::float8 AS score ` +
    "FROM omz.docs_pages p CROSS JOIN cover " +
    "WHERE omz.docs_title_trigrams(p.title, p.acl_id, p.space_id) @@ (cover.tq && k.aq) " +
    `AND ($1 OPERATOR(${s}.<%) p.title) IS TRUE AND p.deleted_at IS NULL ` +
    "AND NOT (k.by_space AND p.acl_id = ANY($3)) AND $2 <> 'body' " +
    `${FILTERS} ` +
    "OFFSET 0) x " +
    "LIMIT $10"
  );
}

// Without pg_trgm: titles containing the text, a prefix match first. The same access keys decide.
export function ilikeTypos(term: string): string {
  return (
    `SELECT p.id, round(((CASE WHEN p.title ILIKE $1 || '%' THEN 0.6 ELSE 0.3 END)${term})::numeric, 6)::float8 ` +
    "AS score " +
    "FROM omz.docs_pages p " +
    "WHERE p.deleted_at IS NULL AND $2 <> 'body' AND p.title ILIKE '%' || $1 || '%' " +
    "AND (p.acl_id = ANY($3) OR p.space_id = ANY($4)) " +
    `${FILTERS} ` +
    "ORDER BY score DESC, p.id DESC " +
    "LIMIT $10"
  );
}

/** The statement of the ranked page. */
export function rankedSql(trigrams: Trigrams): string {
  const titleTypo =
    trigrams.schema === null ? "p.title ILIKE '%' || $10 || '%'" : `$4 OPERATOR(${trigrams.schema}.<%) p.title`;
  return (
    "WITH q AS NOT MATERIALIZED ( " +
    "SELECT CASE WHEN $3 = 'body' " +
    "THEN regexp_replace(b::text, '(''(?:[^'']|'''')*'')', '\\1:B', 'g')::tsquery " +
    "ELSE b END AS tq, cfg, hq " +
    "FROM (SELECT CASE WHEN numnode(e) > 0 THEN e ELSE s END AS b, " +
    "(CASE WHEN numnode(e) > 0 THEN 'english' ELSE 'simple' END)::regconfig AS cfg, " +
    "CASE WHEN numnode(he) > 0 THEN he ELSE hs END AS hq " +
    "FROM (SELECT websearch_to_tsquery('english', $1) AS e, websearch_to_tsquery('simple', $1) AS s, " +
    "websearch_to_tsquery('english', $2) AS he, " +
    "websearch_to_tsquery('simple', $2) AS hs) w0) w), " +
    "top AS (SELECT h.id, h.score FROM unnest($5::uuid[], $6::float8[]) AS h(id, score) " +
    "WHERE (h.score, h.id) < ($7::float8, $8::uuid) ORDER BY h.score DESC, h.id DESC LIMIT $9) " +
    "SELECT t.id, t.score, p.title, p.icon, sp.key AS space_key, sp.name AS space_name, p.parent_id, p.status, " +
    "p.edited_at, p.created_by, " +
    "ts_headline(q.cfg, translate(p.title, U&'\\E000\\E001', ''), q.hq, " +
    "U&'HighlightAll=true, StartSel=\\E000, StopSel=\\E001') AS title_marked, " +
    "ts_headline(q.cfg, translate(left(p.content_text, 16000), U&'\\E000\\E001', ''), q.hq, " +
    "U&'MaxWords=35, MinWords=15, ShortWord=2, MaxFragments=2, FragmentDelimiter=\" … \", " +
    "StartSel=\\E000, StopSel=\\E001') AS body_marked, " +
    "CASE WHEN $3 <> 'body' AND ((setweight(to_tsvector('simple', p.title), 'A') " +
    "|| setweight(to_tsvector('english', p.title), 'A')) @@ q.tq " +
    `OR coalesce(${titleTypo}, false)) THEN 'title' ` +
    "ELSE 'body' END AS matched " +
    "FROM top t CROSS JOIN q JOIN omz.docs_pages p ON p.id = t.id " +
    "JOIN omz.docs_spaces sp ON sp.id = p.space_id " +
    "ORDER BY t.score DESC, t.id DESC"
  );
}

// One page of the scored candidates past the cursor, with highlights. in=body weights every term `:B`.
async function ranked(
  conn: Conn,
  trigrams: Trigrams,
  plan: Plan,
  found: Cand[],
  fuzzy: string | null,
  signal: AbortSignal | undefined,
): Promise<Row[]> {
  const ids = found.map((cand) => cand.id);
  const scores = found.map((cand) => cand.score);
  // $4 and $10 are each used by one of the two typo forms only, so they carry their type (as sqlx bound them).
  const rows = (await cancellable(conn.unsafe(rankedSql(trigrams), [
    plan.q,
    plan.hq,
    plan.scope,
    conn.typed(fuzzy as never, TEXT_OID),
    ids,
    scores,
    plan.before[0],
    plan.before[1],
    plan.list.fetch(),
    conn.typed((fuzzy === null ? null : likeEscape(fuzzy)) as never, TEXT_OID),
  ] as never[]), signal)) as unknown as Row[];
  return rows.map((row) => ({
    id: row.id,
    score: row.score,
    title: row.title,
    icon: row.icon,
    space_key: row.space_key,
    space_name: row.space_name,
    parent_id: row.parent_id,
    status: row.status,
    edited_at: row.edited_at,
    created_by: row.created_by,
    title_marked: row.title_marked,
    body_marked: row.body_marked,
    matched: row.matched,
  }));
}
