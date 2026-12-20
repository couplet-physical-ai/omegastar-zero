// What the ERP operations share: the conversion context, list paging, filters and the draft check.

import { type Actor, type AppState, OmzError, audit, compareUtf8, query } from "../../core/index.ts";
import { Context, type Kind, asciiLower, emails, kindDoctype, kindFromSlug, kindLabel, kindSlug } from "./docs.ts";
import { ADMIN, APPROVE, READ, WRITE } from "./index.ts";
import type { Json } from "./frappe.ts";
import type { Session } from "./keys.ts";
import { ErpError, type Items, type Paging, asI64, get, pagingLimit, pagingPage, pagingStart, text } from "./model.ts";
import type { Engine } from "./store.ts";

// The company currency, `USD` until the books say otherwise.
export function currency(engine: Engine): string {
  return engine.company?.currency ?? "USD";
}

// The context for converting `rows` of `kind`: the names of the people they name and who submitted them.
export async function context(state: AppState, engine: Engine, which: Kind, docs: unknown[]): Promise<Context> {
  const pool = state.db().pool();
  const found: string[] = docs.flatMap((row) => emails(row));
  const ids = docs.map((row) => text(row, "name"));
  const submitters = new Map<string, string>();
  if (ids.length > 0) {
    const rowsFound = await query(() =>
      pool.unsafe(
      "SELECT DISTINCT ON (docname) docname, actor_email FROM omz.erp_events " +
        "WHERE doctype = $1 AND docname = ANY($2) AND actor_email IS NOT NULL " +
        "ORDER BY docname, received_at DESC",
        [kindDoctype(which), pool.array(ids) as never],
      ),
    );
    for (const row of rowsFound) {
      const id = String(row.docname);
      const email = String(row.actor_email);
      found.push(email);
      submitters.set(`${kindDoctype(which)}\u0000${id}`, email);
    }
  }
  return new Context({
    currency: currency(engine),
    desk: engine.url,
    names: await names(state, found),
    submitters,
  });
}

// The names Omegastar Zero knows for `emails`, by lowercase email.
export async function names(state: AppState, addresses: string[]): Promise<Map<string, string>> {
  const wanted = [...new Set(addresses.map(asciiLower))].toSorted(compareUtf8);
  if (wanted.length === 0) {
    return new Map();
  }
  const pool = state.db().pool();
  const people = await query(() =>
    pool.unsafe("SELECT lower(email), name FROM omz.people WHERE lower(email) = ANY($1)", [
      pool.array(wanted) as never,
    ]),
  );
  const found = new Map<string, string>();
  for (const row of people) {
    const email = String(row.lower);
    const name = row.name as string | null;
    if (name !== null && name.trim() !== "") {
      found.set(email, name);
    }
  }
  return found;
}

// One page of a list call.
export class Query {
  filters: Json[] = [];
  orFilters: Json[] = [];

  add(field: string, op: string, value: Json): void {
    this.filters.push([field, op, value]);
  }

  // Matches `q` against each of `fields`.
  search(q: string | null | undefined, fields: readonly string[]): void {
    const trimmed = q == null ? "" : q.trim();
    if (trimmed !== "") {
      const pattern = `%${likeEscape(trimmed)}%`;
      this.orFilters = fields.map((field) => [field, "like", pattern]);
    }
  }
}

