// An in-memory ERP API that follows contract/erp.md.
// The module's tests and the screenshot mock server use it; the app itself never imports it.
import { addDays, compareDecimals, lineAmount, sumDecimals } from "./format";
import type {
  Approval,
  Bill,
  Customer,
  ErpInfo,
  ErpLink,
  ErpPerson,
  Invoice,
  Item,
  Line,
  LineWrite,
  Money,
  Payment,
  PurchaseOrder,
  Supplier,
} from "./types";

export interface FakeAnswer {
  status: number;
  body?: unknown;
}

export interface FakeErp {
  handle: (method: string, path: string, query: URLSearchParams, body: unknown) => FakeAnswer;
  info: ErpInfo;
  calls: Array<{ method: string; path: string; body: unknown }>;
}

const CUR = "USD";
const money = (amount: string): Money => ({ amount, currency: CUR });
const DESK = "https://erp.zero.example.com";
const ALICE: ErpPerson = { email: "alice@example.com", name: "Alice Test" };
const BOB: ErpPerson = { email: "bob@example.com", name: "Bob Rivera" };

const fail = (status: number, code: string, message: string, fields?: Record<string, string>): FakeAnswer => ({
  status,
  body: { error: { code, message, hint: "", ...(fields ? { fields } : {}) } },
});
const ok = (body: unknown, status = 200): FakeAnswer => ({ status, body });
const total = (lines: Line[]) => money(sumDecimals(lines.map((line) => line.amount.amount)));
const invalid = (fields: Record<string, string>) => fail(422, "erp_invalid", Object.values(fields)[0] ?? "The books refused this.", fields);
const approvalOf = (row: PurchaseOrder | Bill): Approval => ({
  doctype: "bill_no" in row ? "bill" : "purchase_order",
  id: row.id,
  title: row.supplier_name,
  total: row.total,
  workflow_state: row.workflow_state ?? "Pending",
  actions: ["Approve", "Reject"],
  requested_by: row.owner,
  modified: row.modified,
});

type Row = PurchaseOrder | Bill | Invoice | Payment | Supplier | Item | Customer;

