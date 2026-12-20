import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { Hono } from "hono";

import { Actor, type AppState, type OmzEnv, newId } from "../../core/index.ts";
import { TempDb, moduleApp, spec as emptySpec, testState } from "../../core/testing.ts";
import { type ReadResult, readReceipt, readingRoutes } from "./reading.ts";

const SECRET = "sk-test-not-a-real-key-123456";
const CATS = ["Travel", "Meals"];
const PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
const PDF = new TextEncoder().encode("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");

let seen: { path: string; body: unknown; key: string | null }[] = [];
let toolInput: unknown = {};
let status = 200;
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const key = req.headers.get("x-api-key") ?? req.headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
      if (url.pathname.endsWith("/models")) {
        seen.push({ path: url.pathname, body: null, key });
        if (key !== SECRET) return Response.json({ type: "error", error: { type: "authentication_error", message: "no" } }, { status: 401 });
        return Response.json({
          data: [
            { id: "claude-haiku-4-5", type: "model", display_name: "a", created_at: "2025-10-01T00:00:00Z" },
            { id: "claude-haiku-9", type: "model", display_name: "b", created_at: "2026-10-01T00:00:00Z" },
            { id: "claude-opus-9", type: "model", display_name: "c", created_at: "2026-11-01T00:00:00Z" },
          ],
          has_more: false, first_id: null, last_id: null,
        });
      }
      seen.push({ path: url.pathname, body: await req.json(), key });
      if (status !== 200) return new Response("boom secret upstream body", { status });
      return Response.json({
        id: "msg_1", type: "message", role: "assistant", model: "m", stop_reason: "tool_use", stop_sequence: null,
        content: [{ type: "tool_use", id: "tu_1", name: "record_receipt", input: toolInput }],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    },
  });
});
afterAll(() => void server.stop(true));

const admin = Actor.user({ id: newId(), email: "root@example.com", roles: ["admin"] });
const member = Actor.user({ id: newId(), email: "ada@example.com", roles: ["expenses:read", "expenses:write"] });

async function withApp(run: (app: Hono<OmzEnv>, state: AppState, sql: AppState extends never ? never : ReturnType<AppState["db"]>["sql"]) => Promise<void>) {
  const temp = await TempDb.create();
  if (temp === null) return;
  const db = await temp.connect();
  try {
    const named: Record<string, Actor> = { admin, member };
    const state = testState([], { authenticator: (_s, h) => Promise.resolve(named[h.get("x-actor") ?? ""] ?? Actor.anonymous()) });
    await state.attachDb(db);
    const mod = { ...emptySpec("expenses", true), routes: (s: AppState) => { const a = new Hono<OmzEnv>(); readingRoutes(a, s); return a; } };
    await run(moduleApp(state, [mod]), state, db.sql);
  } finally {
    await db.close();
    await temp.drop();
  }
}

