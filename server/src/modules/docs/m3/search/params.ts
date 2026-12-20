/**
 * Query-string parsing (`space` and `label` repeat, which axum's `Query` cannot read) and the checked plan.
 *
 * As in Rust, the repeated keys are split off first (`URLSearchParams`); the other pairs are re-encoded and read
 * by core's `queryFromUri` (axum's `Query::try_from_uri`), whose texts are serde_urlencoded's.
 */
import type { Context } from "hono";
import { z } from "zod";

import {
  bool,
  datetimeDb,
  encodeCursor,
  f64,
  f64Num,
  i64,
  ListQuery,
  MAX_UUID,
  type OmzEnv,
  parseUuid as coreParseUuid,
  queryFromUri,
  queryParams,
  SerdeError,
  serde,
  u32,
  uuid,
} from "../../../../core/index.ts";

import { parseUuid } from "../../http.ts";
import { fuzzy as typoText, charCount, positive } from "./highlight.ts";
import { bad, In, MAX_QUERY_CHARS } from "./index.ts";

/** `GET /api/v1/docs/search` parameters; `space` and `label` repeat. */
export interface SearchQuery {
  /** Websearch syntax: `"exact phrase"`, `-not`, `or` (1 to 500 characters) */
  q: string;
  /** Space key; repeat for several spaces */
  space: string[];
  /** Label; repeat to match pages with any of them */
  label: string[];
  /** Who created the page: a person id, or an email (any case); unknown and inactive people match nothing */
  author: string | null;
  /** Only pages whose content changed after this time (chrono `DateTime<Utc>` text) */
  updated_after: string | null;
  /** all (default), title or body (`in` on the wire) */
  scope: In;
  /** Also rank matches by similar meaning (default true; needs pgvector and an embeddings endpoint) */
  semantic: boolean | null;
  /** 1 to 200, default 50 */
  limit: number | null;
  /** `next_cursor` of the previous page */
  cursor: string | null;
}

export const SearchQuery = {
  /** `SearchQuery::default()`. */
  default(): SearchQuery {
    return {
      q: "",
      space: [],
      label: [],
      author: null,
      updated_after: null,
      scope: In.All,
      semantic: null,
      limit: null,
      cursor: null,
    };
  },
};

export interface QuickQuery {
  /** Part of the title (typos tolerated with `pg_trgm`); blank lists the latest edited pages */
  q: string | null;
  /** Only pages of this space (key) */
  space: string | null;
  /** 1 to 20, default 10 */
  limit: number | null;
}

export const QuickQuery = {
  /** `QuickQuery::default()`. */
  default(): QuickQuery {
    return { q: null, space: null, limit: null };
  },
};

const REPEATED = ["space", "label"];

// form_urlencoded (WHATWG `application/x-www-form-urlencoded` = the url crate's `form_urlencoded`)

/** `form_urlencoded::parse(raw).into_owned()`: the name/value pairs, in order; empty segments skipped. */
export function formPairs(raw: string): [string, string][] {
  return [...new URLSearchParams(raw)];
}

/** `form_urlencoded::Serializer::new(String::new()).extend_pairs(pairs).finish()`. */
export function formSerialize(pairs: readonly [string, string][]): string {
  return new URLSearchParams(pairs as [string, string][]).toString();
}

/** The raw query string of the request (axum's `RawQuery`): what follows `?`, `null` without one. */
export function rawQuery(url: string): string | null {
  const at = url.indexOf("?");
  if (at === -1) return null;
  const rest = url.slice(at + 1);
  const hash = rest.indexOf("#");
  return hash === -1 ? rest : rest.slice(0, hash);
}

// The scalar fields, read by core's serde layer

/** Rust `struct Scalars`: every `SearchQuery` field but the repeated ones. */
export const SCALARS = serde(
  z.object({
    q: z.string().default(""),
    author: z.string().nullish(),
    updated_after: datetimeDb().nullish(), // only bound to SQL: sqlx sends whole microseconds
    in: serde(z.enum(["all", "title", "body"]), { name: "In" }).default("all"),
    semantic: bool().nullish(),
    limit: u32().nullish(),
    cursor: z.string().nullish(),
  }),
  { name: "Scalars" },
);

/** Rust `struct QuickQuery` as axum's `Query` reads it. */
export const QUICK_QUERY = serde(
  z.object({
    q: z.string().nullish(),
    space: z.string().nullish(),
    limit: i64().nullish(),
  }),
  { name: "QuickQuery" },
).transform((q): QuickQuery => ({ q: q.q ?? null, space: q.space ?? null, limit: q.limit ?? null }));

// http's `Uri` refuses anything longer.
const MAX_URI_LEN = 65_534;

