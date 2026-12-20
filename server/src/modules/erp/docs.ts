// ERP documents as the API shows them, read from the ERP's JSON.

import { parseJson } from "../../core/index.ts";
import { asF64, extendPath, flag, formSegment, get, moneyOf, number, optional, state, text } from "./model.ts";
import type { Json, Money } from "./model.ts";

/** The document types the API names, with the ERP's name for each. */
export type Kind =
  | "purchase_order"
  | "bill"
  | "invoice"
  | "payment"
  | "supplier"
  | "customer"
  | "item";

export const KINDS: readonly Kind[] = [
  "purchase_order",
  "bill",
  "invoice",
  "payment",
  "supplier",
  "customer",
  "item",
];

const DOCTYPES: Record<Kind, string> = {
  purchase_order: "Purchase Order",
  bill: "Purchase Invoice",
  invoice: "Sales Invoice",
  payment: "Payment Entry",
  supplier: "Supplier",
  customer: "Customer",
  item: "Item",
};

const LABELS: Record<Kind, string> = {
  purchase_order: "purchase order",
  bill: "bill",
  invoice: "invoice",
  payment: "payment",
  supplier: "supplier",
  customer: "customer",
  item: "item",
};

const COLLECTIONS: Record<Kind, string> = {
  purchase_order: "purchase-orders",
  bill: "bills",
  invoice: "invoices",
  payment: "payments",
  supplier: "suppliers",
  customer: "customers",
  item: "items",
};

export function kindDoctype(kind: Kind): string {
  return DOCTYPES[kind];
}

export function kindSlug(kind: Kind): string {
  return kind;
}

/** What people call one, for messages. */
export function kindLabel(kind: Kind): string {
  return LABELS[kind];
}

export function kindFromSlug(slug: string): Kind | null {
  return KINDS.find((kind) => kindSlug(kind) === slug) ?? null;
}

export function kindFromDoctype(doctype: string): Kind | null {
  return KINDS.find((kind) => kindDoctype(kind) === doctype) ?? null;
}

/** The path segment of the ERP's own page for this type, such as `purchase-order`. */
export function kindRoute(kind: Kind): string {
  return asciiLower(kindDoctype(kind)).replaceAll(" ", "-");
}

/** The collection under `/api/v1/erp` and `/erp` in the app, such as `purchase-orders`. */
export function kindCollection(kind: Kind): string {
  return COLLECTIONS[kind];
}

/** The app page of document `id`. */
export function kindAppPath(kind: Kind, id: string): string {
  return `/erp/${kindCollection(kind)}/${formSegment(id)}`;
}

/** ASCII-only lowercase, as Rust's `to_ascii_lowercase`. */
export function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Someone in the books: their email and, when Omegastar Zero knows them, their name. */
export interface Person {
  email: string;
  name: string;
}

/** Fields to build a [`Context`] from; every one defaults as `Context::default()` does. */
export interface ContextInit {
  currency?: string;
  desk?: string | null;
  names?: Map<string, string>;
  submitters?: Map<string, string>;
}

/** What every conversion needs: the company currency, the desk address and the names of people. */
export class Context {
  currency: string;
  desk: string | null;
  /** Names by lowercase email. */
  names: Map<string, string>;
  /** Who submitted each document, keyed by `Context.submitterKey(doctype, name)`, from the ERP's events. */
  submitters: Map<string, string>;

  constructor(init: ContextInit = {}) {
    this.currency = init.currency ?? "";
    this.desk = init.desk ?? null;
    this.names = init.names ?? new Map();
    this.submitters = init.submitters ?? new Map();
  }

  /** The key of `submitters` for the Rust tuple `(doctype, name)`. */
  static submitterKey(doctype: string, name: string): string {
    return `${doctype}\u0000${name}`;
  }

  person(email: string): Person {
    const key = asciiLower(email);
    return { email, name: this.names.get(key) ?? email };
  }

