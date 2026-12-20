/**
 * The routes of the Expenses module. Each one is an operation in `openapi.ts` with the same method and path;
 * the test checks that the two stay in step.
 */

import { type Context, Hono } from "hono";
import { fileTypeFromBuffer } from "file-type";
import Papa from "papaparse";

import {
  type Actor,
  type AppState,
  type Executor,
  ListQuery,
  OmzError,
  type OmzEnv,
  Page,
  actorOf,
  audit,
  bodyLimit,
  decodeBase64,
  jsonBody,
  newId,
  one,
  pathUuid,
  queryParams,
  requireV7,
  settings,
} from "../../core/index.ts";
import {
  CursorKey,
  type Expense,
  ExpensePatch,
  type ExpensePage,
  ImportBody,
  type ImportResult,
  ListFilter,
  MAX_RECEIPT,
  NewExpense,
  PAYMENT_METHODS,
  type Policy,
  PolicyBody,
  type PolicyCategory,
  type Receipt,
  ReceiptUpload,
  ReimburseBody,
  STATUSES,
  type Status,
  checkedAmount,
  checkedCurrency,
  checkedDate,
  labelsOf,
} from "./model.ts";
import { providerOf } from "./payout.ts";
import { readReceipt, readingRoutes } from "./reading.ts";

/** Lets a caller list and read their expenses. */
export const READ = "expenses:read";
/** Lets a caller create, change and delete their own expenses. */
export const WRITE = "expenses:write";
/** Lets a caller see everyone's expenses, mark them reimbursed and set the policy. */
export const ADMIN = "expenses:admin";

export const CURRENCY_KEY = "expenses.currency";
export const RECEIPT_KEY = "expenses.receipt_required_above";

const UPLOAD_LIMIT = Math.ceil(MAX_RECEIPT / 3) * 4 + (1 << 20);
const CSV_LIMIT = 10 << 20;
const MAX_IMPORT_ROWS = 5000;
const MAX_EXPORT_ROWS = 20000;

export const CSV_COLUMNS = [
  "date",
  "person_email",
  "merchant",
  "amount",
  "currency",
  "category",
  "purpose",
  "payment_method",
  "notes",
  "reimbursable",
  "status",
  "reimbursed_at",
  "reference",
] as const;

const COLUMNS =
  "i.id, i.person_id, i.spent_on, i.merchant, i.amount, i.currency, i.category, i.purpose, i.payment_method, i.notes, " +
  "i.reimbursable, i.status, i.reimbursed_at, i.reimbursed_by, i.payout_provider, i.payout_reference, i.read_fields, " +
  "i.created_by, i.created_at, i.updated_at";

type Row = Omit<Expense, "labels" | "receipts" | "person_name">;

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  readingRoutes(app, state);
  app.use("/api/v1/expenses/read", bodyLimit(UPLOAD_LIMIT));
  app.use("/api/v1/expenses/:id/receipts", bodyLimit(UPLOAD_LIMIT));
  app.use("/api/v1/expenses/import", bodyLimit(CSV_LIMIT));
  app.get("/api/v1/expenses/policy", (c) => getPolicy(c, state));
  app.put("/api/v1/expenses/policy", (c) => setPolicy(c, state));
  app.post("/api/v1/expenses/read", (c) => readUpload(c, state));
  app.get("/api/v1/expenses/export", (c) => exportCsv(c, state, false));
  app.get("/api/v1/expenses/export.csv", (c) => exportCsv(c, state, true));
  app.get("/api/v1/expenses/import/template", (c) => template(c));
  app.post("/api/v1/expenses/import", (c) => importCsv(c, state));
  app.get("/api/v1/expenses", (c) => list(c, state));
  app.post("/api/v1/expenses", (c) => create(c, state));
  app.get("/api/v1/expenses/:id", (c) => read(c, state));
  app.patch("/api/v1/expenses/:id", (c) => update(c, state));
  app.delete("/api/v1/expenses/:id", (c) => remove(c, state));
  app.post("/api/v1/expenses/:id/receipts", (c) => addReceipt(c, state));
  app.get("/api/v1/expenses/:id/receipts/:receipt", (c) => downloadReceipt(c, state));
  app.delete("/api/v1/expenses/:id/receipts/:receipt", (c) => deleteReceipt(c, state));
  app.post("/api/v1/expenses/:id/receipts/:receipt/read", (c) => readStored(c, state));
  app.post("/api/v1/expenses/:id/reimburse", (c) => reimburse(c, state));
  app.post("/api/v1/expenses/:id/unreimburse", (c) => unreimburse(c, state));
  return app;
}