export function createFakeErp(options: { today?: string; info?: Partial<ErpInfo> } = {}): FakeErp {
  const today = options.today ?? "2026-12-16";
  const stamp = `${today}T09:30:00Z`;
  const desk = (doctype: string, id: string) => `${DESK}/desk/${doctype}/${encodeURIComponent(id)}`;
  const doc = (id: string, doctype: string, state: "draft" | "submitted" | "cancelled", status: string, owner = ALICE) => ({
    id,
    state,
    status,
    workflow_state: null as string | null,
    owner,
    submitted_by: state === "draft" ? null : owner,
    modified: stamp,
    desk_url: desk(doctype, id),
  });

  const suppliers: Supplier[] = [
    ["Mesa Logistics", "Services", "ap@mesa.example"],
    ["Calder Thermal Storage", "Raw Material", "billing@calder.example"],
    ["Desert Steel Fabrication", "Raw Material", "ar@desertsteel.example"],
    ["Northline Glass Supply", "Raw Material", null],
    ["Harbor Valve Co", "Hardware", "orders@harborvalve.example"],
  ].map(([name, group, email]) => ({
    id: name as string,
    name: name as string,
    group: group as string,
    country: "United States",
    tax_id: null,
    email: email as string | null,
    phone: null,
    currency: CUR,
    disabled: false,
    outstanding: money("0.00"),
    modified: stamp,
    desk_url: desk("supplier", name as string),
  }));

  const items: Item[] = [
    ["CER-MEDIA-1T", "Ceramic media, 1 t bag", "Raw Material", "1890.00"],
    ["STL-FRAME-A", "Steel frame, type A", "Raw Material", "1236.00"],
    ["GLS-PANEL-2M", "Glass panel, 2 m", "Raw Material", "345.40"],
    ["VLV-DN50", "Ball valve DN50", "Hardware", "212.75"],
    ["SVC-FREIGHT", "Freight, per load", "Services", "1450.00"],
    ["INS-WOOL-50", "Insulation wool, 50 mm roll", "Raw Material", "64.20"],
  ].map(([id, name, group, rate]) => ({
    id: id as string,
    name: name as string,
    group: group as string,
    uom: "Nos",
    description: null,
    is_stock_item: group !== "Services",
    rate: money(rate as string),
    disabled: false,
    modified: stamp,
    desk_url: desk("item", id as string),
  }));

  const customers: Customer[] = ["Sunfield Data Center", "Ridgeway Cold Storage"].map((name) => ({
    id: name,
    name,
    group: "Commercial",
    email: null,
    currency: CUR,
    disabled: false,
    outstanding: money("0.00"),
    modified: stamp,
    desk_url: desk("customer", name),
  }));

  const itemById = (id: string) => items.find((item) => item.id === id);
  const makeLines = (rows: Array<[string, number]>, received = false): Line[] =>
    rows.map(([id, qty]) => {
      const item = itemById(id);
      const rate = item?.rate?.amount ?? "0.00";
      return {
        item: id,
        item_name: item?.name ?? id,
        description: null,
        qty,
        uom: item?.uom ?? "Nos",
        rate: money(rate),
        amount: money(lineAmount(String(qty), rate)),
        received_qty: received ? qty : 0,
      };
    });

  const poLines: Record<string, Array<[string, number]>> = {
    "PUR-ORD-2026-00001": [["GLS-PANEL-2M", 20]],
    "PUR-ORD-2026-00002": [["STL-FRAME-A", 12]],
    "PUR-ORD-2026-00003": [["CER-MEDIA-1T", 12]],
    "PUR-ORD-2026-00004": [["VLV-DN50", 8]],
    "PUR-ORD-2026-00005": [["SVC-FREIGHT", 3]],
  };
  const poSupplier: Record<string, string> = {
    "PUR-ORD-2026-00001": "Northline Glass Supply",
    "PUR-ORD-2026-00002": "Desert Steel Fabrication",
    "PUR-ORD-2026-00003": "Calder Thermal Storage",
    "PUR-ORD-2026-00004": "Harbor Valve Co",
    "PUR-ORD-2026-00005": "Mesa Logistics",
  };
  const pos: PurchaseOrder[] = Object.keys(poLines).map((id, index) => {
    const draft = id === "PUR-ORD-2026-00004";
    const lines = makeLines(poLines[id] ?? [], !draft);
    return {
      ...doc(id, "purchase-order", draft ? "draft" : "submitted", draft ? "Draft" : "Completed"),
      supplier: poSupplier[id] ?? "",
      supplier_name: poSupplier[id] ?? "",
      date: addDays(today, -20 + index),
      required_by: addDays(today, 10 + index),
      total: total(lines),
      received_percent: draft ? 0 : 100,
      billed_percent: draft ? 0 : 100,
      notes: null,
      lines,
    };
  });
  const po4 = pos[3];
  if (po4) po4.workflow_state = "Pending";

  const bills: Bill[] = [
    ["ACC-PINV-2026-00001", "PUR-ORD-2026-00001", "Paid", "NGS-5512"],
    ["ACC-PINV-2026-00002", "PUR-ORD-2026-00002", "Paid", "DSF-2026-118"],
    ["ACC-PINV-2026-00003", "PUR-ORD-2026-00003", "Unpaid", "MEDIA-1T-INV"],
    ["ACC-PINV-2026-00004", "PUR-ORD-2026-00005", "Unpaid", "ML-77801"],
  ].map(([id, poId, status, billNo], index) => {
    const po = pos.find((row) => row.id === poId);
    const billDate = addDays(today, -36 + index * 11);
    const lines = po?.lines ?? [];
    const paid = status === "Paid";
    return {
      ...doc(id as string, "purchase-invoice", "submitted", status as string),
      supplier: po?.supplier ?? "",
      supplier_name: po?.supplier_name ?? "",
      bill_no: billNo as string,
      bill_date: billDate,
      posting_date: billDate,
      due_date: addDays(billDate, 30),
      purchase_order: poId as string,
      receipts: [`MAT-PRE-2026-0000${(id as string).slice(-1)}`],
      total: total(lines),
      outstanding: money(paid ? "0.00" : total(lines).amount),
      lines,
    };
  });
  const bill4 = bills[3];
  if (bill4) {
    bill4.workflow_state = "Pending";
    bill4.owner = BOB;
    bill4.submitted_by = null;
    bill4.state = "draft";
    bill4.status = "Draft";
  }

  const invoices: Invoice[] = [
    ["ACC-SINV-2026-00001", "Sunfield Data Center", [["CER-MEDIA-1T", 4]] as Array<[string, number]>, "Unpaid"],
    ["ACC-SINV-2026-00002", "Ridgeway Cold Storage", [["INS-WOOL-50", 40]] as Array<[string, number]>, "Overdue"],
  ].map(([id, customer, rows, status]) => {
    const lines = makeLines(rows as Array<[string, number]>);
    return {
      ...doc(id as string, "sales-invoice", "submitted", status as string),
      customer: customer as string,
      customer_name: customer as string,
      customer_ref: null,
      posting_date: addDays(today, -40),
      due_date: status === "Overdue" ? addDays(today, -10) : addDays(today, 20),
      total: total(lines),
      outstanding: total(lines),
      lines,
    };
  });

  const payments: Payment[] = bills
    .filter((bill) => bill.status === "Paid")
    .map((bill, index) => ({
      ...doc(`ACC-PAY-2026-0000${index + 1}`, "payment-entry", "submitted", "Submitted"),
      type: "pay" as const,
      party_type: "supplier" as const,
      party: bill.supplier,
      party_name: bill.supplier_name,
      date: addDays(today, -4 + index),
      amount: bill.total,
      mode: "Wire Transfer",
      reference: `WIRE-11${6 + index}`,
      references: [{ doctype: "bill" as const, id: bill.id, allocated: bill.total }],
    }));

  const links: Record<string, ErpLink[]> = {
    "bill/ACC-PINV-2026-00003": [
      { id: "l-1", kind: "task", target: "t-1", title: "Pay Calder before Jan 15", url: "/tasks/t-1", detail: "Task · @Bob", created_by: ALICE, created_at: stamp },
      { id: "l-2", kind: "chat", target: "stream/procurement", title: "#procurement thread", url: "/chat/stream/procurement", detail: "Chat · 4 messages", created_by: ALICE, created_at: stamp },
      { id: "l-3", kind: "doc", target: "pg-calder", title: "Calder supply agreement", url: "/docs/pages/pg-calder", detail: "Docs", created_by: ALICE, created_at: stamp },
    ],
  };

  const info: ErpInfo = {
    configured: true,
    status: "ready",
    company: "Example Works",
    currency: CUR,
    desk_url: DESK,
    user: ALICE,
    roles: ["Accounts User", "Purchase User"],
    can: { purchase: true, accounts: true, approve: true, admin: false },
    ...options.info,
  };

  const tables: Record<string, Row[]> = {
    "purchase-orders": pos,
    bills,
    invoices,
    payments,
    suppliers,
    items,
    customers,
  };
  const counters: Record<string, number> = { "purchase-orders": 5, bills: 4, invoices: 2, payments: 2 };
  const prefixes: Record<string, string> = { "purchase-orders": "PUR-ORD-2026-", bills: "ACC-PINV-2026-", invoices: "ACC-SINV-2026-", payments: "ACC-PAY-2026-" };
  const nextId = (collection: string) => {
    counters[collection] = (counters[collection] ?? 0) + 1;
    return `${prefixes[collection]}${String(counters[collection]).padStart(5, "0")}`;
  };
  const pending = () =>
    [...pos, ...bills].filter((row) => row.workflow_state === "Pending" && row.state === "draft");

  function counts(): ErpInfo["counts"] {
    return {
      purchase_orders: pos.length,
      bills: bills.length,
      invoices: invoices.length,
      payments: payments.length,
      suppliers: suppliers.length,
      items: items.length,
      approvals: pending().length,
    };
  }

  const matchesStatus = (row: Row, status: string): boolean => {
    const r = row as Partial<Bill & PurchaseOrder & Invoice>;
    switch (status) {
      case "draft":
        return r.state === "draft";
      case "awaiting_approval":
        return r.state === "draft" && r.workflow_state === "Pending";
      case "unpaid":
        return r.state === "submitted" && compareDecimals(r.outstanding?.amount ?? "0", "0") > 0;
      case "overdue":
        return r.state === "submitted" && r.status === "Overdue";
      case "paid":
        return r.state === "submitted" && compareDecimals(r.outstanding?.amount ?? "0", "0") === 0;
      case "to_receive":
        return r.state === "submitted" && (r.received_percent ?? 0) < 100;
      case "to_bill":
        return r.state === "submitted" && (r.billed_percent ?? 0) < 100;
      case "completed":
        return r.status === "Completed";
      case "cancelled":
        return r.state === "cancelled";
      default:
        return true;
    }
  };

  function list(collection: string, query: URLSearchParams): FakeAnswer {
    const rows = tables[collection] ?? [];
    const q = (query.get("q") ?? "").toLowerCase();
    const status = query.get("status");
    const type = query.get("type");
    const dueBefore = query.get("due_before");
    const filtered = rows.filter((row) => {
      const party = (row as Partial<Bill & Invoice & Payment>).supplier_name ?? (row as Partial<Invoice>).customer_name ?? (row as Partial<Payment>).party_name ?? (row as Partial<Supplier>).name ?? "";
      if (q && !row.id.toLowerCase().includes(q) && !party.toLowerCase().includes(q)) return false;
      if (status && !matchesStatus(row, status)) return false;
      if (type && (row as Partial<Payment>).type !== type) return false;
      const due = (row as Partial<Bill>).due_date;
      if (dueBefore && (!due || due > dueBefore)) return false;
      return true;
    });
    const sorted = filtered.toReversed();
    const limit = Math.min(Number(query.get("limit") ?? 50) || 50, 200);
    const start = Number(query.get("cursor") ?? 0) || 0;
    const page = sorted.slice(start, start + limit).map((row) => {
      if (!("lines" in row)) return row;
      const { lines: _lines, ...rest } = row;
      return rest;
    });
    return ok({ items: page, next_cursor: start + limit < sorted.length ? String(start + limit) : null });
  }

  function lineErrors(lines: unknown): { lines: Line[]; fields: Record<string, string> } {
    const fields: Record<string, string> = {};
    const out: Line[] = [];
    if (!Array.isArray(lines) || lines.length === 0) {
      fields.lines = "Add at least one line.";
      return { lines: out, fields };
    }
    lines.forEach((raw: LineWrite, index) => {
      const item = itemById(raw.item);
      if (!item) fields[`lines.${index}.item`] = `Item ${raw.item || "(none)"} does not exist.`;
      if (!(raw.qty > 0)) fields[`lines.${index}.qty`] = "Quantity must be more than zero.";
      const rate = raw.rate ?? item?.rate?.amount ?? "0.00";
      out.push({
        item: raw.item,
        item_name: item?.name ?? raw.item,
        description: raw.description ?? null,
        qty: raw.qty,
        uom: raw.uom ?? item?.uom ?? "Nos",
        rate: money(rate),
        amount: money(lineAmount(String(raw.qty), rate)),
        received_qty: 0,
      });
    });
    return { lines: out, fields };
  }


  function create(collection: string, body: Record<string, unknown>): FakeAnswer {
    if (collection === "suppliers" || collection === "customers") {
      const name = String(body.name ?? "").trim();
      if (!name) return invalid({ name: "Enter a name." });
      const table = collection === "suppliers" ? suppliers : customers;
      if (table.some((row) => row.id === name)) return fail(409, "already_exists", `${name} already exists.`);
      const row = {
        id: name,
        name,
        group: (body.group as string) || null,
        country: (body.country as string) || null,
        tax_id: (body.tax_id as string) || null,
        email: (body.email as string) || null,
        phone: (body.phone as string) || null,
        currency: (body.currency as string) || CUR,
        disabled: false,
        outstanding: money("0.00"),
        modified: stamp,
        desk_url: desk(collection, name),
      };
      table.push(row as Supplier & Customer);
      return ok(row, 201);
    }
    if (collection === "items") {
      const fields: Record<string, string> = {};
      const code = String(body.code ?? "").trim();
      if (!code) fields.code = "Enter an item code.";
      else if (itemById(code)) fields.code = `Item ${code} already exists.`;
      if (!String(body.name ?? "").trim()) fields.name = "Enter a name.";
      if (Object.keys(fields).length) return invalid(fields);
      const row: Item = {
        id: code,
        name: String(body.name),
        group: (body.group as string) || "All Item Groups",
        uom: (body.uom as string) || "Nos",
        description: (body.description as string) || null,
        is_stock_item: body.is_stock_item !== false,
        rate: body.rate ? money(String(body.rate)) : null,
        disabled: false,
        modified: stamp,
        desk_url: desk("item", code),
      };
      items.push(row);
      return ok(row, 201);
    }
    if (collection === "purchase-orders") {
      const supplier = suppliers.find((row) => row.id === body.supplier);
      const { lines, fields } = lineErrors(body.lines);
      if (!supplier) fields.supplier = body.supplier ? `Supplier ${String(body.supplier)} does not exist.` : "Choose a supplier.";
      if (!body.required_by) fields.required_by = "Enter the date you need it by.";
      else if (String(body.required_by) < String(body.date ?? today)) fields.required_by = "Required by cannot be before the order date.";
      if (Object.keys(fields).length) return invalid(fields);
      const id = nextId(collection);
      const row: PurchaseOrder = {
        ...doc(id, "purchase-order", "draft", "Draft"),
        supplier: supplier?.id ?? "",
        supplier_name: supplier?.name ?? "",
        date: (body.date as string) || today,
        required_by: body.required_by as string,
        total: total(lines),
        received_percent: 0,
        billed_percent: 0,
        notes: (body.notes as string) || null,
        lines,
      };
      pos.push(row);
      return ok(row, 201);
    }
    if (collection === "bills") {
      let lines: Line[] = [];
      let supplier: Supplier | undefined;
      let poId: string | null = null;
      const fields: Record<string, string> = {};
      if (body.from_po) {
        const po = pos.find((row) => row.id === body.from_po);
        if (!po || po.state !== "submitted") fields.from_po = `Purchase order ${String(body.from_po)} is not submitted.`;
        else {
          lines = po.lines ?? [];
          supplier = suppliers.find((row) => row.id === po.supplier);
          poId = po.id;
        }
      } else {
        const checked = lineErrors(body.lines);
        Object.assign(fields, checked.fields);
        lines = checked.lines;
        supplier = suppliers.find((row) => row.id === body.supplier);
        if (!supplier) fields.supplier = "Choose a supplier.";
      }
      const billDate = (body.bill_date as string) || today;
      if (body.due_date && String(body.due_date) < billDate) fields.due_date = "Due date cannot be before the bill date.";
      if (Object.keys(fields).length) return invalid(fields);
      const id = nextId(collection);
      const row: Bill = {
        ...doc(id, "purchase-invoice", "draft", "Draft"),
        supplier: supplier?.id ?? "",
        supplier_name: supplier?.name ?? "",
        bill_no: (body.bill_no as string) || null,
        bill_date: billDate,
        posting_date: today,
        due_date: (body.due_date as string) || addDays(billDate, 30),
        purchase_order: poId,
        receipts: [],
        total: total(lines),
        outstanding: total(lines),
        lines,
      };
      bills.push(row);
      return ok(row, 201);
    }
    if (collection === "invoices") {
      const customer = customers.find((row) => row.id === body.customer);
      const { lines, fields } = lineErrors(body.lines);
      if (!customer) fields.customer = "Choose a customer.";
      if (Object.keys(fields).length) return invalid(fields);
      const id = nextId(collection);
      const posting = (body.posting_date as string) || today;
      const row: Invoice = {
        ...doc(id, "sales-invoice", "draft", "Draft"),
        customer: customer?.id ?? "",
        customer_name: customer?.name ?? "",
        customer_ref: (body.customer_ref as string) || null,
        posting_date: posting,
        due_date: (body.due_date as string) || addDays(posting, 30),
        total: total(lines),
        outstanding: total(lines),
        lines,
      };
      invoices.push(row);
      return ok(row, 201);
    }
    return fail(404, "not_found", "No such collection.");
  }

  function update(collection: string, row: Row, body: Record<string, unknown>): FakeAnswer {
    const isDoc = "state" in row;
    if (isDoc && row.state !== "draft") return fail(409, "erp_not_draft", `${row.id} is submitted and can no longer be edited.`);
    const patch: Record<string, unknown> = { ...body };
    if (Array.isArray(body.lines)) {
      const { lines, fields } = lineErrors(body.lines);
      if (Object.keys(fields).length) return invalid(fields);
      patch.lines = lines;
      patch.total = total(lines);
      if ("outstanding" in row) patch.outstanding = total(lines);
    }
    if (collection === "items" && typeof body.rate === "string") patch.rate = money(body.rate);
    if ((collection === "suppliers" || collection === "customers") && typeof body.name === "string" && !body.name.trim()) return invalid({ name: "Enter a name." });
    if ("due_date" in body && "bill_date" in row && body.due_date && String(body.due_date) < String(body.bill_date ?? row.bill_date ?? today))
      return invalid({ due_date: "Due date cannot be before the bill date." });
    Object.assign(row, patch, { modified: stamp });
    return ok(row);
  }

  /** Whether a document names this supplier, customer or item, so the books keep it. */
  function used(collection: string, id: string): string | null {
    const docs: Array<PurchaseOrder | Bill | Invoice> = [...pos, ...bills, ...invoices];
    const user =
      collection === "suppliers"
        ? [...pos, ...bills].find((row) => row.supplier === id)
        : collection === "customers"
          ? invoices.find((row) => row.customer === id)
          : docs.find((row) => (row.lines ?? []).some((line) => line.item === id));
    return user?.id ?? null;
  }

  function remove(collection: string, row: Row): FakeAnswer {
    if (collection === "payments") return fail(405, "method_not_allowed", "Payments are cancelled, not deleted.");
    if ("state" in row) {
      if (row.state !== "draft") return fail(409, "erp_not_draft", `only a draft can be deleted; ${row.id} is ${row.state}`);
    } else {
      const user = used(collection, row.id);
      if (user) return fail(409, "erp_linked", `${row.id} is used by other records, so it cannot be deleted; disable it instead. Linked with ${user}`);
    }
    const table = tables[collection] ?? [];
    table.splice(table.indexOf(row), 1);
    return { status: 204 };
  }

  function pay(row: Bill | Invoice, body: Record<string, unknown>, kind: "bill" | "invoice"): FakeAnswer {
    if (row.state !== "submitted") return fail(409, "erp_conflict", `${row.id} must be submitted before it can be paid.`);
    const amount = String(body.amount ?? row.outstanding.amount);
    if (compareDecimals(amount, "0") <= 0) return invalid({ amount: "Enter an amount more than zero." });
    if (compareDecimals(amount, row.outstanding.amount) > 0) return invalid({ amount: `The most you can pay is ${row.outstanding.amount}.` });
    const left = sumDecimals([row.outstanding.amount, `-${amount}`]);
    row.outstanding = money(left);
    row.status = compareDecimals(left, "0") === 0 ? "Paid" : "Partly Paid";
    const party = kind === "bill" ? (row as Bill).supplier : (row as Invoice).customer;
    const partyName = kind === "bill" ? (row as Bill).supplier_name : (row as Invoice).customer_name;
    const payment: Payment = {
      ...doc(nextId("payments"), "payment-entry", "submitted", "Submitted"),
      type: kind === "bill" ? "pay" : "receive",
      party_type: kind === "bill" ? "supplier" : "customer",
      party,
      party_name: partyName,
      date: (body.date as string) || today,
      amount: money(amount),
      mode: (body.mode as string) || "Wire Transfer",
      reference: (body.reference as string) || null,
      reference_date: (body.reference_date as string) || null,
      references: [{ doctype: kind, id: row.id, allocated: money(amount) }],
    };
    payments.push(payment);
    return ok(payment, 201);
  }

  function reportRun(name: string): FakeAnswer {
    if (name === "Accounts Payable") {
      const open = bills.filter((bill) => bill.state === "submitted" && compareDecimals(bill.outstanding.amount, "0") > 0);
      return ok({
        columns: [
          { key: "party", label: "Supplier", type: "text" },
          { key: "voucher", label: "Bill", type: "link" },
          { key: "due_date", label: "Due", type: "date" },
          { key: "invoiced", label: "Billed", type: "money" },
          { key: "outstanding", label: "Outstanding", type: "money" },
        ],
        rows: open.map((bill) => ({ party: bill.supplier_name, voucher: bill.id, due_date: bill.due_date, invoiced: bill.total.amount, outstanding: bill.outstanding.amount })),
        currency: CUR,
        totals: { invoiced: sumDecimals(open.map((bill) => bill.total.amount)), outstanding: sumDecimals(open.map((bill) => bill.outstanding.amount)) },
      });
    }
    return ok({
      columns: [
        { key: "account", label: "Account", type: "text" },
        { key: "debit", label: "Debit", type: "money" },
        { key: "credit", label: "Credit", type: "money" },
      ],
      rows: [
        { account: "Creditors", debit: "21740.00", credit: "70770.00" },
        { account: "Stock In Hand", debit: "49030.00", credit: "0.00" },
      ],
      currency: CUR,
      totals: { debit: "70770.00", credit: "70770.00" },
    });
  }

  const calls: FakeErp["calls"] = [];

  function handle(method: string, rawPath: string, query: URLSearchParams, body: unknown): FakeAnswer {
    calls.push({ method, path: rawPath, body });
    const path = rawPath.replace(/^\/api\/v1\/erp/, "");
    const parts = path.split("/").filter(Boolean).map((part) => decodeURIComponent(part));
    const data = (body ?? {}) as Record<string, unknown>;
    const [head, id, action, extra] = parts;
    if (head === "info") return ok({ ...info, counts: counts() });
    if (head === "approvals" && method === "GET") {
      return ok({ items: pending().map(approvalOf), next_cursor: null });
    }
    if (head === "approvals" && method === "POST" && id && action) {
      const row = [...pos, ...bills].find((entry) => entry.id === action);
      if (!row) return fail(404, "not_found", "No such document.");
      const verb = String(data.action);
      if (verb === "Approve") {
        row.workflow_state = "Approved";
        row.state = "submitted";
        row.status = "bill_no" in row ? "Unpaid" : "To Receive and Bill";
        row.submitted_by = ALICE;
        if ("received_percent" in row) row.received_percent = 0;
        if ("billed_percent" in row) row.billed_percent = 0;
      } else if (verb === "Reject") {
        row.workflow_state = "Rejected";
      } else return invalid({ action: `${verb} is not an action here.` });
      return ok(approvalOf(row));
    }
    if (head === "reports" && !id) {
      return ok({
        items: [
          { name: "Accounts Payable", description: "What you owe suppliers, by due date.", filters: ["to"] },
          { name: "General Ledger", description: "Every posting, account by account.", filters: ["from", "to"] },
          { name: "Trial Balance", description: "Debits and credits per account for a period.", filters: ["from", "to"] },
        ],
        next_cursor: null,
      });
    }
    if (head === "reports" && id && action === "run") return reportRun(id);
    if (head && id && action === "links") {
      const key = `${head}/${id}`;
      const rows = (links[key] ??= []);
      if (method === "GET") return ok({ items: rows, next_cursor: null });
      if (method === "POST") {
        if (!String(data.title ?? "").trim()) return invalid({ title: "Enter a title." });
        if (!String(data.target ?? "").trim()) return invalid({ target: "Choose what to link." });
        const kind = data.kind as ErpLink["kind"];
        const target = String(data.target);
        const url = kind === "doc" ? `/docs/pages/${target}` : kind === "task" ? `/tasks/${target}` : `/chat/${target}`;
        const link: ErpLink = { id: `l-${Date.now()}-${rows.length}`, kind, target, title: String(data.title), url, detail: kind === "doc" ? "Docs" : kind === "task" ? "Task" : "Chat", created_by: ALICE, created_at: stamp };
        rows.push(link);
        return ok(link, 201);
      }
      if (method === "DELETE" && extra) {
        links[key] = rows.filter((row) => row.id !== extra);
        return { status: 204 };
      }
    }
    if (!head || !(head in tables)) return fail(404, "not_found", `No route ${rawPath}.`);
    if (!id) return method === "POST" ? create(head, data) : list(head, query);
    const row = tables[head]?.find((entry) => entry.id === id);
    if (!row) return fail(404, "not_found", `${id} does not exist.`);
    if (!action) return method === "PATCH" ? update(head, row, data) : method === "DELETE" ? remove(head, row) : ok(row);
    const docRow = row as PurchaseOrder & Bill & Invoice & Payment;
    if (action === "submit") {
      if (docRow.state !== "draft") return fail(409, "erp_not_draft", `${id} is already submitted.`);
      if (docRow.workflow_state === "Pending") return fail(409, "erp_conflict", `${id} is waiting for approval.`);
      docRow.state = "submitted";
      docRow.submitted_by = ALICE;
      docRow.status = head === "purchase-orders" ? "To Receive and Bill" : "Unpaid";
      return ok(docRow);
    }
    if (action === "cancel") {
      if (docRow.state !== "submitted") return fail(409, "erp_conflict", `${id} is not submitted.`);
      docRow.state = "cancelled";
      docRow.status = "Cancelled";
      return ok(docRow);
    }
    if (action === "receipts" && head === "purchase-orders") {
      if (docRow.state !== "submitted") return fail(409, "erp_conflict", `${id} is not submitted.`);
      docRow.received_percent = 100;
      docRow.lines = (docRow.lines ?? []).map((line) => ({ ...line, received_qty: line.qty }));
      docRow.status = docRow.billed_percent >= 100 ? "Completed" : "To Bill";
      return ok(docRow);
    }
    if (action === "payments" && (head === "bills" || head === "invoices")) return pay(docRow, data, head === "bills" ? "bill" : "invoice");
    return fail(404, "not_found", `No route ${rawPath}.`);
  }

  return { handle, info, calls };
}
