import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { checkField } from "../../ui";
import { amount, type LineDraft, lineProblems, lines, price } from "./rules";

const source = (file: string) => readFileSync(new URL(`../../../../server/src/modules/erp/${file}`, import.meta.url), "utf8");
const writes = source("writes.ts");
const links = source("links.ts");
const reports = source("reports.ts");

const line = (change: Partial<LineDraft>): LineDraft => ({ key: "k", item: { id: "VLV", label: "Valve" }, qty: "1", rate: "", ...change });

describe("ERP rules follow the server", () => {
  it("requires what writes.ts requires", () => {
    expect(writes).toContain('check.required("name", body.name);');
    expect(writes).toContain('check.required("code", body.code)');
    expect(writes).toContain('check.required("supplier", body.supplier);');
    expect(writes).toContain('check.required("required_by", body.required_by);');
    expect(writes).toContain('check.required("customer", body.customer);');
    expect(links).toContain('ErpError.field("target", "is required")');
  });

  it("checks lines, prices and amounts as writes.ts does", () => {
    expect(writes).toContain('check.fail("lines", "needs at least one line")');
    expect(writes).toContain('check.fail(`lines.${index}.item`, "is required")');
    expect(writes).toContain("if (!Number.isFinite(line.qty) || line.qty <= 0) {");
    expect(writes).toContain("if (parsed === null || !(parsed >= 0)) {");
    expect(writes).toContain('if (amount !== null && amount <= 0) check.fail("amount", "must be more than zero");');
    expect(lineProblems([line({ item: null, qty: "0", rate: "-1" })])).toEqual({
      "lines.0.item": "Choose an item.",
      "lines.0.qty": "Enter a quantity more than zero.",
      "lines.0.rate": "Enter a price such as 1890.00.",
    });
    expect(lineProblems([line({ item: null }), line({ qty: "2", rate: "0" })])).toEqual({});
    expect(checkField("lines", [line({ item: null })], lines, {})).toBe("Add at least one item.");
    expect(checkField("rate", "0", price, {})).toBeNull();
    expect(checkField("amount", "0", amount, {})).toBe("Enter an amount more than zero.");
  });

  it("checks report periods as reports.ts does", () => {
    expect(reports).toContain('check.fail("to", "is before from");');
  });
});
