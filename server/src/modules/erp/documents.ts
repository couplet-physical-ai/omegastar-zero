// Purchase orders, bills, invoices and payments: list, read, write drafts, submit, cancel, receive and pay.

import { type Context as HonoCtx, Hono } from "hono";
import { z } from "zod";

import {
  type Actor,
  actorOf,
  type AppState,
  fromValue,
  jsonBody,
  nowTimestamp,
  type OmzEnv,
  pathParam,
  queryParams,
  u32,
} from "../../core/index.ts";
import * as api from "./api.ts";
import { Query as Filters } from "./api.ts";
import * as docs from "./docs.ts";
import type { Bill, Context, Invoice, Kind, Payment, PurchaseOrder } from "./docs.ts";
import { kindDoctype } from "./docs.ts";
import type { Json, ListCall } from "./frappe.ts";
import { READ, WRITE } from "./index.ts";
import { type Session, withSession } from "./keys.ts";
import { ErpError, type Items, type Paging, get } from "./model.ts";
import { keepWorkflows, keptWorkflows, workflowChanges } from "./workflows.ts";
import * as writes from "./writes.ts";
import {
  BillWriteSchema,
  Check,
  InvoiceWriteSchema,
  PaymentWriteSchema,
  PurchaseOrderWriteSchema,
  ReceiveWriteSchema,
  type BillWrite,
  type Doc,
  type InvoiceWrite,
  type PaymentWrite,
  type PurchaseOrderWrite,
  type ReceiveWrite,
} from "./writes.ts";

const COMMON_FIELDS = ["name", "docstatus", "status", "owner", "modified_by", "modified"] as const;
const PO_FIELDS = [
  "supplier",
  "supplier_name",
  "transaction_date",
  "schedule_date",
  "grand_total",
  "currency",
  "per_received",
  "per_billed",
  "remarks",
  "company",
] as const;
const BILL_FIELDS = [
  "supplier",
  "supplier_name",
  "bill_no",
  "bill_date",
  "posting_date",
  "due_date",
  "grand_total",
  "outstanding_amount",
  "currency",
  "company",
] as const;
const INVOICE_FIELDS = [
  "customer",
  "customer_name",
  "po_no",
  "posting_date",
  "due_date",
  "grand_total",
  "outstanding_amount",
  "currency",
  "company",
] as const;
const PAYMENT_FIELDS = [
  "payment_type",
  "party_type",
  "party",
  "party_name",
  "posting_date",
  "paid_amount",
  "received_amount",
  "paid_from_account_currency",
  "paid_to_account_currency",
  "mode_of_payment",
  "reference_no",
] as const;
const PO_STATUSES = "draft, awaiting_approval, to_receive, to_bill, completed, cancelled";
const BILL_STATUSES = "draft, awaiting_approval, unpaid, overdue, paid, cancelled";
const INVOICE_STATUSES = "draft, unpaid, overdue, paid, cancelled";

/** A list of purchase orders, bills or invoices. */
export const DocumentQuerySchema = z.object({
  status: z.string().nullish().describe("One of the list's statuses, such as `draft` or `unpaid`."),
  supplier: z.string().nullish().describe("Only this supplier's documents (purchase orders and bills)."),
  customer: z.string().nullish().describe("Only this customer's documents (invoices)."),
  due_before: z.string().nullish().describe("Keeps documents due on or before this date (bills and invoices)."),
  q: z.string().nullish().describe("Matches the id and the party's name."),
  limit: u32().nullish().describe("At most 200; 50 when absent."),
  cursor: z.string().nullish().describe("`next_cursor` of the previous page."),
});
export type DocumentQuery = z.infer<typeof DocumentQuerySchema>;

function documentQueryPaging(query: DocumentQuery): Paging {
  return { limit: query.limit ?? null, cursor: query.cursor ?? null };
}

/** Whether an approval workflow covers a document type. */
export type Workflow = "Covered" | "Absent";

/** What `postOrCancel` does to a document. */
type Posting = "Submit" | "Cancel";

