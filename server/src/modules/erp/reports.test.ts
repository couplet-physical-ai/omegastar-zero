import { describe, expect, test } from "bun:test";

import "./test-support.ts";

import { ErpError } from "./model.ts";
import { columns, find, reportList, result, rows, runArgs, totals } from "./reports.ts";
import type { RunReport } from "./reports.ts";

describe("reports", () => {
  test("eight reports are allowed", () => {
    const all = reportList();
    expect(all.length).toBe(8);
    expect(all[5]?.name).toBe("Accounts Payable");
    expect(all[5]?.filters).toEqual(["to", "supplier"]);
    expect(find("accounts payable")?.[0]).toBe("Accounts Payable");
    expect(find("profit_and_loss_statement")?.[0]).toBe("Profit and Loss Statement");
    expect(find("Stock Ledger")).toBeNull();
  });

  test("runs take dates and the report filters", () => {
    const body: RunReport = { from: "2026-01-01", to: "2026-12-31", filters: { supplier: " Mesa " } };
    const args = runArgs("Accounts Payable", ["to", "supplier"], body);
    expect(args).toEqual({
      name: "Accounts Payable",
      from_date: "2026-01-01",
      to_date: "2026-12-31",
      filters: { supplier: "Mesa" },
    });
    const wrong: RunReport = {
      from: "2026-12-31",
      to: "2026-01-01",
      filters: { customer: "A", to: "2026-01-01", supplier: 3 },
    };
    let error: unknown = null;
    try {
      runArgs("Accounts Payable", ["to", "supplier"], wrong);
    } catch (thrown) {
      error = thrown;
    }
    if (!(error instanceof ErpError) || error.kind !== "Invalid") throw new Error("accepted");
    const fields = error.fields;
    expect(Object.keys(fields).toSorted()).toEqual(["filters.customer", "filters.supplier", "filters.to", "to"]);
    expect(fields.to).toBe("is before from");
    expect(fields["filters.customer"]).toContain("to, supplier");
    expect("filters.to" in fields).toBe(true);
    expect(fields["filters.supplier"]).toBe("must be a name");
    expect(() => runArgs("Trial Balance", ["from", "to"], {})).not.toThrow();
  });

  test("columns are typed in both forms", () => {
    const found = columns([
      { fieldname: "party", label: "Supplier", fieldtype: "Link" },
      { fieldname: "outstanding", label: "Outstanding", fieldtype: "Currency" },
      "Posting Date:Date:90",
      { label: "Age (Days)", fieldtype: "Int" },
      { label: "Remarks", fieldtype: "Small Text" },
      { fieldtype: "Data" },
    ]);
    expect(found.map((c) => [c.key, c.type])).toEqual([
      ["party", "link"],
      ["outstanding", "money"],
      ["posting_date", "date"],
      ["age_days", "number"],
      ["remarks", "text"],
    ]);
    expect(found[2]?.label).toBe("Posting Date");
  });

  test("rows carry money as decimal strings and add up", () => {
    const found = columns([
      { fieldname: "party", label: "Supplier", fieldtype: "Link" },
      { fieldname: "outstanding", label: "Outstanding", fieldtype: "Currency" },
      { fieldname: "age", label: "Age", fieldtype: "Int" },
    ]);
    const table = rows(found, [
      { party: "Mesa Logistics", outstanding: 4350, age: 3, indent: 1 },
      ["'Calder'", "22680.5", null],
      { party: "Total", outstanding: 27030.5 },
      "junk",
    ]);
    expect(table.length).toBe(3);
    expect(table[0]?.outstanding).toBe("4350.00");
    expect(table[0]?.age).toBe(3);
    expect(table[0]?.indent).toBe(1);
    expect(table[1]?.party).toBe("Calder");
    expect(table[1]?.outstanding).toBe("22680.50");
    expect(table[1]?.age).toBeNull();
    expect(totals(found, table)).toEqual({ outstanding: "27030.50" });
  });

  test("only document reports get totals", () => {
    const answer = {
      columns: [{ fieldname: "amount", label: "Amount", fieldtype: "Currency" }],
      result: [{ amount: 2 }, { amount: "x" }],
      currency: "EUR",
    };
    const summed = result("Purchase Register", answer, "USD");
    expect(summed.currency).toBe("EUR");
    expect(summed.totals.amount).toBe("2.00");
    expect(summed.rows[1]?.amount).toBe("x");
    const tree = result("Balance Sheet", {}, "USD");
    expect(Object.keys(tree.totals).length === 0 && tree.rows.length === 0).toBe(true);
    expect(tree.currency).toBe("USD");
  });
});
