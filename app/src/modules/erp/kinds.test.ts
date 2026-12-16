import { describe, expect, it } from "vitest";

import { createFakeErp } from "./fake";
import { LIST_KINDS, agentHint, canCreate, isTab, listQuery, parseRoute, routePath, tabsFor } from "./kinds";

const info = createFakeErp().info;

describe("routes", () => {
  it("round-trips tabs and document ids, including ids with slashes and spaces", () => {
    expect(parseRoute("/erp")).toEqual({ tab: null, id: null });
    expect(parseRoute("/erp/bills")).toEqual({ tab: "bills", id: null });
    expect(parseRoute("/erp/nope")).toEqual({ tab: null, id: null });
    expect(parseRoute("/docs/bills")).toEqual({ tab: null, id: null });
    expect(parseRoute("/erp/reports/whatever")).toEqual({ tab: "reports", id: null });
    for (const id of ["ACC-PINV-2026-00003", "Calder Thermal Storage", "A/B & Co"]) {
      expect(parseRoute(routePath("suppliers", id))).toEqual({ tab: "suppliers", id });
    }
    expect(parseRoute("/erp/items/%E0%A4%A")).toEqual({ tab: "items", id: "%E0%A4%A" });
    expect(isTab("approvals")).toBe(true);
    expect(isTab(undefined)).toBe(false);
  });
});

describe("tabs", () => {
  it("puts the approvals queue first only for approvers", () => {
    expect(tabsFor(info)[0]).toBe("approvals");
    expect(tabsFor(info).at(-1)).toBe("reports");
    expect(tabsFor({ ...info, can: { ...info.can, approve: false } })).not.toContain("approvals");
  });

  it("offers create buttons by ERP role", () => {
    const clerk = { ...info, can: { purchase: false, accounts: true, approve: false, admin: false } };
    expect(canCreate(LIST_KINDS.bills, clerk)).toBe(true);
    expect(canCreate(LIST_KINDS["purchase-orders"], clerk)).toBe(false);
    expect(canCreate(LIST_KINDS["purchase-orders"], { ...clerk, can: { ...clerk.can, admin: true } })).toBe(true);
  });
});

describe("list queries and the agent hint", () => {
  it("turns a chip and search into the list operation's query", () => {
    expect(listQuery(LIST_KINDS.bills, "all", "")).toEqual({});
    expect(listQuery(LIST_KINDS.bills, "unpaid", " calder ")).toEqual({ status: "unpaid", q: "calder" });
    expect(listQuery(LIST_KINDS.bills, "due_month", "", "2026-12-16")).toEqual({ status: "unpaid", due_before: "2026-12-31" });
    expect(listQuery(LIST_KINDS.payments, "receive", "")).toEqual({ type: "receive" });
    expect(listQuery(LIST_KINDS.bills, "gone", "")).toEqual({});
  });

  it("names the same list as a CLI command and an MCP tool", () => {
    expect(agentHint(LIST_KINDS.bills, { status: "unpaid" })).toEqual({ cli: "omzero erp bills-list --status unpaid", mcp: "erp_bills_list" });
    expect(agentHint(LIST_KINDS["purchase-orders"], {}).cli).toBe("omzero erp pos-list");
    expect(agentHint(LIST_KINDS.bills, { q: "Mesa's bill", due_before: "2026-12-31", empty: "" }).cli).toBe(
      `omzero erp bills-list --q 'Mesa'\\''s bill' --due_before 2026-12-31`,
    );
  });
});