  /** The document's page in the ERP, or its home page when `name` is empty. */
  deskUrl(kind: Kind, name: string): string {
    if (this.desk === null) return "";
    let base: URL;
    try {
      base = new URL(this.desk);
    } catch {
      return "";
    }
    // A URL that cannot take a path (such as `mailto:`) stays as it is.
    return (extendPath(base, ["app", kindRoute(kind), name]) ?? base).href;
  }

  money(doc: unknown, field: string, currency: string): Money {
    const chosen = currency === "" ? this.currency : currency;
    return moneyOf(get(doc, field) ?? null, chosen);
  }

  common(kind: Kind, doc: unknown): Common {
    const id = text(doc, "name");
    const docState = state(get(doc, "docstatus") ?? null);
    let submittedBy: Person | null = null;
    if (docState !== "draft") {
      const email =
        this.submitters.get(Context.submitterKey(kindDoctype(kind), id)) ??
        text(doc, "modified_by");
      submittedBy = this.person(email);
    }
    return {
      id,
      state: docState,
      status: text(doc, "status"),
      workflow_state: optional(doc, "workflow_state"),
      owner: this.person(text(doc, "owner")),
      submitted_by: submittedBy,
      modified: time(text(doc, "modified")),
      desk_url: this.deskUrl(kind, id),
    };
  }
}

/** `doc[field]` as serde_json's `Value::get` reads it: only on an object, `undefined` when absent. */
export { get };

/** `2026-12-16 09:30:00.123456` (the ERP's server time, UTC on Omegastar Zero) as RFC 3339. */
export function time(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.includes("T")) return trimmed;
  const space = trimmed.indexOf(" ");
  const date = space < 0 ? trimmed : trimmed.slice(0, space);
  let clock = space < 0 ? "00:00:00" : trimmed.slice(space + 1);
  const dot = clock.indexOf(".");
  if (dot >= 0) clock = clock.slice(0, dot);
  return `${date}T${clock}Z`;
}

/** A JSON number without a needless fraction: `12`, `2.5`. */
export function quantity(doc: unknown, field: string): Json {
  // `serde_json::from_str::<Value>(&shown).unwrap_or_else(|_| json!(0))`.
  try {
    return parseJson(number(doc, field)) as Json;
  } catch {
    return 0;
  }
}

/** What every document carries. */
export interface Common {
  id: string;
  /** `draft`, `submitted` or `cancelled`. */
  state: string;
  /** The status the books show, for people to read. */
  status: string;
  workflow_state: string | null;
  owner: Person;
  submitted_by: Person | null;
  modified: string;
  desk_url: string;
}

/** One line of a purchase order, bill or invoice. */
export interface Line {
  item: string;
  item_name: string;
  description: string | null;
  qty: Json;
  uom: string;
  rate: Money;
  amount: Money;
  received_qty: Json;
}

function lines(ctx: Context, doc: unknown, currency: string): Line[] {
  return rows(doc, "items").map((row) => {
    let description = optional(row, "description");
    if (description === text(row, "item_name") || description === text(row, "item_code")) {
      description = null;
    }
    return {
      item: text(row, "item_code"),
      item_name: text(row, "item_name"),
      description,
      qty: quantity(row, "qty"),
      uom: text(row, "uom"),
      rate: ctx.money(row, "rate", currency),
      amount: ctx.money(row, "amount", currency),
      received_qty: quantity(row, "received_qty"),
    };
  });
}

export function rows(doc: unknown, field: string): unknown[] {
  const found = get(doc, field);
  return Array.isArray(found) ? found : [];
}

export interface Supplier {
  id: string;
  name: string;
  group: string | null;
  country: string | null;
  tax_id: string | null;
  email: string | null;
  phone: string | null;
  currency: string | null;
  disabled: boolean;
  /** What is still owed to the supplier on submitted bills. */
  outstanding: Money;
  modified: string;
  desk_url: string;
}

