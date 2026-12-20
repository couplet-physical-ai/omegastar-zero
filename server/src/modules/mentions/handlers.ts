import { Hono } from "hono";
import { z } from "zod";

import {
  type Actor,
  type AppState,
  OmzError,
  type OmzEnv,
  type Sql,
  actorOf,
  decodeCursor,
  encodeCursor,
  jsonBody,
  logger,
  queryParams,
  serde,
  usizeExact,
} from "../../core/index.ts";
import { Kind as NoticeKind, Notification, nameOf, send } from "../notify/index.ts";
import * as hooks from "./hooks.ts";
import type { HookQuery, SearchHook } from "./hooks.ts";
import { activePeople } from "./index.ts";
import * as markup from "./markup.ts";
import { type Hit, type HitPage, MentionKind, type Notified, NotifyInput, SearchParams } from "./model.ts";
import * as pages from "./pages.ts";
import type { PageHit } from "./pages.ts";

const log = logger("omz_mentions::handlers");

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
/** Most people one text may notify, so a pasted list cannot page a whole company. */
const MAX_RECIPIENTS = 20;
const BODY_CHARS = 280;

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/mentions/search", async (c) => {
    const actor = actorOf(c);
    const params = queryParams(c, SearchParams);
    return c.json(await search(state, actor, params));
  });
  app.post("/api/v1/mentions/notify", async (c) => {
    const actor = actorOf(c);
    const input = await jsonBody(c, NotifyInput);
    return c.json(await notify(state, actor, input));
  });
  return app;
}

interface Row {
  id: string;
  label: string;
  detail: string;
}

/** A kind `mentions.search` looks in: a table of its own, or a module's hook. */
type Source = { table: MentionKind } | { hook: SearchHook };

const Source = {
  /** Every kind: people, pages, then the hooks in the order they were registered. */
  all(): Source[] {
    return [
      ...MentionKind.ALL.map((table): Source => ({ table })),
      ...hooks.all().map((hook): Source => ({ hook })),
    ];
  },

  name(source: Source): string {
    return "table" in source ? MentionKind.asStr(source.table) : source.hook.kind();
  },

  module(source: Source): string {
    return "table" in source ? MentionKind.module(source.table) : source.hook.module();
  },

  readableBy(source: Source, actor: Actor): boolean {
    return "table" in source ? MentionKind.readableBy(source.table, actor) : source.hook.readableBy(actor);
  },

  require(source: Source, actor: Actor): void {
    if ("table" in source) {
      MentionKind.require(source.table, actor);
    } else if (!source.hook.readableBy(actor)) {
      actor.require(source.hook.permission());
    }
  },
};

function kinds(actor: Actor, asked: string | null): Source[] {
  const all = Source.all();
  if (asked === null) {
    const readable = all.filter((source) => Source.readableBy(source, actor));
    if (readable.length === 0) {
      actor.require("people:read");
    }
    return readable;
  }
  const chosen: Source[] = [];
  for (const word of asked.split(",").map((part) => part.trim())) {
    if (word === "") {
      continue;
    }
    const source = all.find((known) => Source.name(known) === word);
    if (source === undefined) {
      throw OmzError.badRequest(
        "unknown_kind",
        `unknown kind \`${word}\`; kinds are ${all.map((known) => Source.name(known)).join(", ")}`,
      );
    }
    Source.require(source, actor);
    if (!chosen.some((known) => Source.name(known) === word)) {
      chosen.push(source);
    }
  }
  return chosen;
}

