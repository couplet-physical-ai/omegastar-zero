import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import {
  Actor,
  type AppState,
  deserializeJsonText,
  jsonText,
  type ModuleSpec,
  type OmzEnv,
  SerdeError,
} from "../../../core/index.ts";
import { fixedAuthenticator, moduleApp, TempDb, testState } from "../../../core/testing.ts";
import { MIGRATOR } from "../migrations/index.ts";
import * as records from "./http.ts";
import * as manage from "./manage.ts";

function platform(): ModuleSpec {
  return {
    id: "platform",
    name: "Platform",
    defaultEnabled: true,
    migrations: MIGRATOR,
    routes: (state: AppState) => {
      const app = new Hono<OmzEnv>();
      app.post("/api/v1/platform/apis", (c) => manage.create(c, state));
      app.get("/api/v1/x/:slug", (c) => records.list(c, state));
      app.post("/api/v1/x/:slug", (c) => records.create(c, state));
      app.post("/api/v1/x/:slug/_query", (c) => records.query(c, state));
      app.post("/api/v1/x/:slug/_batch", (c) => records.batch(c, state));
      app.get("/api/v1/x/:slug/:id", (c) => records.get(c, state));
      app.patch("/api/v1/x/:slug/:id", (c) => records.update(c, state));
      app.delete("/api/v1/x/:slug/:id", (c) => records.del(c, state));
      return app;
    },
    openapi: () => ({}) as never,
  };
}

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

/// A record body read by core's serde layer as axum's `Json<Map<String, Value>>`: the map, or `refused`.
function readMap(text: string): unknown {
  try {
    return deserializeJsonText(text, records.MapSchema, { paths: true });
  } catch (thrown) {
    if (thrown instanceof SerdeError) return "refused";
    throw thrown;
  }
}
type Row = { id: string; name: string; qty: number | null };

