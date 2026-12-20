import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Actor, audit, Config, newId, type OpenApi, serializeOpenApi, VERSION } from "../../core/index.ts";
import { fixedAuthenticator, moduleApp, TempDb, testState } from "../../core/testing.ts";
import {
  ADDONS,
  AgentCall,
  eventsRound,
  healthRound,
  ID,
  isAgentCall,
  isService,
  modules,
  openapi,
  routes,
  spec,
  start,
} from "./index.ts";
import { checkAll } from "./install.ts";
import { fakeService, harness, manifest as moduleManifest, rawServer, running, settled } from "./pg/harness.ts";
import * as store from "./store.ts";

const GOLDEN = join(import.meta.dir, "../../../../tests/parity/golden");
const METHODS = ["get", "put", "post", "delete", "patch"] as const;

const manifest = (id: string, name: string) => ({ id, name, version: "0.1.0", runtime: { image: `x/${id}:1` } });

/** An error body's message: the library's text, so only that there is one is checked. */
function expectMessage(message: unknown, label: string): void {
  expect(typeof message, label).toBe("string");
  expect((message as string).length, label).toBeGreaterThan(0);
}

/** Waits until `check` holds, asking every 25 ms for at most 4 seconds (the runner gives a test 5). */
async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = performance.now() + 4000;
  while (!(await check())) {
    if (performance.now() > deadline) throw new Error(`still waiting: ${what}`);
    await Bun.sleep(25);
  }
}