export function supplier(ctx: Context, doc: unknown, outstanding: unknown): Supplier {
  const id = text(doc, "name");
  return {
    id,
    name: optional(doc, "supplier_name") ?? id,
    group: optional(doc, "supplier_group"),
    country: optional(doc, "country"),
    tax_id: optional(doc, "tax_id"),
    email: optional(doc, "email_id"),
    phone: optional(doc, "mobile_no"),
    currency: optional(doc, "default_currency"),
    disabled: flag(doc, "disabled"),
    outstanding: moneyOf(outstanding, ctx.currency),
    modified: time(text(doc, "modified")),
    desk_url: ctx.deskUrl("supplier", id),
  };
}

export interface Customer {
  id: string;
  name: string;
  group: string | null;
  email: string | null;
  currency: string | null;
  disabled: boolean;
  /** What the customer still owes on submitted invoices. */
  outstanding: Money;
  modified: string;
  desk_url: string;
}

export function customer(ctx: Context, doc: unknown, outstanding: unknown): Customer {
  const id = text(doc, "name");
  return {
    id,
    name: optional(doc, "customer_name") ?? id,
    group: optional(doc, "customer_group"),
    email: optional(doc, "email_id"),
    currency: optional(doc, "default_currency"),
    disabled: flag(doc, "disabled"),
    outstanding: moneyOf(outstanding, ctx.currency),
    modified: time(text(doc, "modified")),
    desk_url: ctx.deskUrl("customer", id),
  };
}

export interface Item {
  id: string;
  name: string;
  group: string | null;
  uom: string | null;
  description: string | null;
  is_stock_item: boolean;
  rate: Money;
  disabled: boolean;
  modified: string;
  desk_url: string;
}

/** The first price the item has: its standard rate, its valuation, then the last purchase. */
function priceField(doc: unknown): string {
  return (
    ["standard_rate", "valuation_rate", "last_purchase_rate"].find((field) => {
      const value = asF64(get(doc, field));
      return value !== null && value !== 0;
    }) ?? "standard_rate"
  );
}

/** The item's price as a number: what `Item.rate` shows. */
export function itemPrice(doc: unknown): number {
  return asF64(get(doc, priceField(doc))) ?? 0;
}

export function item(ctx: Context, doc: unknown): Item {
  const id = text(doc, "name");
  const name = optional(doc, "item_name") ?? id;
  let description = optional(doc, "description");
  if (description === name || description === id) description = null;
  return {
    id,
    name,
    group: optional(doc, "item_group"),
    uom: optional(doc, "stock_uom"),
    description,
    is_stock_item: flag(doc, "is_stock_item"),
    rate: ctx.money(doc, priceField(doc), ""),
    disabled: flag(doc, "disabled"),
    modified: time(text(doc, "modified")),
    desk_url: ctx.deskUrl("item", id),
  };
}

export interface PurchaseOrder extends Common {
  supplier: string;
  supplier_name: string;
  date: string | null;
  required_by: string | null;
  total: Money;
  received_percent: Json;
  billed_percent: Json;
  notes: string | null;
  /** Absent in lists. */
  lines?: Line[];
}

export function purchaseOrder(ctx: Context, doc: unknown): PurchaseOrder {
  const currency = text(doc, "currency");
  const found: PurchaseOrder = {
    ...ctx.common("purchase_order", doc),
    supplier: text(doc, "supplier"),
    supplier_name: optional(doc, "supplier_name") ?? text(doc, "supplier"),
    date: optional(doc, "transaction_date"),
    required_by: optional(doc, "schedule_date"),
    total: ctx.money(doc, "grand_total", currency),
    received_percent: quantity(doc, "per_received"),
    billed_percent: quantity(doc, "per_billed"),
    notes: optional(doc, "remarks"),
  };
  if (get(doc, "items") !== undefined) found.lines = lines(ctx, doc, currency);
  return found;
}

export interface Bill extends Common {
  supplier: string;
  supplier_name: string;
  /** The supplier's own invoice number. */
  bill_no: string | null;
  bill_date: string | null;
  posting_date: string | null;
  due_date: string | null;
  purchase_order: string | null;
  receipts: string[];
  total: Money;
  outstanding: Money;
  lines?: Line[];
}