// Policy and settings.

type Params = NonNullable<Parameters<Executor["unsafe"]>[1]>;

const isAdmin = (actor: Actor): boolean => actor.can(ADMIN);

async function currencyOf(db: Executor): Promise<string> {
  const value = await settings.get(db, CURRENCY_KEY, (v) => (typeof v === "string" ? v : undefined));
  return value ?? "USD";
}

async function thresholdOf(db: Executor): Promise<string | null> {
  const value = await settings.get(db, RECEIPT_KEY, (v) => (typeof v === "string" ? v : null));
  return value ?? null;
}

interface CategoryRow {
  id: string;
  name: string;
  reimbursable: boolean;
  limit_amount: string | null;
  position: number;
}

async function categoriesOf(db: Executor): Promise<CategoryRow[]> {
  return [
    ...(await db.unsafe<CategoryRow[]>(
      "SELECT id, name, reimbursable, limit_amount, position FROM omz.expenses_categories ORDER BY position, name",
    )),
  ];
}

async function policyOf(db: Executor): Promise<Policy> {
  const categories: PolicyCategory[] = (await categoriesOf(db)).map((c) => ({
    id: c.id,
    name: c.name,
    reimbursable: c.reimbursable,
    limit: c.limit_amount,
  }));
  return { currency: await currencyOf(db), receipt_required_above: await thresholdOf(db), categories };
}

async function getPolicy(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  actorOf(c).require(READ);
  return c.json(await policyOf(state.db().sql));
}

async function setPolicy(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  const body = await jsonBody(c, PolicyBody);
  const currency = body.currency === undefined ? undefined : checkedCurrency(body.currency);
  const above =
    body.receipt_required_above === undefined
      ? undefined
      : body.receipt_required_above === null
        ? null
        : checkedAmount(body.receipt_required_above, "receipt_required_above");
  const wanted = (body.categories ?? []).map((cat, index) => {
    const name = cat.name.trim();
    if (name === "") throw OmzError.field("invalid_name", `categories.${index}.name`, "a category needs a name");
    return {
      id: cat.id ?? null,
      name,
      reimbursable: cat.reimbursable,
      limit: cat.limit == null ? null : checkedAmount(cat.limit, `categories.${index}.limit`),
      position: index,
    };
  });
  if (new Set(wanted.map((w) => w.name.toLowerCase())).size !== wanted.length) {
    throw OmzError.field("duplicate_name", "categories", "category names must be unique");
  }
  const result = await state.db().sql.begin(async (tx) => {
    if (currency !== undefined) await settings.set(tx, CURRENCY_KEY, currency);
    if (above !== undefined) await settings.set(tx, RECEIPT_KEY, above);
    if (body.categories !== undefined) {
      const existing = await categoriesOf(tx);
      const byId = new Map(existing.map((e) => [e.id, e]));
      const keep = new Set(wanted.map((w) => w.id).filter((id): id is string => id !== null && byId.has(id)));
      for (const old of existing) {
        if (!keep.has(old.id)) await tx.unsafe("DELETE FROM omz.expenses_categories WHERE id = $1", [old.id]);
      }
      await tx.unsafe("UPDATE omz.expenses_categories SET name = 'tmp:' || id::text WHERE id = ANY($1::uuid[])", [[...keep]]);
      for (const w of wanted) {
        const known = w.id !== null && keep.has(w.id);
        if (known && w.id !== null) {
          const old = byId.get(w.id);
          await tx.unsafe(
            "UPDATE omz.expenses_categories SET name = $2, reimbursable = $3, limit_amount = $4, position = $5 WHERE id = $1",
            [w.id, w.name, w.reimbursable, w.limit, w.position],
          );
          if (old !== undefined && old.name !== w.name) {
            await tx.unsafe("UPDATE omz.expenses_items SET category = $2 WHERE category = $1", [old.name, w.name]);
          }
        } else {
          await tx.unsafe(
            "INSERT INTO omz.expenses_categories (id, name, reimbursable, limit_amount, position) VALUES ($1, $2, $3, $4, $5)",
            [newId(), w.name, w.reimbursable, w.limit, w.position],
          );
        }
      }
    }
    await audit.record(tx, actor, "expenses.policy.set", "expenses.policy", {
      currency: currency ?? null,
      receipt_required_above: above ?? null,
      categories: body.categories === undefined ? null : wanted.map((w) => w.name),
    });
    return policyOf(tx);
  });
  return c.json(result);
}

