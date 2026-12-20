import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";

import { Actor, type AppState, deserializeJsonText, type ModuleSpec, type OmzEnv, SerdeError } from "../../../core/index.ts";
import { fixedAuthenticator, moduleApp, TempDb, testState } from "../../../core/testing.ts";
import { MIGRATOR } from "../migrations/index.ts";
import * as manage from "./manage.ts";

const GOLDEN = join(import.meta.dir, "../../../../../tests/parity/golden");

function golden(name: string): string {
  return readFileSync(join(GOLDEN, name), "utf8");
}

function platform(): ModuleSpec {
  return {
    id: "platform",
    name: "Platform",
    defaultEnabled: true,
    migrations: MIGRATOR,
    routes: (state: AppState) => {
      const app = new Hono<OmzEnv>();
      app.get("/api/v1/platform/apis", (c) => manage.list(c, state));
      app.post("/api/v1/platform/apis", (c) => manage.create(c, state));
      app.post("/api/v1/platform/apis/_validate", (c) => manage.validate(c, state));
      app.get("/api/v1/platform/apis/:slug", (c) => manage.get(c, state));
      app.put("/api/v1/platform/apis/:slug", (c) => manage.update(c, state));
      app.delete("/api/v1/platform/apis/:slug", (c) => manage.del(c, state));
      app.get("/api/v1/platform/apis/:slug/revisions", (c) => manage.revisions(c, state));
      app.get("/api/v1/platform/apis/:slug/openapi.json", (c) => manage.openapi(c, state));
      app.get("/api/v1/platform/apis/:slug/types.ts", (c) => manage.types(c, state));
      return app;
    },
    openapi: () => ({}) as never,
  };
}

const admin = Actor.user({ id: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b", email: "a@example.com", roles: ["admin"] });

async function withApp(actor: Actor, run: (app: Hono<OmzEnv>, state: AppState) => Promise<void>): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) return;
  const state = testState([platform()], { authenticator: fixedAuthenticator(actor) });
  try {
    await state.attachDb(await temp.connect());
    await run(moduleApp(state), state);
  } finally {
    await state.dbIfAttached()?.close();
    await temp.drop();
  }
}

