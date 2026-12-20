import { describe, expect, test } from "bun:test";

import { f64 } from "../../core/index.ts";
import { ErpError } from "./model.ts";
import {
  Check,
  type LineWrite,
  bill,
  customer,
  fieldName,
  invoice,
  isDate,
  item,
  lines,
  payment,
  price,
  purchaseOrder,
  receipt,
  supplier,
  unpriced,
} from "./writes.ts";

/** The fields a refused body names, after checking it is an `erp_invalid` with a message. */
function fields(run: () => unknown): string[] {
  let value: unknown;
  try {
    value = run();
  } catch (error) {
    if (!(error instanceof ErpError)) throw error;
    if (error.kind !== "Invalid") throw new Error(`unexpected ${error.message}`, { cause: error });
    expect(error.code).toBe("erp_invalid");
    expect(error.message).not.toBe("");
    return Object.keys(error.fields);
  }
  throw new Error(`accepted ${JSON.stringify(value)}`);
}

function line(code: string, qty: number, rate: string | null): LineWrite {
  return { item: code, qty, rate };
}

describe("writes", () => {
  test("dates are calendar days", () => {
    expect(isDate("2026-12-16")).toBe(true);
    expect(isDate("2026-02-30")).toBe(false);
    expect(isDate("2026-1-5")).toBe(false);
    expect(isDate("16/12/2026")).toBe(false);
    expect(isDate("")).toBe(false);
  });

  test("lines name the failing field", () => {
    const check = new Check();
    const extra = { schedule_date: "2026-12-20" };
    const rows = lines(check, [line("A", 2.0, "10.5"), line(" ", 0.0, "x")], extra);
    expect(rows[0]).toEqual({ item_code: "A", qty: f64(2), rate: f64(10.5), schedule_date: "2026-12-20" });
    expect(rows.length).toBe(2);
    const found = fields(() => check.finish()).toSorted();
    expect(found).toEqual(["lines.1.item", "lines.1.qty", "lines.1.rate"]);
    const empty = new Check();
    expect(lines(empty, [], {})).toEqual([]);
    expect(fields(() => empty.finish())).toEqual(["lines"]);
    const fine = new Check();
    const row = lines(fine, [line("B", 1.0, null)], {});
    expect(row[0]?.rate).toBeUndefined();
    expect(() => fine.finish()).not.toThrow();
    const negative = new Check();
    lines(negative, [line("B", -1.0, "-3")], {});
    expect(fields(() => negative.finish())).toEqual(["lines.0.qty", "lines.0.rate"]);
  });

  test("suppliers customers and items", () => {
    expect(fields(() => supplier({}, "Create"))).toEqual(["name"]);
    const made = supplier({ name: " Calder ", email: "a@b", disabled: true }, "Create");
    expect(made).toEqual({ supplier_name: "Calder", email_id: "a@b", disabled: 1 });
    const patch = supplier({ phone: "1" }, "Update");
    expect(patch).toEqual({ mobile_no: "1" });
    expect(fields(() => customer({}, "Create"))).toEqual(["name"]);
    const buyer = customer({ name: "Acme", group: "Commercial" }, "Create");
    expect(buyer.customer_group).toBe("Commercial");
    expect(buyer.customer_type).toBe("Company");
    const plain = customer({ name: "Acme" }, "Create");
    expect(plain.customer_group).toBeUndefined();
    const off = customer({ disabled: true }, "Update");
    expect(off).toEqual({ disabled: 1 });
  });

  test("lines without a rate take the items price", () => {
    const doc = {
      supplier: "S",
      items: [
        { item_code: "B", qty: 1 },
        { item_code: "A", qty: 2, rate: f64(5) },
        { item_code: "B", qty: 3 },
        { item_code: "C", qty: 4 },
      ],
    };
    expect(unpriced(doc)).toEqual(["B", "C"]);
    expect(unpriced({ supplier: "S" })).toEqual([]);
    price(
      doc,
      new Map([
        ["A", 9.0],
        ["B", 1890.0],
      ]),
    );
    expect(doc.items).toEqual([
      { item_code: "B", qty: 1, rate: f64(1890) },
      { item_code: "A", qty: 2, rate: f64(5) },
      { item_code: "B", qty: 3, rate: f64(1890) },
      { item_code: "C", qty: 4 },
    ]);
    const odd = { items: ["x", { qty: 1 }] };
    price(odd, new Map([["A", 9.0]]));
    expect(odd).toEqual({ items: ["x", { qty: 1 }] });
  });

  test("items", () => {
    expect(fields(() => item({}, "Create"))).toEqual(["code"]);
    const thing = item({ code: "MEDIA", rate: "1890" }, "Create");
    expect(thing).toEqual({
      item_code: "MEDIA",
      item_name: "MEDIA",
      standard_rate: f64(1890),
      item_group: "All Item Groups",
      stock_uom: "Nos",
      is_stock_item: 1,
    });
    expect(fields(() => item({ code: "X" }, "Update"))).toEqual(["code"]);
    expect(fields(() => item({ code: "X", rate: "a" }, "Create"))).toEqual(["rate"]);
    const renamed = item({ name: "New", is_stock_item: false }, "Update");
    expect(renamed).toEqual({ item_name: "New", is_stock_item: 0 });
  });

  test("purchase orders need supplier date and lines", () => {
    const missing = fields(() => purchaseOrder({}, "Create", "2026-12-16")).toSorted();
    expect(missing).toEqual(["lines", "required_by", "supplier"]);
    const body = {
      supplier: "Calder",
      required_by: "2026-12-20",
      lines: [line("MEDIA", 12.0, "1890.00")],
      notes: "rush",
    };
    const doc = purchaseOrder(body, "Create", "2026-12-16");
    expect(doc.transaction_date).toBe("2026-12-16");
    expect(doc.schedule_date).toBe("2026-12-20");
    expect(doc.remarks).toBe("rush");
    expect((doc.items as Array<Record<string, unknown>>)[0]?.schedule_date).toBe("2026-12-20");
    const patch = purchaseOrder({ notes: "n" }, "Update", "x");
    expect(patch).toEqual({ remarks: "n" });
    expect(fields(() => purchaseOrder({ date: "tomorrow" }, "Update", "x"))).toEqual(["date"]);
  });

  test("bills come from an order or lines", () => {
    expect(bill({ from_po: "PO-1", bill_no: "INV-9" }, "Create")).toEqual({ bill_no: "INV-9" });
    const missing = fields(() => bill({}, "Create")).toSorted();
    expect(missing).toEqual(["lines", "supplier"]);
    expect(fields(() => bill({ from_po: "PO-1", supplier: "S" }, "Create"))).toEqual(["from_po"]);
    const doc = bill(
      { supplier: "S", lines: [line("A", 1.0, "5")], due_date: "2027-01-01" },
      "Create",
    );
    expect(doc.supplier).toBe("S");
    expect((doc.items as Array<Record<string, unknown>>)[0]?.rate).toEqual(f64(5));
    expect(fields(() => bill({ supplier: "S" }, "Update"))).toEqual(["supplier"]);
    expect(fields(() => bill({ from_po: "P" }, "Update"))).toEqual(["from_po"]);
    expect(fields(() => bill({ due_date: "soon" }, "Update"))).toEqual(["due_date"]);
  });

  test("invoices", () => {
    const missing = fields(() => invoice({}, "Create")).toSorted();
    expect(missing).toEqual(["customer", "lines"]);
    const doc = invoice(
      {
        customer: "Acme",
        posting_date: "2026-12-16",
        customer_ref: "PO-77",
        lines: [line("CAP", 1.0, "41200")],
      },
      "Create",
    );
    expect(doc.po_no).toBe("PO-77");
    expect(doc.set_posting_time).toBe(1);
    expect(fields(() => invoice({ posting_date: "x" }, "Update"))).toEqual(["posting_date"]);
  });

  test("payments and receipts", () => {
    const args = payment({ amount: "22680", reference: "WIRE-1" }, "PINV-1");
    expect(args.amount).toBe("22680.00");
    expect(args.reference_no).toBe("WIRE-1");
    expect(args.name).toBe("PINV-1");
    expect(payment({}, "P").amount).toBeNull();
    expect(fields(() => payment({ amount: "0" }, "P"))).toEqual(["amount"]);
    expect(fields(() => payment({ date: "x" }, "P"))).toEqual(["date"]);
    expect(receipt({}, "PO-1")).toEqual({ name: "PO-1", lines: null });
    const some = { lines: [{ item: "A", qty: 2.0 }] };
    expect(receipt(some, "PO-1").lines).toEqual([{ item_code: "A", qty: f64(2) }]);
    expect(fields(() => receipt({ lines: [] }, "PO-1"))).toEqual(["lines"]);
    const bad = { lines: [{ item: "", qty: 0.0 }] };
    const found = fields(() => receipt(bad, "PO-1")).toSorted();
    expect(found).toEqual(["lines.0.item", "lines.0.qty"]);
  });

  test("erp fields map to body names", () => {
    expect(fieldName("schedule_date")).toBe("required_by");
    expect(fieldName("supplier_name")).toBe("name");
    expect(fieldName("item_code")).toBe("item");
    expect(fieldName("po_no")).toBe("customer_ref");
    expect(fieldName("supplier")).toBe("supplier");
  });
});