// Reading rows.

/** Runs the reads at once on a pool, one after another on a transaction or a reserved connection. */
async function reads<T extends unknown[]>(concurrent: boolean, ...run: { [K in keyof T]: () => Promise<T[K]> }): Promise<T> {
  if (concurrent) return (await Promise.all(run.map((r) => r()))) as T;
  const out: unknown[] = [];
  for (const r of run) out.push(await r());
  return out as T;
}

/** The person's name, joined from omz.people when the People module's table is there (Expenses works without it). */
function named(people: boolean): { column: string; join: string } {
  return people
    ? { column: ", p.name AS person_name", join: " LEFT JOIN omz.people p ON p.id = i.person_id" }
    : { column: ", NULL::text AS person_name", join: "" };
}

type NamedRow = Row & { person_name: string | null };

/**
 * Adds labels and receipts to rows read with their person's name. `concurrent` is true only for a pool: the reads
 * then run side by side; on a transaction they stay in order.
 */
async function hydrate(db: Executor, rows: NamedRow[], concurrent = false): Promise<Expense[]> {
  if (rows.length === 0) return [];
  const [cats, above, metas] = await reads<[CategoryRow[], string | null, Receipt[]]>(
    concurrent,
    () => categoriesOf(db),
    () => thresholdOf(db),
    () =>
      db.unsafe<Receipt[]>(
        "SELECT id, expense_id, name, content_type, size, created_at FROM omz.expenses_receipts " +
          "WHERE expense_id = ANY($1::uuid[]) ORDER BY created_at, id",
        [rows.map((r) => r.id)],
      ),
  );
  const categories = new Map(cats.map((cat) => [cat.name, cat]));
  const byExpense = new Map<string, Receipt[]>();
  for (const meta of metas) byExpense.set(meta.expense_id, [...(byExpense.get(meta.expense_id) ?? []), meta]);
  return rows.map(({ person_name: personName, ...row }) => {
    const receipts = byExpense.get(row.id) ?? [];
    const category = row.category === null ? undefined : categories.get(row.category);
    const { id, person_id: personId, ...tail } = row;
    return {
      id,
      person_id: personId,
      person_name: personName,
      ...tail,
      labels: labelsOf(row, category, above, receipts.length),
      receipts,
    };
  });
}

function visibility(actor: Actor, params: Params): string {
  if (isAdmin(actor)) return "TRUE";
  params.push(actor.person() ?? null);
  return `(i.person_id = $${params.length} OR i.created_by = $${params.length})`;
}

async function fetchOne(db: Executor, actor: Actor, id: string, concurrent = false): Promise<Expense> {
  const params: Params = [id];
  const n = named(await hasPeople(db));
  const rows = await db.unsafe<NamedRow[]>(
    `SELECT ${COLUMNS}${n.column} FROM omz.expenses_items i${n.join} WHERE i.id = $1 AND ${visibility(actor, params)}`,
    params,
  );
  const row = rows[0];
  if (row === undefined) throw OmzError.notFound("expense");
  return one(await hydrate(db, [row], concurrent));
}

function filtersOf(c: Context<OmzEnv>, actor: Actor, params: Params): string {
  const f = queryParams(c, ListFilter);
  const clauses = [visibility(actor, params)];
  if (f.person !== undefined) {
    params.push(f.person);
    // A canonical (lowercase) uuid compares as a uuid so the person index serves it; anything else never matches.
    const canonical = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(f.person);
    clauses.push(canonical ? `i.person_id = $${params.length}::uuid` : `i.person_id::text = $${params.length}`);
  }
  if (f.category !== undefined) {
    params.push(f.category);
    clauses.push(`i.category = $${params.length}`);
  }
  if (f.status !== undefined) {
    params.push(f.status);
    clauses.push(`i.status = $${params.length}`);
  }
  if (f.month !== undefined) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(f.month)) throw OmzError.field("invalid_month", "month", "month must be YYYY-MM");
    // A range, so the spent_on indexes can serve it.
    const year = Number(f.month.slice(0, 4));
    const month = Number(f.month.slice(5, 7));
    const next = month === 12 ? `${String(year + 1).padStart(4, "0")}-01-01` : `${f.month.slice(0, 5)}${String(month + 1).padStart(2, "0")}-01`;
    params.push(`${f.month}-01`, next);
    clauses.push(`i.spent_on >= $${params.length - 1}::date AND i.spent_on < $${params.length}::date`);
  }
  return clauses.join(" AND ");
}

