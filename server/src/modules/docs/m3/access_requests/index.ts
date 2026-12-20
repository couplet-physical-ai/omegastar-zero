/**
 * Access requests let a person ask for a page access level. Page admins can grant the request by adding the person's
 * key to the governing access list, or deny it. The response does not reveal whether the page exists.
 */

import type { Context } from "hono";
import { z } from "zod";

import {
  type AppState,
  ListQuery,
  type OmzEnv,
  OmzError,
  Page,
  json,
  jsonBody,
  queryParams,
  serde,
  sortKeys,
  u32,
} from "../../../../core/index.ts";

import { Caller, type Level } from "../../caller.ts";
import { serdeUuid } from "../../db/schemas.ts";
import { pathUuid } from "../../http.ts";
import { LevelSchema } from "../../level.ts";

import { ask } from "./ask.ts";
import { deny, grant } from "./decide.ts";
import { withdraw } from "./withdraw.ts";

export { ask } from "./ask.ts";
export { deny, grant } from "./decide.ts";
export { withdraw } from "./withdraw.ts";

/** The columns every request read selects, `request_columns!()`. */
const REQUEST_COLUMNS =
  "SELECT r.id, r.page_id, coalesce(p.title, '') AS page_title, s.key AS space_key, " +
  "coalesce(omz.docs_person_json(r.person_id), '{}'::jsonb) AS person, " +
  "CASE r.level WHEN 1 THEN 'view' WHEN 2 THEN 'comment' ELSE 'edit' END AS level, r.message, r.status, " +
  "omz.docs_person_json(r.decided_by) AS decided_by, r.created_at " +
  "FROM omz.docs_access_requests r";

/** Longest request message, in characters. */
export const MAX_MESSAGE_CHARS = 1000;
/** The stale hint when the requester left. */
export const STALE_INACTIVE = "the requester is no longer active";
/** The stale hint when the page went to another space. */
export const STALE_MOVED = "the page moved to another space since the request; ask them to request again";

/** What you ask for on a page. */
export interface AskIn {
  /** view | comment | edit */
  level: Level;
  /** Why you need it, at most 1000 characters. */
  message: string;
}

/** How an admin grants a request. */
export interface GrantIn {
  /** The level to give (view, comment or edit); the requested one when absent. */
  level: Level | null;
}

/** Your request went in, or nothing happened; the answer is the same either way. */
export interface Asked {
  requested: boolean;
}

export interface AccessRequest {
  id: string;
  page_id: string | null;
  page_title: string;
  space_key: string;
  /** The requester. */
  person: unknown;
  /** view | comment | edit */
  level: string;
  message: string;
  /** pending | granted | denied */
  status: string;
  decided_by: unknown;
  created_at: string;
}

/** One page of requests. */
export interface AccessRequestPage {
  items: AccessRequest[];
  next_cursor: string | null;
}

export interface RequestList {
  limit: number | null;
  cursor: string | null;
  /** pending (default) | all */
  status: string | null;
  /** Only this page's requests. */
  page_id: string | null;
}

/** `struct AskIn` (`deny_unknown_fields`); `message` is `#[serde(default)]` (missing is "", null is refused). */
export const AskInSchema = serde(
  z.strictObject({
    level: LevelSchema,
    message: z.string().default(""),
  }),
  { name: "AskIn" },
);

/** `struct GrantIn` (`deny_unknown_fields`); `level` is an `Option` (missing or null). */
export const GrantInSchema = serde(z.strictObject({ level: LevelSchema.nullish() }), { name: "GrantIn" }).transform(
  (g): GrantIn => ({ level: g.level ?? null }),
);

/** `struct RequestList` as serde_urlencoded reads it; every field is an `Option`. */
export const RequestListSchema = serde(
  z.object({
    limit: u32().nullish(),
    cursor: z.string().nullish(),
    status: z.string().nullish(),
    page_id: serdeUuid().nullish(),
  }),
  { name: "RequestList" },
).transform(
  (q): RequestList => ({
    limit: q.limit ?? null,
    cursor: q.cursor ?? null,
    status: q.status ?? null,
    page_id: q.page_id ?? null,
  }),
);

/** The keyset key of the list: a `Uuid` (`cursor_key::<Uuid>()`). */
const CURSOR_KEY = serdeUuid();

export function notFound(): OmzError {
  return OmzError.notFound("access request");
}