/** A stored service document with one GET operation at `path`. */
const document = (path: string) => ({
  openapi: "3.1.0",
  info: { title: "x", version: "1" },
  paths: { [path]: { get: { operationId: `${path}.get`, responses: { "200": { description: "ok" } } } } },
});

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

  test("an engine's own backups can live in a directory of its own", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omz-backups-"));
    const { register, all } = await import("./engines.ts");
    const before = [...all()];
    try {
      const config = Config.default();
      config.dataDir = join(dir, "data");
      const elsewhere = join(dir, "disk", "kept");
      register({
        id: () => "kept",
        ownBackup: () => ({
          dir: () => Promise.resolve(elsewhere),
          backup: (_state: unknown, file: string) => writeFile(file, "kept bytes"),
          restore: () => Promise.resolve(),
        }),
      } as never);
      const state = testState([spec()], { config, authenticator: fixedAuthenticator(admin) });
      const app = moduleApp(state);
      const made = await app.request("/api/v1/services/kept/backups", { method: "POST" });
      expect(made.status).toBe(201);
      const file = ((await made.json()) as { file: string }).file;
      expect(await Bun.file(join(elsewhere, file)).text()).toBe("kept bytes");
      const listed = (await (await app.request("/api/v1/services/backups")).json()) as { items: { id: string; file: string }[] };
      expect(listed.items.map((item) => [item.id, item.file])).toEqual([["kept", file]]);
    } finally {
      for (const engine of before) register(engine);
      const { find } = await import("./engines.ts");
      if (before.every((engine) => engine.id() !== "kept") && find("kept") !== null) {
        const list = all() as unknown as unknown[];
        list.splice(list.indexOf(find("kept")), 1);
      }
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

  test("the API description is the same object until a stored document changes", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const state = testState([spec()], { authenticator: fixedAuthenticator(admin) });
    await state.attachDb(await temp.connect());
    try {
      const sql = state.db().pool();
      for (const [id, port] of [
        ["alpha", 17511],
        ["beta", 17512],
      ] as const) {
        await sql.unsafe(
          "INSERT INTO omz.services_modules (id, name, version, manifest, source, port, enabled, openapi) " +
            "VALUES ($1, $2, '0.1.0', $3, $4, $5, true, $6)",
          [
            id,
            id,
            sql.json(manifest(id, id)) as never,
            sql.json({ kind: "inline" }) as never,
            port,
            sql.json(document(`/api/v1/${id}/a`) as never) as never,
          ],
        );
      }
      const first = await openapi(state);
      expect(Object.keys(first.paths)).toEqual(["/api/v1/alpha/a", "/api/v1/beta/a"]);
      expect(await openapi(state), "unchanged rows give the same object").toBe(first);

      await sql.unsafe("UPDATE omz.services_modules SET openapi = $2 WHERE id = $1", [
        "alpha",
        sql.json(document("/api/v1/alpha/b") as never) as never,
      ]);
      const changed = await openapi(state);
      expect(changed, "a changed text gives a new object").not.toBe(first);
      expect(Object.keys(changed.paths)).toEqual(["/api/v1/alpha/b", "/api/v1/beta/a"]);
      expect(Object.keys(first.paths), "the earlier object stays as it was").toEqual([
        "/api/v1/alpha/a",
        "/api/v1/beta/a",
      ]);
      expect(await openapi(state)).toBe(changed);

      await sql.unsafe("UPDATE omz.services_modules SET enabled = false WHERE id = 'beta'");
      const removed = await openapi(state);
      expect(removed, "a removed row gives a new object").not.toBe(changed);
      expect(Object.keys(removed.paths)).toEqual(["/api/v1/alpha/b"]);
      expect(await openapi(state)).toBe(removed);

      await sql.unsafe("UPDATE omz.services_modules SET enabled = true WHERE id = 'beta'");
      const added = await openapi(state);
      expect(added, "an added row gives a new object").not.toBe(removed);
      expect(Object.keys(added.paths)).toEqual(["/api/v1/alpha/b", "/api/v1/beta/a"]);
      expect(await openapi(state)).toBe(added);
    } finally {
      await state.db().close();
      await temp.drop();
    }
  });

  // While the host is off (`PATCH /api/modules/services`), its modules get no health checks and no events.
  // Once it is on again, the events waiting at their position go out.
  test("the background rounds skip health checks and events while the host is off", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const raw = rawServer(() => "HTTP/1.1 204 No Content\r\n\r\n");
    const sent = (head: string): number => raw.requests.filter((request) => request.startsWith(head)).length;
    try {
      const pool = h.state.db().pool();
      const subscribed = moduleManifest("hello", { events: { types: ["person.created"], webhook: "/omz/events" } });
      await running(h.state, subscribed, raw.port);
      await audit.record(pool, admin, "people.create", `person:${newId()}`, {});
      await store.setStatus(pool, "hello", "unhealthy", "");
      await settled(h.state);
      h.state.module(ID)?.setStateInMemory("disabled");
      await healthRound(h.state);
      await eventsRound(h.state);
      expect([sent("GET /healthz "), sent("POST /omz/events ")], "nothing while off").toEqual([0, 0]);
      expect(store.rowStatus(await store.get(pool, "hello"))).toBe("unhealthy");
      h.state.module(ID)?.setStateInMemory("enabled");
      await healthRound(h.state);
      expect(store.rowStatus(await store.get(pool, "hello"))).toBe("running");
      await eventsRound(h.state);
      expect([sent("GET /healthz "), sent("POST /omz/events ")], "both once it is on").toEqual([1, 1]);
    } finally {
      raw.stop();
    }
    await temp.drop();
  });

  // Every 30 seconds the health check read each module's whole row, its API document included.
  // It only needs to know whether the document is missing.
  test("health checks read no API document and still fetch a missing one", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const pool = h.state.db().pool();
    const seen: unknown[] = [];
    const big = { info: { title: "big", version: "1" }, openapi: "3.1.0", paths: {}, padding: "x".repeat(1 << 20) };
    await running(h.state, moduleManifest("big"), fakeService("big", seen));
    await store.setOpenapi(pool, "big", big);
    await running(h.state, moduleManifest("hello"), fakeService("hello", seen));
    await store.setStatus(pool, "hello", "unhealthy", "");
    // The pool, keeping every row the round's statements answer.
    const answers: unknown[] = [];
    const recording = new Proxy(pool, {
      get(target, key) {
        if (key === "unsafe") {
          return async (text: string, params?: never[]) => {
            const rows = await target.unsafe(text, params);
            answers.push(...rows);
            return rows;
          };
        }
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const spy = spyOn(h.state.db(), "pool").mockReturnValue(recording);
    try {
      await checkAll(h.state);
    } finally {
      spy.mockRestore();
    }
    expect(answers.length, "the round read the rows").toBeGreaterThan(0);
    expect(JSON.stringify(answers).length, "the API documents stay in the database").toBeLessThan(10_000);
    const hello = await store.get(pool, "hello");
    expect([store.rowStatus(hello), hello.openapi === null], "a missing document is fetched").toEqual([
      "running",
      false,
    ]);
    expect((await store.get(pool, "big")).openapi, "a stored document is kept").toEqual(big);
    await temp.drop();
  });

  // A row that does not decode made every round fail, so no module got health checks or events.
  test("a row that does not decode leaves the other modules' rounds going", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const raw = rawServer(() => "HTTP/1.1 204 No Content\r\n\r\n");
    try {
      const pool = h.state.db().pool();
      const subscribed = moduleManifest("hello", { events: { types: ["person.created"], webhook: "/omz/events" } });
      await running(h.state, subscribed, raw.port);
      await running(h.state, moduleManifest("aaold"), raw.port + 1);
      await pool.unsafe("UPDATE omz.services_modules SET manifest = manifest || '{\"runtime\": 1}' WHERE id = 'aaold'");
      await audit.record(pool, admin, "people.create", `person:${newId()}`, {});
      await settled(h.state);
      await eventsRound(h.state);
      expect(raw.requests.filter((request) => request.startsWith("POST /omz/events ")).length).toBe(1);
    } finally {
      raw.stop();
    }
    await temp.drop();
  });

  // The first rounds waited for the add-ons to follow the catalog: an image pull, a restart and a health wait.
  // The move also went without an audit entry.
  test("add-ons follow the catalog apart from the rounds and the audit log has the move", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const raw = rawServer(() => "HTTP/1.1 204 No Content\r\n\r\n");
    // A k3s that answers once the test lets it, and then fails: reading the add-on's image hangs until then.
    const go = join(h.data, "go");
    const k3s = join(h.data, "k3s");
    writeFileSync(k3s, `#!/bin/sh\nwhile [ ! -f '${go}' ]; do sleep 0.05; done\nexit 1\n`);
    chmodSync(k3s, 0o755);
    h.state.config().runtime.k3s = k3s;
    try {
      const pool = h.state.db().pool();
      const pin = ADDONS[0]?.image ?? "";
      const older = `${pin.slice(0, pin.lastIndexOf(":"))}:0.0.1`;
      const procure = moduleManifest("procure", { events: null });
      await store.save(pool, procure, store.Source.Image(older), raw.port + 1, null);
      await store.setStatus(pool, "procure", "running", "");
      const subscribed = moduleManifest("hello", { events: { types: ["person.created"], webhook: "/omz/events" } });
      await running(h.state, subscribed, raw.port);
      await audit.record(pool, admin, "people.create", `person:${newId()}`, {});
      await settled(h.state);
      const moves = async (): Promise<Record<string, unknown>[]> =>
        await pool.unsafe(
          "SELECT actor_kind, actor_id, target, data FROM omz.audit_log WHERE action = 'modules.update'",
        );
      start(h.state);
      await until(() => raw.requests.some((request) => request.startsWith("POST /omz/events ")), "the event");
      expect(await moves(), "the add-on is still being read").toEqual([]);
      writeFileSync(go, "");
      await until(async () => (await moves()).length > 0, "the audit entry");
      expect(await moves()).toEqual([
        {
          actor_kind: "system",
          actor_id: null,
          target: "module:procure",
          data: { kind: "service", version: "1.0.0", outcome: "failed", error: "service_runtime_failed" },
        },
      ]);
    } finally {
      writeFileSync(go, "");
      h.state.startDrain();
      raw.stop();
    }
    await temp.drop();
  });
});