export async function list(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(READ);
  const query = ListQuery.fromQuery(c.req.query());
  const params: Params = [];
  const where = filtersOf(c, actor, params);
  const db = state.db().sql;
  const before = query.cursorKey((value) => CursorKey.parse(value));
  const pageParams = [...params];
  let cursor = "";
  if (before !== undefined) {
    pageParams.push(before[0], before[1]);
    cursor = ` AND (i.spent_on, i.id) < ($${pageParams.length - 1}::date, $${pageParams.length}::uuid)`;
  }
  pageParams.push(query.fetch());
  // Independent reads on the pool run side by side; the people check is asked once per pool.
  const n = named(await hasPeople(db));
  const [totals, rows] = await Promise.all([
    db.unsafe<{ currency: string; amount: string; count: number }[]>(
      `SELECT i.currency, sum(i.amount)::text AS amount, count(*)::int AS count FROM omz.expenses_items i WHERE ${where} ` +
        "GROUP BY i.currency ORDER BY i.currency",
      params,
    ),
    db.unsafe<NamedRow[]>(
      `SELECT ${COLUMNS}${n.column} FROM omz.expenses_items i${n.join} WHERE ${where}${cursor} ` +
        `ORDER BY i.spent_on DESC, i.id DESC LIMIT $${pageParams.length}`,
      pageParams,
    ),
  ]);
  const page = Page.fromRows(await hydrate(db, [...rows], true), query, (e): [string, string] => [e.spent_on, e.id]);
  const body: ExpensePage = { ...page, totals: totals.map((t) => ({ currency: t.currency, amount: t.amount, count: t.count })) };
  return c.json(body);
}

export async function read(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(READ);
  return c.json(await fetchOne(state.db().sql, actor, pathUuid(c, "id"), true));
}

// Create, update, delete.

function textOf(value: string | null | undefined): string {
  return (value ?? "").trim();
}

function defaultStatus(reimbursable: boolean): Status {
  return reimbursable ? "to_reimburse" : "not_reimbursable";
}

async function effectiveReimbursable(db: Executor, reimbursable: boolean | null, category: string | null): Promise<boolean> {
  if (reimbursable !== null) return reimbursable;
  if (category === null) return true;
  const rows = await db.unsafe<{ reimbursable: boolean }[]>(
    "SELECT reimbursable FROM omz.expenses_categories WHERE name = $1",
    [category],
  );
  return rows[0]?.reimbursable ?? true;
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

export async function create(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(WRITE);
  const body = await jsonBody(c, NewExpense);
  const id = requireV7(body.id);
  const me = actor.person();
  const person = body.person_id ?? me;
  if (person === undefined || person === null) throw OmzError.field("required", "person_id", "person_id is required");
  if (person !== me && !isAdmin(actor)) throw OmzError.forbidden(ADMIN);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(person)) {
    throw OmzError.field("invalid_id", "person_id", "person_id must be a UUID");
  }
  const amount = checkedAmount(body.amount);
  const spentOn = checkedDate(body.spent_on ?? todayUtc());
  const result = await state.db().sql.begin(async (tx) => {
    const currency = checkedCurrency(body.currency ?? (await currencyOf(tx)));
    const category = body.category == null || body.category.trim() === "" ? null : body.category.trim();
    const reimbursable = body.reimbursable ?? null;
    const status = defaultStatus(await effectiveReimbursable(tx, reimbursable, category));
    await tx.unsafe(
      "INSERT INTO omz.expenses_items (id, person_id, spent_on, merchant, amount, currency, category, purpose, payment_method, " +
        "notes, reimbursable, status, read_fields, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)",
      [
        id, person, spentOn, textOf(body.merchant), amount, currency, category, textOf(body.purpose),
        body.payment_method ?? "personal_card", body.notes ?? "", reimbursable, status, body.read_fields ?? [], me ?? null,
      ],
    );
    const made = await fetchOne(tx, actor, id);
    await audit.record(tx, actor, "expenses.create", `expense:${id}`, { amount, currency, person_id: person, name: expenseName(made) });
    return made;
  });
  return c.json(result, 201);
}