/** One row of [`REQUEST_COLUMNS`], in the struct's field order. */
function requestOf(row: readonly unknown[]): AccessRequest {
  const [id, pageId, pageTitle, spaceKey, person, level, message, status, decidedBy, createdAt] = row;
  return {
    id: String(id),
    page_id: pageId === null || pageId === undefined ? null : String(pageId),
    page_title: String(pageTitle),
    space_key: String(spaceKey),
    person: sortKeys(person),
    level: String(level),
    message: String(message),
    status: String(status),
    decided_by: decidedBy === undefined ? null : sortKeys(decidedBy),
    created_at: String(createdAt),
  };
}

/** `POST /api/v1/docs/pages/{id}/access-requests` (`docs.access_request_create`). */
export async function accessRequestCreate(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const input: AskIn = await jsonBody(c, AskInSchema);
  caller.read();
  await ask(state, caller, id, input);
  const asked: Asked = { requested: true };
  return json(c, asked, 202);
}

/** `DELETE /api/v1/docs/pages/{id}/access-requests` (`docs.access_request_withdraw`). */
export async function accessRequestWithdraw(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  caller.read();
  await withdraw(state, caller, id);
  return c.body(null, 204);
}

/** `GET /api/v1/docs/access-requests` (`docs.access_requests_list`). */
export async function accessRequestsList(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const list: RequestList = queryParams(c, RequestListSchema);
  caller.read();
  let all: boolean;
  const status = list.status === null ? null : list.status.trim();
  if (status === null || status === "" || status === "pending") {
    all = false;
  } else if (status === "all") {
    all = true;
  } else {
    throw OmzError.badRequest("bad_request", "status is pending or all");
  }
  const query = new ListQuery({
    limit: list.limit ?? undefined,
    cursor: list.cursor ?? undefined,
  });
  const before = query.cursorKey(CURSOR_KEY) ?? null;
  const rows = (await state
    .db()
    .sql.unsafe(
      REQUEST_COLUMNS +
        " JOIN omz.docs_pages p ON p.id = r.page_id JOIN omz.docs_spaces s ON s.id = p.space_id " +
        "WHERE ($1 OR r.status = 'pending') AND ($2::uuid IS NULL OR r.page_id = $2) " +
        "AND ($3::uuid IS NULL OR r.id < $3) AND p.deleted_at IS NULL AND s.deleted_at IS NULL " +
        "AND (s.shared OR s.owner_id = $5) " +
        "AND ($6 OR greatest(coalesce((SELECT l.level FROM omz.docs_acl_levels($4) l WHERE l.acl_id = p.acl_id), 0), " +
        "coalesce((SELECT l.level FROM omz.docs_acl_levels($4) l WHERE l.acl_id = s.acl_id), 0)) " +
        "= 4) " +
        "ORDER BY r.id DESC LIMIT $7",
      [all, list.page_id, before, [...caller.keys()], caller.personId(), caller.superAdmin(), query.fetch()],
    )
    .values()) as unknown as unknown[][];
  const page = Page.fromRows(rows.map(requestOf), query, (row) => row.id);
  const out: AccessRequestPage = { items: page.items, next_cursor: page.next_cursor };
  return json(c, out);
}

/** `POST /api/v1/docs/access-requests/{id}/grant` (`docs.access_request_grant`). */
export async function accessRequestGrant(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  // `Option<Json<GrantIn>>`: no Content-Type is no body; any Content-Type is read as `Json` would.
  const input =
    c.req.header("content-type") === undefined ? null : await jsonBody(c, GrantInSchema);
  caller.write();
  const level: Level | null = input?.level ?? null;
  return json(c, await grant(state, caller, id, level));
}

/** `POST /api/v1/docs/access-requests/{id}/deny` (`docs.access_request_deny`). */
export async function accessRequestDeny(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  caller.write();
  return json(c, await deny(state, caller, id));
}

/** One request as the list shows it. */
export async function read(state: AppState, id: string): Promise<AccessRequest> {
  const rows = (await state
    .db()
    .sql.unsafe(
      REQUEST_COLUMNS +
        " LEFT JOIN omz.docs_pages p ON p.id = r.page_id JOIN omz.docs_spaces s ON s.id = r.space_id WHERE r.id = $1",
      [id],
    )
    .values()) as unknown as unknown[][];
  const found = rows[0];
  if (found === undefined) {
    throw notFound();
  }
  return requestOf(found);
}
