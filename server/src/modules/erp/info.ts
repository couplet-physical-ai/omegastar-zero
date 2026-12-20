// What the ERP is and what the caller may do in it, search across the books,
// and a document's comments and files.

import { Hono } from "hono";
import { z } from "zod";

import { actorOf, jsonBody, OmzError, pathTuple, queryParams, serde, u32 } from "../../core/index.ts";
import type { Actor, AppState, OmzEnv } from "../../core/index.ts";
import * as api from "./api.ts";
import { Query as Filters } from "./api.ts";
import { asciiLower, Context, KINDS, kindAppPath, kindDoctype, kindFromSlug, kindSlug, time } from "./docs.ts";
import type { Kind, Person } from "./docs.ts";
import { ADMIN, APPROVE, READ, WRITE } from "./index.ts";
import { mapInOrder } from "../../lib/ordered/index.ts";
import { withSession } from "./keys.ts";
import { ErpError, type JsonMap, asI64, asU64, get, isMap, optional, text } from "./model.ts";
import type { Items, Paging } from "./model.ts";
import * as store from "./store.ts";
import type { Engine } from "./store.ts";

/** An `Option<u32>` query value: missing is `undefined`. */
export const u32Query = u32().nullish();

/** An `Option<String>` query value: missing is `undefined`. */
export const stringQuery = z.string().nullish();

/** The query of `erp.search`. */
export const SearchQuerySchema = z.object({
  q: z.string().describe("Matches ids and names."),
  types: stringQuery.describe("Comma-separated document types, such as `bill,supplier`; every type when absent."),
  limit: u32Query.describe("At most this many hits of each type; 10 when absent, at most 50."),
});

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/erp/info", async (c) => c.json(await info(state, actorOf(c))));
  app.get("/api/v1/erp/search", async (c) => {
    const actor = actorOf(c);
    const query: SearchQuery = queryParams(c, SearchQuerySchema);
    return c.json(await search(state, actor, query));
  });
  app.get("/api/v1/erp/:doctype/:id/comments", async (c) => {
    const actor = actorOf(c);
    const [doctype, id] = pathTuple(c, [["doctype", "string"], ["id", "string"]]);
    const path: [string, string] = [doctype, id];
    return c.json(await withRows(state, actor, path, "omz_bridge.api.comments", comment));
  });
  app.post("/api/v1/erp/:doctype/:id/comments", async (c) => {
    const actor = actorOf(c);
    const [doctype, id] = pathTuple(c, [["doctype", "string"], ["id", "string"]]);
    const body = await jsonBody(c, CommentWriteSchema);
    return c.json(await commentsCreate(state, actor, doctype, id, body));
  });
  app.delete("/api/v1/erp/:doctype/:id/comments/:comment", async (c) => {
    const actor = actorOf(c);
    const [doctype, id, commentId] = pathTuple(c, [
      ["doctype", "string"],
      ["id", "string"],
      ["comment", "string"],
    ]);
    await commentsDelete(state, actor, doctype, id, commentId);
    return c.body(null, 204);
  });
  app.get("/api/v1/erp/:doctype/:id/files", async (c) => {
    const actor = actorOf(c);
    const [doctype, id] = pathTuple(c, [["doctype", "string"], ["id", "string"]]);
    const path: [string, string] = [doctype, id];
    return c.json(await withRows(state, actor, path, "omz_bridge.api.files", file));
  });
  return app;
}

/**
 * What the caller's ERP roles allow, so the app shows only the actions that will work: `purchase`,
 * `accounts`, `approve` and `admin`, each true or false.
 */
export type Can = Record<string, boolean>;

/** The ERP and the caller. */
export interface Info {
  /** False while the ERP is installed but not ready; `status` and `detail` say why. */
  configured: boolean;
  /** `ready`, `installing` or `error`. */
  status: string;
  detail: string | null;
  company: string | null;
  currency: string | null;
  /** The ERP's own web interface, for rare admin work. */
  desk_url: string | null;
  user: Person | null;
  /** The caller's roles in the ERP. */
  roles: string[];
  /** The caller's `erp:*` permissions in Omegastar Zero. */
  permissions: string[];
  can: Can;
  /** How many documents of each type the caller can see; absent when unknown. */
  counts?: JsonMap;
}