export async function update(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(WRITE);
  const id = pathUuid(c, "id");
  const patch = await jsonBody(c, ExpensePatch);
  if (patch.status !== undefined && !isAdmin(actor)) throw OmzError.forbidden(ADMIN);
  if (patch.person_id !== undefined) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(patch.person_id)) {
      throw OmzError.field("invalid_id", "person_id", "person_id must be a UUID");
    }
    if (patch.person_id !== actor.person() && !isAdmin(actor)) throw OmzError.forbidden(ADMIN);
  }
  const result = await state.db().sql.begin(async (tx) => {
    const current = await fetchOne(tx, actor, id);
    if (current.status === "reimbursed" && !isAdmin(actor)) {
      throw OmzError.conflict("expense_reimbursed", "a reimbursed expense can only be changed by an admin");
    }
    const sets: Record<string, unknown> = {};
    if (patch.person_id !== undefined && patch.person_id !== current.person_id) sets.person_id = patch.person_id;
    if (patch.spent_on !== undefined) sets.spent_on = checkedDate(patch.spent_on);
    if (patch.merchant !== undefined) sets.merchant = patch.merchant.trim();
    if (patch.amount !== undefined) sets.amount = checkedAmount(patch.amount);
    if (patch.currency !== undefined) sets.currency = checkedCurrency(patch.currency);
    if (patch.category !== undefined) sets.category = patch.category === null || patch.category.trim() === "" ? null : patch.category.trim();
    if (patch.purpose !== undefined) sets.purpose = patch.purpose.trim();
    if (patch.payment_method !== undefined) sets.payment_method = patch.payment_method;
    if (patch.notes !== undefined) sets.notes = patch.notes;
    if (patch.reimbursable !== undefined) sets.reimbursable = patch.reimbursable;
    if (patch.read_fields !== undefined) sets.read_fields = patch.read_fields;
    if (patch.status !== undefined) {
      sets.status = patch.status;
      if (patch.status !== "reimbursed") {
        sets.reimbursed_at = null;
        sets.reimbursed_by = null;
        sets.payout_provider = null;
        sets.payout_reference = null;
      }
    } else if (
      current.status !== "reimbursed" &&
      ("category" in sets || "reimbursable" in sets)
    ) {
      const category = ("category" in sets ? sets.category : current.category) as string | null;
      const reimbursable = ("reimbursable" in sets ? sets.reimbursable : current.reimbursable) as boolean | null;
      sets.status = defaultStatus(await effectiveReimbursable(tx, reimbursable, category));
    }
    const keys = Object.keys(sets);
    if (keys.length > 0) {
      const assignments = keys.map((k, n) => `${k} = $${n + 2}`).join(", ");
      await tx.unsafe(`UPDATE omz.expenses_items SET ${assignments}, updated_at = now() WHERE id = $1`, [id, ...keys.map((k) => sets[k] as Params[number])]);
    }
    const changed = await fetchOne(tx, actor, id);
    await audit.record(tx, actor, "expenses.update", `expense:${id}`, { fields: keys, name: expenseName(changed) });
    return changed;
  });
  return c.json(result);
}

/**
 * The name an expense goes by in the audit log: who was paid, else what it was for, else its amount.
 * It is kept in the entry, so the log names the expense after it is deleted.
 */
export function expenseName(expense: Pick<Expense, "merchant" | "purpose" | "amount" | "currency">): string {
  return expense.merchant.trim() || expense.purpose.trim() || `${expense.amount} ${expense.currency}`;
}

export async function remove(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(WRITE);
  const id = pathUuid(c, "id");
  await state.db().sql.begin(async (tx) => {
    const current = await fetchOne(tx, actor, id);
    if (current.status === "reimbursed" && !isAdmin(actor)) {
      throw OmzError.conflict("expense_reimbursed", "a reimbursed expense can only be deleted by an admin");
    }
    await tx.unsafe("DELETE FROM omz.expenses_items WHERE id = $1", [id]);
    await audit.record(tx, actor, "expenses.delete", `expense:${id}`, { receipts: current.receipts.length, name: expenseName(current) });
  });
  return c.body(null, 204);
}

// Receipts.

const ACCEPTED = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"]);

async function decodeUpload(c: Context<OmzEnv>): Promise<{ name: string; contentType: string; bytes: Uint8Array }> {
  const body = await jsonBody(c, ReceiptUpload);
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(body.data.replace(/\s/g, ""));
  } catch {
    throw OmzError.field("invalid_base64", "data", "data must be base64");
  }
  if (bytes.byteLength > MAX_RECEIPT) {
    throw OmzError.domain(413, "receipt_too_large", "a receipt may hold at most 20 MiB", "Send a smaller file.");
  }
  const sniffed = await fileTypeFromBuffer(bytes);
  if (sniffed === undefined || !ACCEPTED.has(sniffed.mime)) {
    throw OmzError.domain(415, "receipt_type", "a receipt must be a PDF, JPEG, PNG, WebP or HEIC file", "Send one of those.");
  }
  const contentType = sniffed.mime === "image/heif" ? "image/heic" : sniffed.mime;
  const name = body.name.trim().replace(/[\\/\r\n]/g, "_") || "receipt";
  return { name, contentType, bytes };
}

