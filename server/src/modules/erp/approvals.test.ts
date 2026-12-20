import { describe, expect, test } from "bun:test";

import "./test-support.ts";

import { OmzError } from "../../core/index.ts";
import { aboutAction, approvable, approval } from "./approvals.ts";
import { Context } from "./docs.ts";
import { ErpError } from "./model.ts";

// The thrown value of `run`.
function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("nothing was thrown");
}

describe("approvals", () => {
  test("approvals show the party total and who asked", () => {
    const ctx = new Context({
      currency: "USD",
      desk: "https://erp.example.com",
      names: new Map([["ada@example.com", "Ada Lovelace"]]),
      submitters: new Map(),
    });
    const row = {
      doctype: "Purchase Invoice",
      name: "ACC-PINV-2026-00004",
      title: "Mesa Logistics",
      total: 4350,
      currency: "USD",
      workflow_state: null,
      docstatus: 0,
      owner: "Ada@example.com",
      modified: "2026-12-16 09:30:00.5",
      actions: ["Approve", "Reject", 3],
    };
    const found = approval(ctx, row);
    expect(found.doctype).toBe("bill");
    expect(found.id).toBe("ACC-PINV-2026-00004");
    expect(found.title).toBe("Mesa Logistics");
    expect(found.total.amount).toBe("4350.00");
    expect(found.actions).toEqual(["Approve", "Reject"]);
    expect(found.requested_by.name).toBe("Ada Lovelace");
    expect(found.modified).toBe("2026-12-16T09:30:00Z");
    expect(found.desk_url).toBe("https://erp.example.com/app/purchase-invoice/ACC-PINV-2026-00004");
    const odd = approval(ctx, { doctype: "Journal Entry", name: "J1", total: 1, currency: "EUR" });
    expect(odd.doctype).toBe("Journal Entry");
    expect(odd.title).toBe("J1");
    expect(odd.total.currency).toBe("EUR");
    expect(odd.actions.length === 0 && odd.desk_url === "").toBe(true);
  });

  test("only orders bills and invoices have approvals", () => {
    expect(approvable("bill")).toBe("bill");
    const supplier = thrown(() => approvable("supplier"));
    expect(supplier).toBeInstanceOf(ErpError);
    expect((supplier as ErpError).kind).toBe("Invalid");
    const nope = thrown(() => approvable("nope"));
    expect(nope).toBeInstanceOf(ErpError);
    expect((nope as ErpError).kind).toBe("Core");
    expect((nope as ErpError).status()).toBe(404);
  });

  test("refusals name the action", () => {
    const plain = new ErpError({ kind: "Invalid", code: "erp_invalid", message: "Ship is not an action", fields: {} });
    const named = aboutAction(plain);
    expect(named).toBeInstanceOf(ErpError);
    expect((named as ErpError).kind).toBe("Invalid");
    expect(Object.keys((named as ErpError).fields)).toEqual(["action"]);
    expect((named as ErpError).fields.action).toBe("Ship is not an action");
    const field = aboutAction(ErpError.field("qty", "bad"));
    expect((field as ErpError).kind).toBe("Invalid");
    expect(Object.keys((field as ErpError).fields)).toEqual(["qty"]);
    const unauthorized = ErpError.fromCore(OmzError.unauthorized());
    const kept = aboutAction(unauthorized);
    expect(kept).toBe(unauthorized);
    expect((kept as ErpError).kind).toBe("Core");
    expect((kept as ErpError).status()).toBe(401);
  });
});
