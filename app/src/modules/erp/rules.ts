// The ERP forms' field rules. They mirror the server, which stays the source of truth:
// `crates/omz-erp/src/writes.rs` (`supplier`, `customer`, `item`, `purchase_order`, `bill`, `invoice`, `payment`,
// `lines`, `Check::required`, `Check::date`, `Check::amount`), `links.rs` (`checked`) and `reports.rs` (`run_args`).
// Date order (required by, due date) is the ERP's own check, which answers through `frappe.rs` `invalid`.
// `rules.test.ts` reads writes.rs and fails when a check here drifts from it.
import type { FieldErrors, FieldRule, FormValues } from "../../ui";
import { parseDecimal } from "./format";
import { type LookupOption, locale } from "./parts";

/** One row of a lines editor, as the form keeps it. */
export interface LineDraft {
  key: string;
  item: LookupOption | null;
  qty: string;
  rate: string;
}

/** A decimal zero or more, as `Check::amount` takes it; blank passes. */
export const price: FieldRule = {
  check: (value) => {
    const parsed = parseDecimal(String(value), locale());
    return parsed === null || Number(parsed) < 0 ? "Enter a price such as 1890.00." : null;
  },
};

/** A decimal more than zero, as `payment` takes `amount`. */
export const amount: FieldRule = {
  required: true,
  check: (value) => {
    const parsed = parseDecimal(String(value), locale());
    return parsed === null || Number(parsed) <= 0 ? "Enter an amount more than zero." : null;
  },
};

/** `YYYY-MM-DD`, as `is_date` takes it. */
export const day: FieldRule = { format: "date" };

/** A date that is not before the date in `field`. */
export const notBefore = (field: string, message: string): FieldRule => ({
  format: "date",
  check: (value, values) => {
    const start = values[field];
    return typeof start === "string" && start && typeof value === "string" && value < start ? message : null;
  },
});

/** A line counts once it has an item, a price or a quantity other than the default 1; the rest are left out. */
export const isUsed = (line: LineDraft): boolean => Boolean(line.item || line.rate.trim() || (line.qty.trim() && line.qty.trim() !== "1"));

/** `lines` "needs at least one line". */
export const lines: FieldRule = {
  label: "Lines",
  required: true,
  check: (value) => (Array.isArray(value) && (value as LineDraft[]).some(isUsed) ? null : "Add at least one item."),
};

/** `lines` on a form that sends them only for some choices, as a bill for something other than an order. */
export const linesWhen = (needed: (values: FormValues) => boolean): FieldRule => ({
  ...lines,
  required: needed,
  check: (value, values) => (needed(values) ? (lines.check?.(value, values) ?? null) : null),
});

/** Each used line's problems by cell, `lines.<row>.item`, `.qty` and `.rate`, as `lines` in writes.rs names them. */
export function lineProblems(rows: readonly LineDraft[]): FieldErrors {
  const found: FieldErrors = {};
  rows.forEach((line, index) => {
    if (!isUsed(line)) return;
    const qty = parseDecimal(line.qty, locale());
    if (!line.item) found[`lines.${index}.item`] = "Choose an item.";
    if (qty === null || Number(qty) <= 0) found[`lines.${index}.qty`] = "Enter a quantity more than zero.";
    if (line.rate.trim() && price.check?.(line.rate, {})) found[`lines.${index}.rate`] = "Enter a price such as 1890.00.";
  });
  return found;
}

/**
 * The pasted address of a task or chat link: needed unless the link is a Docs page (`kind`), and read as the link's
 * target. Its label comes from the field, which names the kind.
 */
export const linkAddress = (read: (kind: "task" | "chat", text: string) => string | null): FieldRule => ({
  required: (values) => values.kind !== "doc",
  check: (value, values) => {
    const kind = values.kind === "chat" ? "chat" : "task";
    if (read(kind, String(value))) return null;
    return kind === "task" ? "Paste the address of a task, such as /tasks/…" : "Paste the address of a chat topic, such as /chat/…";
  },
});

/** What a duplicate answers with when it names no field: the fake's `already_exists`, the ERP's 409 `erp_conflict`. */
export const duplicateCodes = (field: string) => ({ already_exists: field, erp_conflict: field });