export async function addReceipt(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(WRITE);
  const id = pathUuid(c, "id");
  await fetchOne(state.db().sql, actor, id);
  const file = await decodeUpload(c);
  const receipt = await state.db().sql.begin(async (tx) => {
    await fetchOne(tx, actor, id);
    const created = one(
      await tx.unsafe<Receipt[]>(
        "INSERT INTO omz.expenses_receipts (id, expense_id, name, content_type, size, bytes, created_by) " +
          "VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, expense_id, name, content_type, size, created_at",
        [newId(), id, file.name, file.contentType, file.bytes.byteLength, Buffer.from(file.bytes), actor.person() ?? null],
      ),
    );
    await tx.unsafe("UPDATE omz.expenses_items SET updated_at = now() WHERE id = $1", [id]);
    await audit.record(tx, actor, "expenses.receipts.add", `expense:${id}`, {
      receipt: created.id,
      content_type: created.content_type,
      size: created.size,
    });
    return created;
  });
  return c.json(receipt, 201);
}

async function storedReceipt(
  c: Context<OmzEnv>,
  state: AppState,
): Promise<{ id: string; expense: string; name: string; contentType: string; bytes: Uint8Array }> {
  const actor = actorOf(c);
  const id = pathUuid(c, "id");
  const receipt = pathUuid(c, "receipt");
  await fetchOne(state.db().sql, actor, id);
  const rows = await state.db().sql.unsafe<{ name: string; content_type: string; bytes: Uint8Array }[]>(
    "SELECT name, content_type, bytes FROM omz.expenses_receipts WHERE id = $1 AND expense_id = $2",
    [receipt, id],
  );
  const row = rows[0];
  if (row === undefined) throw OmzError.notFound("receipt");
  return { id: receipt, expense: id, name: row.name, contentType: row.content_type, bytes: new Uint8Array(row.bytes) };
}

export async function downloadReceipt(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  actorOf(c).require(READ);
  const file = await storedReceipt(c, state);
  return new Response(file.bytes, {
    headers: {
      "content-type": file.contentType,
      "content-length": String(file.bytes.byteLength),
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      "x-content-type-options": "nosniff",
    },
  });
}

export async function deleteReceipt(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(WRITE);
  const id = pathUuid(c, "id");
  const receipt = pathUuid(c, "receipt");
  await state.db().sql.begin(async (tx) => {
    await fetchOne(tx, actor, id);
    const deleted = await tx.unsafe("DELETE FROM omz.expenses_receipts WHERE id = $1 AND expense_id = $2", [receipt, id]);
    if (deleted.count === 0) throw OmzError.notFound("receipt");
    await audit.record(tx, actor, "expenses.receipts.delete", `expense:${id}`, { receipt });
  });
  return c.body(null, 204);
}

async function categoryNames(state: AppState): Promise<string[]> {
  return (await categoriesOf(state.db().sql)).map((cat) => cat.name);
}

async function readUpload(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  actorOf(c).require(WRITE);
  const file = await decodeUpload(c);
  return c.json(await readReceipt(state, file, await categoryNames(state)));
}

async function readStored(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  actorOf(c).require(WRITE);
  const file = await storedReceipt(c, state);
  return c.json(await readReceipt(state, { name: file.name, contentType: file.contentType, bytes: file.bytes }, await categoryNames(state)));
}

// Reimbursement.

