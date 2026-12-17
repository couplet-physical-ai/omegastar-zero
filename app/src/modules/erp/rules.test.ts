import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { checkField } from "../../ui";
import { amount, type LineDraft, lineProblems, lines, price } from "./rules";

const source = (file: string) => readFileSync(new URL(`../../../../crates/omz-erp/src/${file}`, import.meta.url), "utf8");
const writes = source("writes.rs");
const links = source("links.rs");
const reports = source("reports.rs");

const line = (change: Partial<LineDraft>): LineDraft => ({ key: "k", item: { id: "VLV", label: "Valve" }, qty: "1", rate: "", ...change });

describe("ERP rules follow the server", () => {
  it("requires what writes.rs requires", () => {
    expect(writes).toContain('check.required("name", body.name.as_ref());');
    expect(writes).toContain('check.required("code", body.code.as_ref())');
    expect(writes).toContain('check.required("supplier", body.supplier.as_ref());');
    expect(writes).toContain('check.required("required_by", body.required_by.as_ref());');
    expect(writes).toContain('check.required("customer", body.customer.as_ref());');
    expect(links).toContain('ErpError::field("target", "is required")');
  });

  it("checks lines, prices and amounts as writes.rs does", () => {
    expect(writes).toContain('check.fail("lines", "needs at least one line")');
    expect(writes).toContain('check.fail(&format!("lines.{index}.item"), "is required")');
    expect(writes).toContain('if !line.qty.is_finite() || line.qty <= 0.0 {');
    expect(writes).toContain("parse_decimal(text).filter(|v| *v >= 0.0)");
    expect(writes).toContain('if amount.is_some_and(|a| a <= 0.0) {');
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

  it("checks report periods as reports.rs does", () => {
    expect(reports).toContain('check.fail("to", "is before from");');
  });
});
