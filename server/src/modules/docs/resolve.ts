/**
 * `GET /api/v1/docs/resolve?url=`: the page a link names, when you can view it. This server's page links
 * (`/docs/pages/{id}`, `/docs/d/{id}`), the older `/app/docs/{key}/{id}`, `/d/{id}` and `omegastar://docs/…`
 * forms and a bare id. A space link of the older forms, `/app/docs/{key}`, names the space's home page; a v0.1
 * key opens the space it was converted to.
 */
import { type Context, Hono } from "hono";
import { z } from "zod";

import { type AppState, compareUtf8, json, OmzError, type OmzEnv, queryParams, serde } from "../../core/index.ts";

import { Caller } from "./caller.ts";
import * as acl from "./db/acl.ts";
import { parseUuid } from "./http.ts";
import * as pageReads from "./page_reads.ts";
import type { PageRef, PageSummary } from "./page_reads.ts";
import * as spaces from "./spaces.ts";
import * as tree from "./tree.ts";

/** The longest link resolved. */
export const MAX_URL = 8192;

export interface ResolveQuery {
  /** The link (at most 8192 characters). */
  url: string | null;
}

/** `struct ResolveQuery` as serde_urlencoded reads it. */
export const ResolveQueryParams = serde(z.object({ url: z.string().nullish() }), { name: "ResolveQuery" });

/** Unknown and hidden pages answer the same: `page: null, restricted: false`. */
export interface Resolved {
  page: PageRef | null;
  /** Always false: whether a page you cannot view exists is never revealed. */
  restricted: boolean;
}

/** What a link names: a page, or a space by its key (current or v0.1). */
export type Target = { kind: "Page"; id: string } | { kind: "Space"; key: string };

export const Target = {
  Page(id: string): Target {
    return { kind: "Page", id };
  },
  Space(key: string): Target {
    return { kind: "Space", key };
  },
} as const;

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/docs/resolve", (c) => resolve(c, state));
  return app;
}

/** `GET /api/v1/docs/resolve` (`docs.resolve`). */
export async function resolve(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const q: ResolveQuery = { url: queryParams(c, ResolveQueryParams).url ?? null };
  caller.read();
  if (q.url === null) {
    throw bad("add ?url=<link>");
  }
  return json(c, await resolveUrl(state, caller, q.url));
}

function bad(message: string): OmzError {
  return OmzError.badRequest("bad_request", message);
}

/** The page `url` names, as `caller` sees it. */
export async function resolveUrl(state: AppState, caller: Caller, url: string): Promise<Resolved> {
  if (Buffer.byteLength(url, "utf8") > MAX_URL) {
    throw bad("url is at most 8192 characters");
  }
  const named = target(url);
  let page: PageSummary | null = null;
  if (named?.kind === "Page") {
    page = (await pageReads.summaries(state, caller, [named.id], false)).pop() ?? null;
  } else if (named?.kind === "Space") {
    page = await homePage(state, caller, named.key);
  }
  return {
    page:
      page === null
        ? null
        : { id: page.id, title: page.title, icon: page.icon, space_key: page.space_key },
    restricted: false,
  };
}

/**
 * The home page of space `key`, when the caller can view it; null for an unknown or hidden space. A space
 * without a home page, such as one converted from v0.1, answers its first top-level page instead.
 */
async function homePage(state: AppState, caller: Caller, key: string): Promise<PageSummary | null> {
  let found: Awaited<ReturnType<typeof spaces.getSpace>>;
  try {
    found = await spaces.getSpace(state, caller, key);
  } catch (error) {
    if (error instanceof OmzError && error.kind === "not_found") {
      return null;
    }
    throw error;
  }
  if (found.home_page !== undefined && found.home_page !== null) {
    return found.home_page;
  }
  const access = await acl.space(state, caller, found.key);
  const built = await tree.build(state, caller, access, false);
  let first: (typeof built.items)[number] | null = null;
  for (const node of built.items) {
    if (node.parent_id !== null) {
      continue;
    }
    if (
      first === null ||
      (compareUtf8(node.position, first.position) || compareUtf8(node.id, first.id)) < 0
    ) {
      first = node;
    }
  }
  if (first === null) {
    return null;
  }
  try {
    return await pageReads.summary(state, caller, first.id);
  } catch {
    return null;
  }
}

/** `Uuid::parse_str`: the lowercase hyphenated id, or null. */
function uuidOf(text: string): string | null {
  const parsed = parseUuid(text);
  return parsed.ok ? parsed.uuid : null;
}

/** What `link` names; null for anything that is not a docs page or older space link. */
export function target(link: string): Target | null {
  const trimmed = link.trim();
  const id = uuidOf(trimmed);
  if (id !== null) {
    return Target.Page(id);
  }
  return docs(trimmed) ?? space(trimmed);
}

/** `/app/docs/{key}` and `omegastar://docs/{key}`, without a page id. */
function space(link: string): Target | null {
  const segs = segments(link);
  const at = segs.indexOf("docs");
  if (at < 1) {
    return null;
  }
  const before = segs[at - 1];
  const rest = segs.slice(at + 1);
  if ((before === "app" || before === "omegastar:") && rest.length === 1 && rest[0] !== undefined) {
    return Target.Space(rest[0]);
  }
  return null;
}

function segments(link: string): string[] {
  const path = link.split(/[?#]/)[0] ?? "";
  return path.split("/").filter((s) => s !== "");
}

// The segments after the first `name` segment.
function after(segs: readonly string[], name: string): string[] | null {
  const i = segs.indexOf(name);
  return i < 0 ? null : segs.slice(i + 1);
}

// `/docs/pages/{id}`, `/docs/d/{id}`, `/app/docs/{key}/{id}`, `omegastar://docs/{key}/{id}`, `/d/{id}`.
function docs(link: string): Target | null {
  const segs = segments(link);
  const rest = after(segs, "docs") ?? after(segs, "d");
  if (rest === null) {
    return null;
  }
  for (const s of rest.slice(0, 2)) {
    const id = uuidOf(s);
    if (id !== null) {
      return Target.Page(id);
    }
  }
  return null;
}