async function reimburse(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  const id = pathUuid(c, "id");
  const body = c.req.header("content-type")?.includes("json") === true ? await jsonBody(c, ReimburseBody) : {};
  const providerId = ("provider" in body ? body.provider : null) ?? "manual";
  const provider = providerOf(providerId);
  if (provider === undefined) throw OmzError.field("invalid_provider", "provider", "only the manual provider exists");
  const result = await state.db().sql.begin(async (tx) => {
    const current = await fetchOne(tx, actor, id);
    if (current.status === "reimbursed") throw OmzError.conflict("already_reimbursed", "the expense is already reimbursed");
    const paid = await provider.pay({
      id,
      amount: current.amount,
      currency: current.currency,
      reference: ("reference" in body ? body.reference : null) ?? null,
    });
    await tx.unsafe(
      "UPDATE omz.expenses_items SET status = 'reimbursed', reimbursed_at = now(), reimbursed_by = $2, payout_provider = $3, " +
        "payout_reference = $4, updated_at = now() WHERE id = $1",
      [id, actor.person() ?? null, provider.id, paid.reference],
    );
    await audit.record(tx, actor, "expenses.reimburse", `expense:${id}`, { provider: provider.id, amount: current.amount, currency: current.currency });
    return fetchOne(tx, actor, id);
  });
  return c.json(result);
}

async function unreimburse(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  const id = pathUuid(c, "id");
  const result = await state.db().sql.begin(async (tx) => {
    const current = await fetchOne(tx, actor, id);
    if (current.status !== "reimbursed") throw OmzError.conflict("not_reimbursed", "the expense is not reimbursed");
    await tx.unsafe(
      "UPDATE omz.expenses_items SET status = 'to_reimburse', reimbursed_at = NULL, reimbursed_by = NULL, payout_provider = NULL, " +
        "payout_reference = NULL, updated_at = now() WHERE id = $1",
      [id],
    );
    await audit.record(tx, actor, "expenses.unreimburse", `expense:${id}`, {});
    return fetchOne(tx, actor, id);
  });
  return c.json(result);
}

// CSV.

/** Connections known to have the people table; it is never dropped once there, so the check is asked once. */
const withPeople = new WeakSet<object>();

/** Whether the People module's table exists; Expenses works without it, just without names and emails. */
async function hasPeople(db: Executor): Promise<boolean> {
  if (withPeople.has(db)) return true;
  const rows = await db.unsafe<{ found: string | null }[]>("SELECT to_regclass('omz.people')::text AS found");
  const found = rows[0]?.found != null;
  if (found) withPeople.add(db);
  return found;
}

function template(c: Context<OmzEnv>): Response {
  actorOf(c).require(READ);
  const csv = Papa.unparse({
    fields: [...CSV_COLUMNS],
    data: [["2026-01-15", "", "Example Cafe", "12.50", "USD", "Meals", "Team lunch", "personal_card", "", "", "", "", ""]],
  });
  return c.json({ csv });
}

async function exportCsv(c: Context<OmzEnv>, state: AppState, download: boolean): Promise<Response> {
  const actor = actorOf(c);
  actor.require(READ);
  const params: Params = [];
  const where = filtersOf(c, actor, params);
  const people = await hasPeople(state.db().sql);
  const rows = await state.db().sql.unsafe<(Row & { person_email: string | null })[]>(
    `SELECT ${COLUMNS}, ${people ? "p.email" : "NULL::text"} AS person_email FROM omz.expenses_items i ` +
      `${people ? "LEFT JOIN omz.people p ON p.id = i.person_id " : ""}` +
      `WHERE ${where} ORDER BY i.spent_on DESC, i.id DESC LIMIT ${MAX_EXPORT_ROWS + 1}`,
    params,
  );
  // Size caps refuse, never truncate: an export that would be cut short is refused.
  if (rows.length > MAX_EXPORT_ROWS) {
    throw OmzError.domain(
      413,
      "export_too_large",
      `an export holds at most ${MAX_EXPORT_ROWS} expenses`,
      "Narrow the filters, for example by month.",
    );
  }
  const data = rows.map((r) => [
    r.spent_on, r.person_email ?? "", r.merchant, r.amount, r.currency, r.category ?? "", r.purpose, r.payment_method, r.notes,
    r.reimbursable === null ? "" : String(r.reimbursable), r.status, r.reimbursed_at ?? "", r.payout_reference ?? "",
  ]);
  const csv = Papa.unparse({ fields: [...CSV_COLUMNS], data }, { escapeFormulae: true });
  if (!download) return c.json({ csv });
  return new Response(csv, {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="expenses.csv"' },
  });
}