const admin = Actor.user({ id: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b", email: "a@example.com", roles: ["admin"] });
const SPEC = {
  title: "Things",
  description: "",
  fields: { name: { type: "string", required: true }, qty: { type: "integer" } },
};

describe("record routes", () => {
  test("map bodies refuse anything but an object", () => {
    expect(readMap("[1]")).toBe("refused");
    expect(readMap("null")).toBe("refused");
    expect(Object.keys(readMap('{"b":1,"a":2}') as object)).toEqual(["a", "b"]);
    // A number is no map; inside a map numbers are kept as they are.
    for (const text of ["1.0", "1.5", "1e21", "12345678901234567890", "-3"]) {
      expect(readMap(text)).toBe("refused");
    }
    expect(jsonText(readMap('{"b":1.0,"a":9007199254740993}'))).toBe('{"a":9007199254740993,"b":1.0}');
    // A repeated key keeps its last value, as `Map::insert` does.
    expect(readMap('{"a":1,"a":2}')).toEqual({ a: 2 });
  });

  test("create, read, list, query, update, delete and batch", async () => {
    await withApp(admin, async (app) => {
      expect((await send(app, "POST", "/api/v1/platform/apis", { slug: "things", spec: SPEC })).status).toBe(201);

      const created = await send(app, "POST", "/api/v1/x/things", { name: "a", qty: 1 });
      expect(created.status).toBe(201);
      const row = (await created.json()) as Row;
      expect(row).toMatchObject({ name: "a", qty: 1 });

      const got = await send(app, "GET", `/api/v1/x/things/${row.id}`);
      expect(((await got.json()) as Row).id).toBe(row.id);

      const badId = await send(app, "GET", "/api/v1/x/things/nope");
      expect(badId.status).toBe(400);
      expect(((await badId.json()) as ErrorJson).error.code).toBe("invalid_id");

      expect(await refusal(send(app, "POST", "/api/v1/x/things", "[1]"))).toEqual([400, "invalid_body", []]);

      await send(app, "POST", "/api/v1/x/things", { name: "b", qty: 2 });
      const filtered = (await (await send(app, "GET", "/api/v1/x/things?qty=2")).json()) as { items: Row[] };
      expect(filtered.items.map((r) => r.name)).toEqual(["b"]);

      const unknown = await send(app, "GET", "/api/v1/x/things?nope=1");
      expect(unknown.status).toBe(400);

      const queried = (await (
        await send(app, "POST", "/api/v1/x/things/_query", { where: [{ field: "name", op: "eq", value: "a" }] })
      ).json()) as { items: Row[]; next_cursor: null };
      expect(queried.items.map((r) => r.id)).toEqual([row.id]);

      const updated = await send(app, "PATCH", `/api/v1/x/things/${row.id}`, { qty: 5 });
      expect(((await updated.json()) as Row).qty).toBe(5);

      const batch = await send(app, "POST", "/api/v1/x/things/_batch", {
        ops: [
          { op: "create", data: { name: "c" }, ref: "c" },
          { op: "update", id: "$ref:c", patch: { qty: 3 } },
        ],
      });
      expect(batch.status).toBe(200);
      const result = (await batch.json()) as { results: { op: string; item: Row }[] };
      expect(result.results.map((r) => r.op)).toEqual(["create", "update"]);
      expect(result.results[1]?.item.qty).toBe(3);

      expect((await send(app, "DELETE", `/api/v1/x/things/${row.id}`)).status).toBe(204);
      expect((await send(app, "GET", `/api/v1/x/things/${row.id}`)).status).toBe(404);
      expect((await send(app, "GET", "/api/v1/x/nope")).status).toBe(404);
    });
  });

  test("record bodies keep serde_json's numbers", async () => {
    const spec = {
      title: "Parts",
      fields: { name: { type: "string" }, qty: { type: "integer" }, price: { type: "number" }, data: { type: "json" } },
      rules: { immutable: ["price"] },
    };
    await withApp(admin, async (app) => {
      expect((await send(app, "POST", "/api/v1/platform/apis", { slug: "parts", spec })).status).toBe(201);
      // `5.0` is a float in a `serde_json::Value`, which an integer field refuses.
      expect(await error(send(app, "POST", "/api/v1/x/parts", '{"name":"a","qty":5.0}'))).toEqual([
        400,
        "invalid_input",
        "qty: must be an integer",
      ]);
      const made = (await (await send(app, "POST", "/api/v1/x/parts", '{"name":"a","qty":5,"price":5}')).json()) as {
        id: string;
      };
      const uri = `/api/v1/x/parts/${made.id}`;
      // The stored `price` reads back as the integer `5`; serde_json's `5 == 5.0` is false, so an immutable
      // field refuses the float and keeps the integer.
      expect(await error(send(app, "PATCH", uri, '{"price":5.0}'))).toEqual([
        409,
        "immutable",
        "price cannot change once set (stored 5)",
      ]);
      expect((await send(app, "PATCH", uri, '{"price":5}')).status).toBe(200);
      // A float the column keeps as a fraction round-trips as serde_json wrote it.
      const half = await send(app, "POST", "/api/v1/x/parts", '{"name":"b","price":2.5,"data":{"n":1.0,"big":18446744073709551615}}');
      const halfText = await half.text();
      expect(halfText).toContain('"price":2.5');
      // A json field keeps the body's number text through jsonb and back: `1.0` stays `1.0`, big integers exact.
      expect(halfText).toContain('"data":{"big":18446744073709551615,"n":1.0}');
      const id = (JSON.parse(halfText) as { id: string }).id;
      expect(await (await send(app, "GET", `/api/v1/x/parts/${id}`)).text()).toBe(halfText);
      // A non-string `id` is named as serde_json writes it.
      expect(await error(send(app, "POST", "/api/v1/x/parts", '{"id":1.0}'))).toEqual([
        400,
        "invalid_input",
        "id: must be a UUID, not 1.0",
      ]);
      // A batch's `data` and `patch` are `serde_json::Value`s too.
      const batch = await send(
        app,
        "POST",
        "/api/v1/x/parts/_batch",
        '{"ops":[{"op":"update","id":"' + made.id + '","patch":{"price":5.0}}]}',
      );
      expect(await error(batch)).toEqual([409, "immutable", "ops[0]: price cannot change once set (stored 5)"]);
    });
  });

  test("lists read every query parameter, the last of a repeated one", async () => {
    await withApp(admin, async (app) => {
      expect((await send(app, "POST", "/api/v1/platform/apis", { slug: "things", spec: SPEC })).status).toBe(201);
      for (const [name, qty] of [
        ["a", 1],
        ["b", 2],
      ] as const) {
        expect((await send(app, "POST", "/api/v1/x/things", { name, qty })).status).toBe(201);
      }
      const page = (await (await send(app, "GET", "/api/v1/x/things?qty=1&qty=2")).json()) as { items: Row[] };
      expect(page.items.map((r) => r.name)).toEqual(["b"]);
      const limited = (await (await send(app, "GET", "/api/v1/x/things?limit=x&limit=1")).json()) as {
        items: Row[];
        next_cursor: string | null;
      };
      expect(limited.items.map((r) => r.name)).toEqual(["b"]);
      expect(typeof limited.next_cursor).toBe("string");
      const badLimit = await error(send(app, "GET", "/api/v1/x/things?limit=1&limit=-1"));
      expect(badLimit.slice(0, 2)).toEqual([400, "invalid_input"]);
      expect(badLimit[2]).toStartWith("limit: must be a whole number");
      expect(await refusal(send(app, "GET", "/api/v1/x/things?limit=1&limit=-1"))).toEqual([400, "invalid_input", ["limit"]]);
      // Keys and values are percent-decoded, `+` is a space.
      const spaced: unknown = await (await send(app, "GET", "/api/v1/x/things?na%6De=b+")).json();
      expect(spaced).toEqual({ items: [], next_cursor: null });
      const decoded = (await (await send(app, "GET", "/api/v1/x/things?na%6De=%62")).json()) as { items: Row[] };
      expect(decoded.items.map((r) => r.name)).toEqual(["b"]);
    });
  });

  test("the body is read before the permission and the lookups", async () => {
    const member = Actor.user({
      id: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c",
      email: "m@example.com",
      roles: ["member"],
    });
    await withApp(member, async (app) => {
      expect(await refusal(send(app, "POST", "/api/v1/x/nope", "[1]"))).toEqual([400, "invalid_body", []]);
      expect(await refusal(send(app, "PATCH", "/api/v1/x/nope/x", "[1]"))).toEqual([400, "invalid_body", []]);
      expect(await refusal(send(app, "POST", "/api/v1/x/nope/_query", '{"limit":5.0}'))).toEqual([400, "invalid_body", []]);
      expect(await refusal(send(app, "POST", "/api/v1/x/nope/_batch", '{"ops":[{"op":"upsert"}]}'))).toEqual([
        400,
        "invalid_body",
        [],
      ]);
      // So is the path: a slug or id that does not decode answers before the permission.
      expect(await refusal(send(app, "GET", "/api/v1/x/%FF"))).toEqual([400, "bad_request", []]);
      expect(await refusal(send(app, "DELETE", "/api/v1/x/nope/%FF"))).toEqual([400, "bad_request", []]);
      // With a body that reads, the permission comes first.
      expect((await send(app, "POST", "/api/v1/x/nope", { name: "a" })).status).toBe(403);
      expect((await send(app, "POST", "/api/v1/x/nope/_query", {})).status).toBe(403);
    });
    await withApp(admin, async (app) => {
      expect((await error(send(app, "POST", "/api/v1/x/nope", "[1]"))).slice(0, 2)).toEqual([400, "invalid_body"]);
      expect((await error(send(app, "POST", "/api/v1/x/nope/_query", '{"x":1}'))).slice(0, 2)).toEqual([400, "invalid_body"]);
      expect(await error(send(app, "POST", "/api/v1/x/nope", {}))).toEqual([404, "not_found", "api not found"]);
      // `get` looks the API up before it reads the id; `update` and `delete` read the id first.
      expect(await error(send(app, "GET", "/api/v1/x/nope/x"))).toEqual([404, "not_found", "api not found"]);
      const badId = await error(send(app, "PATCH", "/api/v1/x/nope/x", {}));
      expect(badId.slice(0, 2)).toEqual([400, "invalid_id"]);
      expect((await error(send(app, "DELETE", "/api/v1/x/nope/x"))).slice(0, 2)).toEqual([400, "invalid_id"]);
    });
  });

  test("record permissions", async () => {
    const member = Actor.user({
      id: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c",
      email: "m@example.com",
      roles: ["member"],
    });
    await withApp(member, async (app) => {
      const denied = await send(app, "POST", "/api/v1/x/things", { name: "a" });
      expect(denied.status).toBe(403);
      expect(((await denied.json()) as ErrorJson).error.message).toBe("missing permission x.things:write");
    });
  });
});
