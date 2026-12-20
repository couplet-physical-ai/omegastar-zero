// Request bodies, checked and turned into ERPNext documents. Field errors use the body's own names.

import { z } from "zod";

import { compareUtf8, f64, parseYmd, serde } from "../../core/index.ts";
import { ErpError, decimal, get, isMap, parseDecimal } from "./model.ts";

/** A JSON object as serde_json's `Map`: keys come out sorted, as serde_json writes them. */
export type Doc = Record<string, unknown>;

// Inbound bodies: `#[serde(deny_unknown_fields)]` makes every object strict; `Option<T>` takes null or absence.

// `.describe()` carries the doc comments into the OpenAPI document and `.meta()` its formats; neither changes
// parsing, and both keep the serde metadata. The `$ref` names are given in openapi.ts (core `named`).

export const LineWriteSchema = serde(
  z.strictObject({
    item: z.string().describe("The item's code."),
    qty: z.number().meta({ format: "double" }),
    rate: z.string().nullish().describe("A decimal string; the item's price when absent."),
    uom: z.string().nullish(),
    description: z.string().nullish(),
  }),
  { name: "LineWrite" },
).describe("One line sent in a create or update body.");
export type LineWrite = z.infer<typeof LineWriteSchema>;

export const SupplierWriteSchema = serde(
  z.strictObject({
    name: z.string().nullish(),
    group: z.string().nullish(),
    country: z.string().nullish(),
    tax_id: z.string().nullish(),
    email: z.string().nullish(),
    phone: z.string().nullish(),
    currency: z.string().nullish(),
    disabled: z.boolean().nullish(),
  }),
  { name: "SupplierWrite" },
);
export type SupplierWrite = z.infer<typeof SupplierWriteSchema>;

export const CustomerWriteSchema = serde(
  z.strictObject({
    name: z.string().nullish(),
    group: z.string().nullish(),
    email: z.string().nullish(),
    currency: z.string().nullish(),
    disabled: z.boolean().nullish(),
  }),
  { name: "CustomerWrite" },
);
export type CustomerWrite = z.infer<typeof CustomerWriteSchema>;

export const ItemWriteSchema = serde(
  z.strictObject({
    code: z.string().nullish().describe("The item code; only when creating."),
    name: z.string().nullish(),
    group: z.string().nullish(),
    uom: z.string().nullish(),
    description: z.string().nullish(),
    is_stock_item: z.boolean().nullish(),
    rate: z.string().nullish().describe("A decimal string."),
    disabled: z.boolean().nullish(),
  }),
  { name: "ItemWrite" },
);
export type ItemWrite = z.infer<typeof ItemWriteSchema>;

export const PurchaseOrderWriteSchema = serde(
  z.strictObject({
    supplier: z.string().nullish(),
    date: z.string().nullish().describe("The order date; today when absent."),
    required_by: z.string().nullish(),
    lines: z.array(LineWriteSchema).nullish(),
    notes: z.string().nullish(),
  }),
  { name: "PurchaseOrderWrite" },
);
export type PurchaseOrderWrite = z.infer<typeof PurchaseOrderWriteSchema>;

export const BillWriteSchema = serde(
  z.strictObject({
    from_po: z
      .string()
      .nullish()
      .describe("A submitted purchase order whose lines the bill takes; or give `supplier` and `lines`."),
    supplier: z.string().nullish(),
    lines: z.array(LineWriteSchema).nullish(),
    bill_no: z.string().nullish().describe("The supplier's own invoice number."),
    bill_date: z.string().nullish(),
    due_date: z.string().nullish(),
  }),
  { name: "BillWrite" },
);
export type BillWrite = z.infer<typeof BillWriteSchema>;

export const InvoiceWriteSchema = serde(
  z.strictObject({
    customer: z.string().nullish(),
    posting_date: z.string().nullish(),
    due_date: z.string().nullish(),
    customer_ref: z.string().nullish().describe("The customer's own order number."),
    lines: z.array(LineWriteSchema).nullish(),
  }),
  { name: "InvoiceWrite" },
);
export type InvoiceWrite = z.infer<typeof InvoiceWriteSchema>;

