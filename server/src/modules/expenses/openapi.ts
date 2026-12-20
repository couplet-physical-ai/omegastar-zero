/**
 * The OpenAPI document of the Expenses module, generated from zod: the request bodies are the `model.ts`
 * schemas that validate them, so the document cannot drift from the code. Every operation here is a route
 * in `routes.ts` with the same method and path; the test checks that the two stay in step.
 * Descriptions are written for agents: they become MCP tool and CLI command descriptions.
 */

import { z } from "zod";

import { moduleOpenApi, OpenApiRegistry, type OpenApi, u16 } from "../../core/index.ts";
import {
  type Expense,
  type ExpensePage,
  ExpensePatch,
  ImportBody,
  type ImportResult,
  type Policy,
  PolicyBody,
  type Receipt,
  NewExpense,
  ReceiptUpload,
  ReimburseBody,
  PAYMENT_METHODS,
  STATUSES,
} from "./model.ts";
import { registerReadingPaths } from "./reading.ts";

const registry = new OpenApiRegistry();

const ReceiptSchema = registry.register(
  "Receipt",
  z.object({
    id: z.uuid(),
    expense_id: z.uuid(),
    name: z.string(),
    content_type: z.string().describe("application/pdf, image/jpeg, image/png, image/webp or image/heic."),
    size: z.number().int().describe("Bytes."),
    created_at: z.iso.datetime(),
  }) satisfies z.ZodType<Receipt>,
);
const LabelsSchema = z.object({
  reimbursable: z.boolean().describe("The expense's own flag, else its category's, else true."),
  over_limit: z.boolean().describe("The category has a limit and the amount is above it. Never blocks saving."),
  needs_receipt: z.boolean().describe("The policy asks for a receipt above an amount and none is attached."),
});
const ExpenseSchema = registry.register(
  "Expense",
  z.object({
    id: z.uuid(),
    person_id: z.uuid().describe("Who spent the money."),
    person_name: z.string().nullable().describe("The name of that person from the people directory; null when they are not in it."),
    spent_on: z.string().describe("YYYY-MM-DD."),
    merchant: z.string(),
    amount: z.string().describe("Decimal string with 2 decimals, such as \"12.34\"."),
    currency: z.string(),
    category: z.string().nullable(),
    purpose: z.string(),
    payment_method: z.enum(PAYMENT_METHODS),
    notes: z.string(),
    reimbursable: z.boolean().nullable().describe("The override; null follows the category policy."),
    status: z.enum(STATUSES),
    reimbursed_at: z.iso.datetime().nullable(),
    reimbursed_by: z.uuid().nullable(),
    payout_provider: z.string().nullable(),
    payout_reference: z.string().nullable(),
    read_fields: z.array(z.string()).describe("Fields that receipt reading filled in."),
    created_by: z.uuid().nullable(),
    created_at: z.iso.datetime(),
    updated_at: z.iso.datetime(),
    labels: LabelsSchema,
    receipts: z.array(ReceiptSchema),
  }) satisfies z.ZodType<Expense>,
);
const ExpensePageSchema = registry.register(
  "ExpensePage",
  z.object({
    items: z.array(ExpenseSchema),
    next_cursor: z.string().nullable().describe("Pass it as `cursor` for the next page; null on the last one."),
    totals: z
      .array(z.object({ currency: z.string(), amount: z.string(), count: z.number().int() }))
      .describe("Sums per currency over the whole filter, not just this page."),
  }) satisfies z.ZodType<ExpensePage>,
);
const PolicySchema = registry.register(
  "ExpensePolicy",
  z.object({
    currency: z.string(),
    receipt_required_above: z.string().nullable(),
    categories: z.array(
      z.object({ id: z.uuid(), name: z.string(), reimbursable: z.boolean(), limit: z.string().nullable() }),
    ),
  }) satisfies z.ZodType<Policy>,
);
const ImportResultSchema = registry.register(
  "ExpenseImportResult",
  z.object({
    created: z.number().int(),
    errors: z.array(z.object({ row: z.number().int().describe("1 based data row."), field: z.string(), code: z.string() })),
  }) satisfies z.ZodType<ImportResult>,
);
const CsvSchema = z.object({ csv: z.string() });

const json = <S extends z.ZodType>(schema: S) => ({ content: { "application/json": { schema } } });
const idParam = z.object({ id: z.uuid().describe("The expense id.") });
const receiptParams = z.object({ id: z.uuid().describe("The expense id."), receipt: z.uuid().describe("The receipt id.") });
const tags = ["expenses"];
const notFound = { description: "not_found: no expense you may see has this id" };

const filterQuery = {
  person: z.uuid().nullish().describe("Only this person's expenses. Non-admins only ever see their own."),
  category: z.string().nullish().describe("Only this category name."),
  status: z.enum(STATUSES).nullish(),
  month: z.string().nullish().describe("Only this month, YYYY-MM."),
};