/** Whether the caller holds `erp:admin` in Omegastar Zero. */
export type OmzAdmin = "Yes" | "No";

function omzAdminOf(actor: Actor): OmzAdmin {
  return actor.can(ADMIN) ? "Yes" : "No";
}

/** What `roles` in the ERP allow, plus `erp:admin` in Omegastar Zero. Keys in order, as a `BTreeMap`. */
export function can(roles: readonly string[], omzAdmin: OmzAdmin): Can {
  const admin = omzAdmin === "Yes";
  const has = (wanted: string[]) => roles.some((role) => wanted.includes(role));
  return {
    accounts: has(["Accounts User", "Accounts Manager"]),
    admin: admin || has(["System Manager"]),
    approve: has(["Purchase Manager", "Accounts Manager", "Sales Manager"]),
    purchase: has(["Purchase User", "Purchase Manager"]),
  };
}

function permissions(actor: Actor): string[] {
  return [READ, WRITE, APPROVE, ADMIN].filter((permission) => actor.can(permission));
}

/** The answer while the ERP is not ready, or `null` once it is. */
export function notReady(engine: Engine, actor: Actor): Info | null {
  let status: string;
  let detail: string | null;
  switch (engine.phase) {
    case "absent":
      throw new ErpError({
        kind: "Core",
        error: OmzError.domain(
          404,
          "erp_not_installed",
          "the ERP is not installed",
          "An admin installs it with erp.admin_install (omzero erp admin-install).",
        ),
      });
    case "installing":
      [status, detail] = ["installing", engine.step ?? null];
      break;
    case "failed":
      [status, detail] = ["error", engine.error ?? null];
      break;
    case "installed":
      if (engine.enabled) return null;
      [status, detail] = ["error", "An admin turned the ERP off; erp.admin_enable turns it on again."];
      break;
  }
  return {
    configured: false,
    status,
    detail,
    company: engine.company?.name ?? null,
    currency: api.currency(engine),
    desk_url: null,
    user: null,
    roles: [],
    permissions: permissions(actor),
    can: can([], omzAdminOf(actor)),
  };
}

/** The ready answer from what the bridge reports. */
export function ready(engine: Engine, actor: Actor, found: unknown, email: string, name: string | null): Info {
  const raw = get(found, "roles");
  const roles = Array.isArray(raw) ? raw.filter((role): role is string => typeof role === "string") : [];
  const counts = get(found, "counts");
  const answer: Info = {
    configured: true,
    status: "ready",
    detail: null,
    company: optional(found, "company") ?? engine.company?.name ?? null,
    currency: optional(found, "currency") ?? api.currency(engine),
    desk_url: engine.url ?? null,
    user: { email, name: name ?? optional(found, "full_name") ?? email },
    roles,
    permissions: permissions(actor),
    can: can(roles, omzAdminOf(actor)),
  };
  // The bridge's counts as they came, numbers and all: `parseJson` kept serde's text of each.
  if (isMap(counts)) answer.counts = counts;
  return answer;
}

/** The email the caller has: a person's own, or the ERP user their key runs as. */
function callerEmail(actor: Actor, sessionUser: string): string {
  return actor.data.kind === "user" ? actor.data.email : sessionUser;
}

async function info(state: AppState, actor: Actor): Promise<Info> {
  api.require(actor, READ);
  const engine = await store.load(state);
  const waiting = notReady(engine, actor);
  if (waiting !== null) return waiting;
  return withSession(state, actor, async (session) => {
    const found = await session.frappe.call("omz_bridge.api.info", {});
    const email = callerEmail(actor, session.user);
    const known = await api.names(state, [email]);
    const name = known.get(asciiLower(email)) ?? null;
    return ready(session.engine, actor, found, email, name);
  });
}