export const PaymentWriteSchema = serde(
  z.strictObject({
    amount: z.string().nullish().describe("A decimal string; what is outstanding when absent."),
    date: z.string().nullish(),
    mode: z.string().nullish().describe("A mode of payment such as `Wire Transfer`."),
    reference: z.string().nullish(),
    reference_date: z.string().nullish(),
  }),
  { name: "PaymentWrite" },
);
export type PaymentWrite = z.infer<typeof PaymentWriteSchema>;

export const ReceiptLineSchema = serde(
  z.strictObject({
    item: z.string(),
    qty: z.number().meta({ format: "double" }),
  }),
  { name: "ReceiptLine" },
);
export type ReceiptLine = z.infer<typeof ReceiptLineSchema>;

export const ReceiveWriteSchema = serde(
  z.strictObject({
    lines: z.array(ReceiptLineSchema).nullish().describe("What arrived; everything still to receive when absent."),
  }),
  { name: "ReceiveWrite" },
);
export type ReceiveWrite = z.infer<typeof ReceiveWriteSchema>;

const encoder = new TextEncoder();

/** Orders strings as Rust does (by UTF-8 bytes). */
export const byteCompare = compareUtf8;

/** `map` with its keys in serde_json's (BTreeMap) order. */
export function sortedKeys(map: Doc): Doc {
  const out: Doc = {};
  for (const key of Object.keys(map).toSorted(byteCompare)) out[key] = map[key];
  return out;
}

/** Field errors collected while checking a body. */
export class Check {
  private readonly fields = new Map<string, string>();

  fail(field: string, message: string): void {
    if (!this.fields.has(field)) this.fields.set(field, message);
  }

  required(field: string, value: string | null | undefined): string | null {
    const found = value == null ? null : value.trim();
    if (found === null || found === "") {
      this.fail(field, "is required");
      return null;
    }
    return found;
  }

  date(field: string, value: string | null | undefined): void {
    if (value != null && !isDate(value)) {
      this.fail(field, "must be a date such as 2026-12-16");
    }
  }

  amount(field: string, value: string | null | undefined): number | null {
    if (value == null) return null;
    const parsed = parseDecimal(value);
    if (parsed === null || !(parsed >= 0)) {
      this.fail(field, 'must be a decimal string such as "1250.00", zero or more');
      return null;
    }
    return parsed;
  }

  finish(): void {
    if (this.fields.size === 0) return;
    const sorted = [...this.fields.entries()].toSorted(([a], [b]) => byteCompare(a, b));
    const message = sorted.map(([field, text]) => `${field} ${text}`).join("; ");
    throw new ErpError({
      kind: "Invalid",
      code: "erp_invalid",
      message,
      fields: Object.fromEntries(sorted),
    });
  }
}

/** Whether a write makes a new record or changes a draft. */
export type Mode = "Create" | "Update";

/** `YYYY-MM-DD` naming a real day: chrono's `NaiveDate::parse_from_str(text, "%Y-%m-%d")` and 10 bytes. */
export function isDate(text: string): boolean {
  return parseYmd(text) !== undefined && encoder.encode(text).length === 10;
}

function put(map: Doc, key: string, value: unknown): void {
  if (value !== undefined && value !== null) map[key] = value;
}

function string(value: string | null | undefined): string | null {
  return value == null ? null : value.trim();
}

function bit(value: boolean | null | undefined): number | null {
  return value == null ? null : value ? 1 : 0;
}

/** The ERP's lines for `lines`, each with `rate` when the body gave one; field errors go to `check`. */
export function lines(check: Check, given: readonly LineWrite[], extra: Doc): Doc[] {
  if (given.length === 0) check.fail("lines", "needs at least one line");
  return given.map((line, index) => {
    const row: Doc = { ...extra };
    if (line.item.trim() === "") check.fail(`lines.${index}.item`, "is required");
    if (!Number.isFinite(line.qty) || line.qty <= 0) {
      check.fail(`lines.${index}.qty`, "must be more than zero");
    }
    row.item_code = line.item.trim();
    row.qty = f64(line.qty);
    const rate = check.amount(`lines.${index}.rate`, line.rate);
    put(row, "rate", rate === null ? null : f64(rate));
    put(row, "uom", string(line.uom));
    put(row, "description", string(line.description));
    return sortedKeys(row);
  });
}

const isObject = isMap;