/** Reads the raw query string; a scalar of the wrong type is a 400. */
export function parse(raw: string | null): SearchQuery {
  const pairs = formPairs(raw ?? "");
  const list = (name: string) => pairs.filter(([key]) => key === name).map(([, value]) => value);
  const rest = formSerialize(pairs.filter(([key]) => !REPEATED.includes(key)));
  const uri = `/?${rest}`;
  if (uri.length > MAX_URI_LEN) throw bad("unreadable query string: uri too long");
  let scalars: z.output<typeof SCALARS>;
  try {
    scalars = queryFromUri(uri, SCALARS);
  } catch (error) {
    // `QueryRejection::body_text`.
    if (error instanceof SerdeError) throw bad(`Failed to deserialize query string: ${error.message}`);
    throw error;
  }
  return {
    q: scalars.q,
    space: list("space"),
    label: list("label"),
    author: scalars.author ?? null,
    updated_after: scalars.updated_after ?? null,
    scope: scalars.in,
    semantic: scalars.semantic ?? null,
    limit: scalars.limit ?? null,
    cursor: scalars.cursor ?? null,
  };
}

/** axum's `Query<QuickQuery>`: a bad value is the 400 rejection. */
export function quickQuery(c: Context<OmzEnv>): QuickQuery {
  return queryParams(c, QUICK_QUERY);
}

// The plan

/** The `author` filter: a person id or an email; both resolve inside the search statement. */
export type Author = { kind: "Id"; id: string } | { kind: "Email"; email: string };

export const Author = {
  /** Blank is no filter; a uuid is an id; text with `@` is an email; anything else is a 400. */
  parse(raw: string): Author | null {
    const author = raw.trim();
    if (author === "") return null;
    const id = parseUuid(author);
    if (id.ok) return { kind: "Id", id: id.uuid };
    if (author.includes("@")) return { kind: "Email", email: author.toLowerCase() };
    throw bad("author takes a person id or an email");
  },
};

/** A checked search: trimmed text, the highlight text, the typo text and the filters. */
export class Plan {
  constructor(
    readonly q: string,
    /** `q` without negated terms (`ts_headline` would mark those too) */
    readonly hq: string,
    readonly scope: In,
    /** Text for the title typo match, when the query has no operators */
    readonly fuzzy: string | null,
    readonly spaces: string[],
    readonly labels: string[],
    readonly author: Author | null,
    readonly after: string | null,
    /** Re-rank by meaning: asked for (the default) and the words may match anywhere */
    readonly semantic: boolean,
    readonly list: ListQuery,
    /** Rows strictly below this `(score, id)` */
    readonly before: [number, string],
  ) {}

  authorId(): string | null {
    return this.author?.kind === "Id" ? this.author.id : null;
  }

  authorEmail(): string | null {
    return this.author?.kind === "Email" ? this.author.email : null;
  }
}

export function plan(query: SearchQuery): Plan {
  const q = queryText(query.q);
  const list = new ListQuery({ limit: query.limit ?? undefined, cursor: query.cursor ?? undefined });
  const before: [number, string] = list.cursorKey(scoreAndId) ?? [Number.MAX_VALUE, MAX_UUID];
  const hq = positive(q);
  const fuzzy = typoText(q, query.scope);
  const spaces = cleaned(query.space, (value) => value);
  const labels = cleaned(query.label, (value) => value.toLowerCase());
  const author = query.author === null ? null : Author.parse(query.author);
  return new Plan(
    q,
    hq,
    query.scope,
    fuzzy,
    spaces,
    labels,
    author,
    query.updated_after,
    (query.semantic ?? true) && query.scope === In.All,
    list,
    before,
  );
}

function queryText(raw: string): string {
  const q = raw.trim();
  const n = charCount(q);
  if (n === 0 || n > MAX_QUERY_CHARS) {
    throw bad('q must be 1-500 characters (websearch syntax: "exact phrase", -not, or)');
  }
  return q;
}

function cleaned(values: string[], f: (value: string) => string): string[] {
  return values.map((value) => value.trim()).filter((value) => value !== "").map(f);
}

// The `(f64, Uuid)` keyset cursor, as serde_json reads and writes it

/** `cursor_key::<(f64, Uuid)>()`: serde_json's texts through core's `decodeCursor`; the id as `Uuid` writes it. */
export const scoreAndId = z.tuple([f64Num(), uuid().transform((text) => coreParseUuid(text) as string)]);

/** `encode_cursor(&(score, id))`: URL-safe base64 without padding of serde_json's `[score,"id"]`. */
export function encodeScoreCursor(score: number, id: string): string {
  return encodeCursor([f64(score), id]);
}