/**
 * A search across the books. `q`: matches ids and names. `types`: comma-separated document types, such as
 * `bill,supplier`; every type when absent. `limit`: at most this many hits of each type; 10 when absent, at most 50.
 */
export type SearchQuery = z.output<typeof SearchQuerySchema>;

/** One search hit. */
export interface Hit {
  doctype: string;
  id: string;
  title: string;
  status: string | null;
  /** The app page that opens it. */
  url: string;
  desk_url: string;
}

/** The field each type's name is in. */
export function titleField(kind: Kind): string {
  switch (kind) {
    case "purchase_order":
    case "bill":
    case "supplier":
      return "supplier_name";
    case "invoice":
    case "customer":
      return "customer_name";
    case "payment":
      return "party_name";
    case "item":
      return "item_name";
  }
}

/** The types a search covers. */
export function searchTypes(types: string | null | undefined): Kind[] {
  const trimmed = types == null ? "" : types.trim();
  if (trimmed === "") return [...KINDS];
  return trimmed.split(",").map((slug) => {
    const found = kindFromSlug(slug.trim());
    if (found === null) throw ErpError.field("types", `${slug.trim()} is not a document type`);
    return found;
  });
}

export function hit(ctx: Context, kind: Kind, row: unknown): Hit {
  const id = text(row, "name");
  return {
    doctype: kindSlug(kind),
    id,
    title: optional(row, titleField(kind)) ?? id,
    status: optional(row, "status"),
    url: kindAppPath(kind, id),
    desk_url: ctx.deskUrl(kind, id),
  };
}

/** Whether `error` is the core `Forbidden` error, alone or as `ErpError::Core`. */
function isForbidden(error: unknown): boolean {
  const core = error instanceof ErpError ? error.error : error;
  return core instanceof OmzError && core.kind === "forbidden";
}

/**
 * Every type is searched at once, and the hits join in the order of `kinds`.
 * The first type in that order that fails gives the error, as when they were searched one by one.
 */
async function search(state: AppState, actor: Actor, query: SearchQuery): Promise<Items<Hit>> {
  api.require(actor, READ);
  if (query.q.trim() === "") throw ErpError.field("q", "is required");
  const kinds = searchTypes(query.types);
  const limit = Math.min(Math.max(query.limit ?? 10, 1), 50);
  return withSession(state, actor, async (session) => {
    const perKind = await mapInOrder(kinds, kinds.length, async (kind): Promise<Hit[]> => {
      const filters = new Filters();
      filters.search(query.q, ["name", titleField(kind)]);
      const withStatus = !(kind === "supplier" || kind === "customer" || kind === "item");
      const fields = ["name", titleField(kind)];
      if (withStatus) fields.push("status");
      const paging: Paging = { limit, cursor: null };
      let rows: unknown[];
      try {
        [, rows] = await api.rows(session, [kind, fields], filters, "modified desc", paging);
      } catch (error) {
        if (isForbidden(error)) return [];
        throw error;
      }
      const ctx = await api.context(state, session.engine, kind, []);
      return rows.slice(0, limit).map((row) => hit(ctx, kind, row));
    });
    const found: Hit[] = perKind.flat();
    return { items: found, next_cursor: null };
  });
}

/** A comment on a document. */
export interface Comment {
  id: string;
  /** The comment as the ERP keeps it, which may hold simple HTML. */
  body: string;
  author: Person;
  created_at: string;
}

export function comment(ctx: Context, row: unknown): Comment {
  const email = optional(row, "comment_email") ?? text(row, "comment_by");
  const author = ctx.person(email);
  const by = optional(row, "comment_by");
  if (author.name === email && by !== null) author.name = by;
  return {
    id: text(row, "name"),
    body: text(row, "content"),
    author,
    created_at: time(text(row, "creation")),
  };
}

