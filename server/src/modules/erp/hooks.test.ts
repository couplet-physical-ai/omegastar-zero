import { describe, expect, test } from "bun:test";

import "./test-support.ts";

import { hookFrom, notice, paidNotices } from "./hooks.ts";
import type { Hook, Reference } from "./hooks.ts";

function event(doctype: string, owner: string, by: string): Hook {
  return hookFrom({
    event: "erp.bill.submitted",
    doctype,
    name: "ACC-PINV-2026-00004",
    owner,
    modified_by: by,
    party: "Mesa Logistics",
    total: 4350,
    currency: "USD",
  });
}

describe("hooks", () => {
  test("owners hear when someone else submits", () => {
    const found = notice(event("Purchase Invoice", "ada@example.com", "bob@example.com"), "Bob Ross");
    if (found === null) throw new Error("no notice");
    expect(found.to).toBe("ada@example.com");
    expect(found.title).toBe("Bob Ross submitted bill ACC-PINV-2026-00004");
    expect(found.body).toBe("Mesa Logistics, 4350.00 USD");
    expect(found.url).toBe("/erp/bills/ACC-PINV-2026-00004");
    expect(found.kind).toBe("bill");
    const po = notice(event("Purchase Order", "ada@example.com", "bob@example.com"), "Bob");
    if (po === null) throw new Error("no notice");
    expect(po.title.startsWith("Bob placed purchase order")).toBe(true);
    expect(notice(event("Purchase Invoice", "Ada@example.com", "ada@example.com"), "Ada")).toBeNull();
    expect(notice(event("Payment Entry", "ada@example.com", "bob@example.com"), "Bob")).toBeNull();
    expect(notice(event("Journal Entry", "ada@example.com", "bob@example.com"), "Bob")).toBeNull();
  });

  test("payments tell the owners of what they settle", () => {
    const paid = event("Payment Entry", "bob@example.com", "bob@example.com");
    paid.name = "ACC-PAY-2026-00002";
    const bill: Reference = { doctype: "Purchase Invoice", name: "B1" };
    const invoice: Reference = { doctype: "Sales Invoice", name: "I1" };
    const own: Reference = { doctype: "Purchase Invoice", name: "B2" };
    const odd: Reference = { doctype: "Journal Entry", name: "J1" };
    const found = paidNotices(paid, "Bob", [
      [bill, "ada@example.com"],
      [invoice, "cy@example.com"],
      [own, "BOB@example.com"],
      [odd, "ada@example.com"],
    ]);
    expect(found.length).toBe(2);
    expect(found[0]?.title).toBe("Bob paid bill B1");
    expect(found[0]?.body).toBe("Payment ACC-PAY-2026-00002 to Mesa Logistics");
    expect(found[1]?.title).toBe("Bob recorded a payment of invoice I1");
    expect(found[1]?.url).toBe("/erp/invoices/I1");
  });

  test("hook bodies read as serde reads them", () => {
    const plain = hookFrom({ event: "e", doctype: "d", name: "n" });
    expect(plain.owner).toBeNull();
    expect(plain.total).toBeNull();
    expect(plain.references).toEqual([]);
    expect(() => hookFrom({ event: "e", doctype: "d" })).toThrow();
    expect(() => hookFrom({ event: "e", doctype: "d", name: "n", owner: 3 })).toThrow();
    expect(() => hookFrom({ event: "e", doctype: "d", name: "n", references: null })).toThrow();
  });
});