function distinct(doc: unknown, field: string): string[] {
  const found: string[] = [];
  for (const row of rows(doc, "items")) {
    const value = optional(row, field);
    if (value !== null && !found.includes(value)) found.push(value);
  }
  return found;
}

export function bill(ctx: Context, doc: unknown): Bill {
  const currency = text(doc, "currency");
  const found: Bill = {
    ...ctx.common("bill", doc),
    supplier: text(doc, "supplier"),
    supplier_name: optional(doc, "supplier_name") ?? text(doc, "supplier"),
    bill_no: optional(doc, "bill_no"),
    bill_date: optional(doc, "bill_date"),
    posting_date: optional(doc, "posting_date"),
    due_date: optional(doc, "due_date"),
    purchase_order: distinct(doc, "purchase_order")[0] ?? null,
    receipts: distinct(doc, "purchase_receipt"),
    total: ctx.money(doc, "grand_total", currency),
    outstanding: ctx.money(doc, "outstanding_amount", currency),
  };
  if (get(doc, "items") !== undefined) found.lines = lines(ctx, doc, currency);
  return found;
}

export interface Invoice extends Common {
  customer: string;
  customer_name: string;
  /** The customer's own order number. */
  customer_ref: string | null;
  posting_date: string | null;
  due_date: string | null;
  total: Money;
  outstanding: Money;
  lines?: Line[];
}

export function invoice(ctx: Context, doc: unknown): Invoice {
  const currency = text(doc, "currency");
  const found: Invoice = {
    ...ctx.common("invoice", doc),
    customer: text(doc, "customer"),
    customer_name: optional(doc, "customer_name") ?? text(doc, "customer"),
    customer_ref: optional(doc, "po_no"),
    posting_date: optional(doc, "posting_date"),
    due_date: optional(doc, "due_date"),
    total: ctx.money(doc, "grand_total", currency),
    outstanding: ctx.money(doc, "outstanding_amount", currency),
  };
  if (get(doc, "items") !== undefined) found.lines = lines(ctx, doc, currency);
  return found;
}

/** A document a payment settles, with the amount allocated to it. */
export interface Settled {
  /** `bill`, `invoice` or `purchase_order`; the ERP's own type name for anything else. */
  doctype: string;
  id: string;
  allocated: Money;
}

export interface Payment extends Common {
  /** `pay` or `receive`. */
  type: string;
  /** `supplier` or `customer`. */
  party_type: string;
  party: string;
  party_name: string;
  date: string | null;
  amount: Money;
  mode: string | null;
  reference: string | null;
  references: Settled[];
}

export function payment(ctx: Context, doc: unknown): Payment {
  const paying = text(doc, "payment_type") === "Pay";
  const [field, currency] = paying
    ? ["paid_amount", text(doc, "paid_from_account_currency")]
    : ["received_amount", text(doc, "paid_to_account_currency")];
  const references = rows(doc, "references").map((row): Settled => {
    const doctype = text(row, "reference_doctype");
    const known = kindFromDoctype(doctype);
    return {
      doctype: known === null ? doctype : kindSlug(known),
      id: text(row, "reference_name"),
      allocated: ctx.money(row, "allocated_amount", currency),
    };
  });
  return {
    ...ctx.common("payment", doc),
    type: paying ? "pay" : "receive",
    party_type: asciiLower(text(doc, "party_type")),
    party: text(doc, "party"),
    party_name: optional(doc, "party_name") ?? text(doc, "party"),
    date: optional(doc, "posting_date"),
    amount: ctx.money(doc, field, currency),
    mode: optional(doc, "mode_of_payment"),
    reference: optional(doc, "reference_no"),
    references,
  };
}

/** The emails a document names: its owner and the last to change it. */
export function emails(doc: unknown): string[] {
  return ["owner", "modified_by"]
    .map((field) => optional(doc, field))
    .filter((found): found is string => found !== null);
}
