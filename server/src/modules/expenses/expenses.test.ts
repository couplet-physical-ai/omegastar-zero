import { describe, expect, test } from "bun:test";

import type { Hono } from "hono";

import { Actor, type AppState, type Authenticator, type OmzEnv, newId } from "../../core/index.ts";
import { ADDED_SINCE_V025, withoutAdditions } from "../../core/openapi-testing.ts";
import { TempDb, moduleApp, testState } from "../../core/testing.ts";
import { spec } from "./index.ts";
import type { Expense, ExpensePage, ImportResult, Policy, Receipt } from "./model.ts";
import { routes } from "./routes.ts";

interface ErrorBody {
  error: { code: string; message: string; fields?: Record<string, string> };
}

const METHODS = ["get", "put", "post", "patch", "delete"] as const;

function user(roles: string[]): Actor {
  return Actor.user({ id: newId(), email: "someone@example.com", roles });
}

/** Each request names its actor in `x-test-actor`; without one it is anonymous. */
function actors(named: Record<string, Actor>): Authenticator {
  return (_state, headers) => Promise.resolve(named[headers.get("x-test-actor") ?? ""] ?? Actor.anonymous());
}

/** The module's routes on a database of their own, which is dropped afterwards. Skipped without `OMZ_TEST_DATABASE_URL`. */
async function withApp(named: Record<string, Actor>, run: (app: Hono<OmzEnv>, state: AppState) => Promise<void>): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) return;
  const db = await temp.connect();
  try {
    const state = testState([spec()], { authenticator: actors(named) });
    await state.attachDb(db);
    await run(moduleApp(state), state);
  } finally {
    await db.close();
    await temp.drop();
  }
}

async function send<T>(app: Hono<OmzEnv>, who: string | null, method: string, path: string, body?: unknown): Promise<[number, T]> {
  const headers: Record<string, string> = {};
  if (who !== null) headers["x-test-actor"] = who;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return [response.status, (text === "" ? null : JSON.parse(text)) as T];
}


const PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
/** An ISO BMFF box, enough of one for a HEIC header that file-type recognizes. */
function box(type: string, body: Buffer): Buffer {
  const out = Buffer.alloc(8 + body.length);
  out.writeUInt32BE(8 + body.length, 0);
  out.write(type, 4, "latin1");
  body.copy(out, 8);
  return out;
}
const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const BASE = "/api/v1/expenses";

const ADA = user(["expenses:read", "expenses:write"]);
const BOB = user(["expenses:read", "expenses:write"]);
const ROOT = user(["admin"]);
const ALL = { ada: ADA, bob: BOB, root: ROOT };

async function add(app: Hono<OmzEnv>, who: string, body: Record<string, unknown> = {}): Promise<Expense> {
  const [status, made] = await send<Expense>(app, who, "POST", BASE, { amount: "10.00", currency: "USD", ...body });
  expect(status).toBe(201);
  return made;
}

async function upload(app: Hono<OmzEnv>, who: string, id: string, bytes: Uint8Array, name = "r.pdf"): Promise<[number, Receipt & ErrorBody]> {
  return send(app, who, "POST", `${BASE}/${id}/receipts`, { name, data: b64(bytes) });
}

