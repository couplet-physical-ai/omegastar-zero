import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Actor, Config, type OpenApi, serializeOpenApi, VERSION } from "../../core/index.ts";
import { fixedAuthenticator, moduleApp, TempDb, testState } from "../../core/testing.ts";
import { AgentCall, ID, isAgentCall, isService, modules, openapi, routes, spec } from "./index.ts";

const GOLDEN = join(import.meta.dir, "../../../../tests/parity/golden");
const METHODS = ["get", "put", "post", "delete", "patch"] as const;

const manifest = (id: string, name: string) => ({ id, name, version: "0.1.0", runtime: { image: `x/${id}:1` } });

/** An error body's message: the library's text, so only that there is one is checked. */
function expectMessage(message: unknown, label: string): void {
  expect(typeof message, label).toBe("string");
  expect((message as string).length, label).toBeGreaterThan(0);
}

const admin = Actor.user({ id: "0190a5c4-0000-7000-8000-000000000001", email: "a@example.com", roles: ["admin"] });
const MEMBER = Actor.user({
  id: "0190a5c4-0000-7000-8000-000000000002",
  email: "m@example.com",
  roles: ["member", "services:read"],
});

describe("services module", () => {
  test("the static operations are the golden document", async () => {
    const golden = (await Bun.file(join(GOLDEN, "openapi-services.json")).json()) as OpenApi;
    const ours = spec().openapi();
    expect(ours.info.version).toBe(VERSION);
    ours.info.version = golden.info.version;
    expect(ours).toEqual(golden);
    // a fresh copy each time
    ours.paths = {};
    expect(Object.keys(spec().openapi().paths).length).toBeGreaterThan(0);
  });

  test("every operation has a route and every services route an operation", () => {
    const app = routes(testState([]));
    const registered = new Set(
      app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method} ${r.path.replace(/:(\w+)/g, "{$1}")}`),
    );
    const documented = new Set<string>();
    for (const [path, item] of Object.entries(spec().openapi().paths)) {
      for (const method of METHODS) {
        if ((item as Record<string, unknown>)[method] !== undefined) documented.add(`${method.toUpperCase()} ${path}`);
      }
    }
    for (const op of documented) expect(registered.has(op), op).toBe(true);
    for (const r of registered) {
      if (r.includes(" /api/v1/services")) expect(documented.has(r), r).toBe(true);
    }
    expect(registered.has("GET /.well-known/jwks.json")).toBe(true);
    expect(app.routes.some((r) => r.method === "ALL" && r.path.startsWith("/modules/:id/ui/"))).toBe(true);
  });

  test("static segments win and other methods answer 405 as axum does", async () => {
    const state = testState([spec()], { authenticator: fixedAuthenticator(admin) });
    const app = moduleApp(state);
    for (const [method, path, allow] of [
      ["PUT", "/api/v1/services/catalog", "GET,HEAD"],
      ["DELETE", "/api/v1/services/backups", "GET,HEAD"],
      ["DELETE", "/api/v1/services", "GET,HEAD,POST"],
      ["POST", "/api/v1/services/x", "GET,HEAD,PUT,PATCH,DELETE"],
      ["GET", "/api/v1/services/x/backups", "POST"],
      ["GET", "/api/v1/services/x/secrets/k", "PUT,DELETE"],
      ["POST", "/.well-known/jwks.json", "GET,HEAD"],
    ] as const) {
      const res = await app.request(path, { method });
      expect(res.status, `${method} ${path}`).toBe(405);
      expect(res.headers.get("allow")).toBe(allow);
      expect(await res.text()).toBe("");
    }
    // the catalog route is GET's, not `services.get` of a module named "catalog"
    const listed = await app.request("/api/v1/services/catalog");
    expect(listed.status).toBe(503);
  });

  test("query rejections come before the permission check, as axum's extractors", async () => {
    const anonymous = moduleApp(testState([spec()]));
    const member = moduleApp(testState([spec()], { authenticator: fixedAuthenticator(MEMBER) }));
    // Like axum's `Query`, this rejects values that are not `u32` or `bool` (negative, nonnumeric, empty, too large),
    // as well as repeated keys, whatever their values.
    // All callers get 400 `bad_request` for these rejections.
    for (const [method, path] of [
      ["GET", "/api/v1/services/x/logs?lines=-1"],
      ["GET", "/api/v1/services/x/logs?lines=abc"],
      ["GET", "/api/v1/services/x/logs?lines="],
      ["GET", "/api/v1/services/x/logs?lines=4294967296"],
      ["GET", "/api/v1/services/x/logs?lines=1&lines=2"],
      ["GET", "/api/v1/services/x/logs?lines=1&lines=abc"],
      ["GET", "/api/v1/services/x/logs?lines=abc&lines=1"],
      ["DELETE", "/api/v1/services/x?purge=yes"],
      ["DELETE", "/api/v1/services/x?purge=true&purge=true"],
      ["GET", "/api/v1/services/backups?module=a&module=b"],
    ] as const) {
      for (const app of [anonymous, member]) {
        const res = await app.request(path, { method });
        expect(res.status, `${method} ${path}`).toBe(400);
        const error = ((await res.json()) as { error: { code: string; message: string; fields?: object } }).error;
        expect(error.code, `${method} ${path}`).toBe("bad_request");
        expect(Object.keys(error.fields ?? {}), `${method} ${path}`).toEqual([]);
        expectMessage(error.message, `${method} ${path}`);
      }
    }
    // A query that parses reaches the permission check: 401 signed out, 403 without services:admin.
    for (const [method, path] of [
      ["GET", "/api/v1/services/x/logs?lines=5&other=1&other=2"],
      ["GET", "/api/v1/services/x/logs?lines=%2B5"],
      ["DELETE", "/api/v1/services/x?purge=false"],
      ["GET", "/api/v1/services/backups?module=a"],
    ] as const) {
      expect((await anonymous.request(path, { method })).status, `${method} ${path}`).toBe(401);
      expect((await member.request(path, { method })).status, `${method} ${path}`).toBe(403);
    }
  });

  test("path and body rejections come before the permission check, the body's own checks after it", async () => {
    const member = moduleApp(testState([spec()], { authenticator: fixedAuthenticator(MEMBER) }));
    // `Path` runs before the handler's `require`: invalid UTF-8 in a parameter is 400 for anyone.
    for (const [method, path, key] of [
      ["GET", "/api/v1/services/%FF", "id"],
      ["PUT", "/api/v1/services/%FF", "id"],
      ["PATCH", "/api/v1/services/%FF", "id"],
      ["DELETE", "/api/v1/services/%FF", "id"],
      ["GET", "/api/v1/services/%FF/logs", "id"],
      ["POST", "/api/v1/services/%FF/backups", "id"],
      ["POST", "/api/v1/services/%FF/restore", "id"],
      ["DELETE", "/api/v1/services/x/backups/%FF", "file"],
      ["PUT", "/api/v1/services/x/secrets/%FF", "name"],
      ["DELETE", "/api/v1/services/%FF/secrets/k", "id"],
    ] as const) {
      const res = await member.request(path, { method });
      expect(res.status, `${method} ${path}`).toBe(400);
      const error = ((await res.json()) as { error: { message: string } }).error;
      expect(error.message, `${method} ${path}`).toBe(`Invalid URL: Invalid UTF-8 in \`${key}\``);
    }
    // `Bytes` runs before it too: a body over the 2 MiB limit is 413 for anyone.
    const big = new Uint8Array(2 * 1024 * 1024 + 1);
    for (const [method, path] of [
      ["POST", "/api/v1/services"],
      ["PUT", "/api/v1/services/x"],
      ["PATCH", "/api/v1/services/x"],
      ["PUT", "/api/v1/services/x/secrets/k"],
      ["POST", "/api/v1/services/x/restore"],
    ] as const) {
      const res = await member.request(path, { method, body: big });
      expect(res.status, `${method} ${path}`).toBe(413);
      // A body that is not JSON is the handler's own check, after `require`: 403.
      expect((await member.request(path, { method, body: "{" })).status, `${method} ${path}`).toBe(403);
    }
    // For an admin, the body is read before any lookup. A bad body is 400 before the database is asked.
    // The module's own texts are checked: `send {"enabled": true|false}` whole and restore's
    // `send {"file": …}: ` prefix.
    const app = moduleApp(testState([spec()], { authenticator: fixedAuthenticator(admin) }));
    const RESTORE = 'send {"file": "<name services.backup answered>"}: ';
    for (const [method, path, body, own] of [
      ["POST", "/api/v1/services", '{"source": 3}', null],
      ["PUT", "/api/v1/services/nobody", '{"source": 3}', null],
      ["PATCH", "/api/v1/services/nobody", '{"enabled": "yes"}', null],
      ["PATCH", "/api/v1/services/nobody", "{}", null],
      ["PATCH", "/api/v1/services/nobody", '{"enabled": null}', null],
      ["PATCH", "/api/v1/services/nobody", "", { exact: 'send {"enabled": true|false}' }],
      ["PUT", "/api/v1/services/nobody/secrets/k", '{"value": 1}', null],
      ["PUT", "/api/v1/services/nobody/secrets/k", '{"value": "x"} 1', null],
      ["POST", "/api/v1/services/nobody/restore", "{}", { prefix: RESTORE }],
      ["POST", "/api/v1/services/nobody/restore", "", { prefix: RESTORE }],
    ] as const) {
      const label = `${method} ${path} ${body}`;
      const res = await app.request(path, { method, body });
      const error = ((await res.json()) as { error: { code: string; message: string; fields?: object } }).error;
      expect([res.status, error.code], label).toEqual([400, "invalid_body"]);
      expect(Object.keys(error.fields ?? {}), label).toEqual([]);
      expectMessage(error.message, label);
      if (own !== null && "exact" in own) expect(error.message, label).toBe(own.exact);
      if (own !== null && "prefix" in own) {
        expect(error.message.startsWith(own.prefix), label).toBe(true);
        expect(error.message.length, label).toBeGreaterThan(own.prefix.length);
      }
    }
    // A parsed body proceeds to the operation's own checks. Unknown fields are ignored, `null` means an absent
    // `Option`, and empty values use the default.
    // The checks cover the database (503 here), the backup file (404), and the body's fields (400).
    for (const [method, path, body, status, code] of [
      ["POST", "/api/v1/services", '{"manifest": null, "source": null, "other": 1}', 400, "manifest_or_source"],
      ["POST", "/api/v1/services", "", 400, "manifest_or_source"],
      ["PATCH", "/api/v1/services/nobody", '{"enabled": true, "other": 1}', 503, "not_ready"],
      ["PATCH", "/api/v1/services/nobody", "[false]", 503, "not_ready"],
      ["PUT", "/api/v1/services/nobody/secrets/k", "", 503, "not_ready"],
      ["POST", "/api/v1/services/nobody/restore", '{"file": "nobody-1.dump"}', 404, "not_found"],
    ] as const) {
      const res = await app.request(path, { method, body });
      const error = ((await res.json()) as { error: { code: string } }).error;
      expect([res.status, error.code], `${method} ${path} ${body}`).toEqual([status, code]);
    }
  });

  test("agent calls are marked by the MCP server's env", async () => {
    const { Hono } = await import("hono");
    const app = new Hono();
    app.get("/", (c) => c.text(String(isAgentCall(c as never))));
    expect(await (await app.request("/")).text()).toBe("false");
    expect(await (await app.request("/", undefined, { agentCall: true })).text()).toBe("true");
    expect(AgentCall as symbol).toBe(Symbol.for("omz.agentCall"));
  });

  test("backups are listed newest first from the data directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omz-backups-"));
    try {
      const config = Config.default();
      config.dataDir = dir;
      const state = testState([spec()], { config, authenticator: fixedAuthenticator(admin) });
      await mkdir(join(dir, "backups", "tasks"), { recursive: true });
      await mkdir(join(dir, "backups", "Bad"), { recursive: true });
      await writeFile(join(dir, "backups", "tasks", "tasks-20261216T093005000Z.dump"), "abc");
      await writeFile(join(dir, "backups", "tasks", "tasks-20261217T093005120Z.dump"), "abcd");
      await writeFile(join(dir, "backups", "tasks", "notes.txt"), "x");
      await writeFile(join(dir, "backups", "Bad", "Bad-20261217T093005120Z.dump"), "x");
      const app = moduleApp(state);
      const res = await app.request("/api/v1/services/backups");
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(
        JSON.stringify({
          items: [
            { id: "tasks", file: "tasks-20261217T093005120Z.dump", bytes: 4, created_at: "2026-12-17T09:30:05.120Z" },
            { id: "tasks", file: "tasks-20261216T093005000Z.dump", bytes: 3, created_at: "2026-12-16T09:30:05Z" },
          ],
          next_cursor: null,
        }),
      );
      const one = await app.request("/api/v1/services/backups?module=erp");
      expect(await one.json()).toEqual({ items: [], next_cursor: null });
      const twice = await app.request("/api/v1/services/backups?module=a&module=b");
      expect(twice.status).toBe(400);
      const twiceError = ((await twice.json()) as { error: { code: string; message: string; fields?: object } }).error;
      expect(Object.keys(twiceError.fields ?? {})).toEqual([]);
      expect(twiceError.code).toBe("bad_request");
      expectMessage(twiceError.message, "module twice");
      const missing = await app.request("/api/v1/services/tasks/restore", { method: "POST", body: "" });
      expect(missing.status).toBe(400);
      const missingError = ((await missing.json()) as { error: { code: string; message: string; fields?: object } }).error;
      expect(Object.keys(missingError.fields ?? {})).toEqual([]);
      expect(missingError.code).toBe("invalid_body");
      expect(missingError.message.startsWith('send {"file": "<name services.backup answered>"}: ')).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("enabled service modules join the module list and the API description", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const state = testState([spec()], { authenticator: fixedAuthenticator(admin) });
    expect(await modules(state)).toEqual([]);
    expect(await isService(state, "hello")).toBe(false);
    expect((await openapi(state)).paths).toEqual({});
    await state.attachDb(await temp.connect());
    try {
      const golden = (await Bun.file(join(GOLDEN, "openapi.json")).json()) as OpenApi;
      const schemas = golden.components?.schemas as Record<string, unknown>;
      const stored = {
        openapi: "3.1.0",
        info: { title: "Hello", version: "0.1.0" },
        paths: { "/api/v1/hello/greetings": golden.paths["/api/v1/hello/greetings"] },
        components: {
          schemas: Object.fromEntries(Object.entries(schemas).filter(([name]) => name.startsWith("hello."))),
        },
        tags: [{ name: "hello", description: "Hello" }],
      };
      const sql = state.db().pool();
      for (const [id, name, port, enabled] of [
        ["hello", "Hello", 17501, true],
        ["quiet", "Quiet", 17502, false],
      ] as const) {
        await sql.unsafe(
          "INSERT INTO omz.services_modules (id, name, version, manifest, source, port, enabled, openapi) " +
            "VALUES ($1, $2, '0.1.0', $3, $4, $5, $6, $7)",
          [
            id,
            name,
            sql.json(manifest(id, name)) as never,
            sql.json({ kind: "inline" }) as never,
            port,
            enabled,
            sql.json({ ...stored, paths: { [`/api/v1/${id}/greetings`]: stored.paths["/api/v1/hello/greetings"] } } as never) as never,
          ],
        );
      }
      expect(await modules(state)).toEqual([
        { id: "hello", name: "Hello", enabled: true },
        { id: "quiet", name: "Quiet", enabled: false },
      ]);
      expect(await isService(state, "hello")).toBe(true);
      expect(await isService(state, "nope")).toBe(false);
      const merged = await openapi(state);
      expect(merged.info).toEqual({ title: "", version: "" });
      expect(Object.keys(merged.paths)).toEqual(["/api/v1/hello/greetings"]);
      expect(merged.paths["/api/v1/hello/greetings"]).toEqual(golden.paths["/api/v1/hello/greetings"]!);
      expect(merged.components?.schemas as unknown).toEqual(stored.components.schemas);
      expect(merged.tags).toEqual([{ name: "hello", description: "Hello" }]);
      // A document is parsed once and kept until its text changes; every read gives the same description.
      expect(serializeOpenApi(await openapi(state))).toBe(serializeOpenApi(merged));
      const renamed = { ...stored, paths: { "/api/v1/hello/hi": stored.paths["/api/v1/hello/greetings"] } };
      await sql.unsafe("UPDATE omz.services_modules SET openapi = $2 WHERE id = $1", [
        "hello",
        sql.json(renamed as never) as never,
      ]);
      expect(Object.keys((await openapi(state)).paths)).toEqual(["/api/v1/hello/hi"]);
      await sql.unsafe("UPDATE omz.services_modules SET enabled = true WHERE id = 'quiet'");
      expect(Object.keys((await openapi(state)).paths)).toEqual(["/api/v1/hello/hi", "/api/v1/quiet/greetings"]);
      await sql.unsafe("UPDATE omz.services_modules SET openapi = '{\"paths\": 1}'::jsonb WHERE id = 'hello'");
      expect(Object.keys((await openapi(state)).paths), "a document that does not fit is left out").toEqual([
        "/api/v1/quiet/greetings",
      ]);
      state.module(ID)?.setStateInMemory("disabled");
      expect((await openapi(state)).paths).toEqual({});
    } finally {
      await state.db().close();
      await temp.drop();
    }
  });
});