async function importCsv(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(WRITE);
  const body = await jsonBody(c, ImportBody);
  const parsed = Papa.parse<Record<string, string>>(body.csv, {
    header: true,
    skipEmptyLines: "greedy",
    transformHeader: (h) => h.trim().toLowerCase(),
  });
  const headers = new Set(parsed.meta.fields ?? []);
  for (const required of ["date", "amount"]) {
    if (!headers.has(required)) throw OmzError.field("missing_column", "csv", `the CSV needs a ${required} column`);
  }
  if (parsed.data.length > MAX_IMPORT_ROWS) throw OmzError.field("too_many_rows", "csv", `at most ${MAX_IMPORT_ROWS} rows`);
  const me = actor.person();
  const admin = isAdmin(actor);
  const result = await state.db().sql.begin(async (tx): Promise<ImportResult> => {
    const defaultCurrency = await currencyOf(tx);
    const categories = new Map((await categoriesOf(tx)).map((cat) => [cat.name, cat]));
    const emails = [...new Set(parsed.data.map((r) => (r.person_email ?? "").trim().toLowerCase()).filter((e) => e !== ""))];
    const people = new Map<string, string>();
    if (emails.length > 0 && (await hasPeople(tx))) {
      const found = await tx.unsafe<{ email: string; id: string }[]>(
        "SELECT lower(email) AS email, id FROM omz.people WHERE lower(email) = ANY($1::text[]) " +
          "UNION SELECT email, person_id AS id FROM omz.people_emails WHERE email = ANY($1::text[])",
        [emails],
      );
      for (const f of found) people.set(f.email, f.id);
    }
    const errors: ImportResult["errors"] = [];
    let created = 0;
    let rowNumber = 0;
    for (const r of parsed.data) {
      rowNumber += 1;
      const fail = (field: string, code: string): void => void errors.push({ row: rowNumber, field, code });
      try {
        const cell = (k: string): string => (r[k] ?? "").trim();
        const email = cell("person_email").toLowerCase();
        let person = me;
        if (email !== "") {
          const found = people.get(email);
          if (found === undefined) { fail("person_email", "unknown_person"); continue; }
          if (found !== me && !admin) { fail("person_email", "forbidden"); continue; }
          person = found;
        }
        if (person === undefined) { fail("person_email", "required"); continue; }
        if (cell("date") === "") { fail("date", "required"); continue; }
        const spentOn = checkedDate(cell("date"), "date");
        const amount = checkedAmount(cell("amount"));
        const currency = checkedCurrency(cell("currency") === "" ? defaultCurrency : cell("currency"));
        const method = cell("payment_method") === "" ? "personal_card" : cell("payment_method");
        if (!(PAYMENT_METHODS as readonly string[]).includes(method)) { fail("payment_method", "invalid_payment_method"); continue; }
        const flag = cell("reimbursable").toLowerCase();
        if (!["", "true", "false"].includes(flag)) { fail("reimbursable", "invalid_reimbursable"); continue; }
        const reimbursable = flag === "" ? null : flag === "true";
        const category = cell("category") === "" ? null : cell("category");
        let status: Status = defaultStatus(reimbursable ?? (category === null ? true : (categories.get(category)?.reimbursable ?? true)));
        let reimbursedAt: string | null = null;
        if (cell("status") !== "") {
          if (!(STATUSES as readonly string[]).includes(cell("status"))) { fail("status", "invalid_status"); continue; }
          if (!admin && cell("status") !== status) { fail("status", "forbidden"); continue; }
          status = cell("status") as Status;
        }
        if (status === "reimbursed") {
          reimbursedAt = cell("reimbursed_at") === "" ? new Date().toISOString() : cell("reimbursed_at");
          if (Number.isNaN(Date.parse(reimbursedAt))) { fail("reimbursed_at", "invalid_date"); continue; }
        }
        await tx.unsafe(
          "INSERT INTO omz.expenses_items (id, person_id, spent_on, merchant, amount, currency, category, purpose, payment_method, " +
            "notes, reimbursable, status, reimbursed_at, reimbursed_by, payout_provider, payout_reference, created_by) " +
            "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)",
          [
            newId(), person, spentOn, cell("merchant"), amount, currency, category, cell("purpose"), method, r.notes ?? "",
            reimbursable, status, reimbursedAt, status === "reimbursed" ? (me ?? null) : null,
            status === "reimbursed" ? "manual" : null, status === "reimbursed" && cell("reference") !== "" ? cell("reference") : null,
            me ?? null,
          ],
        );
        created += 1;
      } catch (error) {
        if (error instanceof OmzError && error.status() === 400) {
          const fields = error.body().error.fields;
          fail(fields === undefined ? "row" : (Object.keys(fields)[0] ?? "row"), error.body().error.code);
          continue;
        }
        throw error;
      }
    }
    await audit.record(tx, actor, "expenses.import", "expenses", { created, errors: errors.length });
    return { created, errors };
  });
  return c.json(result);
}