/** A trimmed, non-empty value, or null. */
function given(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/** The filters of a document list. `workflow` says whether an approval workflow covers the type. */
export function documentFilters(
  kind: Kind,
  query: DocumentQuery,
  workflow: Workflow,
  today: string,
): Filters {
  const filters = new Filters();
  const check = new Check();
  const [party, partyName, partyValue] =
    kind === "invoice"
      ? (["customer", "customer_name", query.customer] as const)
      : (["supplier", "supplier_name", query.supplier] as const);
  filters.search(query.q ?? null, ["name", partyName]);
  const value = given(partyValue);
  if (value !== null) filters.add(party, "=", value);
  if (kind !== "purchase_order") {
    check.date("due_before", query.due_before);
    if (query.due_before != null) filters.add("due_date", "<=", query.due_before);
  }
  const status = given(query.status);
  if (status !== null) {
    const known = statusFilters(kind, status, workflow, today, filters);
    if (!known) {
      const allowed =
        kind === "purchase_order" ? PO_STATUSES : kind === "bill" ? BILL_STATUSES : INVOICE_STATUSES;
      check.fail("status", `use one of ${allowed}`);
    }
  }
  check.finish();
  return filters;
}

/** Adds the filters of `status`; false when the list has no such status. */
function statusFilters(
  kind: Kind,
  status: string,
  workflow: Workflow,
  today: string,
  filters: Filters,
): boolean {
  const approvable = kind === "purchase_order" || kind === "bill";
  const order = kind === "purchase_order";
  if (status === "draft") {
    filters.add("docstatus", "=", 0);
  } else if (status === "awaiting_approval" && approvable) {
    filters.add("docstatus", "=", 0);
    if (workflow === "Covered") {
      filters.add("workflow_state", "not in", ["", "Draft", "Rejected"]);
    }
  } else if (status === "cancelled") {
    filters.add("docstatus", "=", 2);
  } else if (status === "to_receive" && order) {
    filters.add("docstatus", "=", 1);
    filters.add("status", "in", ["To Receive and Bill", "To Receive"]);
  } else if (status === "to_bill" && order) {
    filters.add("docstatus", "=", 1);
    filters.add("status", "in", ["To Receive and Bill", "To Bill"]);
  } else if (status === "completed" && order) {
    filters.add("docstatus", "=", 1);
    filters.add("status", "in", ["Completed", "Closed"]);
  } else if (status === "unpaid" && !order) {
    filters.add("docstatus", "=", 1);
    filters.add("outstanding_amount", ">", 0);
  } else if (status === "overdue" && !order) {
    filters.add("docstatus", "=", 1);
    filters.add("outstanding_amount", ">", 0);
    filters.add("due_date", "<", today);
  } else if (status === "paid" && !order) {
    filters.add("docstatus", "=", 1);
    filters.add("outstanding_amount", "=", 0);
    filters.add("is_return", "=", 0);
  } else {
    return false;
  }
  return true;
}

/** Today's date in UTC, as chrono's `NaiveDate` displays it. */
function todayUtc(): string {
  return nowTimestamp().slice(0, 10);
}

/** A body built by `writes`, as the JSON the client sends. */
function json(doc: Doc): Json {
  return doc as Json;
}

/** A document type and how one of its documents reads. */
interface Shape<T> {
  kind: Kind;
  convert: (ctx: Context, doc: unknown) => T;
}

const PO: Shape<PurchaseOrder> = { kind: "purchase_order", convert: docs.purchaseOrder };
const BILL: Shape<Bill> = { kind: "bill", convert: docs.bill };
const INVOICE: Shape<Invoice> = { kind: "invoice", convert: docs.invoice };
const PAYMENT: Shape<Payment> = { kind: "payment", convert: docs.payment };

/** The document types an approval workflow covers. */
async function workflows(session: Session): Promise<string[]> {
  return workflowsFrom(await session.frappe.call("omz_bridge.api.workflows", {}));
}

/** `serde_json::from_value::<Vec<String>>(found).unwrap_or_default()`. */
export function workflowsFrom(found: unknown): string[] {
  try {
    return fromValue(z.array(z.string()), found);
  } catch {
    return [];
  }
}

export function fields(own: readonly string[], workflow: Workflow): string[] {
  const all: string[] = [...COMMON_FIELDS, ...own];
  if (workflow === "Covered") all.push("workflow_state");
  return all;
}

/**
 * One page of documents of `kind`.
 * Which types a workflow covers is asked once a minute per engine, as it changes only when an admin edits workflows.
 */
async function list<T>(
  state: AppState,
  session: Session,
  shape: Shape<T>,
  own: readonly string[],
  query: DocumentQuery,
): Promise<Items<T>> {
  const { kind, convert } = shape;
  const at = performance.now();
  const base = session.frappe.base.href;
  const kept = keptWorkflows(state, base, at);
  let covers = kept;
  if (covers === null) {
    const since = workflowChanges(state);
    covers = await workflows(session);
    keepWorkflows(state, base, covers, since, at);
  }
  const covered = covers.some((d) => d === kindDoctype(kind));
  const workflow: Workflow = covered ? "Covered" : "Absent";
  let filters: Filters;
  try {
    filters = documentFilters(kind, query, workflow, todayUtc());
  } catch (error) {
    // The serial code asked the ERP first, so a failing ERP answered before this refusal.
    // With a kept answer the ERP is asked now, and its failure still comes first.
    if (kept !== null) await workflows(session);
    throw error;
  }
  const paging = documentQueryPaging(query);
  const columns = fields(own, workflow);
  const found = await api.rows(session, [kind, columns], filters, "creation desc", paging);
  return api.page(state, session, [kind, convert], found, paging);
}

/** Reads one document of `kind` as the caller. */
async function read<T>(state: AppState, actor: Actor, shape: Shape<T>, id: string): Promise<T> {
  const { kind, convert } = shape;
  api.require(actor, READ);
  return withSession(state, actor, async (session: Session) => {
    const doc = await session.frappe.get(kindDoctype(kind), id);
    return api.one(state, session, kind, doc, convert);
  });
}

const PRICE_FIELDS = ["name", "standard_rate", "valuation_rate", "last_purchase_rate"];

/** Lines sent without a rate take their item's price; the books would price them at zero. */
async function priced(session: Session, doc: Doc): Promise<Doc> {
  const codes = writes.unpriced(doc);
  if (codes.length === 0) return doc;
  const call: ListCall = {
    doctype: "Item",
    fields: PRICE_FIELDS,
    fetch: Math.min(codes.length, 4294967295),
    filters: [["name", "in", codes]],
    orFilters: [],
    orderBy: "name asc",
    groupBy: "",
    start: 0,
  };
  const items: unknown[] = await session.frappe.list(call);
  const prices = new Map<string, number>();
  for (const item of items) {
    const name = get(item, "name");
    if (typeof name === "string") prices.set(name, docs.itemPrice(item));
  }
  writes.price(doc, prices);
  return doc;
}

/** Inserts a new draft. */
async function create<T>(state: AppState, actor: Actor, shape: Shape<T>, doc: Doc): Promise<T> {
  const { kind, convert } = shape;
  return withSession(state, actor, async (session: Session) => {
    const body = await priced(session, doc);
    const made = await session.frappe.insert(kindDoctype(kind), json(body));
    return api.one(state, session, kind, made, convert);
  });
}

/** Changes a draft. */
async function update<T>(
  state: AppState,
  actor: Actor,
  shape: Shape<T>,
  id: string,
  doc: Doc,
): Promise<T> {
  const { kind, convert } = shape;
  return withSession(state, actor, async (session: Session) => {
    const current = await session.frappe.get(kindDoctype(kind), id);
    api.draft(kind, current);
    const body = await priced(session, doc);
    const changed = await session.frappe.update(kindDoctype(kind), id, json(body));
    return api.one(state, session, kind, changed, convert);
  });
}

/** Deletes a draft. Submitted and cancelled documents stay in the books: `409 erp_not_draft`. */
async function discard(state: AppState, actor: Actor, kind: Kind, id: string): Promise<void> {
  api.require(actor, WRITE);
  await withSession(state, actor, async (session: Session) => {
    const current = await session.frappe.get(kindDoctype(kind), id);
    api.deletable(kind, current);
    try {
      await session.frappe.delete(kindDoctype(kind), id);
    } catch (error) {
      if (error instanceof ErpError) throw api.inUse(kind, id, error);
      throw error;
    }
  });
  await api.record(state, actor, [kind, "deleted"], id, {});
}

/** Submits a draft or cancels a submitted document. */
async function postOrCancel<T>(
  state: AppState,
  actor: Actor,
  shape: Shape<T>,
  id: string,
  posting: Posting,
): Promise<T> {
  const { kind, convert } = shape;
  api.require(actor, WRITE);
  return withSession(state, actor, async (session: Session) => {
    const current = await session.frappe.get(kindDoctype(kind), id);
    let done: unknown;
    if (posting === "Submit") {
      api.draft(kind, current);
      done = await session.frappe.submit(kindDoctype(kind), id);
    } else {
      api.submitted(kind, current);
      done = await session.frappe.cancel(kindDoctype(kind), id);
    }
    return api.one(state, session, kind, done, convert);
  });
}

/** Pays a submitted bill or records a customer's payment of an invoice, through the bridge. */
async function pay(
  state: AppState,
  actor: Actor,
  kind: Kind,
  id: string,
  body: PaymentWrite,
): Promise<Payment> {
  api.require(actor, WRITE);
  const args = writes.payment(body, id);
  const method = kind === "bill" ? "omz_bridge.api.pay_bill" : "omz_bridge.api.receive_payment";
  return withSession(state, actor, async (session: Session) => {
    const current = await session.frappe.get(kindDoctype(kind), id);
    api.submitted(kind, current);
    const made = await session.frappe.call(method, json(args));
    return api.one(state, session, "payment", made, docs.payment);
  });
}

/** A list of payments. */
export const PaymentQuerySchema = z.object({
  type: z.string().nullish().describe("`pay` (to suppliers) or `receive` (from customers)."),
  party: z.string().nullish().describe("Only payments to or from this supplier or customer."),
  q: z.string().nullish().describe("Matches the id, the party's name and the reference."),
  limit: u32().nullish().describe("At most 200; 50 when absent."),
  cursor: z.string().nullish().describe("`next_cursor` of the previous page."),
});
export type PaymentQuery = z.infer<typeof PaymentQuerySchema>;

export function paymentFilters(query: PaymentQuery): Filters {
  const filters = new Filters();
  filters.search(query.q ?? null, ["name", "party_name", "reference_no"]);
  const kind = query.type == null ? null : query.type.trim();
  if (kind === null || kind === "") {
    // no direction
  } else if (kind === "pay") {
    filters.add("payment_type", "=", "Pay");
  } else if (kind === "receive") {
    filters.add("payment_type", "=", "Receive");
  } else {
    throw ErpError.field("type", "use pay or receive");
  }
  const party = given(query.party);
  if (party !== null) filters.add("party", "=", party);
  return filters;
}

type HonoContext = HonoCtx<OmzEnv>;

function documentQuery(c: HonoContext): DocumentQuery {
  return queryParams(c, DocumentQuerySchema);
}

/** `Path<String>` of the `{id}` routes. */
function pathId(c: HonoContext): string {
  return pathParam(c, "id");
}

/** Whether an ERP failure answers `404`. */
function notFound(error: unknown): boolean {
  return error instanceof ErpError && error.status() === 404;
}

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();

  // Purchase orders.
  app.get("/api/v1/erp/purchase-orders", async (c) => {
    const actor = actorOf(c);
    const query = documentQuery(c);
    api.require(actor, READ);
    const page = await withSession(state, actor, (session: Session) =>
      list(state, session, PO, PO_FIELDS, query),
    );
    return c.json(page);
  });
  app.post("/api/v1/erp/purchase-orders", async (c) => {
    const actor = actorOf(c);
    const body: PurchaseOrderWrite = await jsonBody(c, PurchaseOrderWriteSchema);
    api.require(actor, WRITE);
    const doc = writes.purchaseOrder(body, "Create", todayUtc());
    return c.json(await create(state, actor, PO, doc));
  });
  app.get("/api/v1/erp/purchase-orders/:id", async (c) => {
    const actor = actorOf(c);
    return c.json(await read(state, actor, PO, pathId(c)));
  });
  app.patch("/api/v1/erp/purchase-orders/:id", async (c) => {
    const actor = actorOf(c);
    const target = pathId(c);
    const body: PurchaseOrderWrite = await jsonBody(c, PurchaseOrderWriteSchema);
    api.require(actor, WRITE);
    const doc = writes.purchaseOrder(body, "Update", todayUtc());
    return c.json(await update(state, actor, PO, target, doc));
  });
  app.delete("/api/v1/erp/purchase-orders/:id", async (c) => {
    const actor = actorOf(c);
    await discard(state, actor, "purchase_order", pathId(c));
    return c.body(null, 204);
  });
  app.post("/api/v1/erp/purchase-orders/:id/submit", async (c) => {
    const actor = actorOf(c);
    return c.json(await postOrCancel(state, actor, PO, pathId(c), "Submit"));
  });
  app.post("/api/v1/erp/purchase-orders/:id/cancel", async (c) => {
    const actor = actorOf(c);
    return c.json(await postOrCancel(state, actor, PO, pathId(c), "Cancel"));
  });
  app.post("/api/v1/erp/purchase-orders/:id/receipts", async (c) => {
    const actor = actorOf(c);
    const target = pathId(c);
    const body: ReceiveWrite = await jsonBody(c, ReceiveWriteSchema);
    api.require(actor, WRITE);
    const args = writes.receipt(body, target);
    const after = await withSession(state, actor, async (session: Session) => {
      const kind: Kind = "purchase_order";
      const current = await session.frappe.get(kindDoctype(kind), target);
      api.submitted(kind, current);
      await session.frappe.call("omz_bridge.api.receive_po", json(args));
      const now = await session.frappe.get(kindDoctype(kind), target);
      return api.one(state, session, kind, now, docs.purchaseOrder);
    });
    return c.json(after);
  });

  // Bills.
  app.get("/api/v1/erp/bills", async (c) => {
    const actor = actorOf(c);
    const query = documentQuery(c);
    api.require(actor, READ);
    const page = await withSession(state, actor, (session: Session) =>
      list(state, session, BILL, BILL_FIELDS, query),
    );
    return c.json(page);
  });
  app.post("/api/v1/erp/bills", async (c) => {
    const actor = actorOf(c);
    const body: BillWrite = await jsonBody(c, BillWriteSchema);
    api.require(actor, WRITE);
    const doc = writes.bill(body, "Create");
    const po = body.from_po;
    if (po == null) return c.json(await create(state, actor, BILL, doc));
    const made = await withSession(state, actor, async (session: Session) => {
      let order: unknown;
      try {
        order = await session.frappe.get(kindDoctype("purchase_order"), po);
      } catch (error) {
        if (notFound(error)) throw ErpError.field("from_po", "no such purchase order");
        throw error;
      }
      try {
        api.submitted("purchase_order", order);
      } catch {
        throw ErpError.field("from_po", "the purchase order is not submitted");
      }
      const bill = await session.frappe.call("omz_bridge.api.bill_from_po", {
        name: po,
        values: json(doc),
      });
      return api.one(state, session, "bill", bill, docs.bill);
    });
    return c.json(made);
  });
  app.get("/api/v1/erp/bills/:id", async (c) => {
    const actor = actorOf(c);
    return c.json(await read(state, actor, BILL, pathId(c)));
  });
  app.patch("/api/v1/erp/bills/:id", async (c) => {
    const actor = actorOf(c);
    const target = pathId(c);
    const body: BillWrite = await jsonBody(c, BillWriteSchema);
    api.require(actor, WRITE);
    const doc = writes.bill(body, "Update");
    return c.json(await update(state, actor, BILL, target, doc));
  });
  app.delete("/api/v1/erp/bills/:id", async (c) => {
    const actor = actorOf(c);
    await discard(state, actor, "bill", pathId(c));
    return c.body(null, 204);
  });
  app.post("/api/v1/erp/bills/:id/submit", async (c) => {
    const actor = actorOf(c);
    return c.json(await postOrCancel(state, actor, BILL, pathId(c), "Submit"));
  });
  app.post("/api/v1/erp/bills/:id/cancel", async (c) => {
    const actor = actorOf(c);
    return c.json(await postOrCancel(state, actor, BILL, pathId(c), "Cancel"));
  });
  app.post("/api/v1/erp/bills/:id/payments", async (c) => {
    const actor = actorOf(c);
    const target = pathId(c);
    const body: PaymentWrite = await jsonBody(c, PaymentWriteSchema);
    return c.json(await pay(state, actor, "bill", target, body));
  });

  // Invoices.
  app.get("/api/v1/erp/invoices", async (c) => {
    const actor = actorOf(c);
    const query = documentQuery(c);
    api.require(actor, READ);
    const page = await withSession(state, actor, (session: Session) =>
      list(state, session, INVOICE, INVOICE_FIELDS, query),
    );
    return c.json(page);
  });
  app.post("/api/v1/erp/invoices", async (c) => {
    const actor = actorOf(c);
    const body: InvoiceWrite = await jsonBody(c, InvoiceWriteSchema);
    api.require(actor, WRITE);
    const doc = writes.invoice(body, "Create");
    return c.json(await create(state, actor, INVOICE, doc));
  });
  app.get("/api/v1/erp/invoices/:id", async (c) => {
    const actor = actorOf(c);
    return c.json(await read(state, actor, INVOICE, pathId(c)));
  });
  app.patch("/api/v1/erp/invoices/:id", async (c) => {
    const actor = actorOf(c);
    const target = pathId(c);
    const body: InvoiceWrite = await jsonBody(c, InvoiceWriteSchema);
    api.require(actor, WRITE);
    const doc = writes.invoice(body, "Update");
    return c.json(await update(state, actor, INVOICE, target, doc));
  });
  app.delete("/api/v1/erp/invoices/:id", async (c) => {
    const actor = actorOf(c);
    await discard(state, actor, "invoice", pathId(c));
    return c.body(null, 204);
  });
  app.post("/api/v1/erp/invoices/:id/submit", async (c) => {
    const actor = actorOf(c);
    return c.json(await postOrCancel(state, actor, INVOICE, pathId(c), "Submit"));
  });
  app.post("/api/v1/erp/invoices/:id/cancel", async (c) => {
    const actor = actorOf(c);
    return c.json(await postOrCancel(state, actor, INVOICE, pathId(c), "Cancel"));
  });
  app.post("/api/v1/erp/invoices/:id/payments", async (c) => {
    const actor = actorOf(c);
    const target = pathId(c);
    const body: PaymentWrite = await jsonBody(c, PaymentWriteSchema);
    return c.json(await pay(state, actor, "invoice", target, body));
  });

  // Payments.
  app.get("/api/v1/erp/payments", async (c) => {
    const actor = actorOf(c);
    const query = queryParams(c, PaymentQuerySchema);
    api.require(actor, READ);
    const filters = paymentFilters(query);
    const paging: Paging = { limit: query.limit ?? null, cursor: query.cursor ?? null };
    const page = await withSession(state, actor, async (session: Session) => {
      const columns = fields(PAYMENT_FIELDS, "Absent");
      const found = await api.rows(session, ["payment", columns], filters, "creation desc", paging);
      return api.page(state, session, ["payment", docs.payment], found, paging);
    });
    return c.json(page);
  });
  app.get("/api/v1/erp/payments/:id", async (c) => {
    const actor = actorOf(c);
    return c.json(await read(state, actor, PAYMENT, pathId(c)));
  });
  app.post("/api/v1/erp/payments/:id/cancel", async (c) => {
    const actor = actorOf(c);
    return c.json(await postOrCancel(state, actor, PAYMENT, pathId(c), "Cancel"));
  });

  return app;
}
