// PostgreSQL tests for install, update, operation, secret, and catalog behavior.
// `ports_prefer_the_manifest_and_skip_taken_ones` (no database) lives in `../install.test.ts`.
// Shared helpers come from `./harness.ts`.

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import postgres from "postgres";

import {
  Actor,
  AppState,
  BadScheme,
  Config,
  ModuleState,
  OmzError,
  type OmzEnv,
  USER_AGENT,
} from "../../../core/index.ts";
import { fixedAuthenticator } from "../../../core/testing.ts";
import { me, withdraw } from "../../identity/index.ts";
import { serverUrl, roleName, serviceUrl } from "../database.ts";
import { announce, isService, type Listed, modules, setState } from "../index.ts";
import * as install from "../install.ts";
import { defaultInstallBody, type InstallBody, Purge } from "../install.ts";
import { type Manifest, serializeManifest } from "../manifest.ts";
import * as store from "../store.ts";
import {
  ADA,
  ADMIN_USER,
  audited,
  call,
  fakeService,
  harness,
  listen,
  manifest,
  rawServer,
  running,
} from "./harness.ts";

/**
 * `request` is a GET of `path` on `127.0.0.1:<port>` with the client's `user-agent` and no body. The other header
 * lines and their order are the HTTP library's.
 */
/**
 * A server state with no database, for tests that never reach one.
 * Creating and dropping a database forces a checkpoint of the whole PostgreSQL cluster.
 * On a busy machine, that takes seconds.
 */
function withoutDatabase(): AppState {
  return new AppState(Config.default(), [], fixedAuthenticator(Actor.anonymous()));
}

/** The row a finished install leaves for `made` on `port`, as `running` stores it. */
function runningRow(made: Manifest, port: number): store.Row {
  const now = new Date().toISOString();
  return {
    id: made.id,
    manifest: made,
    source: store.Source.Inline,
    port,
    enabled: true,
    status: "running",
    detail: "",
    openapi: null,
    db_role: null,
    service_user: null,
    token_key: null,
    events_cursor: null,
    events_position: null,
    installed_at: now,
    updated_at: now,
  };
}

function expectGet(request: string | undefined, path: string, port: number): void {
  const text = request ?? "";
  const cut = text.indexOf("\r\n\r\n");
  const [line, ...fields] = text.slice(0, cut).split("\r\n");
  expect(line).toBe(`GET ${path} HTTP/1.1`);
  expect(text.slice(cut + 4)).toBe("");
  const headers = fields.map((field) => {
    const colon = field.indexOf(":");
    return [field.slice(0, colon).toLowerCase(), field.slice(colon + 1).trim()];
  });
  const values = (name: string): string[] => headers.filter(([n]) => n === name).map(([, v]) => v ?? "");
  expect(values("host")).toEqual([`127.0.0.1:${port}`]);
  expect(values("user-agent")).toEqual([USER_AGENT]);
  expect(values("content-length").filter((v) => v !== "0")).toEqual([]);
  expect(values("transfer-encoding")).toEqual([]);
}

/** The one note of `notes`, which starts with `prefix` and goes on with a message. */
function note(notes: string[] | string | null, prefix: string): void {
  const text = Array.isArray(notes) ? (notes.length === 1 ? notes[0] : undefined) : notes;
  expect(typeof text).toBe("string");
  expect(text?.startsWith(prefix)).toBe(true);
  expect(text?.length ?? 0).toBeGreaterThan(prefix.length);
}

/** Runs `work`, which must fail, and answers its error as the server would (`unwrap_err`). */
async function failure(work: Promise<unknown>): Promise<OmzError> {
  try {
    await work;
  } catch (error) {
    return OmzError.from(error);
  }
  throw new Error("expected an error, got a value");
}

/** One value of the first row of `text` (`sqlx::query_scalar(..).fetch_one`). */
async function scalar<T>(sql: postgres.Sql, text: string, params: unknown[] = []): Promise<T> {
  const rows = await sql.unsafe(text, params as never[]);
  const row = rows[0];
  if (row === undefined) throw new Error(`no row from ${text}`);
  return Object.values(row)[0] as T;
}

/** `body["error"]["code"]` of an answer. */
function code(body: unknown): unknown {
  return (body as { error?: { code?: unknown } } | null)?.error?.code;
}

/** The catalog's `(id, installed)` pairs. */
function installed(body: unknown): [unknown, unknown][] {
  return (body as { items: Record<string, unknown>[] }).items.map((entry) => [entry["id"], entry["installed"]]);
}

/** An install body naming a manifest URL. */
function from(source: string): InstallBody {
  return { manifest: null, source };
}

