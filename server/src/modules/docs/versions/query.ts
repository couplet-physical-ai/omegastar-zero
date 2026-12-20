/** Query strings of the version routes. */

import type { Context } from "hono";
import { z } from "zod";

import {
  bool,
  parseRustInt as coreParseRustInt,
  type IntName,
  ListQuery,
  OmzError,
  type OmzEnv,
  queryParams,
  serde,
  u32,
} from "../../../core/index.ts";
import type { Against } from "../versions.ts";

export type ReadFormat = "json" | "markdown" | "html" | "text";
export const ReadFormat = {
  Json: "json",
  Markdown: "markdown",
  Html: "html",
  Text: "text",
  /** The serde variants, in declaration order. */
  VARIANTS: ["json", "markdown", "html", "text"] as readonly ReadFormat[],
  default(): ReadFormat {
    return "json";
  },
} as const;

export interface VersionsQuery {
  /** 1 to 200, default 50 */
  limit: number | null;
  /** `next_cursor` of the previous page */
  cursor: string | null;
}

/** `From<VersionsQuery> for ListQuery`. */
export function listQueryOf(query: VersionsQuery): ListQuery {
  return new ListQuery({ limit: query.limit ?? undefined, cursor: query.cursor ?? undefined });
}

export interface VersionQuery {
  /** json (default), markdown, html or text */
  format: ReadFormat | null;
  /** format=markdown: `<!-- b:ID -->` before every block (default true) */
  block_ids: boolean | null;
}

export interface DiffQuery {
  /** A version number, or `head` (default: the current content) */
  against: string | null;
}

/** `against`: blank or `head` is the current content, else a version number. */
export function against(raw: string | null): Against {
  if (raw === null) {
    return { kind: "Head" };
  }
  const number = raw.trim();
  if (number === "" || number === "head") {
    return { kind: "Head" };
  }
  try {
    return { kind: "Version", version: parseRustInt(number, "i32") };
  } catch (error) {
    throw OmzError.badRequest(
      "docs_bad_query",
      `against must be a version number or head (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

/** Rust's `str::parse` for an integer type, with `ParseIntError`'s messages (core's `FromStr`). */
export function parseRustInt(text: string, type: IntName): number {
  const parsed = coreParseRustInt(text, type);
  if (typeof parsed === "bigint") {
    return Number(parsed);
  }
  throw new Error(parsed.error);
}

/** `struct VersionsQuery`. */
export const VERSIONS_QUERY = serde(z.object({ limit: u32().nullish(), cursor: z.string().nullish() }), {
  name: "VersionsQuery",
}).transform((q): VersionsQuery => ({ limit: q.limit ?? null, cursor: q.cursor ?? null }));

/** `struct VersionQuery`. */
export const VERSION_QUERY = serde(
  z.object({
    format: serde(z.enum(ReadFormat.VARIANTS), { name: "ReadFormat" }).nullish(),
    block_ids: bool().nullish(),
  }),
  { name: "VersionQuery" },
).transform((q): VersionQuery => ({ format: q.format ?? null, block_ids: q.block_ids ?? null }));

/** `struct DiffQuery`. */
export const DIFF_QUERY = serde(z.object({ against: z.string().nullish() }), { name: "DiffQuery" }).transform(
  (q): DiffQuery => ({ against: q.against ?? null }),
);

/** `Query<VersionsQuery>`. */
export function versionsQuery(c: Context<OmzEnv>): VersionsQuery {
  return queryParams(c, VERSIONS_QUERY);
}

/** `Query<VersionQuery>`. */
export function versionQuery(c: Context<OmzEnv>): VersionQuery {
  return queryParams(c, VERSION_QUERY);
}

/** `Query<DiffQuery>`. */
export function diffQuery(c: Context<OmzEnv>): DiffQuery {
  return queryParams(c, DIFF_QUERY);
}