/** The item codes of the lines of `doc` sent without a rate. */
export function unpriced(doc: unknown): string[] {
  const rows = get(doc, "items");
  if (!Array.isArray(rows)) return [];
  const codes = rows
    .filter((line) => get(line, "rate") === undefined)
    .map((line) => get(line, "item_code"))
    .filter((code): code is string => typeof code === "string")
    .toSorted(byteCompare);
  return codes.filter((code, i) => i === 0 || codes[i - 1] !== code);
}

/** Gives each line of `doc` sent without a rate its item's price from `prices`. */
export function price(doc: unknown, prices: ReadonlyMap<string, number>): void {
  const rows = get(doc, "items");
  if (!Array.isArray(rows)) return;
  // The keys of a body come out sorted when it is sent, as serde_json's map keeps them.
  for (const line of rows) {
    if (!isObject(line)) continue;
    const code = get(line, "item_code");
    const known = typeof code === "string" ? prices.get(code) : undefined;
    if (get(line, "rate") === undefined && known !== undefined) {
      line.rate = f64(known);
    }
  }
}

export function supplier(body: SupplierWrite, mode: Mode): Doc {
  const creating = mode === "Create";
  const check = new Check();
  const doc: Doc = {};
  if (creating) check.required("name", body.name);
  put(doc, "supplier_name", string(body.name));
  put(doc, "supplier_group", string(body.group));
  put(doc, "country", string(body.country));
  put(doc, "tax_id", string(body.tax_id));
  put(doc, "email_id", string(body.email));
  put(doc, "mobile_no", string(body.phone));
  put(doc, "default_currency", string(body.currency));
  put(doc, "disabled", bit(body.disabled));
  check.finish();
  // No group by default: the books refuse a group node such as "All Supplier Groups", and need none.
  return sortedKeys(doc);
}

export function customer(body: CustomerWrite, mode: Mode): Doc {
  const creating = mode === "Create";
  const check = new Check();
  if (creating) check.required("name", body.name);
  check.finish();
  const doc: Doc = {};
  put(doc, "customer_name", string(body.name));
  if (creating) put(doc, "customer_type", "Company");
  put(doc, "customer_group", string(body.group));
  put(doc, "email_id", string(body.email));
  put(doc, "default_currency", string(body.currency));
  put(doc, "disabled", bit(body.disabled));
  return sortedKeys(doc);
}

export function item(body: ItemWrite, mode: Mode): Doc {
  const creating = mode === "Create";
  const check = new Check();
  const doc: Doc = {};
  if (creating) {
    const code = check.required("code", body.code);
    if (code !== null) doc.item_code = code;
  } else if (body.code != null) {
    check.fail("code", "cannot change; create a new item instead");
  }
  const rate = check.amount("rate", body.rate);
  check.finish();
  put(doc, "item_name", string(body.name) ?? doc.item_code);
  put(doc, "item_group", string(body.group));
  put(doc, "stock_uom", string(body.uom));
  put(doc, "description", string(body.description));
  put(doc, "is_stock_item", bit(body.is_stock_item));
  put(doc, "standard_rate", rate === null ? null : f64(rate));
  put(doc, "disabled", bit(body.disabled));
  if (creating) {
    if (!Object.hasOwn(doc, "item_group")) doc.item_group = "All Item Groups";
    if (!Object.hasOwn(doc, "stock_uom")) doc.stock_uom = "Nos";
    if (!Object.hasOwn(doc, "is_stock_item")) doc.is_stock_item = 1;
  }
  return sortedKeys(doc);
}

export function purchaseOrder(body: PurchaseOrderWrite, mode: Mode, today: string): Doc {
  const creating = mode === "Create";
  const check = new Check();
  const doc: Doc = {};
  if (creating) {
    check.required("supplier", body.supplier);
    check.required("required_by", body.required_by);
    if (body.lines == null) check.fail("lines", "needs at least one line");
  }
  check.date("date", body.date);
  check.date("required_by", body.required_by);
  put(doc, "supplier", string(body.supplier));
  put(doc, "transaction_date", string(body.date) ?? (creating ? today : null));
  put(doc, "schedule_date", string(body.required_by));
  put(doc, "remarks", string(body.notes));
  if (body.lines != null) {
    const extra: Doc = {};
    put(extra, "schedule_date", string(body.required_by));
    doc.items = lines(check, body.lines, extra);
  }
  check.finish();
  return sortedKeys(doc);
}

