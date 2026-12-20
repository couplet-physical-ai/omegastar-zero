// Approvals: drafts waiting for someone to approve or reject them.
// With an approval workflow the actions are its transitions; without one,
// a draft the caller may submit can be approved (submitted) or rejected.

import { Hono } from "hono";
import type { Context as HonoContextOf } from "hono";
import { z } from "zod";
import { actorOf, bool, jsonBody, pathTuple, queryParams, serde, u32 } from "../../core/index.ts";
import type { AppState, OmzEnv } from "../../core/index.ts";
import { context, kind as pathKind, require as requirePermission, requireApprover } from "./api.ts";
import { Context, get, kindDoctype, kindFromDoctype, kindSlug, time } from "./docs.ts";
import type { Kind, Person } from "./docs.ts";
import type { Json } from "./frappe.ts";
import { withSession } from "./keys.ts";
import { ErpError, moneyOf, optional, pagingLimit, pagingPage, pagingStart, text } from "./model.ts";
import type { Items, Money, Paging } from "./model.ts";
import { READ } from "./index.ts";

/** The document types approvals cover. */
export const APPROVABLE: readonly Kind[] = ["purchase_order", "bill", "invoice"];

type HonoContext = HonoContextOf<OmzEnv>;

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/erp/approvals", (c) => approvalsList(state, c));
  app.post("/api/v1/erp/approvals/:doctype/:id", (c) => {
    const [doctype, id] = pathTuple(c, [["doctype", "string"], ["id", "string"]]);
    return approvalsAct(state, c, doctype, id);
  });
  return app;
}

/** A draft waiting for approval. */
export interface Approval {
  /** `purchase_order`, `bill` or `invoice`. */
  doctype: string;
  id: string;
  /** The supplier's or customer's name. */
  title: string;
  total: Money;
  workflow_state: string | null;
  /** What the caller may do, such as `Approve` and `Reject`; empty when they may not act. */
  actions: string[];
  requested_by: Person;
  modified: string;
  desk_url: string;
}

/** An approval as the bridge reports it, in the API's shape. */
export function approval(ctx: Context, row: Json): Approval {
  const doctype = text(row, "doctype");
  const kind = kindFromDoctype(doctype);
  const id = text(row, "name");
  const currency = optional(row, "currency") ?? ctx.currency;
  const listed = get(row, "actions");
  const actions = Array.isArray(listed)
    ? listed.filter((action): action is string => typeof action === "string")
    : [];
  return {
    doctype: kind === null ? doctype : kindSlug(kind),
    id,
    title: optional(row, "title") ?? id,
    total: moneyOf((get(row, "total") ?? null) as Json, currency),
    workflow_state: optional(row, "workflow_state"),
    actions,
    requested_by: ctx.person(text(row, "owner")),
    modified: time(text(row, "modified")),
    desk_url: kind === null ? "" : ctx.deskUrl(kind, id),
  };
}

/** The approvals list. */
/**
 * `mine`: only drafts the caller can act on; true when absent. `limit`: at most 200; 50 when absent.
 * `cursor`: `next_cursor` of the previous page. Every field an `Option`.
 */
export const ApprovalQuerySchema = serde(
  z.object({
    mine: bool().nullish().describe("Only drafts the caller can act on; true when absent."),
    limit: u32().nullish().describe("At most 200; 50 when absent."),
    cursor: z.string().nullish().describe("`next_cursor` of the previous page."),
  }),
  { name: "ApprovalQuery" },
);
export type ApprovalQuery = z.output<typeof ApprovalQuerySchema>;

async function approvalsList(state: AppState, c: HonoContext): Promise<Response> {
  const actor = actorOf(c);
  const query: ApprovalQuery = queryParams(c, ApprovalQuerySchema);
  requirePermission(actor, READ);
  const paging: Paging = { limit: query.limit, cursor: query.cursor };
  const start = pagingStart(paging);
  const mine = query.mine ?? true;
  const page: Items<Approval> = await withSession(state, actor, async (session) => {
    const args: Json = { limit: pagingLimit(paging) + 1, mine: mine ? 1 : 0, start };
    const found = await session.frappe.call("omz_bridge.api.approvals", args);
    const listed = get(found, "items");
    const rows: Json[] = Array.isArray(listed) ? (listed as Json[]) : [];
    const ctx = await context(state, session.engine, "purchase_order", rows);
    return pagingPage(
      paging,
      start,
      rows.map((row) => approval(ctx, row)),
    );
  });
  return c.json(page);
}

/**
 * An approval action. `action`: one of the approval's `actions`, such as `Approve` or `Reject`.
 * `reason` (`Option`): why; kept as a comment on the document.
 */
export const ActSchema = serde(
  z.strictObject({
    action: z.string().describe("One of the approval's `actions`, such as `Approve` or `Reject`."),
    reason: z.string().nullish().describe("Why; kept as a comment on the document."),
  }),
  { name: "Act" },
).describe("An approval action.");
export type Act = z.output<typeof ActSchema>;

/** A type approvals cover, from a path. */
export function approvable(slug: string): Kind {
  const found = pathKind(slug);
  if (APPROVABLE.includes(found)) return found;
  throw ErpError.field("doctype", "approvals cover purchase_order, bill and invoice");
}

/** A refusal without a field names `action`, the body's only required field. */
export function aboutAction(error: unknown): unknown {
  if (error instanceof ErpError && error.kind === "Invalid" && Object.keys(error.fields).length === 0) {
    return ErpError.field("action", error.message);
  }
  return error;
}

async function approvalsAct(
  state: AppState,
  c: HonoContext,
  doctype: string,
  id: string,
): Promise<Response> {
  const actor = actorOf(c);
  const body: Act = await jsonBody(c, ActSchema);
  requireApprover(actor);
  const kind = approvable(doctype);
  if (body.action.trim() === "") throw ErpError.field("action", "is required");
  const found: Approval = await withSession(state, actor, async (session) => {
    const args: Json = { action: body.action.trim(), doctype: kindDoctype(kind), name: id, reason: body.reason ?? null };
    let row: Json;
    try {
      row = await session.frappe.call("omz_bridge.api.act", args);
    } catch (error) {
      throw aboutAction(error);
    }
    const ctx = await context(state, session.engine, kind, [row]);
    return approval(ctx, row);
  });
  return c.json(found);
}
