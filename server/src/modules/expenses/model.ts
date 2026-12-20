/**
 * The records of the Expenses module and the bodies its routes take, in their wire shape.
 * Keys stay snake_case, as the API sends them; `openapi.ts` registers the bodies as they are.
 */

import { z } from "zod";

import { OmzError } from "../../core/index.ts";

export const PAYMENT_METHODS = ["personal_card", "company_card", "cash", "other"] as const;
export const STATUSES = ["to_reimburse", "reimbursed", "not_reimbursable"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
export type Status = (typeof STATUSES)[number];

/** The most a receipt may hold, in bytes. */
export const MAX_RECEIPT = 20 * 1024 * 1024;

export interface Receipt {
  id: string;
  expense_id: string;
  name: string;
  content_type: string;
  size: number;
  created_at: string;
}

export interface Labels {
  reimbursable: boolean;
  over_limit: boolean;
  needs_receipt: boolean;
}

export interface Expense {
  id: string;
  person_id: string;
  person_name: string | null;
  spent_on: string;
  merchant: string;
  amount: string;
  currency: string;
  category: string | null;
  purpose: string;
  payment_method: PaymentMethod;
  notes: string;
  reimbursable: boolean | null;
  status: Status;
  reimbursed_at: string | null;
  reimbursed_by: string | null;
  payout_provider: string | null;
  payout_reference: string | null;
  read_fields: string[];
  created_by: string | null;
  created_at: string;
  updated_at: string;
  labels: Labels;
  receipts: Receipt[];
}

export interface Total {
  currency: string;
  amount: string;
  count: number;
}

export interface ExpensePage {
  items: Expense[];
  next_cursor: string | null;
  totals: Total[];
}

export interface PolicyCategory {
  id: string;
  name: string;
  reimbursable: boolean;
  limit: string | null;
}

export interface Policy {
  currency: string;
  receipt_required_above: string | null;
  categories: PolicyCategory[];
}

export interface ImportResult {
  created: number;
  errors: { row: number; field: string; code: string }[];
}

const AmountIn = z.union([z.string(), z.number()]);
const IdIn = z.string().nullish().openapi({ format: "uuid" });

/** The body of `expenses.create`. Unknown fields are refused. */
export const NewExpense = z.strictObject({
  id: IdIn.describe("A version 7 UUID of your choosing, so a retried create cannot make a second expense."),
  person_id: IdIn.describe("The person who spent the money; the caller by default. Only admins may name someone else."),
  spent_on: z.string().nullish().describe("Date of the spend, YYYY-MM-DD; today by default."),
  merchant: z.string().nullish().describe("Who was paid."),
  amount: AmountIn.describe("Decimal amount, 0 or more, at most 2 decimals, as a string such as \"12.34\" or a number."),
  currency: z.string().nullish().describe("ISO 4217 code such as USD; the policy currency by default."),
  category: z.string().nullish().describe("A category name from the policy."),
  purpose: z.string().nullish().describe("Why the money was spent."),
  payment_method: z.enum(PAYMENT_METHODS).nullish().describe("personal_card (default), company_card, cash or other."),
  notes: z.string().nullish(),
  reimbursable: z.boolean().nullish().describe("Override of the category policy; leave out to follow the policy."),
  read_fields: z.array(z.string()).nullish().describe("Names of the fields filled by receipt reading."),
});

/** The body of `expenses.update`. A field left out stays as it is; `null` clears category and reimbursable. */
export const ExpensePatch = z.strictObject({
  person_id: z
    .string()
    .optional()
    .openapi({ format: "uuid" })
    .describe("Who spent the money. Only admins may name someone other than themselves."),
  spent_on: z.string().optional(),
  merchant: z.string().optional(),
  amount: AmountIn.optional(),
  currency: z.string().optional(),
  category: z.string().nullable().optional(),
  purpose: z.string().optional(),
  payment_method: z.enum(PAYMENT_METHODS).optional(),
  notes: z.string().optional(),
  reimbursable: z.boolean().nullable().optional(),
  read_fields: z.array(z.string()).optional(),
  status: z.enum(STATUSES).optional().describe("Admins only."),
});

export const ReceiptUpload = z.strictObject({
  name: z.string().describe("File name, such as lunch.pdf."),
  content_type: z.string().nullish().describe("Ignored: the type is sniffed from the bytes."),
  data: z.string().describe("The file, base64 encoded. At most 20 MiB decoded."),
});

export const ReimburseBody = z.strictObject({
  provider: z.string().nullish().describe("The payout provider; only \"manual\" exists."),
  reference: z.string().nullish().describe("A note such as a transfer number, kept with the payout."),
});

export const PolicyBody = z.strictObject({
  currency: z.string().optional().describe("Default currency, ISO 4217."),
  receipt_required_above: z.union([z.string(), z.number()]).nullable().optional().describe("Amount above which a receipt is expected; null for never."),
  categories: z
    .array(
      z.strictObject({
        id: z.string().nullish().describe("The id of an existing category to keep and rename."),
        name: z.string(),
        reimbursable: z.boolean().default(true),
        limit: z.union([z.string(), z.number()]).nullish().describe("Per expense limit, or null."),
      }),
    )
    .optional()
    .describe("The full list: categories left out are deleted."),
});

export const ImportBody = z.strictObject({ csv: z.string().describe("CSV text with a header row; see the template.") });

export const ListFilter = z.object({
  person: z.string().optional(),
  category: z.string().optional(),
  status: z.enum(STATUSES).optional(),
  month: z.string().optional(),
});

export const CursorKey = z.tuple([z.string(), z.uuid()]);

/** An amount as a string with 2 decimals; 400 `invalid_amount` on `field` unless it is 0 or more with at most 2 decimals. */
export function checkedAmount(value: string | number, field = "amount"): string {
  const text = typeof value === "number" ? (Number.isFinite(value) ? String(value) : "x") : value.trim();
  if (!/^\d{1,15}(\.\d{1,2})?$/.test(text)) {
    throw OmzError.field("invalid_amount", field, "amount must be 0 or more with at most 2 decimals");
  }
  const [whole = "0", frac = ""] = text.split(".");
  return `${BigInt(whole)}.${frac.padEnd(2, "0")}`;
}

export function checkedCurrency(value: string, field = "currency"): string {
  const upper = value.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(upper)) throw OmzError.field("invalid_currency", field, "currency must be a 3 letter ISO 4217 code");
  return upper;
}

export function checkedDate(value: string, field = "spent_on"): string {
  const parsed = new Date(`${value}T00:00:00Z`);
  const ok = /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
  if (!ok) throw OmzError.field("invalid_date", field, "date must be YYYY-MM-DD");
  return value;
}

function scaled(text: string): bigint {
  const [w = "0", f = ""] = text.split(".");
  return BigInt(w) * 100n + BigInt(f.padEnd(2, "0").slice(0, 2));
}

/** Computes the labels of an expense. */
export function labelsOf(
  row: { amount: string; reimbursable: boolean | null; category: string | null },
  category: { reimbursable: boolean; limit_amount: string | null } | undefined,
  receiptRequiredAbove: string | null,
  receipts: number,
): Labels {
  return {
    reimbursable: row.reimbursable ?? category?.reimbursable ?? true,
    over_limit: category?.limit_amount != null && scaled(row.amount) > scaled(category.limit_amount),
    needs_receipt: receiptRequiredAbove != null && receipts === 0 && scaled(row.amount) > scaled(receiptRequiredAbove),
  };
}