/** The `values` of a bill made from a purchase order, or the whole bill made from lines. */
export function bill(body: BillWrite, mode: Mode): Doc {
  const creating = mode === "Create";
  const check = new Check();
  const doc: Doc = {};
  const fromPo = body.from_po != null;
  if (creating && !fromPo) {
    check.required("supplier", body.supplier);
    if (body.lines == null) check.fail("lines", "needs at least one line, or give from_po");
  }
  if (fromPo && (body.supplier != null || body.lines != null)) {
    check.fail(
      "from_po",
      "takes the supplier and lines from the purchase order; leave supplier and lines out",
    );
  }
  if (!creating && (fromPo || body.supplier != null)) {
    check.fail(fromPo ? "from_po" : "supplier", "cannot change on a draft bill");
  }
  check.date("bill_date", body.bill_date);
  check.date("due_date", body.due_date);
  put(doc, "supplier", string(body.supplier));
  put(doc, "bill_no", string(body.bill_no));
  put(doc, "bill_date", string(body.bill_date));
  put(doc, "due_date", string(body.due_date));
  if (body.lines != null) doc.items = lines(check, body.lines, {});
  check.finish();
  return sortedKeys(doc);
}

export function invoice(body: InvoiceWrite, mode: Mode): Doc {
  const creating = mode === "Create";
  const check = new Check();
  const doc: Doc = {};
  if (creating) {
    check.required("customer", body.customer);
    if (body.lines == null) check.fail("lines", "needs at least one line");
  }
  check.date("posting_date", body.posting_date);
  check.date("due_date", body.due_date);
  put(doc, "customer", string(body.customer));
  put(doc, "po_no", string(body.customer_ref));
  const date = string(body.posting_date);
  if (date !== null) {
    doc.posting_date = date;
    doc.set_posting_time = 1;
  }
  put(doc, "due_date", string(body.due_date));
  if (body.lines != null) doc.items = lines(check, body.lines, {});
  check.finish();
  return sortedKeys(doc);
}

/** The bridge arguments of a payment of the document `name`. */
export function payment(body: PaymentWrite, name: string): Doc {
  const check = new Check();
  const amount = check.amount("amount", body.amount);
  if (amount !== null && amount <= 0) check.fail("amount", "must be more than zero");
  check.date("date", body.date);
  check.date("reference_date", body.reference_date);
  check.finish();
  return {
    amount: amount === null ? null : decimal(amount, 2),
    mode_of_payment: body.mode ?? null,
    name,
    posting_date: body.date ?? null,
    reference_date: body.reference_date ?? null,
    reference_no: body.reference ?? null,
    submit: 1,
  };
}

export function receipt(body: ReceiveWrite, name: string): Doc {
  const check = new Check();
  const rows =
    body.lines == null
      ? null
      : body.lines.map((line, index) => {
          if (line.item.trim() === "") check.fail(`lines.${index}.item`, "is required");
          if (!Number.isFinite(line.qty) || line.qty <= 0) {
            check.fail(`lines.${index}.qty`, "must be more than zero");
          }
          return { item_code: line.item.trim(), qty: f64(line.qty) };
        });
  if (rows !== null && rows.length === 0) {
    check.fail("lines", "leave it out to receive everything, or name at least one line");
  }
  check.finish();
  return { lines: rows, name };
}

const FIELD_NAMES: Readonly<Record<string, string>> = {
  supplier_name: "name",
  customer_name: "name",
  item_name: "name",
  supplier_group: "group",
  customer_group: "group",
  item_group: "group",
  item_code: "item",
  email_id: "email",
  mobile_no: "phone",
  default_currency: "currency",
  stock_uom: "uom",
  standard_rate: "rate",
  transaction_date: "date",
  posting_date_po: "date",
  schedule_date: "required_by",
  remarks: "notes",
  po_no: "customer_ref",
  items: "lines",
  reference_no: "reference",
  mode_of_payment: "mode",
};

/** The body's name for an ERPNext field, so validation errors name what the caller sent. */
export function fieldName(field: string): string {
  return Object.hasOwn(FIELD_NAMES, field) ? (FIELD_NAMES[field] ?? field) : field;
}