async function withRows<T>(
  state: AppState,
  actor: Actor,
  [doctype, id]: [string, string],
  method: string,
  convert: (ctx: Context, row: unknown) => T,
): Promise<Items<T>> {
  api.require(actor, READ);
  const kind = api.kind(doctype);
  return withSession(state, actor, async (session) => {
    const found = await session.frappe.call(method, { doctype: kindDoctype(kind), name: id });
    const rows: unknown[] = Array.isArray(found) ? found : [];
    const ctx = await api.context(state, session.engine, kind, []);
    const emails = rows.map((row) => text(row, "comment_email"));
    for (const [email, name] of await api.names(state, emails)) ctx.names.set(email, name);
    return { items: rows.map((row) => convert(ctx, row)), next_cursor: null };
  });
}

export interface CommentWrite {
  body: string;
}

export const CommentWriteSchema = serde(z.strictObject({ body: z.string() }), { name: "CommentWrite" });

async function commentsCreate(
  state: AppState,
  actor: Actor,
  doctype: string,
  id: string,
  body: CommentWrite,
): Promise<Comment> {
  api.require(actor, WRITE);
  const kind = api.kind(doctype);
  if (body.body.trim() === "") throw ErpError.field("body", "is required");
  const content = body.body.trim();
  return withSession(state, actor, async (session) => {
    const row = await session.frappe.call("omz_bridge.api.comment", {
      doctype: kindDoctype(kind),
      name: id,
      content,
    });
    const ctx = await api.context(state, session.engine, kind, []);
    for (const [email, name] of await api.names(state, [text(row, "comment_email")])) ctx.names.set(email, name);
    return comment(ctx, row);
  });
}

/** Whose comments the caller may delete: their own, or anyone's as an ERP admin. */
export type Reach = "Own" | "Any";

/** ASCII case-insensitive equality, as Rust's `eq_ignore_ascii_case`. */
function sameIgnoringAsciiCase(a: string, b: string): boolean {
  return asciiLower(a) === asciiLower(b);
}

/** Only its author or an ERP admin deletes a comment. */
export function mayDelete(row: unknown, user: string, reach: Reach): void {
  const author = optional(row, "comment_email") ?? "";
  if (reach === "Any" || sameIgnoringAsciiCase(author.trim(), user.trim())) return;
  throw new ErpError({
    kind: "Core",
    error: OmzError.domain(
      403,
      "forbidden",
      "only its author or an ERP admin can delete this comment",
      "Ask the author, or someone with erp:admin.",
    ),
  });
}

async function commentsDelete(state: AppState, actor: Actor, doctype: string, id: string, commentId: string): Promise<void> {
  let reach: Reach;
  if (actor.can(ADMIN)) {
    reach = "Any";
  } else {
    api.require(actor, WRITE);
    reach = "Own";
  }
  const kind = api.kind(doctype);
  await withSession(state, actor, async (session) => {
    const found = await session.frappe.call("omz_bridge.api.comments", { doctype: kindDoctype(kind), name: id });
    const row = Array.isArray(found) ? found.find((each) => text(each, "name") === commentId) : undefined;
    if (row === undefined) throw new ErpError({ kind: "Core", error: OmzError.notFound("comment") });
    mayDelete(row, session.user, reach);
    await session.frappe.delete("Comment", commentId);
  });
  await api.record(state, actor, [kind, "comment_deleted"], id, { comment: commentId });
}

/** A file attached to a document. */
export interface File {
  id: string;
  name: string;
  /** Where the ERP serves it; a private file needs an ERP sign-in. */
  url: string;
  size: number;
  private: boolean;
  created_at: string;
}

export function file(ctx: Context, row: unknown): File {
  const path = text(row, "file_url");
  const url = ctx.desk !== null && path.startsWith("/") ? `${ctx.desk.replace(/\/+$/, "")}${path}` : path;
  const size = asU64(get(row, "file_size"));
  const priv = asI64(get(row, "is_private"));
  return {
    id: text(row, "name"),
    name: text(row, "file_name"),
    url,
    size: size ?? 0,
    private: (priv ?? 0) !== 0,
    created_at: time(text(row, "creation")),
  };
}