const call = (app: Hono<OmzEnv>, method: string, path: string, body?: unknown, who = "admin") =>
  app.request(`/api/v1/expenses/reading${path}`, {
    method,
    headers: { "x-actor": who, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function configure(app: Hono<OmzEnv>, extra: object = {}) {
  const res = await call(app, "PUT", "", { api_key: SECRET, base_url: `http://127.0.0.1:${server.port}`, ...extra });
  expect(res.status).toBe(200);
}

describe("receipt reading", () => {
  test("no key means reading_off", async () => {
    await withApp(async (_app, state) => {
      const r = await readReceipt(state, { name: "a.png", contentType: "image/png", bytes: PNG }, CATS);
      expect(r.error?.code).toBe("reading_off");
      expect(r.filled).toEqual([]);
    });
  });

  test("pdf goes as a document block, tool output fills fields", async () => {
    await withApp(async (app, state) => {
      await configure(app);
      seen = []; status = 200;
      toolInput = { date: "2026-03-04", merchant: "Example Bistro", amount: "12.30", currency: "USD", category: "Meals", purpose: "Lunch" };
      const r: ReadResult = await readReceipt(state, { name: "a.pdf", contentType: "application/pdf", bytes: PDF }, CATS);
      expect(r.error).toBeNull();
      expect(r.fields).toEqual({ spent_on: "2026-03-04", merchant: "Example Bistro", amount: "12.30", currency: "USD", category: "Meals", purpose: "Lunch" });
      expect(r.filled.length).toBe(6);
      const req = seen.find((s) => s.path.endsWith("/messages"));
      const body = req?.body as { model: string; tool_choice: { name: string }; messages: { content: { type: string }[] }[] };
      expect(body.messages[0]?.content[0]?.type).toBe("document");
      expect(body.tool_choice.name).toBe("record_receipt");
      expect(body.model).toBe("claude-haiku-9");
      expect(req?.key).toBe(SECRET);
    });
  });

  test("image goes as an image block; bad fields are dropped", async () => {
    await withApp(async (app, state) => {
      await configure(app, { model: "my-model" });
      seen = []; status = 200;
      toolInput = { date: "03/04/2026", merchant: "Example Bistro", amount: "abc", currency: "usd", category: "Nope", purpose: 5 };
      const r = await readReceipt(state, { name: "a.png", contentType: "image/png", bytes: PNG }, CATS);
      expect(r.fields).toEqual({ merchant: "Example Bistro", currency: "USD" });
      expect(r.filled).toEqual(["merchant", "currency"]);
      const body = seen.find((s) => s.path.endsWith("/messages"))?.body as { model: string; messages: { content: { type: string }[] }[] };
      expect(body.messages[0]?.content[0]?.type).toBe("image");
      expect(body.model).toBe("my-model");
    });
  });

  test("upstream 500 is reading_failed without the upstream body; heic is unsupported", async () => {
    await withApp(async (app, state) => {
      await configure(app);
      status = 500;
      const r = await readReceipt(state, { name: "a.png", contentType: "image/png", bytes: PNG }, CATS);
      status = 200;
      expect(r.error?.code).toBe("reading_failed");
      expect(JSON.stringify(r)).not.toContain("secret");
      const h = await readReceipt(state, { name: "a.heic", contentType: "image/heic", bytes: new TextEncoder().encode("not a known file") }, CATS);
      expect(h.error?.code).toBe("reading_unsupported");
    });
  });

  test("the key is sealed in the database and never returned", async () => {
    await withApp(async (app, _state, sql) => {
      await configure(app);
      const raw = JSON.stringify(await sql.unsafe("SELECT key, value FROM omz.settings WHERE key LIKE 'expenses.%'"));
      expect(raw).not.toContain(SECRET);
      const audits = JSON.stringify(await sql.unsafe("SELECT * FROM omz.audit_log"));
      expect(audits).not.toContain(SECRET);
      const got = await call(app, "GET", "");
      const text = await got.text();
      expect(text).not.toContain(SECRET);
      expect(JSON.parse(text).api_key_set).toBe(true);
      // absent keeps, null clears
      await call(app, "PUT", "", { model: "x" });
      expect(JSON.parse(await (await call(app, "GET", "")).text()).api_key_set).toBe(true);
      await call(app, "PUT", "", { api_key: null });
      expect(JSON.parse(await (await call(app, "GET", "")).text()).api_key_set).toBe(false);
    });
  });

  test("test endpoint and admin only", async () => {
    await withApp(async (app) => {
      await configure(app);
      const ok = await (await call(app, "POST", "/test", {})).json();
      expect(ok).toMatchObject({ ok: true, models: ["claude-haiku-9", "claude-haiku-4-5"] });
      const bad = await (await call(app, "POST", "/test", { api_key: "wrong" })).json();
      expect(bad).toMatchObject({ ok: false, code: "invalid_key" });
      for (const [m, p] of [["GET", ""], ["PUT", ""], ["POST", "/test"], ["GET", "/models"]] as const) {
        expect((await call(app, m, p, m === "GET" ? undefined : {}, "member")).status).toBe(403);
      }
    });
  });
});