registry.registerPath({
  method: "get", path: "/api/v1/expenses", tags, operationId: "expenses.list",
  summary: "List expenses with totals",
  description: "Lists expenses newest spend date first. Members see their own expenses; admins see everyone's. Filter by person, category, status and month. The answer carries totals per currency over the whole filter, not only the page, and each expense carries labels (reimbursable, over_limit, needs_receipt) and its receipts.",
  request: {
    query: z.object({
      ...filterQuery,
      limit: u16().nullish().describe("Page size, 1 to 200; 50 by default."),
      cursor: z.string().nullish().describe("The next_cursor of the previous page."),
    }),
  },
  responses: { "200": { description: "A page of expenses", ...json(ExpensePageSchema) } },
});
registry.registerPath({
  method: "post", path: "/api/v1/expenses", tags, operationId: "expenses.create",
  summary: "Record an expense",
  description: "Records one expense for yourself (admins may name another person_id). Only amount is required: the date defaults to today, the currency to the policy currency. Status follows the policy: to_reimburse when reimbursable, else not_reimbursable. Policy labels such as over_limit never block saving. Add receipts afterwards with expenses.receipts.add. Pass your own version 7 id to make a retry safe.",
  request: { body: { ...json(NewExpense), required: true } },
  responses: {
    "201": { description: "The new expense", ...json(ExpenseSchema) },
    "400": { description: "invalid_amount, invalid_currency, invalid_date or invalid_id on the named field" },
    "409": { description: "already_exists: an expense has this id" },
  },
});
registry.registerPath({
  method: "get", path: "/api/v1/expenses/{id}", tags, operationId: "expenses.get",
  summary: "Get one expense",
  description: "Returns one expense with labels and receipt metadata. 404 for an expense that is not yours unless you are an admin.",
  request: { params: idParam },
  responses: { "200": { description: "The expense", ...json(ExpenseSchema) }, "404": notFound },
});
registry.registerPath({
  method: "patch", path: "/api/v1/expenses/{id}", tags, operationId: "expenses.update",
  summary: "Change an expense",
  description: "Changes the fields you send; the rest stay. null clears category and reimbursable. Changing category or reimbursable recomputes the status unless it is reimbursed. Only admins may set status, or change a reimbursed expense (409 expense_reimbursed for others).",
  request: { params: idParam, body: { ...json(ExpensePatch), required: true } },
  responses: { "200": { description: "The expense after the change", ...json(ExpenseSchema) }, "404": notFound },
});
registry.registerPath({
  method: "delete", path: "/api/v1/expenses/{id}", tags, operationId: "expenses.delete",
  summary: "Delete an expense",
  description: "Deletes an expense and all its receipts for good. Non-admins cannot delete a reimbursed expense.",
  request: { params: idParam },
  responses: { "204": { description: "Deleted" }, "404": notFound },
});
registry.registerPath({
  method: "post", path: "/api/v1/expenses/{id}/receipts", tags, operationId: "expenses.receipts.add",
  summary: "Attach a receipt to an expense",
  description: "Attaches a receipt as JSON {name, data} with data base64 encoded. At most 20 MiB (413 receipt_too_large). The type is sniffed from the bytes, not trusted: PDF, JPEG, PNG, WebP and HEIC are accepted, anything else is 415 receipt_type. HEIC is stored as uploaded.",
  request: { params: idParam, body: { ...json(ReceiptUpload), required: true } },
  responses: {
    "201": { description: "The receipt", ...json(ReceiptSchema) },
    "404": notFound,
    "413": { description: "receipt_too_large" },
    "415": { description: "receipt_type" },
  },
});
registry.registerPath({
  method: "get", path: "/api/v1/expenses/{id}/receipts/{receipt}", tags, operationId: "expenses.receipts.download",
  summary: "Download a receipt file",
  description: "Returns the stored receipt bytes with their Content-Type.",
  request: { params: receiptParams },
  responses: { "200": { description: "The file", content: { "application/octet-stream": { schema: z.string().openapi({ format: "binary" }) } } }, "404": notFound },
});
registry.registerPath({
  method: "delete", path: "/api/v1/expenses/{id}/receipts/{receipt}", tags, operationId: "expenses.receipts.delete",
  summary: "Delete a receipt",
  description: "Removes one receipt from an expense.",
  request: { params: receiptParams },
  responses: { "204": { description: "Deleted" }, "404": notFound },
});
registry.registerPath({
  method: "post", path: "/api/v1/expenses/{id}/reimburse", tags, operationId: "expenses.reimburse",
  summary: "Mark an expense reimbursed (admin)",
  description: "Admin only. Records that the expense was paid back: status reimbursed, the time, who did it, the payout provider (only manual exists, so you pay outside OMZ) and an optional reference such as a transfer number. 409 already_reimbursed when it already is.",
  request: { params: idParam, body: { ...json(ReimburseBody), required: false } },
  responses: { "200": { description: "The expense", ...json(ExpenseSchema) }, "404": notFound, "409": { description: "already_reimbursed" } },
});
registry.registerPath({
  method: "post", path: "/api/v1/expenses/{id}/unreimburse", tags, operationId: "expenses.unreimburse",
  summary: "Undo a reimbursement (admin)",
  description: "Admin only. Puts a reimbursed expense back to to_reimburse and clears the payout fields. 409 not_reimbursed otherwise.",
  request: { params: idParam },
  responses: { "200": { description: "The expense", ...json(ExpenseSchema) }, "404": notFound, "409": { description: "not_reimbursed" } },
});
registry.registerPath({
  method: "get", path: "/api/v1/expenses/policy", tags, operationId: "expenses.policy.get",
  summary: "Get the expense policy",
  description: "Returns the default currency, the amount above which a receipt is expected, and the categories with their reimbursable flag and per expense limit.",
  responses: { "200": { description: "The policy", ...json(PolicySchema) } },
});
registry.registerPath({
  method: "put", path: "/api/v1/expenses/policy", tags, operationId: "expenses.policy.set",
  summary: "Set the expense policy (admin)",
  description: "Admin only. Fields you leave out stay. When you send categories, the list replaces the old one: keep a category by sending its id (renaming it renames it on its expenses), new ones get new ids, and categories left out are deleted. Expenses keep the category name they have.",
  request: { body: { ...json(PolicyBody), required: true } },
  responses: { "200": { description: "The policy after the change", ...json(PolicySchema) } },
});
registry.registerPath({
  method: "get", path: "/api/v1/expenses/export", tags, operationId: "expenses.export",
  summary: "Export expenses as CSV text",
  description: "Returns {csv}: a header row and one row per expense, with the same filters as expenses.list. The columns are those of expenses.import, so the text can be imported again. At most 20000 expenses: a larger result is refused with 413 export_too_large, so narrow the filters (for example by month).",
  request: { query: z.object(filterQuery) },
  responses: { "200": { description: "The CSV", ...json(CsvSchema) }, "413": { description: "export_too_large" } },
});
registry.registerPath({
  method: "get", path: "/api/v1/expenses/export.csv", tags, operationId: "expenses.export_csv",
  summary: "Download expenses as a CSV file",
  description: "Same rows as expenses.export, as a text/csv download for a browser. Refused with 413 export_too_large above 20000 expenses.",
  request: { query: z.object(filterQuery) },
  responses: { "200": { description: "The CSV file", content: { "text/csv": { schema: z.string() } } }, "413": { description: "export_too_large" } },
});
registry.registerPath({
  method: "get", path: "/api/v1/expenses/import/template", tags, operationId: "expenses.import_template",
  summary: "Get the CSV import template",
  description: "Returns {csv}: the header row of expenses.import and one example row.",
  responses: { "200": { description: "The template", ...json(CsvSchema) } },
});
registry.registerPath({
  method: "post", path: "/api/v1/expenses/import", tags, operationId: "expenses.import",
  summary: "Import expenses from CSV",
  description: "Takes {csv} with a header row (columns date, person_email, merchant, amount, currency, category, purpose, payment_method, notes, reimbursable, status, reimbursed_at, reference; date and amount are required). Valid rows are created, bad rows are reported as {row, field, code} and skipped. A blank person_email means you; only admins may import for others or set status.",
  request: { body: { ...json(ImportBody), required: true } },
  responses: { "200": { description: "How many were created, and the rows that failed", ...json(ImportResultSchema) } },
});
registry.registerPath({
  method: "post", path: "/api/v1/expenses/read", tags, operationId: "expenses.receipts.read",
  summary: "Read a receipt file without saving it",
  description: "Sends a receipt {name, data base64} to receipt reading and returns the fields it found (date, merchant, amount, currency, category, purpose) for you to review. Nothing is saved. error.code reading_off means no admin has set a key.",
  request: { body: { ...json(ReceiptUpload), required: true } },
  responses: { "200": { description: "The reading result" } },
});
registry.registerPath({
  method: "post", path: "/api/v1/expenses/{id}/receipts/{receipt}/read", tags, operationId: "expenses.receipts.read_stored",
  summary: "Read a stored receipt",
  description: "Runs receipt reading on a receipt already attached to an expense and returns the fields it found. The expense is not changed.",
  request: { params: receiptParams },
  responses: { "200": { description: "The reading result" }, "404": notFound },
});

registerReadingPaths(registry);

/** The module's fragment of `/api/openapi.json`. */
export function openapi(): OpenApi {
  return moduleOpenApi(registry, {
    title: "expenses",
    description: "Expenses module",
    version: "0.1.0",
    tags: [{ name: "expenses", description: "Expenses, receipts, categories and policy" }],
  });
}
