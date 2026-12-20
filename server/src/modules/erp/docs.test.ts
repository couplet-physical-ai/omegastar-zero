import { describe, expect, test } from "bun:test";

import { f64, jsonText } from "../../core/index.ts";

import {
  bill,
  Context,
  customer,
  emails,
  invoice,
  item,
  itemPrice,
  kindDoctype,
  kindFromDoctype,
  kindFromSlug,
  kindLabel,
  KINDS,
  kindRoute,
  kindSlug,
  payment,
  purchaseOrder,
  quantity,
  supplier,
  time,
} from "./docs.ts";

function ctx(): Context {
  const found = new Context({ currency: "USD", desk: "https://erp.example.com" });
  found.names.set("ada@example.com", "Ada Lovelace");
  found.submitters.set(Context.submitterKey("Purchase Order", "PO-1"), "bob@example.com");
  return found;
}

function po(): Record<string, unknown> {
  return {
    name: "PO-1",
    docstatus: 1,
    status: "To Receive and Bill",
    owner: "ada@example.com",
    modified_by: "carol@example.com",
    modified: "2026-12-16 10:00:00.5",
    supplier: "Calder",
    supplier_name: "Calder Thermal",
    transaction_date: "2026-12-16",
    schedule_date: "2026-12-20",
    currency: "USD",
    grand_total: 22680,
    per_received: 0,
    per_billed: 0,
    remarks: "rush",
    items: [
      {
        item_code: "MEDIA",
        item_name: "Ceramic media",
        description: "Ceramic media",
        qty: 12,
        uom: "Nos",
        rate: 1890,
        amount: 22680,
        received_qty: 0,
      },
    ],
  };
}