function send(app: Hono<OmzEnv>, method: string, path: string, body?: unknown): Promise<Response> {
  return Promise.resolve(
    app.request(path, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

type ErrorJson = { error: { code: string; message: string; fields?: Record<string, string> } };

async function error(response: Response | Promise<Response>): Promise<[number, string, string]> {
  const answer = await response;
  const body = (await answer.json()) as ErrorJson;
  return [answer.status, body.error.code, body.error.message];
}

/// An error answer's status, code and the names of its `error.fields` (none: an empty list).
async function refusal(response: Response | Promise<Response>): Promise<[number, string, string[]]> {
  const answer = await response;
  const body = (await answer.json()) as ErrorJson;
  return [answer.status, body.error.code, Object.keys(body.error.fields ?? {})];
}

/// An invalid cursor answer: status, code, and the module's `invalid cursor: ` prefix (the rest is the reader's text).
async function badCursor(response: Response | Promise<Response>): Promise<[number, string, boolean]> {
  const [status, code, message] = await error(response);
  return [status, code, message.startsWith("invalid cursor: ")];
}

/// `text` read as `schema` (as axum's `Json` reads a body): the value read, or `refused`.
function serdeRead(schema: Parameters<typeof deserializeJsonText>[1], text: string): unknown {
  try {
    return deserializeJsonText(text, schema, { paths: true });
  } catch (thrown) {
    if (thrown instanceof SerdeError) return "refused";
    throw thrown;
  }
}

const SIMPLE = {
  title: "Things",
  description: "",
  fields: { name: { type: "string", required: true }, price: { type: "number", min: 0 } },
};

describe("manage", () => {
  test("serializers keep serde's field order", () => {
    expect(Object.keys(manage.serializeChange({ op: "add_column", field: "a", column_type: "text" }))).toEqual([
      "op",
      "field",
      "column_type",
    ]);
    expect(Object.keys(manage.serializeRevision({
      revision: 1,
      spec: {},
      changes: [],
      note: "",
      actor_id: null,
      created_at: "t",
    }))).toEqual(["revision", "spec", "changes", "note", "actor_id", "created_at"]);
  });

  test("bodies read as serde reads them", () => {
    expect(serdeRead(manage.ApiUpdateSchema, '{"spec":{"title":"T","fields":{}}}')).toMatchObject({ note: "", drop: [] });
    expect(serdeRead(manage.ValidateBodySchema, '{"slug":"a"}')).toBe("refused");
    // `spec` is any `serde_json::Value`, `null` included.
    expect(serdeRead(manage.ValidateBodySchema, '{"slug":"a","spec":null}')).toEqual({ slug: "a", spec: null, drop: [] });
    expect(serdeRead(manage.NewApiSchema, "1")).toBe("refused");
    expect(serdeRead(manage.NewApiSchema, '{"slug":"x","spec":{"fields":{}}}')).toBe("refused");
    // `revision` is an `Option<i64>`: exact, `null` is `None`, a float is the wrong type.
    expect(serdeRead(manage.ApiUpdateSchema, '{"spec":{"title":"T","fields":{}},"revision":1.0}')).toBe("refused");
    expect(serdeRead(manage.ApiUpdateSchema, '{"spec":{"title":"T","fields":{}},"revision":9223372036854775807}')).toMatchObject(
      { revision: 9223372036854775807n },
    );
    expect(serdeRead(manage.ApiUpdateSchema, '{"spec":{"title":"T","fields":{}},"drop":null}')).toBe("refused");
  });

  test("create, read, update, revisions and goldens", async () => {
    await withApp(admin, async (app, state) => {
      const sample = JSON.parse(golden("config-api-sample.json")) as { slug: string };
      const created = await send(app, "POST", "/api/v1/platform/apis", sample);
      expect(created.status).toBe(201);
      const saved = (await created.json()) as { api: { status: string; revision: number }; changes: { op: string }[] };
      expect(saved.api.status).toBe("live");
      expect(saved.api.revision).toBe(1);
      expect(saved.changes[0]).toEqual({ op: "create_table" });

      const again = await send(app, "POST", "/api/v1/platform/apis", sample);
      expect(again.status).toBe(409);
      expect(((await again.json()) as ErrorJson).error).toMatchObject({
        code: "api_exists",
        message: "an API with the slug parity-sample exists",
      });

      const types = await send(app, "GET", "/api/v1/platform/apis/parity-sample/types.ts");
      expect(types.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await types.text()).toBe(golden("config-api-types.ts"));

      const doc = (await (await send(app, "GET", "/api/v1/platform/apis/parity-sample/openapi.json")).json()) as {
        info: { version: string };
      };
      doc.info.version = "<version>";
      expect(doc).toEqual(JSON.parse(golden("openapi-config-api.json")));

      const live = (await manage.liveDocument(state)) as { paths: Record<string, unknown> };
      expect(Object.keys(live.paths).toSorted()).toEqual(Object.keys((doc as unknown as typeof live).paths).toSorted());

      const bad = await send(app, "POST", "/api/v1/platform/apis", { slug: "parity_sample", spec: SIMPLE });
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as ErrorJson).error).toMatchObject({
        code: "invalid_spec",
        message: "slug: must match ^[a-z][a-z0-9-]{0,29}$",
      });

      const made = await send(app, "POST", "/api/v1/platform/apis", { slug: "things", spec: SIMPLE, note: "first" });
      expect(made.status).toBe(201);
      const madeText = await made.clone().text();
      expect(madeText).toContain('"price":{"type":"number","min":0.0}');

      const got = await send(app, "GET", "/api/v1/platform/apis/things");
      const gotText = await got.text();
      expect(gotText.startsWith('{"slug":"things","status":"live","revision":1,"spec":{"title":"Things"')).toBe(true);
      expect(gotText).toContain('"min":0.0');
      expect(gotText).toMatch(/"created_at":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z","updated_at":/);

      const stale = await send(app, "PUT", "/api/v1/platform/apis/things", { spec: SIMPLE, revision: 5 });
      expect(stale.status).toBe(409);
      expect(((await stale.json()) as ErrorJson).error).toMatchObject({
        code: "stale_revision",
        message: "the API is at revision 1, not 5",
      });

      const missing = await send(app, "PUT", "/api/v1/platform/apis/nope", { spec: SIMPLE });
      expect(missing.status).toBe(404);
      expect(((await missing.json()) as ErrorJson).error.message).toBe("api not found");

      const next = { ...SIMPLE, fields: { ...SIMPLE.fields, qty: { type: "integer" } } };
      const updated = await send(app, "PUT", "/api/v1/platform/apis/things", { spec: next, revision: 1, note: "qty" });
      expect(updated.status).toBe(200);
      expect(await updated.json()).toMatchObject({
        api: { revision: 2 },
        changes: [{ op: "add_column", field: "qty", column_type: "bigint" }],
      });

      const invalid = await send(app, "PUT", "/api/v1/platform/apis/things", {
        spec: { ...SIMPLE, search: ["nope"], title_field: "missing" },
      });
      expect(invalid.status).toBe(400);
      const invalidError = ((await invalid.json()) as ErrorJson).error;
      expect(invalidError.code).toBe("invalid_spec");
      expect(invalidError.message.startsWith("spec: ")).toBe(true);
      expect(invalidError.message).toContain("; ");

      const revs = await send(app, "GET", "/api/v1/platform/apis/things/revisions?limit=1");
      const page = (await revs.json()) as { items: { revision: number; note: string }[]; next_cursor: string };
      expect(page.items.map((r) => [r.revision, r.note])).toEqual([[2, "qty"]]);
      const rest = await send(app, "GET", `/api/v1/platform/apis/things/revisions?limit=1&cursor=${page.next_cursor}`);
      const restText = await rest.text();
      expect(restText).toContain('"min":0.0');
      expect(JSON.parse(restText)).toMatchObject({ items: [{ revision: 1, note: "first" }], next_cursor: null });

      // The revision cursor is an `i64`: a string, floats (`2.0`, `2e0`, `-0`) and integers beyond i64 are refused.
      for (const text of ['"x"', "2.0", " 2e0", "-0", "9223372036854775808"]) {
        const cursor = Buffer.from(text).toString("base64url");
        const answer = send(app, "GET", `/api/v1/platform/apis/things/revisions?cursor=${cursor}`);
        expect(await badCursor(answer)).toEqual([400, "invalid_cursor", true]);
      }
      const huge = Buffer.from("9223372036854775807").toString("base64url");
      const all = await send(app, "GET", `/api/v1/platform/apis/things/revisions?cursor=${huge}`);
      expect(((await all.json()) as { items: unknown[] }).items.length).toBe(2);

      const listed = await send(app, "GET", "/api/v1/platform/apis?limit=1");
      const first = (await listed.json()) as { items: { slug: string }[]; next_cursor: string };
      expect(first.items.map((a) => a.slug)).toEqual(["parity-sample"]);
      const second = (await (
        await send(app, "GET", `/api/v1/platform/apis?limit=1&cursor=${first.next_cursor}`)
      ).json()) as { items: { slug: string }[]; next_cursor: string | null };
      expect(second.items.map((a) => a.slug)).toEqual(["things"]);
    });
  });

  test("validate", async () => {
    await withApp(admin, async (app) => {
      const ok = await send(app, "POST", "/api/v1/platform/apis/_validate", { slug: "things", spec: SIMPLE });
      expect(await ok.text()).toBe(
        '{"ok":true,"issues":[],"changes":[{"op":"create_table"},' +
          '{"op":"add_column","field":"name","column_type":"text"},' +
          '{"op":"add_column","field":"price","column_type":"double precision"}]}',
      );
      const badSlug = await send(app, "POST", "/api/v1/platform/apis/_validate", { slug: "Bad", spec: SIMPLE });
      expect(await badSlug.json()).toMatchObject({
        ok: false,
        issues: [{ path: "slug", reason: "must match ^[a-z][a-z0-9-]{0,29}$" }],
      });
      const badSpec = await send(app, "POST", "/api/v1/platform/apis/_validate", { slug: "things", spec: 1 });
      const refused = (await badSpec.json()) as { ok: boolean; issues: { path: string; reason: unknown }[]; changes: unknown[] };
      expect(refused.ok).toBe(false);
      expect(refused.changes).toEqual([]);
      expect(refused.issues.map((issue) => issue.path)).toEqual(["spec"]);
      expect(refused.issues[0]?.reason).toBeString();
      // Nothing was saved.
      expect((await send(app, "GET", "/api/v1/platform/apis/things")).status).toBe(404);
    });
  });

  test("unique rule on shared values", async () => {
    await withApp(admin, async (app, state) => {
      expect((await send(app, "POST", "/api/v1/platform/apis", { slug: "things", spec: SIMPLE })).status).toBe(201);
      await state
        .db()
        .pool()
        .unsafe(
          "INSERT INTO omz.x_things (id, name) VALUES ('0190a1b2-c3d4-7e5f-8a9b-000000000001', 'a'), ('0190a1b2-c3d4-7e5f-8a9b-000000000002', 'a')",
        );
      const unique = await send(app, "PUT", "/api/v1/platform/apis/things", {
        spec: { ...SIMPLE, rules: { unique: [{ name: "name", fields: ["name"] }] } },
      });
      expect(unique.status).toBe(400);
      expect(((await unique.json()) as ErrorJson).error).toMatchObject({
        code: "invalid_spec",
        message: "rules.unique.name: stored records already share values of these fields; change them first",
      });
    });
  });

  test("archive and purge", async () => {
    await withApp(admin, async (app, state) => {
      expect((await send(app, "POST", "/api/v1/platform/apis", { slug: "things", spec: SIMPLE })).status).toBe(201);
      const badMode = await send(app, "DELETE", "/api/v1/platform/apis/things?mode=burn");
      expect(await refusal(badMode)).toEqual([400, "bad_request", []]);
      expect((await send(app, "DELETE", "/api/v1/platform/apis/things")).status).toBe(204);
      const archived = (await (await send(app, "GET", "/api/v1/platform/apis/things")).json()) as { status: string };
      expect(archived.status).toBe("archived");
      expect(await manage.liveDocument(state)).toMatchObject({ paths: {} });
      // Creating it again: the same conflict, and a hint naming the restore and the purge.
      const again = await send(app, "POST", "/api/v1/platform/apis", { slug: "things", spec: SIMPLE });
      const taken = ((await again.json()) as ErrorJson & { error: { hint: string } }).error;
      expect([again.status, taken.code, taken.message === "an API with the slug things exists"]).toEqual([
        409,
        "api_exists",
        false,
      ]);
      expect([taken.hint.includes("PUT /api/v1/platform/apis/things"), taken.hint.includes("?mode=purge")]).toEqual([
        true,
        true,
      ]);
      expect((await send(app, "DELETE", "/api/v1/platform/apis/things?mode=purge")).status).toBe(204);
      expect((await send(app, "GET", "/api/v1/platform/apis/things")).status).toBe(404);
      expect((await send(app, "DELETE", "/api/v1/platform/apis/things")).status).toBe(404);
      const tables = await state.db().pool().unsafe("SELECT to_regclass('omz.x_things') AS t");
      expect(tables[0]?.["t"]).toBeNull();
      // A purge frees the slug.
      expect((await send(app, "POST", "/api/v1/platform/apis", { slug: "things", spec: SIMPLE })).status).toBe(201);
    });
  });

  test("query strings read as serde_urlencoded reads them", async () => {
    await withApp(admin, async (app) => {
      expect((await send(app, "POST", "/api/v1/platform/apis", { slug: "things", spec: SIMPLE })).status).toBe(201);
      for (const path of ["/api/v1/platform/apis", "/api/v1/platform/apis/things/revisions"]) {
        // A repeated known key and a limit that is no number are refused.
        expect(await refusal(send(app, "GET", `${path}?limit=1&limit=2`))).toEqual([400, "bad_request", []]);
        expect(await refusal(send(app, "GET", `${path}?cursor=a&cursor=b`))).toEqual([400, "bad_request", []]);
        expect(await refusal(send(app, "GET", `${path}?limit=x`))).toEqual([400, "bad_request", []]);
        expect((await send(app, "GET", `${path}?limit=1&other=1&other=2`)).status).toBe(200);
      }
      expect(await refusal(send(app, "DELETE", "/api/v1/platform/apis/things?mode=archive&mode=purge"))).toEqual([
        400,
        "bad_request",
        [],
      ]);
      // The list cursor is a `String`, read by serde_json: a number is refused.
      const number = Buffer.from("5").toString("base64url");
      expect(await badCursor(send(app, "GET", `/api/v1/platform/apis?cursor=${number}`))).toEqual([400, "invalid_cursor", true]);
      // A query string's `+` is a space and `%xx` a byte: `mode=pur%67e` is `purge`.
      expect((await send(app, "DELETE", "/api/v1/platform/apis/things?mode=pur%67e")).status).toBe(204);
    });
  });

  test("extractors answer before the permission check and the lookups", async () => {
    const member = Actor.user({
      id: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c",
      email: "m@example.com",
      roles: ["member"],
    });
    await withApp(member, async (app) => {
      expect(await refusal(send(app, "GET", "/api/v1/platform/apis?limit=-1"))).toEqual([400, "bad_request", []]);
      expect((await error(send(app, "GET", "/api/v1/platform/apis/nope/revisions?limit=x"))).slice(0, 2)).toEqual([
        400,
        "bad_request",
      ]);
      expect(await refusal(send(app, "DELETE", "/api/v1/platform/apis/nope?mode=burn"))).toEqual([400, "bad_request", []]);
      expect(await refusal(send(app, "POST", "/api/v1/platform/apis", { slug: "x" }))).toEqual([400, "invalid_body", []]);
      expect(
        await refusal(send(app, "PUT", "/api/v1/platform/apis/nope", '{"spec":{"title":"T","fields":{}},"revision":1.0}')),
      ).toEqual([400, "invalid_body", []]);
      expect((await error(send(app, "POST", "/api/v1/platform/apis/_validate", { slug: "x" }))).slice(0, 2)).toEqual([
        400,
        "invalid_body",
      ]);
      // A path that does not decode answers before `may_read`.
      for (const path of ["/api/v1/platform/apis/%FF", "/api/v1/platform/apis/%FF/types.ts", "/api/v1/platform/apis/%FF/revisions"]) {
        expect(await refusal(send(app, "GET", path))).toEqual([400, "bad_request", []]);
      }
      // Extractors that succeed leave the permission to answer.
      expect((await send(app, "GET", "/api/v1/platform/apis?limit=1")).status).toBe(403);
      expect((await send(app, "GET", "/api/v1/platform/apis/nope/types.ts")).status).toBe(403);
      expect((await send(app, "DELETE", "/api/v1/platform/apis/nope?mode=purge")).status).toBe(403);
      expect((await send(app, "PUT", "/api/v1/platform/apis/nope", { spec: SIMPLE })).status).toBe(403);
    });
    await withApp(admin, async (app) => {
      // `revisions` looks the API up before it reads the cursor; `update` reads its body before the lookup.
      const bad = Buffer.from('"x"').toString("base64url");
      expect(await error(send(app, "GET", `/api/v1/platform/apis/nope/revisions?cursor=${bad}`))).toEqual([
        404,
        "not_found",
        "api not found",
      ]);
      expect((await error(send(app, "PUT", "/api/v1/platform/apis/nope", { note: "x" }))).slice(0, 2)).toEqual([
        400,
        "invalid_body",
      ]);
      expect((await send(app, "DELETE", "/api/v1/platform/apis/nope?mode=purge&other=1")).status).toBe(404);
    });
  });

  test("permissions", async () => {
    const member = Actor.user({
      id: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c",
      email: "m@example.com",
      roles: ["member"],
    });
    await withApp(member, async (app) => {
      const denied = await send(app, "GET", "/api/v1/platform/apis/things");
      expect(denied.status).toBe(403);
      expect(((await denied.json()) as ErrorJson).error.message).toBe("missing permission x.things:read");
      const purge = await send(app, "DELETE", "/api/v1/platform/apis/things?mode=purge");
      expect(((await purge.json()) as ErrorJson).error.message).toBe("missing permission platform:admin");
    });
  });
});
