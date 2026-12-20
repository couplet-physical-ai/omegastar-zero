import { describe, expect, test } from "bun:test";

import "./test-support.ts";

import type { Kind } from "./docs.ts";
import {
  type DocumentQuery,
  type PaymentQuery,
  type Workflow,
  documentFilters,
  fields,
  paymentFilters,
} from "./documents.ts";
import { ErpError } from "./model.ts";

function query(status: string): DocumentQuery {
  return { status };
}

function filters(kind: Kind, status: string, workflow: Workflow): unknown[] {
  return documentFilters(kind, query(status), workflow, "2026-12-16").filters;
}

/** The message a refused query gives `field`, after checking it is an `erp_invalid`. */
function refused(run: () => unknown, field: string): string {
  try {
    run();
  } catch (error) {
    if (!(error instanceof ErpError) || error.kind !== "Invalid") throw error;
    expect(error.code).toBe("erp_invalid");
    const message = error.fields[field];
    if (message === undefined) throw new Error(`no message for ${field}`, { cause: error });
    return message;
  }
  throw new Error("accepted");
}

describe("documents", () => {
  test("purchase order statuses follow the books", () => {
    expect(filters("purchase_order", "draft", "Absent")).toEqual([["docstatus", "=", 0]]);
    expect(filters("purchase_order", "awaiting_approval", "Absent")).toEqual([
      ["docstatus", "=", 0],
    ]);
    expect(filters("purchase_order", "awaiting_approval", "Covered")[1]).toEqual([
      "workflow_state",
      "not in",
      ["", "Draft", "Rejected"],
    ]);
    expect(filters("purchase_order", "to_receive", "Absent")[1]).toEqual([
      "status",
      "in",
      ["To Receive and Bill", "To Receive"],
    ]);
    expect(filters("purchase_order", "to_bill", "Absent")[1]).toEqual([
      "status",
      "in",
      ["To Receive and Bill", "To Bill"],
    ]);
    expect(filters("purchase_order", "completed", "Absent")[1]).toEqual([
      "status",
      "in",
      ["Completed", "Closed"],
    ]);
    expect(filters("purchase_order", "cancelled", "Absent")).toEqual([["docstatus", "=", 2]]);
    const message = refused(
      () => documentFilters("purchase_order", query("unpaid"), "Absent", "2026-12-16"),
      "status",
    );
    expect(message).toContain("to_receive");
  });

  test("bill and invoice statuses follow what is owed", () => {
    const unpaid = filters("bill", "unpaid", "Absent");
    expect(unpaid).toEqual([
      ["docstatus", "=", 1],
      ["outstanding_amount", ">", 0],
    ]);
    const overdue = filters("invoice", "overdue", "Absent");
    expect(overdue[2]).toEqual(["due_date", "<", "2026-12-16"]);
    const paid = filters("bill", "paid", "Absent");
    expect(paid[1]).toEqual(["outstanding_amount", "=", 0]);
    expect(paid[2]).toEqual(["is_return", "=", 0]);
    expect(filters("bill", "awaiting_approval", "Absent")).toEqual([["docstatus", "=", 0]]);
    let message = refused(
      () => documentFilters("invoice", query("awaiting_approval"), "Absent", "2026-12-16"),
      "status",
    );
    expect(message.includes("unpaid") && !message.includes("awaiting")).toBe(true);
    message = refused(
      () => documentFilters("bill", query("to_bill"), "Absent", "2026-12-16"),
      "status",
    );
    expect(message).toContain("awaiting_approval");
  });

  test("parties dates and searches narrow lists", () => {
    const bills: DocumentQuery = {
      supplier: " Calder ",
      customer: "ignored",
      due_before: "2026-12-31",
      q: "PINV",
    };
    let found = documentFilters("bill", bills, "Absent", "2026-12-16");
    expect(found.filters).toEqual([
      ["supplier", "=", "Calder"],
      ["due_date", "<=", "2026-12-31"],
    ]);
    expect(found.orFilters[1]).toEqual(["supplier_name", "like", "%PINV%"]);
    found = documentFilters("invoice", bills, "Absent", "2026-12-16");
    expect(found.filters[0]).toEqual(["customer", "=", "ignored"]);
    found = documentFilters("purchase_order", bills, "Absent", "2026-12-16");
    expect(found.filters).toEqual([["supplier", "=", "Calder"]]);
    const bad: DocumentQuery = { due_before: "31/12/2026" };
    refused(() => documentFilters("bill", bad, "Absent", "2026-12-16"), "due_before");
    expect(documentFilters("bill", query(" "), "Absent", "2026-12-16").filters).toEqual([]);
  });

  test("payments filter by direction and party", () => {
    const wanted: PaymentQuery = { type: "pay", party: "Mesa" };
    const found = paymentFilters(wanted);
    expect(found.filters).toEqual([
      ["payment_type", "=", "Pay"],
      ["party", "=", "Mesa"],
    ]);
    wanted.type = "receive";
    expect(paymentFilters(wanted).filters[0]).toEqual(["payment_type", "=", "Receive"]);
    wanted.type = "refund";
    refused(() => paymentFilters(wanted), "type");
    expect(paymentFilters({}).filters).toEqual([]);
  });

  test("workflow state is read only where a workflow adds it", () => {
    expect(fields(["supplier"], "Absent")).not.toContain("workflow_state");
    const covered = fields(["supplier"], "Covered");
    expect(covered[0]).toBe("name");
    expect(covered.at(-1)).toBe("workflow_state");
    expect(covered).toContain("supplier");
  });
});
