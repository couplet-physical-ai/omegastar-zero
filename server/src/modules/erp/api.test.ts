import { describe, expect, test } from "bun:test";

import "./test-support.ts";

import { Actor, OmzError } from "../../core/index.ts";
import { Query, currency, deletable, draft, inUse, kind, likeEscape, require, requireApprover, submitted } from "./api.ts";
import { ADMIN, APPROVE, READ, WRITE } from "./index.ts";
import { ErpError } from "./model.ts";
import { engineDefault } from "./store.ts";

// The thrown value of `run`.
function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("nothing was thrown");
}

// The core error inside an `ErpError` of kind `Core`.
function core(error: unknown): OmzError {
  expect(error).toBeInstanceOf(ErpError);
  const erp = error as ErpError;
  expect(erp.kind).toBe("Core");
  if (erp.error === null) {
    throw new Error("not a core error");
  }
  return erp.error;
}

function actor(roles: string[] | null): Actor {
  return roles === null
    ? Actor.anonymous()
    : Actor.user({ id: "00000000-0000-0000-0000-000000000000", email: "a@example.com", roles });
}

// What the books answer for a record other records use.
function linked(): ErpError {
  return ErpError.fromCore(OmzError.conflict("erp_linked", "Linked with PO-1"));
}

describe("api", () => {
  test("the currency is the company one", () => {
    const engine = engineDefault();
    expect(currency(engine)).toBe("USD");
    engine.company = { name: "X", abbr: null, currency: "EUR", country: null, timezone: null };
    expect(currency(engine)).toBe("EUR");
  });

  test("searches match every field literally", () => {
    const query = new Query();
    query.search("  ", ["name"]);
    expect(query.orFilters).toEqual([]);
    query.search("50%_off", ["name", "supplier_name"]);
    expect(query.orFilters).toEqual([
      ["name", "like", "%50\\%\\_off%"],
      ["supplier_name", "like", "%50\\%\\_off%"],
    ]);
    query.add("docstatus", "=", 1);
    expect(query.filters).toEqual([["docstatus", "=", 1]]);
    expect(likeEscape("a\\b")).toBe("a\\\\b");
  });

  test("only drafts change and only submitted documents post", () => {
    expect(() => draft("bill", { name: "B1", docstatus: 0 })).not.toThrow();
    expect(() => draft("bill", { name: "B1" })).not.toThrow();
    const error = core(thrown(() => draft("bill", { name: "B1", docstatus: 1 })));
    expect(error.status()).toBe(409);
    expect(error.body().error.code).toBe("erp_not_draft");
    expect(error.body().error.message.startsWith("bill B1 is no longer a draft")).toBe(true);
    expect(() => submitted("bill", { docstatus: 1 })).not.toThrow();
    expect(() => submitted("bill", { docstatus: 0 })).toThrow();
    expect(() => submitted("bill", { docstatus: 2 })).toThrow();
  });

  test("only drafts are deleted", () => {
    expect(() => deletable("purchase_order", { name: "PO-1", docstatus: 0 })).not.toThrow();
    expect(() => deletable("purchase_order", { name: "PO-1" })).not.toThrow();
    for (const [docstatus, says] of [
      [1, "only a draft can be deleted; invoice I-1 is submitted; cancel it instead"],
      [2, "only a draft can be deleted; invoice I-1 is cancelled and stays in the books"],
    ] as const) {
      const error = core(thrown(() => deletable("invoice", { name: "I-1", docstatus })));
      expect(error.status()).toBe(409);
      expect(error.body().error.code).toBe("erp_not_draft");
      expect(error.body().error.message).toBe(says);
    }
  });

  test("parties in use say to disable them", () => {
    for (const [which, op, label] of [
      ["supplier", "erp.suppliers_update", "supplier"],
      ["customer", "erp.customers_update", "customer"],
      ["item", "erp.items_update", "item"],
    ] as const) {
      const error = core(inUse(which, "Acme", linked()));
      expect(error.status()).toBe(409);
      expect(error.message).toBe(
        `${label} Acme is used by other records, so it cannot be deleted; disable it instead. Linked with PO-1`,
      );
      const body = error.body().error;
      expect(body.code).toBe("erp_linked");
      expect(body.hint).toContain(op);
    }
    const bill = core(inUse("bill", "B-1", linked()));
    expect(bill.body().error.hint).toBe("Remove what links to it first.");
    const other = inUse("item", "X", ErpError.fromCore(OmzError.notFound("ERP record")));
    expect(core(other).status()).toBe(404);
  });

  test("any erp permission reads and writers or approvers act", () => {
    for (const roles of [["erp:read"], ["erp:write"], ["erp:approve"], ["erp:admin"], ["admin"]]) {
      expect(() => require(actor(roles), READ)).not.toThrow();
    }
    expect(() => require(actor(["chat:read"]), READ)).toThrow();
    expect(() => require(actor(["erp:read"]), WRITE)).toThrow();
    expect(() => require(actor(["erp:approve"]), WRITE)).toThrow();
    expect(() => require(actor(["erp:admin"]), APPROVE)).not.toThrow();
    expect(() => require(actor(["erp:write"]), ADMIN)).toThrow();
    expect(() => requireApprover(actor(["erp:write"]))).not.toThrow();
    expect(() => requireApprover(actor(["erp:approve"]))).not.toThrow();
    expect(() => requireApprover(actor(["erp:read"]))).toThrow();
    expect(core(thrown(() => require(actor(null), READ))).status()).toBe(401);
  });

  test("path types are the slugs", () => {
    expect(kind("purchase_order")).toBe("purchase_order");
    expect(() => kind("Purchase Order")).toThrow();
  });
});