describe("expenses", () => {
  test("every operation has an id, a summary and a route, and every route an operation", async () => {
    const doc = spec().openapi();
    const operations: string[] = [];
    const ids: string[] = [];
    for (const [path, item] of Object.entries(doc.paths)) {
      for (const method of METHODS) {
        const operation = item[method];
        if (operation === undefined) continue;
        expect(operation.summary, `${method} ${path}`).toBeString();
        ids.push(operation.operationId ?? "");
        operations.push(`${method.toUpperCase()} ${path}`);
      }
    }
    for (const id of [
      "expenses.list", "expenses.create", "expenses.get", "expenses.update", "expenses.delete", "expenses.receipts.add",
      "expenses.receipts.download", "expenses.receipts.delete", "expenses.reimburse", "expenses.unreimburse",
      "expenses.policy.get", "expenses.policy.set", "expenses.export", "expenses.export_csv", "expenses.import_template",
      "expenses.import", "expenses.receipts.read", "expenses.receipts.read_stored",
    ]) {
      expect(ids).toContain(id);
    }
    const state = testState([spec()]);
    const served = routes(state)
      .routes.filter((route) => route.method !== "ALL")
      .map((route) => `${route.method} ${route.path.replace(/:(\w+)/g, "{$1}")}`);
    expect(served.toSorted()).toEqual(operations.toSorted());
    const app = moduleApp(state);
    for (const operation of operations) {
      const [method, path] = operation.split(" ") as [string, string];
      const response = await app.request(path.replace("{id}", newId()).replace("{receipt}", newId()), { method });
      expect(response.status, operation).toBe(401);
    }
  });

  test("expenses are created, listed, changed and deleted", async () => {
    await withApp(ALL, async (app) => {
      const made = await add(app, "ada", { merchant: "  Example Cafe ", amount: 12.5, category: "Meals", spent_on: "2026-01-15" });
      expect(made.amount).toBe("12.50");
      expect(made.merchant).toBe("Example Cafe");
      expect(made.status).toBe("to_reimburse");
      expect(made.labels).toEqual({ reimbursable: true, over_limit: false, needs_receipt: false });
      const [, got] = await send<Expense>(app, "ada", "GET", `${BASE}/${made.id}`);
      expect(got.id).toBe(made.id);
      const [, page] = await send<ExpensePage>(app, "ada", "GET", BASE);
      expect(page.items.map((e) => e.id)).toEqual([made.id]);
      const [status, changed] = await send<Expense>(app, "ada", "PATCH", `${BASE}/${made.id}`, { amount: "20", notes: "n", reimbursable: false });
      expect(status).toBe(200);
      expect(changed.amount).toBe("20.00");
      expect(changed.status).toBe("not_reimbursable");
      expect((await send(app, "ada", "DELETE", `${BASE}/${made.id}`))[0]).toBe(204);
      expect((await send(app, "ada", "GET", `${BASE}/${made.id}`))[0]).toBe(404);
    });
  });

  test("bad input names the field", async () => {
    await withApp(ALL, async (app) => {
      for (const [body, field, code] of [
        [{ amount: "1.234" }, "amount", "invalid_amount"],
        [{ amount: -1 }, "amount", "invalid_amount"],
        [{ amount: "1", currency: "dollars" }, "currency", "invalid_currency"],
        [{ amount: "1", spent_on: "2026-13-40" }, "spent_on", "invalid_date"],
      ] as [Record<string, unknown>, string, string][]) {
        const [status, error] = await send<ErrorBody>(app, "ada", "POST", BASE, body);
        expect(status).toBe(400);
        expect(error.error.code).toBe(code);
        expect(Object.keys(error.error.fields ?? {})).toEqual([field]);
      }
    });
  });

  test("others' expenses are 404, admins see all", async () => {
    await withApp(ALL, async (app) => {
      const mine = await add(app, "ada");
      expect((await send(app, "bob", "GET", `${BASE}/${mine.id}`))[0]).toBe(404);
      expect((await send(app, "bob", "PATCH", `${BASE}/${mine.id}`, { notes: "x" }))[0]).toBe(404);
      expect((await send(app, "bob", "DELETE", `${BASE}/${mine.id}`))[0]).toBe(404);
      expect((await upload(app, "bob", mine.id, PDF))[0]).toBe(404);
      const [, bobs] = await send<ExpensePage>(app, "bob", "GET", BASE);
      expect(bobs.items).toEqual([]);
      const [, all] = await send<ExpensePage>(app, "root", "GET", BASE);
      expect(all.items.map((e) => e.id)).toEqual([mine.id]);
      expect((await send(app, "root", "GET", `${BASE}/${mine.id}`))[0]).toBe(200);
      const [status] = await send(app, "bob", "POST", BASE, { amount: "1", person_id: newId() });
      expect(status).toBe(403);
      const [noStatus] = await send(app, "ada", "PATCH", `${BASE}/${mine.id}`, { status: "reimbursed" });
      expect(noStatus).toBe(403);
    });
  });

  test("filters, totals and paging cover the whole filter", async () => {
    await withApp(ALL, async (app) => {
      await add(app, "ada", { amount: "1.10", spent_on: "2026-01-02", category: "Meals" });
      await add(app, "ada", { amount: "2.20", spent_on: "2026-01-03", category: "Travel" });
      await add(app, "ada", { amount: "3.30", spent_on: "2026-02-01", currency: "EUR" });
      const [, page] = await send<ExpensePage>(app, "ada", "GET", `${BASE}?limit=2`);
      expect(page.items.length).toBe(2);
      expect(page.next_cursor).toBeString();
      expect(page.totals).toEqual([{ currency: "EUR", amount: "3.30", count: 1 }, { currency: "USD", amount: "3.30", count: 2 }]);
      const [, rest] = await send<ExpensePage>(app, "ada", "GET", `${BASE}?limit=2&cursor=${page.next_cursor}`);
      expect(rest.items.length).toBe(1);
      expect(rest.next_cursor).toBeNull();
      const [, jan] = await send<ExpensePage>(app, "ada", "GET", `${BASE}?month=2026-01&category=Meals`);
      expect(jan.items.length).toBe(1);
      expect(jan.totals).toEqual([{ currency: "USD", amount: "1.10", count: 1 }]);
      const [bad] = await send(app, "ada", "GET", `${BASE}?month=2026-1`);
      expect(bad).toBe(400);
    });
  });

  test("the month filter is a date range: first and last day, December into January", async () => {
    await withApp(ALL, async (app) => {
      for (const [day, amount] of [["2025-12-31", "1.00"], ["2026-01-01", "2.00"], ["2026-01-31", "4.00"], ["2026-02-01", "8.00"], ["2026-12-01", "16.00"], ["2026-12-31", "32.00"], ["2027-01-01", "64.00"]]) {
        await add(app, "ada", { amount, spent_on: day });
      }
      const month = async (m: string, extra = ""): Promise<ExpensePage> => (await send<ExpensePage>(app, "ada", "GET", `${BASE}?month=${m}${extra}`))[1];
      const jan = await month("2026-01");
      expect(jan.items.map((e) => e.spent_on)).toEqual(["2026-01-31", "2026-01-01"]);
      expect(jan.totals).toEqual([{ currency: "USD", amount: "6.00", count: 2 }]);
      const dec = await month("2026-12");
      expect(dec.items.map((e) => e.spent_on)).toEqual(["2026-12-31", "2026-12-01"]);
      expect(dec.totals).toEqual([{ currency: "USD", amount: "48.00", count: 2 }]);
      expect((await month("2025-12")).items.map((e) => e.spent_on)).toEqual(["2025-12-31"]);
      expect((await month("2027-01")).items.map((e) => e.spent_on)).toEqual(["2027-01-01"]);
      expect((await month("2026-03")).items).toEqual([]);
      const paged = await month("2026-12", "&limit=1");
      expect(paged.items.length).toBe(1);
      expect(paged.next_cursor).toBeString();
      expect(paged.totals).toEqual([{ currency: "USD", amount: "48.00", count: 2 }]);
    });
  });

  test("person_name comes from the people directory, null when the person is not in it", async () => {
    await withApp(ALL, async (app, state) => {
      const sql = state.db().sql;
      await sql.unsafe("CREATE TABLE omz.people (id uuid PRIMARY KEY, email text NOT NULL, name text NOT NULL)");
      const known = newId();
      await sql.unsafe("INSERT INTO omz.people (id, email, name) VALUES ($1, 'ada@example.com', 'Ada Example')", [known]);
      const mine = await add(app, "root", { person_id: known, spent_on: "2026-01-02" });
      expect(mine.person_name).toBe("Ada Example");
      const stranger = await add(app, "root", { person_id: newId(), spent_on: "2026-01-03" });
      expect(stranger.person_name).toBeNull();
      expect(Object.keys(mine).slice(0, 3)).toEqual(["id", "person_id", "person_name"]);
      const [, page] = await send<ExpensePage>(app, "root", "GET", BASE);
      expect(page.items.map((e) => [e.id, e.person_name])).toEqual([[stranger.id, null], [mine.id, "Ada Example"]]);
      const [, got] = await send<Expense>(app, "root", "GET", `${BASE}/${mine.id}`);
      expect(got.person_name).toBe("Ada Example");
      const [, patched] = await send<Expense>(app, "root", "PATCH", `${BASE}/${stranger.id}`, { person_id: known });
      expect(patched.person_name).toBe("Ada Example");
      const [, paid] = await send<Expense>(app, "root", "POST", `${BASE}/${mine.id}/reimburse`, {});
      expect(paid.person_name).toBe("Ada Example");
    });
  });

  test("labels come from the policy and never block saving", async () => {
    await withApp(ALL, async (app, state) => {
      const [, policy] = await send<Policy>(app, "root", "GET", `${BASE}/policy`);
      const meals = policy.categories.find((c) => c.name === "Meals");
      const travel = policy.categories.find((c) => c.name === "Travel");
      expect(meals).toBeDefined();
      const [status] = await send(app, "root", "PUT", `${BASE}/policy`, {
        receipt_required_above: "50",
        categories: [
          { id: meals?.id, name: "Meals", reimbursable: true, limit: "30" },
          { id: travel?.id, name: "Travel", reimbursable: false, limit: null },
        ],
      });
      expect(status).toBe(200);
      const [entry] = await state.db().sql.unsafe<{ target: string }[]>(
        "SELECT target FROM omz.audit_log WHERE action = 'expenses.policy.set'",
      );
      expect(entry?.target).toBe("expenses.policy");
      const big = await add(app, "ada", { category: "Meals", amount: "75" });
      expect(big.labels).toEqual({ reimbursable: true, over_limit: true, needs_receipt: true });
      const trip = await add(app, "ada", { category: "Travel", amount: "5" });
      expect(trip.labels.reimbursable).toBe(false);
      expect(trip.status).toBe("not_reimbursable");
      const forced = await add(app, "ada", { category: "Travel", amount: "5", reimbursable: true });
      expect(forced.status).toBe("to_reimburse");
      expect((await upload(app, "ada", big.id, PDF))[0]).toBe(201);
      const [, again] = await send<Expense>(app, "ada", "GET", `${BASE}/${big.id}`);
      expect(again.labels.needs_receipt).toBe(false);
    });
  });

  test("policy get and set: admin only, replaces categories, renames expenses", async () => {
    await withApp(ALL, async (app) => {
      const [, initial] = await send<Policy>(app, "ada", "GET", `${BASE}/policy`);
      expect(initial.currency).toBe("USD");
      expect(initial.categories.map((c) => c.name)).toEqual(["Travel", "Meals", "Lodging", "Transport", "Office supplies", "Software", "Training", "Other"]);
      expect((await send(app, "ada", "PUT", `${BASE}/policy`, { currency: "EUR" }))[0]).toBe(403);
      const meals = initial.categories.find((c) => c.name === "Meals");
      const made = await add(app, "ada", { category: "Meals" });
      const [status, next] = await send<Policy>(app, "root", "PUT", `${BASE}/policy`, {
        currency: "eur",
        receipt_required_above: null,
        categories: [{ id: meals?.id, name: "Food", reimbursable: true, limit: 25 }, { name: "Gifts", reimbursable: false }],
      });
      expect(status).toBe(200);
      expect(next.currency).toBe("EUR");
      expect(next.categories.map((c) => [c.name, c.limit])).toEqual([["Food", "25.00"], ["Gifts", null]]);
      expect(next.categories[0]?.id).toBe(meals?.id);
      const [, renamed] = await send<Expense>(app, "ada", "GET", `${BASE}/${made.id}`);
      expect(renamed.category).toBe("Food");
      const [dup, error] = await send<ErrorBody>(app, "root", "PUT", `${BASE}/policy`, { categories: [{ name: "A" }, { name: "a" }] });
      expect(dup).toBe(400);
      expect(error.error.code).toBe("duplicate_name");
      const defaulted = await send<Expense>(app, "ada", "POST", BASE, { amount: "1" });
      expect(defaulted[1].currency).toBe("EUR");
    });
  });

  test("receipts: add, download, delete, cap, type", async () => {
    await withApp(ALL, async (app) => {
      const made = await add(app, "ada");
      const [status, receipt] = await upload(app, "ada", made.id, PDF, "lunch.pdf");
      expect(status).toBe(201);
      expect(receipt.content_type).toBe("application/pdf");
      expect(receipt.size).toBe(PDF.byteLength);
      const [, png] = await upload(app, "ada", made.id, PNG, "photo.png");
      expect(png.content_type).toBe("image/png");
      const download = await app.request(`${BASE}/${made.id}/receipts/${receipt.id}`, { headers: { "x-test-actor": "ada" } });
      expect(download.status).toBe(200);
      expect(download.headers.get("content-type")).toBe("application/pdf");
      expect(Buffer.from(await download.arrayBuffer()).equals(PDF)).toBe(true);
      const other = await app.request(`${BASE}/${made.id}/receipts/${receipt.id}`, { headers: { "x-test-actor": "bob" } });
      expect(other.status).toBe(404);
      const [, listed] = await send<Expense>(app, "ada", "GET", `${BASE}/${made.id}`);
      expect(listed.receipts.length).toBe(2);
      const [text, typeError] = await upload(app, "ada", made.id, Buffer.from("just text, not a receipt"), "x.pdf");
      expect(text).toBe(415);
      expect(typeError.error.code).toBe("receipt_type");
      const big = Buffer.concat([PDF, Buffer.alloc(20 * 1024 * 1024)]);
      const [tooBig, capError] = await upload(app, "ada", made.id, big);
      expect(tooBig).toBe(413);
      expect(capError.error.code).toBe("receipt_too_large");
      const [badData] = await send(app, "ada", "POST", `${BASE}/${made.id}/receipts`, { name: "x", data: "***" });
      expect(badData).toBe(400);
      expect((await send(app, "ada", "DELETE", `${BASE}/${made.id}/receipts/${receipt.id}`))[0]).toBe(204);
      expect((await send(app, "ada", "DELETE", `${BASE}/${made.id}/receipts/${receipt.id}`))[0]).toBe(404);
    });
  });

  test("a HEIC photo is never refused: kept as uploaded, byte for byte, and not read", async () => {
    await withApp(ALL, async (app) => {
      const heic = Buffer.concat([
        box("ftyp", Buffer.concat([Buffer.from("heic"), Buffer.alloc(4), Buffer.from("mif1heic")])),
        box("meta", Buffer.alloc(64)),
      ]);
      const made = await add(app, "ada");
      const [status, receipt] = await upload(app, "ada", made.id, heic, "photo.heic");
      expect(status).toBe(201);
      expect(receipt.content_type).toBe("image/heic");
      const file = await app.request(`${BASE}/${made.id}/receipts/${receipt.id}`, { headers: { "x-test-actor": "ada" } });
      expect(file.status).toBe(200);
      expect(Buffer.from(await file.arrayBuffer()).equals(heic)).toBe(true);
      const [read, result] = await send<{ error: { code: string } | null; filled: string[] }>(app, "ada", "POST", `${BASE}/read`, {
        name: "photo.heic",
        data: b64(heic),
      });
      expect(read).toBe(200);
      expect(result.filled).toEqual([]);
      expect(result.error).not.toBeNull();
    });
  });

  test("reading without a key answers reading_off and saves nothing", async () => {
    await withApp(ALL, async (app) => {
      const made = await add(app, "ada");
      const [, stored] = await upload(app, "ada", made.id, PDF);
      const [s1, r1] = await send<{ error: { code: string } | null }>(app, "ada", "POST", `${BASE}/read`, { name: "a.pdf", data: b64(PDF) });
      expect(s1).toBe(200);
      expect(r1.error?.code).toBe("reading_off");
      const [s2, r2] = await send<{ error: { code: string } | null }>(app, "ada", "POST", `${BASE}/${made.id}/receipts/${stored.id}/read`);
      expect(s2).toBe(200);
      expect(r2.error?.code).toBe("reading_off");
    });
  });

  test("reimburse and unreimburse", async () => {
    await withApp(ALL, async (app) => {
      const made = await add(app, "ada");
      expect((await send(app, "ada", "POST", `${BASE}/${made.id}/reimburse`, {}))[0]).toBe(403);
      const [status, paid] = await send<Expense>(app, "root", "POST", `${BASE}/${made.id}/reimburse`, { reference: "T-1" });
      expect(status).toBe(200);
      expect(paid.status).toBe("reimbursed");
      expect(paid.payout_provider).toBe("manual");
      expect(paid.payout_reference).toBe("T-1");
      expect(paid.reimbursed_at).toBeString();
      expect(paid.reimbursed_by).toBe(ROOT.person() ?? "");
      expect((await send(app, "root", "POST", `${BASE}/${made.id}/reimburse`, {}))[0]).toBe(409);
      const [locked, lockError] = await send<ErrorBody>(app, "ada", "PATCH", `${BASE}/${made.id}`, { notes: "x" });
      expect(locked).toBe(409);
      expect(lockError.error.code).toBe("expense_reimbursed");
      const [badProvider] = await send(app, "root", "POST", `${BASE}/${(await add(app, "ada")).id}/reimburse`, { provider: "bank" });
      expect(badProvider).toBe(400);
      const [, back] = await send<Expense>(app, "root", "POST", `${BASE}/${made.id}/unreimburse`);
      expect(back.status).toBe("to_reimburse");
      expect(back.payout_provider).toBeNull();
      expect(back.reimbursed_at).toBeNull();
      expect((await send(app, "root", "POST", `${BASE}/${made.id}/unreimburse`))[0]).toBe(409);
    });
  });

  test("CSV template, import of 5 rows, export and round trip", async () => {
    await withApp(ALL, async (app) => {
      const [, template] = await send<{ csv: string }>(app, "ada", "GET", `${BASE}/import/template`);
      expect(template.csv.split("\r\n")[0]).toBe("date,person_email,merchant,amount,currency,category,purpose,payment_method,notes,reimbursable,status,reimbursed_at,reference");
      const csv = [
        template.csv.split("\r\n")[0],
        "2026-03-01,,Example Cafe,12.50,USD,Meals,Lunch,personal_card,,,,,",
        "2026-03-02,,Example Air,300,usd,Travel,Flight,company_card,\"a, b\",false,,,",
        "2026-03-03,,Example Hotel,99.99,EUR,Lodging,,cash,,,,,",
        "2026-03-04,,Example Store,5,,Office supplies,,other,,true,,,",
        "2026-03-05,,Example Taxi,8.00,USD,Transport,,personal_card,,,,,",
        "not-a-date,,Bad,1,USD,,,,,,,,",
        "2026-03-06,,Bad,1.234,USD,,,,,,,,",
        "2026-03-07,nobody@example.com,Bad,1,USD,,,,,,,,",
      ].join("\n");
      const [status, result] = await send<ImportResult>(app, "ada", "POST", `${BASE}/import`, { csv });
      expect(status).toBe(200);
      expect(result.created).toBe(5);
      expect(result.errors).toEqual([
        { row: 6, field: "date", code: "invalid_date" },
        { row: 7, field: "amount", code: "invalid_amount" },
        { row: 8, field: "person_email", code: "unknown_person" },
      ]);
      const [, page] = await send<ExpensePage>(app, "ada", "GET", BASE);
      expect(page.items.length).toBe(5);
      const air = page.items.find((e) => e.merchant === "Example Air");
      expect(air?.notes).toBe("a, b");
      expect(air?.currency).toBe("USD");
      expect(air?.status).toBe("not_reimbursable");
      const [, exported] = await send<{ csv: string }>(app, "ada", "GET", `${BASE}/export?month=2026-03`);
      expect(exported.csv.split("\r\n").length).toBe(6);
      expect(exported.csv).toContain("Example Hotel");
      const file = await app.request(`${BASE}/export.csv`, { headers: { "x-test-actor": "ada" } });
      expect(file.status).toBe(200);
      expect(file.headers.get("content-type")).toContain("text/csv");
      expect((await file.text()).split("\r\n").length).toBe(6);
      const [, bobs] = await send<{ csv: string }>(app, "bob", "GET", `${BASE}/export`);
      expect(bobs.csv.trim().split("\r\n").length).toBe(1);
      const [, again] = await send<ImportResult>(app, "bob", "POST", `${BASE}/import`, { csv: exported.csv });
      expect(again.created).toBe(5);
      const [missing, missingError] = await send<ErrorBody>(app, "ada", "POST", `${BASE}/import`, { csv: "merchant\nx" });
      expect(missing).toBe(400);
      expect(missingError.error.code).toBe("missing_column");
    });
  });

  test("an edit may resend the person: own is fine, someone else is admin only", async () => {
    await withApp(ALL, async (app) => {
      const mine = await add(app, "ada");
      const [same, kept] = await send<Expense>(app, "ada", "PATCH", `${BASE}/${mine.id}`, { person_id: mine.person_id, merchant: "Example Corp" });
      expect(same).toBe(200);
      expect(kept.person_id).toBe(mine.person_id);
      expect(kept.merchant).toBe("Example Corp");
      const other = (await add(app, "bob")).person_id;
      const [refused] = await send<ErrorBody>(app, "ada", "PATCH", `${BASE}/${mine.id}`, { person_id: other });
      expect(refused).toBe(403);
      const [bad, badBody] = await send<ErrorBody>(app, "root", "PATCH", `${BASE}/${mine.id}`, { person_id: "nope" });
      expect(bad).toBe(400);
      expect(badBody.error.code).toBe("invalid_id");
      const [moved, movedBody] = await send<Expense>(app, "root", "PATCH", `${BASE}/${mine.id}`, { person_id: other });
      expect(moved).toBe(200);
      expect(movedBody.person_id).toBe(other);
    });
  });

  test("the whole document is named as a 0.3.0 addition", () => {
    const doc = spec().openapi() as { paths: Record<string, unknown>; components?: { schemas?: Record<string, unknown> } };
    expect(ADDED_SINCE_V025.expenses?.paths).toEqual(Object.keys(doc.paths).toSorted());
    expect(ADDED_SINCE_V025.expenses?.schemas).toEqual(Object.keys(doc.components?.schemas ?? {}).toSorted());
    expect(ADDED_SINCE_V025.expenses?.tags).toEqual((spec().openapi().tags ?? []).map((tag) => tag.name));
    const left = withoutAdditions(spec().openapi(), "expenses") as { paths: Record<string, unknown>; components?: { schemas?: Record<string, unknown> }; tags?: unknown[] };
    expect(Object.keys(left.paths)).toEqual([]);
    expect(Object.keys(left.components?.schemas ?? {})).toEqual([]);
    expect(left.tags ?? []).toEqual([]);
  });

  test("an export larger than the cap is refused, never cut short", async () => {
    await withApp(ALL, async (app, state) => {
      const me = (await add(app, "root")).person_id;
      await state.db().sql.unsafe(
        "INSERT INTO omz.expenses_items (id, person_id, spent_on, amount, currency, status) " +
          "SELECT gen_random_uuid(), $1, DATE '2026-01-01', 1, 'USD', 'to_reimburse' FROM generate_series(1, 20000)",
        [me],
      );
      const [status, body] = await send<ErrorBody>(app, "root", "GET", `${BASE}/export`);
      expect(status).toBe(413);
      expect(body.error.code).toBe("export_too_large");
      const file = await app.request(`${BASE}/export.csv`, { headers: { "x-test-actor": "root" } });
      expect(file.status).toBe(413);
      const [narrow, csv] = await send<{ csv: string }>(app, "root", "GET", `${BASE}/export?month=2026-01`);
      expect(narrow).toBe(200);
      expect(csv.csv.split("\r\n").length).toBe(20001);
    });
  });

  test("import by an admin may set status; members may not", async () => {
    await withApp(ALL, async (app) => {
      const csv = "date,amount,status,reference\n2026-04-01,9,reimbursed,R-9\n";
      const [, denied] = await send<ImportResult>(app, "ada", "POST", `${BASE}/import`, { csv });
      expect(denied.created).toBe(0);
      expect(denied.errors).toEqual([{ row: 1, field: "status", code: "forbidden" }]);
      const [, ok] = await send<ImportResult>(app, "root", "POST", `${BASE}/import`, { csv });
      expect(ok.created).toBe(1);
      const [, page] = await send<ExpensePage>(app, "root", "GET", `${BASE}?status=reimbursed`);
      expect(page.items[0]?.payout_reference).toBe("R-9");
    });
  });

  test("deleting an expense deletes its receipts", async () => {
    await withApp(ALL, async (app, state) => {
      const made = await add(app, "ada");
      await upload(app, "ada", made.id, PDF);
      await upload(app, "ada", made.id, PNG, "p.png");
      const count = async (): Promise<number> =>
        Number((await state.db().sql.unsafe<{ n: number }[]>("SELECT count(*)::int AS n FROM omz.expenses_receipts"))[0]?.n);
      expect(await count()).toBe(2);
      expect((await send(app, "ada", "DELETE", `${BASE}/${made.id}`))[0]).toBe(204);
      expect(await count()).toBe(0);
    });
  });

  test("the audit log records changes without file contents", async () => {
    await withApp(ALL, async (app, state) => {
      const made = await add(app, "ada");
      await upload(app, "ada", made.id, PDF);
      const rows = await state.db().sql.unsafe<{ action: string; data: unknown }[]>(
        "SELECT action, data FROM omz.audit_log WHERE action LIKE 'expenses.%' ORDER BY id",
      );
      expect(rows.map((r) => r.action).toSorted()).toEqual(["expenses.create", "expenses.receipts.add"]);
      expect(JSON.stringify(rows)).not.toContain(b64(PDF));
    });
  });

  test("each audit entry keeps the expense's name, so a deleted expense is still named in the log", async () => {
    await withApp(ALL, async (app, state) => {
      const paid = await add(app, "ada", { merchant: "Example Hardware" });
      const bare = await add(app, "ada", { amount: "4.50" });
      expect((await send(app, "ada", "PATCH", `${BASE}/${paid.id}`, { merchant: "Example Tools" }))[0]).toBe(200);
      expect((await send(app, "ada", "DELETE", `${BASE}/${paid.id}`))[0]).toBe(204);
      expect((await send(app, "ada", "DELETE", `${BASE}/${bare.id}`))[0]).toBe(204);
      const rows = await state.db().sql.unsafe<{ action: string; target: string; data: { name?: string } }[]>(
        "SELECT action, target, data FROM omz.audit_log WHERE action LIKE 'expenses.%' ORDER BY id",
      );
      expect(rows.map((r) => [r.action, r.target === `expense:${paid.id}` ? "paid" : "bare", r.data.name])).toEqual([
        ["expenses.create", "paid", "Example Hardware"],
        ["expenses.create", "bare", "4.50 USD"],
        ["expenses.update", "paid", "Example Tools"],
        ["expenses.delete", "paid", "Example Tools"],
        ["expenses.delete", "bare", "4.50 USD"],
      ]);
    });
  });

  test("module-wide changes name the module in the audit target, as Drive, ERP and Sign do", async () => {
    await withApp(ALL, async (app, state) => {
      expect((await send(app, "root", "PUT", `${BASE}/policy`, { currency: "EUR" }))[0]).toBe(200);
      const [, template] = await send<{ csv: string }>(app, "ada", "GET", `${BASE}/import/template`);
      const csv = [template.csv.split("\r\n")[0], "2026-03-01,,Example Cafe,12.50,USD,Meals,Lunch,personal_card,,,,,"].join("\n");
      expect((await send(app, "ada", "POST", `${BASE}/import`, { csv }))[0]).toBe(200);
      const rows = await state.db().sql.unsafe<{ action: string; target: string }[]>(
        "SELECT action, target FROM omz.audit_log WHERE action IN ('expenses.policy.set', 'expenses.import') ORDER BY id",
      );
      expect(rows.map((r) => [r.action, r.target])).toEqual([
        ["expenses.policy.set", "expenses.policy"],
        ["expenses.import", "expenses"],
      ]);
    });
  });
});