/** A raw `200 OK` answer with `body`. */
function ok(body: string): string {
  return `HTTP/1.1 200 OK\r\ncontent-length: ${body.length}\r\n\r\n${body}`;
}

describe("services install (PostgreSQL)", () => {
  test("install_provisions_then_records_a_failed_deploy_and_purge_cleans_up", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const pool = h.state.db().pool();
    const wanted = manifest("zzinstall", { database: true });
    const body = (): InstallBody => ({ manifest: structuredClone(wanted), source: null });
    const error = await failure(install.install(h.state, body()));
    const row = await store.get(pool, "zzinstall");
    expect(store.rowStatus(row)).toBe("failed");
    expect(row.detail).toBe(error.message);
    const database = await scalar<string>(pool, "SELECT current_database()");
    const role = roleName("zzinstall", database);
    expect(store.rowAccess(row)).toEqual({ kind: "own", role });
    const password = await store.secret(h.state, "zzinstall", store.DB_PASSWORD);
    expect(password).not.toBeNull();
    const server = serverUrl(h.state);
    const url = serviceUrl(server, "zzinstall", store.rowAccess(row)!, password!, []);
    expect(url).not.toBeNull();
    const own = postgres(url!.href, { max: 1, onnotice: () => {}, connect_timeout: 10 });
    try {
      await own.unsafe("CREATE TABLE greetings (id int)");
      const schema = await scalar<string>(
        own,
        "SELECT table_schema::text FROM information_schema.tables WHERE table_name = 'greetings'",
      );
      expect(schema).toBe("zzinstall");
      let refused = false;
      try {
        await own.unsafe("SELECT * FROM omz.settings");
      } catch {
        refused = true;
      }
      expect(refused, "a service cannot read the server's tables").toBe(true);
    } finally {
      await own.end({ timeout: 5 });
    }
    await install.remove(h.state, "zzinstall", Purge.Data);
    await temp.drop();
  });

  test("install_refuses_taken_ids_and_mixed_bodies", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const wanted = manifest("zzinstall", {});
    const body = (): InstallBody => ({ manifest: structuredClone(wanted), source: null });
    await failure(install.install(h.state, body()));
    const again = await failure(install.install(h.state, body()));
    expect(again.body().error.code).toBe("module_exists");
    const taken: InstallBody = { manifest: { ...structuredClone(wanted), id: "people" }, source: null };
    expect((await failure(install.install(h.state, taken))).status()).toBe(422);
    const both: InstallBody = { manifest: structuredClone(wanted), source: "x" };
    expect((await failure(install.install(h.state, both))).body().error.code).toBe("manifest_or_source");
    await install.remove(h.state, "zzinstall", Purge.Data);
    await temp.drop();
  });

  test("reinstalls_keep_data_until_purged", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const pool = h.state.db().pool();
    const wanted = manifest("zzinstall", { database: true });
    const body = (): InstallBody => ({ manifest: structuredClone(wanted), source: null });
    await failure(install.install(h.state, body()));
    const database = await scalar<string>(pool, "SELECT current_database()");
    const role = roleName("zzinstall", database);
    const password = await store.secret(h.state, "zzinstall", store.DB_PASSWORD);
    expect(password).not.toBeNull();
    const off = await install.setEnabled(h.state, "zzinstall", ModuleState.from(false));
    expect(off.enabled).toBe(false);
    await install.remove(h.state, "zzinstall", Purge.Keep);
    expect(await store.find(pool, "zzinstall")).toBeNull();
    const schemaExists = "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'zzinstall')";
    const kept = await scalar<boolean>(pool, schemaExists);
    expect(kept, "the schema stays without purge").toBe(true);
    expect(await store.secret(h.state, "zzinstall", store.DB_PASSWORD)).toBe(password);
    await failure(install.install(h.state, body()));
    expect(
      await store.secret(h.state, "zzinstall", store.DB_PASSWORD),
      "a reinstall keeps the data's password",
    ).toBe(password);
    await install.remove(h.state, "zzinstall", Purge.Data);
    const gone = await scalar<boolean>(pool, schemaExists);
    expect(gone).toBe(false);
    const roleLeft = await scalar<boolean>(pool, "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)", [
      role,
    ]);
    expect(roleLeft).toBe(false);
    expect(await store.secret(h.state, "zzinstall", store.DB_PASSWORD)).toBeNull();
    await temp.drop();
  });

  test("a_source_that_is_not_a_url_is_read_as_an_image", async () => {
    // Reading the image's manifest fails before any database work, so the test needs no database of its own.
    const body: InstallBody = { manifest: null, source: "Not A/valid image:ref" };
    const error = await failure(install.install(withoutDatabase(), body));
    expect(error.body().error.code, error.message).toBe("service_runtime_failed");
  });

  test("update_reads_the_manifest_again_or_takes_a_new_one", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const pool = h.state.db().pool();
    const wanted = manifest("zzupdate", {});
    const served = serializeManifest(structuredClone(wanted));
    const source = listen(new Hono<OmzEnv>().get("/omz-module.json", (c) => c.json(served)));
    const url = `http://127.0.0.1:${source}/omz-module.json`;
    const fromUrl: InstallBody = { manifest: null, source: url };
    await failure(install.install(h.state, fromUrl));
    let row = await store.get(pool, "zzupdate");
    expect(row.source).toEqual(store.Source.Url(url));
    await failure(install.update(h.state, "zzupdate", defaultInstallBody()));
    const newer: Manifest = { ...structuredClone(wanted), version: "2.0.0" };
    await failure(install.update(h.state, "zzupdate", { manifest: newer, source: null }));
    row = await store.get(pool, "zzupdate");
    expect([row.manifest.version, row.source]).toEqual(["2.0.0", store.Source.Inline]);
    let error = await failure(install.update(h.state, "zzupdate", defaultInstallBody()));
    expect(error.body().error.code).toBe("manifest_or_source");
    const other: Manifest = {
      ...structuredClone(wanted),
      id: "zzother",
      permissions: {},
      roles: {},
      public_paths: [],
    };
    error = await failure(install.update(h.state, "zzupdate", { manifest: other, source: null }));
    expect(error.body().error.code).toBe("invalid_manifest");
    await install.remove(h.state, "zzupdate", Purge.Data);
    await temp.drop();
  });

  test("operations_check_permissions_and_bodies", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const seen: unknown[] = [];
    const port = fakeService("hello", seen);
    await running(h.state, manifest("hello", {}), port);
    const member = "Bearer user:member";
    expect((await call(h.app, "GET", "/api/v1/services", member, null))[0]).toBe(403);
    const [status, , listed] = await call(h.app, "GET", "/api/v1/services", "Bearer user:services:read", null);
    expect(status).toBe(200);
    const first = (listed as { items: Record<string, unknown>[] }).items[0]!;
    expect(first["id"]).toBe("hello");
    expect(first["status"]).toBe("running");
    expect(first["permissions"]).toEqual(["hello:read", "hello:write", "hello:admin", "hello:greet"]);
    for (const [method, uri] of [
      ["POST", "/api/v1/services"],
      ["PUT", "/api/v1/services/hello"],
      ["PATCH", "/api/v1/services/hello"],
      ["DELETE", "/api/v1/services/hello"],
      ["GET", "/api/v1/services/hello/logs"],
    ] as const) {
      const [denied] = await call(h.app, method, uri, "Bearer user:services:read", {});
      expect(denied, `${method} ${uri}`).toBe(403);
    }
    await temp.drop();
  });

  test("operations_refuse_bad_bodies_and_switch_and_remove_modules", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    await running(h.state, manifest("hello", {}), 17998);
    const admin = "Bearer user:admin";
    let [status, , body] = await call(h.app, "POST", "/api/v1/services", admin, { manifest: { id: "x" } });
    expect([status, code(body)]).toEqual([400, "invalid_body"]);
    [status, , body] = await call(h.app, "POST", "/api/v1/services", admin, null);
    expect([status, code(body)]).toEqual([400, "manifest_or_source"]);
    [status, , body] = await call(h.app, "PATCH", "/api/v1/services/hello", admin, null);
    expect([status, code(body)]).toEqual([400, "invalid_body"]);
    [status] = await call(h.app, "GET", "/api/v1/services/nobody", admin, null);
    expect(status).toBe(404);
    const pool = h.state.db().pool();
    await store.setStatus(pool, "hello", "failed", "broken");
    [status, , body] = await call(h.app, "PATCH", "/api/v1/services/hello", admin, { enabled: false });
    expect([status, (body as Record<string, unknown>)["enabled"]]).toEqual([200, false]);
    [status, , body] = await call(h.app, "PUT", "/api/v1/services/hello", admin, null);
    expect([status, code(body)]).toEqual([400, "manifest_or_source"]);
    [status] = await call(h.app, "DELETE", "/api/v1/services/hello?purge=true", admin, null);
    expect(status).toBe(204);
    expect(await store.find(pool, "hello")).toBeNull();
    expect(await modules(h.state)).toEqual([]);
    await temp.drop();
  });

  test("declared_secrets_can_be_replaced", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const pool = h.state.db().pool();
    const wanted = manifest("hello", { secrets: ["SIGNING_KEY"] });
    await store.save(pool, wanted, store.Source.Inline, 17990, null);
    await store.setStatus(pool, "hello", "failed", "");
    const admin = "Bearer user:admin";
    const uri = "/api/v1/services/hello/secrets/SIGNING_KEY";
    let [status] = await call(h.app, "PUT", uri, "Bearer user:services:read", { value: "x" });
    expect(status).toBe(403);
    let view: unknown;
    [status, , view] = await call(h.app, "PUT", uri, admin, { value: "old-key" });
    expect([status, (view as Record<string, unknown>)["id"]]).toEqual([200, "hello"]);
    expect(await store.secret(h.state, "hello", "SIGNING_KEY")).toBe("old-key");
    for (const [path, sent, expected] of [
      ["/api/v1/services/hello/secrets/OTHER", { value: "x" }, "unknown_secret"],
      [uri, { value: "" }, "invalid_secret"],
      [uri, { value: "a\nb" }, "invalid_secret"],
    ] as const) {
      const [refused, , answer] = await call(h.app, "PUT", path, admin, sent);
      expect([refused, code(answer)]).toEqual([400, expected]);
    }
    await store.setStatus(pool, "hello", "running", "");
    const error = await failure(install.setSecret(h.state, "hello", "SIGNING_KEY", "new-key"));
    expect(store.rowStatus(await store.get(pool, "hello")), error.message).toBe("failed");
    expect(
      await store.secret(h.state, "hello", "SIGNING_KEY"),
      "the value is kept even when the restart fails",
    ).toBe("new-key");
    await temp.drop();
  });

  test("the_module_list_and_catalog_show_installed_services", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    await running(h.state, manifest("zzlisted", {}), 17999);
    const expected: Listed[] = [{ id: "zzlisted", name: "Svc", enabled: true }];
    expect(await modules(h.state)).toEqual(expected);
    expect(await isService(h.state, "zzlisted")).toBe(true);
    expect(await isService(h.state, "people")).toBe(false);
    const admin = Actor.user({ id: ADA, email: "ada@example.com", roles: ["admin"] });
    await announce(h.state);
    const held = (await me(h.state, admin)).permissions;
    expect(held.includes("zzlisted:greet"), JSON.stringify(held)).toBe(true);
    expect(held.includes("notify:send"), JSON.stringify(held)).toBe(true);
    withdraw("zzlisted");
    const pool = h.state.db().pool();
    await store.setStatus(pool, "zzlisted", "failed", "");
    const listed = await setState(h.state, "zzlisted", ModuleState.from(false));
    expect(listed).toEqual({ id: "zzlisted", name: "Svc", enabled: false });
    await temp.drop();
  });

  test("the_catalog_lists_add_ons_and_marks_the_installed_ones", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const uri = "/api/v1/services/catalog";
    const [status] = await call(h.app, "GET", uri, "Bearer user:member", null);
    expect(status).toBe(403);
    const admin = "Bearer user:admin";
    const [okStatus, , body] = await call(h.app, "GET", uri, admin, null);
    expect(okStatus).toBe(200);
    expect(installed(body)).toEqual([["procure", false]]);
    const first = (body as { items: Record<string, unknown>[] }).items[0]!;
    expect(first["image"]).toBe("ghcr.io/couplet-physical-ai/omz-procure:0.2.4");
    expect(first["source"]).toBe("openprocure");
    expect(first["revision"]).toBe("3fe9787b3fc8e968ea3e69430a6c44b44b26d29d");
    await running(h.state, manifest("procure", {}), 17998);
    const [, , after] = await call(h.app, "GET", uri, admin, null);
    expect(installed(after)).toEqual([["procure", true]]);
    await temp.drop();
  });

  test("a_set_secret_can_be_unset", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const pool = h.state.db().pool();
    const wanted = manifest("hello", { secrets: ["SIGNING_KEY"] });
    await store.save(pool, wanted, store.Source.Inline, 17991, null);
    await store.setStatus(pool, "hello", "failed", "");
    await store.putSecret(h.state, "hello", "SIGNING_KEY", "mine");
    const uri = "/api/v1/services/hello/secrets/SIGNING_KEY";
    let [status] = await call(h.app, "DELETE", uri, "Bearer user:services:read", null);
    expect(status).toBe(403);
    let body: unknown;
    [status, , body] = await call(h.app, "DELETE", "/api/v1/services/hello/secrets/OTHER", ADMIN_USER, null);
    expect([status, code(body)]).toEqual([400, "unknown_secret"]);
    expect(await store.secret(h.state, "hello", "SIGNING_KEY")).not.toBeNull();
    [status, , body] = await call(h.app, "DELETE", uri, ADMIN_USER, null);
    expect([status, (body as Record<string, unknown>)["id"]]).toEqual([200, "hello"]);
    expect(await store.secret(h.state, "hello", "SIGNING_KEY")).toBeNull();
    expect(await audited(pool, "services.secret_unset")).toEqual([["services:hello", { name: "SIGNING_KEY" }]]);
    await temp.drop();
  });

  // Manifest URLs use `get(url).timeout(FETCH_LIMIT)`. Responses with 4xx or 5xx status are refused.
  // A 4xx/5xx response or reset after connection yields 502 `upstream_error`.
  // A refused connection yields 503 `service_starting`.
  test("manifest_urls_are_fetched_with_a_get", async () => {
    // Reading the manifest comes before any database work, so the test needs no database of its own.
    const h = { state: withoutDatabase() };
    const raw = rawServer((request) =>
      request.startsWith("GET /reset ") ? null : "HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n",
    );
    try {
      const base = `http://127.0.0.1:${raw.port}`;
      const missing = await failure(install.install(h.state, from(`${base}/m.json`)));
      expect([missing.status(), missing.body().error.code]).toEqual([502, "upstream_error"]);
      expectGet(raw.requests[0], "/m.json", raw.port);
      const reset = await failure(install.install(h.state, from(`${base}/reset`)));
      expect([reset.status(), reset.body().error.code]).toEqual([502, "upstream_error"]);
      const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
      const port = closed.port ?? 0;
      await closed.stop(true);
      const refused = await failure(install.install(h.state, from(`http://127.0.0.1:${port}/m.json`)));
      expect([refused.status(), refused.body().error.code]).toEqual([503, "service_starting"]);
    } finally {
      raw.stop();
    }
  });

  // The service's `OpenAPI` document and plugin manifest are fetched with GET requests to their paths.
  // A status note is `HTTP <code> <canonical reason>`, regardless of the service's reason phrase.
  // Otherwise, the note is the client's message: core's `BadScheme` for a redirect to another scheme, a JSON read
  // error, or a manifest parse error.
  test("service_documents_are_read_with_a_get", async () => {
    // Both readers take the module's row and only fetch, so the row is built here and no database is needed.
    const h = { state: withoutDatabase() };
    const replies = new Map<string, string | null>();
    const raw = rawServer((request) => {
      const path = request.slice("GET ".length, request.indexOf(" HTTP/1.1"));
      return replies.has(path) ? (replies.get(path) ?? null) : "HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n";
    });
    try {
      const row = runningRow(manifest("hello", {}), raw.port);
      replies.set("/openapi.json", "HTTP/1.1 404 Gone Fishing\r\ncontent-length: 0\r\n\r\n");
      expect(await install.refreshOpenapi(h.state, row)).toEqual(["/openapi.json answered HTTP 404 Not Found"]);
      expectGet(raw.requests[0], "/openapi.json", raw.port);
      replies.set("/openapi.json", "HTTP/1.1 302 Found\r\nlocation: /moved\r\ncontent-length: 0\r\n\r\n");
      replies.set("/moved", ok("not json"));
      note(await install.refreshOpenapi(h.state, row), "/openapi.json is not JSON: ");
      expectGet(raw.requests.at(-1), "/moved", raw.port);
      replies.set("/openapi.json", "HTTP/1.1 302 Found\r\nlocation: ftp://example.com/x\r\ncontent-length: 0\r\n\r\n");
      expect(await install.refreshOpenapi(h.state, row)).toEqual([
        `cannot read /openapi.json: ${new BadScheme("ftp://example.com/x").message}`,
      ]);
      replies.set("/openapi.json", null);
      note(await install.refreshOpenapi(h.state, row), "cannot read /openapi.json: ");
      replies.set("/ui/omegastar-plugin.json", "HTTP/1.1 500 Oops\r\ncontent-length: 0\r\n\r\n");
      expect(await install.registerUi(h.state, row)).toBe(
        "/ui/omegastar-plugin.json answered HTTP 500 Internal Server Error; the UI is not registered",
      );
      expectGet(raw.requests.at(-1), "/ui/omegastar-plugin.json", raw.port);
      replies.set("/ui/omegastar-plugin.json", ok('{"version":1}'));
      note(await install.registerUi(h.state, row), "/ui/omegastar-plugin.json is not a plugin manifest: ");
      replies.set("/ui/omegastar-plugin.json", null);
      note(await install.registerUi(h.state, row), "cannot read /ui/omegastar-plugin.json: ");
    } finally {
      raw.stop();
    }
  });
});