describe("docs", () => {
  test("kinds round trip", () => {
    for (const kind of KINDS) {
      expect(kindFromSlug(kindSlug(kind))).toBe(kind);
      expect(kindFromDoctype(kindDoctype(kind))).toBe(kind);
      expect(kindLabel(kind)).not.toBe("");
    }
    expect(kindFromSlug("ledger")).toBeNull();
    expect(kindFromDoctype("Journal Entry")).toBeNull();
    expect(kindRoute("bill")).toBe("purchase-invoice");
    expect(kindLabel("purchase_order")).toBe("purchase order");
    expect(JSON.parse(JSON.stringify("purchase_order"))).toBe("purchase_order");
  });

  test("times become rfc3339", () => {
    expect(time("2026-12-16 09:30:00.123456")).toBe("2026-12-16T09:30:00Z");
    expect(time("2026-12-16 09:30:00")).toBe("2026-12-16T09:30:00Z");
    expect(time("2026-12-16")).toBe("2026-12-16T00:00:00Z");
    expect(time("2026-12-16T09:30:00Z")).toBe("2026-12-16T09:30:00Z");
    expect(time("")).toBe("");
    expect(quantity({ q: 12.0 }, "q")).toBe(12);
    expect(jsonText(quantity({ q: 2.5 }, "q"))).toBe("2.5");
    // `from_str::<Value>` keeps an integer past 2^53 exact, as `u64`.
    expect(jsonText(quantity({ q: 12345678901234567168 }, "q"))).toBe("12345678901234567168");
    // Past u64 it is an `f64`, written as serde_json writes one.
    expect(jsonText(quantity({ q: 1e21 }, "q"))).toBe(jsonText(f64(1e21)));
  });

  test("desk links and people", () => {
    const found = ctx();
    expect(found.deskUrl("purchase_order", "PO/1")).toBe("https://erp.example.com/app/purchase-order/PO%2F1");
    expect(found.person("ADA@example.com").name).toBe("Ada Lovelace");
    expect(found.person("x@example.com").name).toBe("x@example.com");
    const none = new Context();
    expect(none.deskUrl("item", "A")).toBe("");
  });

  test("purchase orders", () => {
    const found = purchaseOrder(ctx(), po());
    expect(found.id).toBe("PO-1");
    expect(found.state).toBe("submitted");
    expect(found.owner.name).toBe("Ada Lovelace");
    expect(found.submitted_by?.email).toBe("bob@example.com");
    expect(found.modified).toBe("2026-12-16T10:00:00Z");
    expect(found.total.amount).toBe("22680.00");
    expect(found.notes).toBe("rush");
    const lines = found.lines ?? [];
    expect(lines[0]?.description).toBeNull();
    expect(lines[0]?.qty).toBe(12);
    expect(lines[0]?.rate.amount).toBe("1890.00");
    const body = JSON.parse(JSON.stringify(purchaseOrder(ctx(), po())));
    expect(body.id).toBe("PO-1");
    expect(body.desk_url).toBe("https://erp.example.com/app/purchase-order/PO-1");
  });

  test("purchase order drafts and submitters", () => {
    const draft = po();
    draft.docstatus = 0;
    delete draft.items;
    const listed = purchaseOrder(ctx(), draft);
    expect(listed.submitted_by).toBeNull();
    expect("lines" in JSON.parse(JSON.stringify(listed))).toBe(false);
    const other = po();
    other.name = "PO-2";
    expect(purchaseOrder(ctx(), other).submitted_by?.email).toBe("carol@example.com");
  });

  test("bills and invoices", () => {
    const doc = {
      name: "PINV-1",
      docstatus: 1,
      supplier: "Calder",
      bill_no: "INV-9",
      currency: "EUR",
      grand_total: 100,
      outstanding_amount: 40,
      due_date: "2027-01-15",
      items: [
        { item_code: "A", purchase_order: "PO-1", purchase_receipt: "PR-1" },
        { item_code: "B", purchase_order: "PO-1", purchase_receipt: "PR-2" },
        { item_code: "C", purchase_order: "PO-1", purchase_receipt: "PR-2" },
      ],
    };
    const found = bill(ctx(), doc);
    expect(found.supplier_name).toBe("Calder");
    expect(found.purchase_order).toBe("PO-1");
    expect(found.receipts).toEqual(["PR-1", "PR-2"]);
    expect(found.outstanding.amount).toBe("40.00");
    expect(found.outstanding.currency).toBe("EUR");
    const sale = invoice(ctx(), { name: "SINV-1", customer: "Acme", po_no: "PO-77", grand_total: 5 });
    expect(sale.customer_ref).toBe("PO-77");
    expect(sale.total.currency).toBe("USD");
    expect(sale.lines).toBeUndefined();
  });

  test("payments name what they settle", () => {
    const doc = {
      name: "PAY-1",
      docstatus: 1,
      payment_type: "Pay",
      party_type: "Supplier",
      party: "Calder",
      paid_amount: 22680,
      received_amount: 1,
      paid_from_account_currency: "USD",
      mode_of_payment: "Wire Transfer",
      reference_no: "WIRE-1",
      references: [
        { reference_doctype: "Purchase Invoice", reference_name: "PINV-1", allocated_amount: 22680 },
        { reference_doctype: "Journal Entry", reference_name: "JV-1", allocated_amount: 0 },
      ],
    };
    const found = payment(ctx(), doc);
    expect(found.type).toBe("pay");
    expect(found.party_type).toBe("supplier");
    expect(found.amount.amount).toBe("22680.00");
    expect(found.references[0]?.doctype).toBe("bill");
    expect(found.references[1]?.doctype).toBe("Journal Entry");
    const body = JSON.parse(JSON.stringify(found));
    expect(body.type).toBe("pay");
    const received = payment(ctx(), {
      payment_type: "Receive",
      received_amount: 7,
      paid_to_account_currency: "EUR",
    });
    expect(received.type).toBe("receive");
    expect(received.amount.amount).toBe("7.00");
    expect(received.amount.currency).toBe("EUR");
  });

  test("masters", () => {
    const context = ctx();
    const found = supplier(
      context,
      { name: "Calder", supplier_group: "Raw Material", disabled: 1, email_id: "ap@c.example" },
      12.5,
    );
    expect(found.name).toBe("Calder");
    expect(found.disabled).toBe(true);
    expect(found.outstanding.amount).toBe("12.50");
    expect(found.email).toBe("ap@c.example");
    const buyer = customer(context, { name: "C-1", customer_name: "Acme" }, null);
    expect(buyer.name).toBe("Acme");
    expect(buyer.outstanding.amount).toBe("0.00");
    const thing = item(context, {
      name: "MEDIA",
      item_name: "Media",
      description: "Media",
      standard_rate: 3,
      is_stock_item: 1,
    });
    expect(thing.description).toBeNull();
    expect(thing.is_stock_item).toBe(true);
    expect(thing.rate.amount).toBe("3.00");
    const bought = item(context, { name: "B", standard_rate: 0, valuation_rate: 0, last_purchase_rate: 7.5 });
    expect(bought.rate.amount).toBe("7.50");
    const valued = item(context, { name: "V", valuation_rate: 2 });
    expect(valued.rate.amount).toBe("2.00");
    expect(item(context, { name: "N" }).rate.amount).toBe("0.00");
    expect(emails({ owner: "a@x", modified_by: "b@x" })).toEqual(["a@x", "b@x"]);
  });

  test("an items price is its first rate that is not zero", () => {
    expect(Math.abs(itemPrice({ standard_rate: 0, valuation_rate: 2.5 }) - 2.5)).toBeLessThan(1e-9);
    expect(Math.abs(itemPrice({ name: "N" }))).toBeLessThan(1e-9);
  });
});