// `text` with the `LIKE` wildcards taken literally.
export function likeEscape(input: string): string {
  return input.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

// Rows of `kind` for one page, plus the offset they start at.
export async function rows(
  session: Session,
  [which, fields]: [Kind, readonly string[]],
  filters: Query,
  orderBy: string,
  paging: Paging,
): Promise<[bigint, unknown[]]> {
  const start = pagingStart(paging);
  const found = await session.frappe.list({
    doctype: kindDoctype(which),
    fields,
    filters: filters.filters,
    orFilters: filters.orFilters,
    orderBy,
    groupBy: "",
    start,
    fetch: pagingLimit(paging) + 1,
  });
  return [start, found];
}

// A page of `kind` converted with `convert`.
export async function page<T>(
  state: AppState,
  session: Session,
  [which, convert]: [Kind, (ctx: Context, row: unknown) => T],
  [start, found]: [bigint, unknown[]],
  paging: Paging,
): Promise<Items<T>> {
  const ctx = await context(state, session.engine, which, found);
  return pagingPage(
    paging,
    start,
    found.map((row) => convert(ctx, row)),
  );
}

// The document as one, converted.
export async function one<T>(
  state: AppState,
  session: Session,
  which: Kind,
  doc: unknown,
  convert: (ctx: Context, row: unknown) => T,
): Promise<T> {
  const ctx = await context(state, session.engine, which, [doc]);
  return convert(ctx, doc);
}

// `doc.docstatus` as serde_json's `as_i64`.
function docstatus(doc: unknown): number | null {
  return asI64(get(doc, "docstatus"));
}

// A draft, or `409 erp_not_draft`.
export function draft(which: Kind, doc: unknown): void {
  if ((docstatus(doc) ?? 0) === 0) {
    return;
  }
  throw ErpError.fromCore(
    OmzError.conflict(
      "erp_not_draft",
      `${kindLabel(which)} ${text(doc, "name")} is no longer a draft; cancel it and amend a copy instead`,
    ),
  );
}

// A submitted document, or `409 erp_not_submitted`.
export function submitted(which: Kind, doc: unknown): void {
  if (docstatus(doc) === 1) {
    return;
  }
  throw ErpError.fromCore(
    OmzError.conflict("erp_not_submitted", `${kindLabel(which)} ${text(doc, "name")} is not submitted`),
  );
}

// The caller needs `permission`; any ERP permission lets them read,
// and approving counts as writing for approvals, whose actions the ERP's own roles then decide.
export function require(actor: Actor, permission: string): void {
  const also: string[] = permission === READ ? [WRITE, APPROVE, ADMIN] : permission === APPROVE ? [ADMIN] : [];
  if (also.some((other) => actor.can(other))) {
    return;
  }
  try {
    actor.require(permission);
  } catch (error) {
    throw error instanceof OmzError ? ErpError.fromCore(error) : error;
  }
}

// A draft that may be deleted, or `409 erp_not_draft`: submitted and cancelled documents stay in the books.
export function deletable(which: Kind, doc: unknown): void {
  const status = docstatus(doc) ?? 0;
  if (status === 0) {
    return;
  }
  const where = status === 1 ? "submitted; cancel it instead" : "cancelled and stays in the books";
  throw ErpError.fromCore(
    OmzError.conflict(
      "erp_not_draft",
      `only a draft can be deleted; ${kindLabel(which)} ${text(doc, "name")} is ${where}`,
    ),
  );
}

// `409 erp_linked` for a record other records use, with the reason the books gave and how to disable it instead.
export function inUse(which: Kind, id: string, error: ErpError): ErpError {
  const core = error.error;
  if (core === null || core.kind !== "conflict" || core.code !== "erp_linked") {
    return error;
  }
  const message = core.message;
  let hint: string;
  switch (which) {
    case "supplier":
      hint = 'Disable it with erp.suppliers_update and {"disabled": true}.';
      break;
    case "customer":
      hint = 'Disable it with erp.customers_update and {"disabled": true}.';
      break;
    case "item":
      hint = 'Disable it with erp.items_update and {"disabled": true}.';
      break;
    default:
      hint = "Remove what links to it first.";
  }
  return ErpError.fromCore(
    OmzError.domain(
      409,
      "erp_linked",
      `${kindLabel(which)} ${id} is used by other records, so it cannot be deleted; disable it instead. ${message}`,
      hint,
    ),
  );
}

// Writes `erp.<kind>_<what>` for `id` to the audit log, once the books took the change.
export async function record(
  state: AppState,
  actor: Actor,
  [which, what]: [Kind, string],
  id: string,
  data: unknown,
): Promise<void> {
  await audit.record(
    state.db().pool(),
    actor,
    `erp.${kindSlug(which)}_${what}`,
    `erp:${kindSlug(which)}:${id}`,
    data,
  );
}

// Approvals: an approver or anyone who writes; the ERP's roles decide which actions they get.
export function requireApprover(actor: Actor): void {
  if (actor.can(WRITE)) {
    return;
  }
  require(actor, APPROVE);
}

// A document type in a path: one of the slugs, or `404`.
export function kind(slug: string): Kind {
  const found = kindFromSlug(slug);
  if (found === null) {
    throw ErpError.fromCore(OmzError.notFound("ERP document type"));
  }
  return found;
}