function like(text: string): string {
  return text.toLowerCase().replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

interface Find {
  actor: Actor;
  words: string[];
  prefix: string;
  take: number;
  /** An `i64` bind; a cursor may carry any offset up to `i64::MAX`. */
  offset: bigint;
}

/** The hook's hits, or none when it fails, so people and pages still come back. */
async function ask(state: AppState, actor: Actor, hook: SearchHook, query: HookQuery): Promise<Hit[]> {
  const kind = hook.kind();
  try {
    const found = await hook.search(state, actor, query);
    return found.slice(0, query.take).map((hit) => ({
      kind,
      id: hit.id,
      label: hit.label,
      detail: hit.detail,
      url: hit.url,
      markup: markup.markup(kind, hit.id, hit.label),
    }));
  } catch (error) {
    log.warn("a mention kind could not be searched", { kind, error });
    return [];
  }
}

const PEOPLE_SQL =
  "SELECT id, name AS label, email AS detail FROM omz.people WHERE active " +
  "AND NOT EXISTS (SELECT 1 FROM unnest($1::text[]) w " +
  "WHERE NOT (name ILIKE w OR email ILIKE w OR coalesce(title, '') ILIKE w)) " +
  "ORDER BY lower(name) LIKE $2 DESC, lower(email) LIKE $2 DESC, lower(name), id " +
  "LIMIT $3 OFFSET $4";

/**
 * Every registered page search's hits, in registration order, as one list paged by `query.offset` and `take`.
 * A search that fails is logged and adds nothing while another one answers.
 * When every search asked fails, the first failure is the answer, as v0.2.5's one page query failed the whole search.
 */
async function findPages(state: AppState, query: Find): Promise<PageHit[]> {
  const providers = pages.registered(state);
  const hits: PageHit[] = [];
  const failures: unknown[] = [];
  let answered = false;
  let skip = query.offset;
  for (const provider of providers) {
    const take = query.take - hits.length;
    if (take <= 0) break;
    const found = await askPages(state, provider, query, skip, take);
    if (!found.ok) {
      failures.push(found.error);
      continue;
    }
    answered = true;
    hits.push(...found.hits);
    if (found.hits.length > 0 || skip === 0n) {
      // This search held more pages than were left to skip, or there was nothing to skip.
      skip = 0n;
    } else if (providers.length > 1) {
      // Every page of this search was skipped: count them, so the next one starts at the right page.
      const counted = await askPages(state, provider, query, 0n, pagesUpTo(skip));
      if (counted.ok) skip -= BigInt(counted.hits.length);
    }
  }
  if (!answered && failures.length > 0) throw failures[0];
  for (const error of failures) {
    log.warn("a mention kind could not be searched", { kind: MentionKind.asStr("doc"), error });
  }
  return hits;
}

/** How many pages to ask for when counting: `skip`, within what a `LIMIT` takes. */
function pagesUpTo(skip: bigint): number {
  return Number(skip < 2_147_483_647n ? skip : 2_147_483_647n);
}

/** One page search's hits, or how it failed. */
async function askPages(
  state: AppState,
  provider: pages.PageSearch,
  query: Find,
  offset: bigint,
  take: number,
): Promise<{ ok: true; hits: PageHit[] } | { ok: false; error: unknown }> {
  try {
    return { ok: true, hits: await provider(state, query.actor, { words: query.words, prefix: query.prefix, take, offset }) };
  } catch (error) {
    return { ok: false, error };
  }
}

async function find(state: AppState, sql: Sql, kind: MentionKind, query: Find): Promise<Hit[]> {
  let rows: Row[];
  if (kind === "person") {
    // `LIMIT` and `OFFSET` take `i64` binds; core binds a `bigint` as `int8` with every digit, which postgres.js's
    // parameter type does not list.
    const offset = query.offset as unknown as number;
    rows = await sql.unsafe<Row[]>(PEOPLE_SQL, [query.words, query.prefix, query.take, offset]);
  } else {
    rows = await findPages(state, query);
  }
  return rows.map((row) => ({
    kind: MentionKind.asStr(kind),
    id: row.id,
    label: row.label,
    detail: row.detail,
    url: kind === "person" ? `/people/${row.id}` : `/docs/pages/${row.id}`,
    markup: markup.markup(MentionKind.asStr(kind), row.id, row.label),
  }));
}

function invalidCursor(source: string): OmzError {
  return OmzError.badRequest("invalid_cursor", `invalid cursor: ${source}`);
}

const I64_MAX = (1n << 63n) - 1n;

/** Where the next page starts: the index of a kind, and how many of its hits to skip (Rust `usize`s, exact). */
export const Cursor = serde(z.object({ kind: usizeExact(), offset: usizeExact() }), { name: "Cursor" });
export type Cursor = z.output<typeof Cursor>;

/** A `usize` as serde_json writes it: digits, also past 2^53. */
function usizeJson(value: bigint): number | ReturnType<typeof JSON.rawJSON> {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : JSON.rawJSON(value.toString());
}

/** `mentions.search`: people, pages and the kinds modules add, best match first, as the caller may see them. */
export async function search(state: AppState, actor: Actor, params: SearchParams): Promise<HitPage> {
  const chosen = kinds(actor, params.kinds ?? null);
  const limit = Math.min(Math.max(params.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
  const at: Cursor = params.cursor == null ? { kind: 0n, offset: 0n } : decodeCursor(params.cursor, Cursor);
  const words = markup.splitWhitespace(params.q);
  const findWith: Find = {
    actor,
    words: words.map((word) => `%${like(word)}%`),
    prefix: `${like(words.join(" "))}%`,
    take: limit + 1,
    offset: 0n,
  };
  const db = state.db();
  const items: Hit[] = [];
  // `skip(at.kind)`: a kind past the last one leaves nothing to look in.
  const first = at.kind < BigInt(chosen.length) ? Number(at.kind) : chosen.length;
  for (let index = first; index < chosen.length; index += 1) {
    const kind = chosen[index] as Source;
    const offset = index === first ? at.offset : 0n;
    // `i64::try_from(offset)`.
    if (offset > I64_MAX) {
      throw invalidCursor("out of range integral type conversion attempted");
    }
    findWith.offset = offset;
    const enabled = state.module(Source.module(kind))?.state() === "enabled";
    let hits: Hit[] = [];
    if (enabled && "table" in kind) {
      hits = await find(state, db.sql, kind.table, findWith);
    } else if (enabled && "hook" in kind) {
      hits = await ask(state, actor, kind.hook, { q: words.join(" "), offset: Number(offset), take: limit + 1 });
    }
    const room = limit - items.length;
    if (hits.length > room) {
      items.push(...hits.slice(0, room));
      const next = encodeCursor({ kind: index, offset: usizeJson(offset + BigInt(room)) });
      return { items, next_cursor: next };
    }
    items.push(...hits);
  }
  return { items, next_cursor: null };
}

/** `mentions.notify`: tells the people a text mentions, as the caller, with a link to where the text is. */
export async function notify(state: AppState, actor: Actor, input: NotifyInput): Promise<Notified> {
  actor.require("people:read");
  const by = actor.person();
  if (by === undefined) {
    throw OmzError.unauthorized();
  }
  if (!input.url.startsWith("/")) {
    throw OmzError.badRequest("invalid_url", "url must be an app path starting with /");
  }
  const mentioned = markup.people(input.text);
  if (mentioned.length > MAX_RECIPIENTS) {
    throw OmzError.badRequest("too_many_mentions", "a text may notify at most 20 people");
  }
  const others = mentioned.filter((id) => id !== by);
  const reachable = await activePeople(state.db().sql, others);
  const who = await nameOf(state, by);
  const context = input.title === null || input.title === undefined ? "" : input.title.trim();
  const title = context === "" ? `${who} mentioned you` : `${who} mentioned you in ${context}`;
  const body = Array.from(markup.plain(input.text)).slice(0, BODY_CHARS).join("");
  const notification: Notification = {
    ...Notification.new(NoticeKind.Module, title, body, input.url),
    actor: by,
    // `json!` builds a serde_json map, which keeps its keys in name order.
    data: { mention: true, sender: by },
  };
  const notified: string[] = [];
  for (const person of reachable) {
    if ((await send(state, person, structuredClone(notification))) !== undefined) {
      notified.push(person);
    }
  }
  const skipped = mentioned.filter((id) => !notified.includes(id));
  return { notified, skipped };
}
