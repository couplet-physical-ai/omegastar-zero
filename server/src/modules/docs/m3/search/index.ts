/**
 * Full search and quick find. Full search ranks words, simple and english.
 * Only when no visible page matches them does it try title trigrams for typos (`pg_trgm`),
 * or a plain title match where `pg_trgm` is missing.
 * Access is part of every statement: a hidden page never matches.
 * Ranked on `(score DESC, id DESC)`; scores are rounded in SQL so the keyset cursor is exact.
 */
import { type Context, Hono } from "hono";

import { type AppState, f64, json, ListQuery, OmzError, type OmzEnv, Page, sortKeys } from "../../../../core/index.ts";

import { Caller } from "../../caller.ts";
import * as embed from "./embed.ts";
import { type Embedder, type Meaning, schema as embedSchema, withEmbedder } from "./embed.ts";
import { snippet as snippetOf, titleRanges } from "./highlight.ts";
import { parse, type Plan, plan as planOf, rawQuery, type SearchQuery } from "./params.ts";
import { quickAlias, quickGet } from "./quick.ts";
import { run as runSql, type Row } from "./sql.ts";

export { embed };
export { QuickQuery, SearchQuery } from "./params.ts";
export { type Quick, type QuickHit, quick, quickAlias, quickGet } from "./quick.ts";
export { busy, CANDIDATE_CAP, searchBusy, STATEMENT_TIMEOUT, Trigrams, TYPO_CAP } from "./sql.ts";

/** Longest query, in characters. */
export const MAX_QUERY_CHARS = 500;

/** Where the words must match: anywhere (default), the title only, or the body only. */
export type In = "all" | "title" | "body";

export const In = {
  All: "all",
  Title: "title",
  Body: "body",
  /** `In::default()`. */
  default(): In {
    return "all";
  },
  asStr(scope: In): string {
    return scope;
  },
} as const;

/** A page in search results. */
export interface SearchPage {
  id: string;
  title: string;
  icon: string | null;
  space_key: string;
  space_name: string;
  parent_id: string | null;
  status: string;
  edited_at: string;
}

/** Plain body text around the matches; `highlights` are `[start, end)` character offsets into `text`. */
export interface Snippet {
  text: string;
  highlights: [number, number][];
}

export interface SearchHit {
  page: SearchPage;
  /** Who created the page; null when unknown */
  author: unknown;
  /** An `f64` on the wire (serde_json formatting) */
  score: number;
  /** `[start, end)` character offsets into `page.title` */
  title_highlights: [number, number][];
  /** Null when the body has no match */
  snippet: Snippet | null;
  /** title or body */
  matched: string;
}

/** One page of results; `partial`: more pages matched than one search ranks, so only some were ranked. */
export interface SearchResults {
  items: SearchHit[];
  next_cursor: string | null;
  partial: boolean;
  /** How typos were matched: `trigram` (`pg_trgm`) or `ilike` (a plain title match, without `pg_trgm`) */
  fuzzy: string;
  /** True when matches were also ranked by similar meaning (pgvector and an embeddings endpoint) */
  semantic: boolean;
}

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/docs/search", (c) => searchGet(c, state));
  app.get("/api/v1/docs/search/quick", (c) => quickGet(c, state));
  app.get("/api/v1/docs/quick", (c) => quickAlias(c, state));
  return app;
}

/** `GET /api/v1/docs/search` (`docs.search`). */
export async function searchGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const raw = rawQuery(c.req.url);
  caller.read();
  const query = parse(raw);
  // axum drops the handler when the client goes away: the embedding call and the statements stop with it.
  return json(c, wire(await search(state, caller, query, c.req.raw.signal)));
}

/**
 * The search behind `GET /api/v1/docs/search`, for a resolved caller. `signal` (the request's) cancels the embedding
 * call and the statements, as dropping the Rust future did.
 */
export async function search(
  state: AppState,
  caller: Caller,
  query: SearchQuery,
  signal?: AbortSignal,
): Promise<SearchResults> {
  const plan = planOf(query);
  const meaning = plan.semantic ? await embed.forQuery(state, plan.q, signal) : null;
  return ranked(state, caller, plan, meaning, signal);
}

/** [`search`] with `embedder` in place of the configured one (tests). */
export async function searchEmbedded(
  state: AppState,
  caller: Caller,
  query: SearchQuery,
  embedder: Embedder,
): Promise<SearchResults> {
  const plan = planOf(query);
  const schema = await embedSchema(state.db().sql);
  const meaning = schema !== null && plan.semantic ? await withEmbedder(embedder, schema, plan.q) : null;
  return ranked(state, caller, plan, meaning);
}

async function ranked(
  state: AppState,
  caller: Caller,
  plan: Plan,
  meaning: Meaning | null,
  signal?: AbortSignal,
): Promise<SearchResults> {
  const found = await runSql(state, caller, plan, meaning, signal);
  const list = new ListQuery({ limit: plan.list.limitParam, cursor: undefined });
  // The key `(f64, Uuid)` as serde_json writes it: the score keeps its float text (`1.0`).
  const page = Page.fromRows(found.rows, list, (row) => [f64(row.score), row.id]);
  const people = await authors(state, page.items);
  return {
    items: page.items.map((row) => hit(people, row)),
    next_cursor: page.next_cursor,
    partial: found.partial,
    fuzzy: found.trigrams.name(),
    semantic: meaning !== null,
  };
}

async function authors(state: AppState, rows: Row[]): Promise<Map<string, unknown>> {
  const ids = rows.flatMap((row) => (row.created_by === null ? [] : [row.created_by]));
  const out = new Map<string, unknown>();
  if (ids.length === 0) return out;
  const found = (await state
    .db()
    .sql.unsafe("SELECT x, omz.docs_person_json(x) FROM unnest($1::uuid[]) AS x", [ids])
    .values()) as unknown as [string, unknown][];
  for (const [id, person] of found) {
    if (person !== null && person !== undefined) out.set(id, sortKeys(person)); // serde_json `Value`: sorted keys
  }
  return out;
}

function hit(people: Map<string, unknown>, row: Row): SearchHit {
  const title_highlights = titleRanges(row.title_marked, row.title);
  const snippet = snippetOf(row.body_marked);
  return {
    page: {
      id: row.id,
      title: row.title,
      icon: row.icon,
      space_key: row.space_key,
      space_name: row.space_name,
      parent_id: row.parent_id,
      status: row.status,
      edited_at: row.edited_at,
    },
    author: row.created_by === null ? null : (people.get(row.created_by) ?? null),
    score: row.score,
    title_highlights,
    snippet,
    matched: row.matched,
  };
}

// The response body: `score` keeps serde_json's float text (`1.0`, not `1`).
function wire(results: SearchResults): unknown {
  return { ...results, items: results.items.map((item) => ({ ...item, score: f64(item.score) })) };
}

/** 400 `docs_bad_query`. */
export function bad(message: string): OmzError {
  return OmzError.badRequest("docs_bad_query", message);
}
