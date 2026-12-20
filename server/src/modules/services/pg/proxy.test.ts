//! PostgreSQL tests for proxy, registration, health, and event handling:
//! `calls_reach_the_service_…` through `the_service_environment_…`, plus two event-subscriber tests.
//! Each test uses PostgreSQL (`OMZ_TEST_DATABASE_URL`), a fake Keycloak, and fake services on local ports. It makes
//! its own database and returns early when the variable is unset.
//!
//! The `streams_and_upgrades_pass_through_unbuffered` test uses WebSocket for its upgrade. Bun.serve cannot answer
//! a raw HTTP upgrade (`101` with `upgrade: echo`), which the Rust fake sent with raw bytes.

import { createConnection } from "node:net";

import { describe, expect, test } from "bun:test";

import { Actor, audit, f64, module, newId, OmzError, serializeOpenApi, settings } from "../../../core/index.ts";
import { PUBLIC_URL_SETTING } from "../../identity/index.ts";
import { Access } from "../database.ts";
import { databaseTls, engineTlsCa } from "../engines.ts";
import { checkAll, environment, pickPort, publicUrl, refreshOpenapi, registerUi } from "../install.ts";
import { ID, openapi, start } from "../index.ts";
import { healthy, waitHealthy } from "../runtime.ts";
import * as store from "../store.ts";
import {
  ADA,
  type Json,
  type Seen,
  bodyValue,
  call,
  fakeService,
  harness,
  listen,
  local,
  manifest,
  round,
  running,
  settled,
  verified,
} from "./harness.ts";

/** Each test starts a server, a fake Keycloak and fake services; bun's 5 s default is too short. */
const LIMIT = 60_000;

async function pathsOf(state: Parameters<typeof openapi>[0]): Promise<Json> {
  return JSON.parse(serializeOpenApi(await openapi(state)))["paths"];
}

function admin(): Actor {
  return Actor.user({ id: ADA, email: "ada@example.com", roles: ["admin"] });
}

/** Writes `request` on a new connection to `port` and reads until `until` holds, each read within 3 s. */
async function rawRead(port: number, request: string, until: (got: string) => boolean): Promise<string> {
  const socket = createConnection({ host: "127.0.0.1", port });
  let got = "";
  let wake: (() => void) | undefined;
  let failed: Error | undefined;
  socket.on("data", (chunk: Buffer) => {
    got += chunk.toString("utf8");
    wake?.();
  });
  socket.on("error", (error) => {
    failed = error;
    wake?.();
  });
  socket.write(request);
  try {
    while (!until(got)) {
      if (failed !== undefined) throw failed;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`nothing read within 3 s: ${got}`)), 3000);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = undefined;
    }
    return got;
  } finally {
    socket.destroy();
  }
}

describe("services proxy against PostgreSQL", () => {
  test("calls_reach_the_service_as_a_signed_actor_without_server_credentials", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const seen: Seen = [];
    const port = fakeService("hello", seen);
    await running(h.state, manifest("hello", {}), port);
    const response = await h.app.request("/api/v1/hello/echo?x=1", {
      headers: {
        authorization: "Bearer user:member,hello:read,people:admin",
        cookie: "omz_session=abc; theme=dark",
        "x-omz-actor": "forged",
      },
    });
    expect(response.status).toBe(200);
    const echoed = await bodyValue(response);
    expect(echoed["path"]).toBe("/api/v1/hello/echo?x=1");
    const headers = echoed["headers"];
    expect(headers["authorization"]).toBeUndefined();
    expect(headers["cookie"]).toBe("theme=dark");
    const claims = await verified(h.app, headers["x-omz-actor"]);
    expect(claims["aud"]).toBe("hello");
    expect(claims["sub"]).toBe(ADA);
    expect(claims["email"]).toBe("ada@example.com");
    expect(claims["name"]).toBe("Ada Lovelace");
    expect(claims["permissions"]).toEqual(["hello:read"]);
    expect(claims["actor_type"]).toBe("user");
    expect(claims["key_id"]).toBeUndefined();
    expect(claims["exp"] - claims["iat"]).toBe(60);
    await temp.drop();
  }, LIMIT);

  test("keys_and_agents_are_told_apart", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const seen: Seen = [];
    const port = fakeService("hello", seen);
    await running(h.state, manifest("hello", {}), port);
    const [, , echoed] = await call(h.app, "GET", "/api/v1/hello/echo", "Bearer key:hello:admin");
    let claims = await verified(h.app, echoed["headers"]["x-omz-actor"]);
    expect(claims["actor_type"]).toBe("api_key");
    expect(claims["key_id"]).toBe("00000000-0000-0000-0000-0000000006e7");
    expect(claims["permissions"]).toEqual(["hello:read", "hello:write", "hello:admin", "hello:greet"]);
    const request = new Request("http://localhost/api/v1/hello/echo", {
      headers: { authorization: "Bearer key:hello:greet" },
    });
    const response = await h.app.fetch(request, { agentCall: true });
    const agent = await bodyValue(response);
    claims = await verified(h.app, agent["headers"]["x-omz-actor"]);
    expect(claims["actor_type"]).toBe("agent");
    expect(claims["permissions"]).toEqual(["hello:greet"]);
    await temp.drop();
  }, LIMIT);

  test("anonymous_callers_reach_public_paths_and_the_ui_only", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const seen: Seen = [];
    const port = fakeService("hello", seen);
    await running(h.state, manifest("hello", {}), port);
    let [status, headers, body] = await call(h.app, "GET", "/api/v1/hello/echo", null);
    expect([status, body["error"]?.["code"]]).toEqual([401, "unauthorized"]);
    [status, headers, body] = await call(h.app, "GET", "/api/v1/hello/public/ping", null);
    expect(status).toBe(200);
    expect(body["headers"]["x-omz-actor"]).toBeUndefined();
    expect(headers.get("x-request-id")).toBe(body["headers"]["x-request-id"]);
    [status, , body] = await call(h.app, "GET", "/modules/hello/ui/remoteEntry.js?v=1", null);
    expect(status).toBe(200);
    expect(body["path"]).toBe("/ui/remoteEntry.js?v=1");
    [status, , body] = await call(h.app, "GET", "/api/v1/nobody/echo", "Bearer user:admin");
    expect([status, body["error"]?.["code"]]).toEqual([404, "not_found"]);
    [status] = await call(h.app, "GET", "/api/elsewhere", "Bearer user:admin");
    expect(status).toBe(404);
    [status] = await call(h.app, "GET", "/modules/nobody/ui/remoteEntry.js", null);
    expect(status).toBe(404);
    await temp.drop();
  }, LIMIT);

  test("switched_off_modules_and_hosts_answer_not_found", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const seen: Seen = [];
    const port = fakeService("hello", seen);
    await running(h.state, manifest("hello", {}), port);
    const pool = h.state.db().pool();
    await store.setEnabled(pool, "hello", "disabled");
    for (const uri of ["/api/v1/hello/echo", "/modules/hello/ui/remoteEntry.js"]) {
      const [status, , body] = await call(h.app, "GET", uri, "Bearer user:admin");
      expect([status, body["error"]?.["code"]], uri).toEqual([404, "module_disabled"]);
    }
    await store.setEnabled(pool, "hello", "enabled");
    const headless = manifest("hello", {});
    headless.ui = null;
    await store.save(pool, headless, store.Source.Inline, port, null);
    let [status, , body] = await call(h.app, "GET", "/modules/hello/ui/remoteEntry.js", null);
    expect([status, body["error"]?.["code"]], "a module without a UI serves none").toEqual([404, "not_found"]);
    await module.setState(h.state, ID, "disabled");
    [status, , body] = await call(h.app, "GET", "/api/v1/hello/echo", "Bearer user:admin");
    expect([status, body["error"]?.["code"]]).toEqual([404, "not_found"]);
    expect(await pathsOf(h.state)).toEqual({});
    await temp.drop();
  }, LIMIT);

  test("streams_and_upgrades_pass_through_unbuffered", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const seen: Seen = [];
    const port = fakeService("hello", seen);
    await running(h.state, manifest("hello", {}), port);
    const proxy = listen(h.app);
    const started = performance.now();
    const got = await rawRead(
      proxy,
      "GET /api/v1/hello/stream HTTP/1.1\r\nhost: x\r\nauthorization: Bearer user:admin\r\n\r\n",
      (text) => text.includes("data: one"),
    );
    expect(performance.now() - started, "the first event came before the stream ended").toBeLessThan(3000);
    expect(got).toContain("text/event-stream");
    expect(got).not.toContain("data: two");
    const socket = new WebSocket(`ws://127.0.0.1:${proxy}/api/v1/hello/upgrade`, {
      headers: { authorization: "Bearer user:admin" },
    } as unknown as string[]);
    const echoed = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no upgrade or echo within 3 s")), 3000);
      socket.addEventListener("open", () => socket.send("hello"));
      socket.addEventListener("message", (event) => {
        clearTimeout(timer);
        resolve(typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer));
      });
      socket.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("the upgrade failed"));
      });
    });
    socket.close();
    expect(echoed).toBe("HELLO");
    await temp.drop();
  }, LIMIT);

  test("operations_and_the_ui_register_from_the_running_service", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const seen: Seen = [];
    const port = fakeService("hello", seen);
    const hello = manifest("hello", {});
    await running(h.state, hello, port);
    const pool = h.state.db().pool();
    let row = await store.get(pool, "hello");
    let notes = await refreshOpenapi(h.state, row);
    expect(notes.length, JSON.stringify(notes)).toBe(1);
    expect(notes[0]?.includes("GET /healthz") === true || notes[0]?.includes("/healthz") === true).toBe(true);
    const doc = JSON.parse(serializeOpenApi(await openapi(h.state)));
    expect(doc["paths"]["/api/v1/hello/echo"]["get"]["operationId"]).toBe("hello.echo");
    expect(await registerUi(h.state, row)).toBeNull();
    const [entry] = await pool.unsafe<{ url: string }[]>(
      "SELECT url FROM omz.platform_plugin_versions WHERE plugin_id = 'service.hello'",
    );
    expect(entry?.url).toBe("/modules/hello/ui/remoteEntry.js?v=1.0.0");
    const [plugin] = await pool.unsafe<{ audience: Json }[]>(
      "SELECT audience FROM omz.platform_plugins WHERE id = 'service.hello'",
    );
    const audience = plugin?.audience;
    expect(audience["roles"]).toEqual(["hello:read"]);
    expect(audience["everyone"]).toBe(false);
    const [, , listed] = await call(h.app, "GET", "/api/v1/services/hello", "Bearer user:admin");
    expect(listed["operations"]).toEqual(["hello.echo"]);
    expect(listed["plugin"]).toBe("service.hello");
    expect(listed["runtime"]).toBe("systemd");
    await store.setEnabled(pool, "hello", "disabled");
    expect(await pathsOf(h.state)).toEqual({});
    const quiet = structuredClone(hello);
    quiet.api.openapi = "/missing.json";
    quiet.ui = null;
    await store.save(pool, quiet, store.Source.Inline, port, null);
    row = await store.get(pool, "hello");
    notes = await refreshOpenapi(h.state, row);
    expect(notes[0], JSON.stringify(notes)).toContain("HTTP 404");
    expect(await registerUi(h.state, row)).toBeNull();
    await temp.drop();
  }, LIMIT);

  test("a_ui_without_a_plugin_manifest_is_left_out_with_a_reason", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const seen: Seen = [];
    const port = fakeService("hello", seen);
    const hello = manifest("hello", {});
    await running(h.state, hello, port);
    const pool = h.state.db().pool();
    const elsewhere = structuredClone(hello);
    elsewhere.ui = { plugin: "/elsewhere/remoteEntry.js" };
    await store.save(pool, elsewhere, store.Source.Inline, port, null);
    let row = await store.get(pool, "hello");
    let note = await registerUi(h.state, row);
    expect(note).not.toBeNull();
    expect(note).toContain("answered HTTP 404");
    const odd = structuredClone(hello);
    odd.ui = { plugin: "/ui/text/remoteEntry.js" };
    await store.save(pool, odd, store.Source.Inline, port, null);
    row = await store.get(pool, "hello");
    note = await registerUi(h.state, row);
    expect(note).not.toBeNull();
    expect(note).toContain("is not a plugin manifest");
    await temp.drop();
  }, LIMIT);

  test("health_checks_follow_the_service", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const seen: Seen = [];
    const port = fakeService("hello", seen);
    const pool = h.state.db().pool();
    await running(h.state, manifest("hello", {}), port);
    const closed = pickPort(null, [port]);
    if (closed === null) throw new Error("no free port");
    await running(h.state, manifest("gone", {}), closed);
    await checkAll(h.state);
    expect(store.rowStatus(await store.get(pool, "hello"))).toBe("running");
    expect((await store.get(pool, "hello")).openapi).not.toBeNull();
    expect(store.rowStatus(await store.get(pool, "gone"))).toBe("unhealthy");
    await waitHealthy(h.state, local(port), "/healthz", 1000);
    const error = await waitHealthy(h.state, local(closed), "/healthz", 1000).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(OmzError);
    expect((error as OmzError).body().error.code).toBe("service_unhealthy");
    const missing = `http://127.0.0.1:${port}/missing`;
    const answer = await healthy(h.state, missing);
    expect(answer).toBeDefined();
    expect(answer?.startsWith("HTTP 404"), answer).toBe(true);
    const late = pickPort(null, [port, closed]);
    if (late === null) throw new Error("no free port");
    let server: ReturnType<typeof Bun.serve> | undefined;
    const timer = setTimeout(() => {
      server = Bun.serve({
        hostname: "127.0.0.1",
        port: late,
        fetch: (request) =>
          new URL(request.url).pathname === "/healthz" && request.method === "GET"
            ? new Response("ok")
            : new Response(null, { status: 404 }),
      });
    }, 1200);
    try {
      await waitHealthy(h.state, local(late), "/healthz", 10_000);
    } finally {
      clearTimeout(timer);
      await server?.stop(true);
    }
    await temp.drop();
  }, LIMIT);

  test("health_checks_leave_switched_off_and_installing_modules_and_known_operations_alone", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const seen: Seen = [];
    const port = fakeService("hello", seen);
    const pool = h.state.db().pool();
    await running(h.state, manifest("hello", {}), port);
    const known = { info: { title: "kept", version: "1" }, openapi: "3.1.0", paths: {} };
    await store.setOpenapi(pool, "hello", known);
    const taken = [port];
    for (const [id, status] of [
      ["zzoff", "stopped"],
      ["zzinstalling", "installing"],
    ] as const) {
      const closed = pickPort(null, taken);
      if (closed === null) throw new Error("no free port");
      taken.push(closed);
      await running(h.state, manifest(id, {}), closed);
      await store.setStatus(pool, id, status, "");
    }
    await store.setEnabled(pool, "zzoff", "disabled");
    await checkAll(h.state);
    expect(store.rowStatus(await store.get(pool, "zzoff"))).toBe("stopped");
    expect(store.rowStatus(await store.get(pool, "zzinstalling"))).toBe("installing");
    const hello = await store.get(pool, "hello");
    expect(hello.openapi, "operations are read once").toEqual(known);
    await temp.drop();
  }, LIMIT);

  test("events_go_out_in_order_from_the_time_a_module_subscribes", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const seen: Seen = [];
    const port = fakeService("hello", seen);
    const pool = h.state.db().pool();
    const before = newId();
    await audit.record(pool, admin(), "people.create", `person:${before}`, {});
    await running(
      h.state,
      manifest("hello", { events: { types: ["person.created", "group.member_added"], webhook: "/omz/events" } }),
      port,
    );
    await round(h.state);
    expect(seen, "events from before subscribing stay out").toEqual([]);
    const person = newId();
    const group = newId();
    await audit.record(pool, admin(), "people.update", `person:${person}`, {});
    await audit.record(pool, admin(), "people.create", `person:${person}`, { email: "b@example.com" });
    await audit.record(pool, admin(), "access.group.member_add", `group:${group}`, { user: person });
    await round(h.state);
    const got = [...seen];
    expect(got.length, JSON.stringify(got)).toBe(2);
    expect([got[0]["type"], got[0]["person_id"]]).toEqual(["person.created", person]);
    expect(got[1]["group_id"]).toBe(group);
    await round(h.state);
    expect(seen.length, "nothing is sent twice").toBe(2);
    await temp.drop();
  }, LIMIT);

  test("a_service_document_keeps_its_numbers_as_serde_json_read_them", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    // The document as the service wrote it: `1.0`, `2.5e0` and `2.0` are f64s to serde_json; `JSON.parse` would
    // make `1.0` and `2.0` integers.
    const text =
      '{"openapi":"3.0.3","info":{"title":"svc","version":"1"},"paths":{"/api/v1/hello/items":{"get":{' +
      '"operationId":"hello.items","parameters":[{"name":"ratio","in":"query","required":false,"schema":{"type":"number",' +
      '"minimum":1.0,"maximum":2.5e0,"default":2.0,"example":3}}],"responses":{"200":{"description":"ok"}}}}}}';
    const port = listen({
      fetch: (request) =>
        new URL(request.url).pathname === "/openapi.json"
          ? new Response(text, { headers: { "content-type": "application/json" } })
          : new Response(null, { status: 404 }),
    });
    const hello = manifest("hello", {});
    hello.ui = null;
    await running(h.state, hello, port);
    const pool = h.state.db().pool();
    const notes = await refreshOpenapi(h.state, await store.get(pool, "hello"));
    expect(notes).toEqual([]);
    // The kept document is stored as the `serde_json::Value` it was read as.
    const [stored] = await pool.unsafe<{ doc: string }[]>(
      "SELECT openapi::text AS doc FROM omz.services_modules WHERE id = 'hello'",
    );
    expect(stored?.doc).toContain('"default": 2.0');
    expect(stored?.doc).toContain('"minimum": 1.0');
    expect(stored?.doc).toContain('"maximum": 2.5');
    // Merged, `default` stays a Value (`2.0`), while utoipa writes a whole `Number` without its `.0`.
    const served = serializeOpenApi(await openapi(h.state));
    expect(served).toContain('"schema":{"type":"number","default":2.0,"example":3,"maximum":2.5,"minimum":1}');
    await temp.drop();
  }, LIMIT);

  test("a_plugin_manifest_is_read_as_serde_json_reads_a_plugin_manifest", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    // `response.json::<PluginManifest>()`: unknown keys are ignored, an `i64` refuses `1.0`, a missing list is empty.
    let text = "";
    const port = listen({
      fetch: (request) =>
        new URL(request.url).pathname === "/ui/omegastar-plugin.json"
          ? new Response(text, { headers: { "content-type": "application/json" } })
          : new Response(null, { status: 404 }),
    });
    const hello = manifest("hello", {});
    await running(h.state, hello, port);
    const pool = h.state.db().pool();
    const row = await store.get(pool, "hello");
    // The module's own prefix; what follows is the HTTP client's text.
    const refused = "/ui/omegastar-plugin.json is not a plugin manifest: ";
    for (const bad of [
      '{"contributes":{"nav":[{"space":"s","page":"p","index":1.0}]}}',
      '{"version":1}',
      '{"requires":null}',
      '{"version":"1"} x',
      "\uFEFF{}",
    ]) {
      text = bad;
      const detail = await registerUi(h.state, row);
      expect(typeof detail, bad).toBe("string");
      expect((detail as string).startsWith(refused), bad).toBe(true);
      expect((detail as string).length, bad).toBeGreaterThan(refused.length);
    }
    text = '{"unknown":true,"contributes":{"nav":[{"space":"s","page":"p","index":2}]}}';
    expect(await registerUi(h.state, row)).toBeNull();
    const [stored] = await pool.unsafe<{ manifest: string }[]>(
      "SELECT manifest::text AS manifest FROM omz.platform_plugin_versions WHERE plugin_id = 'service.hello'",
    );
    expect(stored?.manifest).toContain('"index": 2');
    expect(stored?.manifest).not.toContain("unknown");
    await temp.drop();
  }, LIMIT);

  test("events_carry_the_audit_data_as_serde_json_read_it", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    // The webhook's raw bodies: `request.json()` would turn `1.0` into `1`.
    const bodies: string[] = [];
    const port = listen({
      async fetch(request) {
        bodies.push(await request.text());
        return new Response(null, { status: 204 });
      },
    });
    await running(h.state, manifest("hello", { events: { types: ["person.created"], webhook: "/omz/events" } }), port);
    const pool = h.state.db().pool();
    await round(h.state);
    const person = newId();
    // `data` read back as a `serde_json::Value`: keys sorted, `1.0` an f64 written as `1.0`, integers exact.
    await audit.record(pool, admin(), "people.create", `person:${person}`, {
      score: f64(1),
      count: 12345678901234567890n,
      email: "b@example.com",
    });
    await round(h.state);
    expect(bodies.length).toBe(1);
    const sent = bodies[0] ?? "";
    expect(sent).toEndWith(`"person_id":"${person}","data":{"count":12345678901234567890,"email":"b@example.com","score":1.0}}`);
    expect(sent).toStartWith('{"id":"');
    expect(sent).not.toContain("group_id");
    await temp.drop();
  }, LIMIT);

  test("the_service_environment_names_everything_it_needs", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const pool = h.state.db().pool();
    const hello = manifest("hello", { database: true, secrets: ["SIGNING_KEY"] });
    await store.save(pool, hello, store.Source.Inline, 17555, Access.Shared);
    let row = await store.get(pool, "hello");
    let vars = new Map(await environment(h.state, row, "omz_k_tok"));
    expect(vars.get("PORT")).toBe("17555");
    expect(vars.get("HOST")).toBe("127.0.0.1");
    expect(vars.get("OMZ_URL")).toBe("http://127.0.0.1:7480");
    expect(vars.get("OMZ_MODULE_ID")).toBe("hello");
    expect(vars.get("OMZ_MODULE_TOKEN")).toBe("omz_k_tok");
    expect(vars.get("OMZ_JWKS_URL")).toBe("http://127.0.0.1:7480/.well-known/jwks.json");
    expect(vars.get("OMZ_PUBLIC_URL")).toBe("https://0.0.0.0:7443");
    expect(vars.get("OMZ_UI_BASE")).toBe("/modules/hello/ui/");
    expect(vars.get("OMZ_DB_SCHEMA")).toBe("hello");
    expect(vars.get("DATABASE_URL"), vars.get("DATABASE_URL")).toContain("search_path%3Dhello");
    const tls = await databaseTls(h.state);
    expect(vars.get("DATABASE_CA") ?? null).toBe(engineTlsCa(tls));
    const signingKey = vars.get("SIGNING_KEY");
    expect(signingKey?.length).toBe(64);
    const again = new Map(await environment(h.state, row, "omz_k_tok"));
    expect(again.get("SIGNING_KEY"), "secrets are made once").toBe(signingKey);
    await settings.set(pool, PUBLIC_URL_SETTING, "https://work.example.com");
    expect(await publicUrl(h.state)).toBe("https://work.example.com");
    const noDb = { ...hello, database: false };
    await store.save(pool, noDb, store.Source.Inline, 17555, null);
    row = await store.get(pool, "hello");
    vars = new Map(await environment(h.state, row, "t"));
    expect(vars.has("DATABASE_URL")).toBe(false);
    await temp.drop();
  }, LIMIT);

  test("only_running_enabled_subscribers_get_events", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const subscribed = { events: { webhook: "/omz/events" } };
    const pool = h.state.db().pool();
    const heard: [string, Seen][] = [];
    for (const [id, extra] of [
      ["zzoff", subscribed],
      ["zzfailed", subscribed],
      ["zzquiet", { events: null }],
      ["zzon", subscribed],
    ] as const) {
      const seen: Seen = [];
      const port = fakeService(id, seen);
      await running(h.state, manifest(id, extra), port);
      heard.push([id, seen]);
    }
    await store.setEnabled(pool, "zzoff", "disabled");
    await store.setStatus(pool, "zzfailed", "failed", "");
    await round(h.state);
    // Every subscriber that ran has a position from then on; the one without events has none.
    const started = new Map<string, string | null>();
    for (const [id] of heard) started.set(id, (await store.get(pool, id)).events_position);
    expect([...started].filter(([, position]) => position === null).map(([id]) => id)).toEqual(["zzquiet"]);
    const person = `person:${newId()}`;
    await audit.record(pool, admin(), "people.create", person, {});
    await round(h.state);
    for (const [id, seen] of heard) {
      const wanted = id === "zzon" ? 1 : 0;
      expect(seen.length, id).toBe(wanted);
      const position: string | null = (await store.get(pool, id)).events_position;
      expect(position === (started.get(id) ?? null), id).toBe(id !== "zzon");
    }
    await temp.drop();
  }, LIMIT);

  test("events_go_out_once_across_a_rollback_to_v0_2_5_and_back", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const seen: Seen = [];
    const port = fakeService("hello", seen);
    await running(h.state, manifest("hello", { events: { webhook: "/omz/events" } }), port);
    const pool = h.state.db().pool();
    await round(h.state);
    const delivered = (): unknown[] => seen.map((event) => event["person_id"]);
    // Delivered here: v0.2.5 goes on after it, so it keeps the id in events_cursor too.
    const [a, b, c] = [newId(), newId(), newId()];
    const first = await audit.record(pool, admin(), "people.create", `person:${a}`, {});
    await round(h.state);
    expect(delivered()).toEqual([a]);
    expect((await store.get(pool, "hello")).events_cursor).toBe(first);
    // A rollback: v0.2.5 records b, delivers it and moves only events_cursor (crates/omz-services/src/store.rs).
    const second = await audit.record(pool, admin(), "people.create", `person:${b}`, {});
    await pool.unsafe("UPDATE omz.services_modules SET events_cursor = $2 WHERE id = $1", ["hello", second]);
    // Back on this release: c goes out; a and b do not go out again.
    const third = await audit.record(pool, admin(), "people.create", `person:${c}`, {});
    await round(h.state);
    expect(delivered()).toEqual([a, c]);
    expect((await store.get(pool, "hello")).events_cursor).toBe(third);
    await temp.drop();
  }, LIMIT);

  test("the_background_work_delivers_events_by_itself", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const seen: Seen = [];
    const port = fakeService("hello", seen);
    await running(h.state, manifest("hello", { events: { webhook: "/omz/events" } }), port);
    const pool = h.state.db().pool();
    await round(h.state);
    const person = newId();
    await audit.record(pool, admin(), "people.deactivate", `person:${person}`, {});
    await settled(h.state);
    start(h.state);
    for (let i = 0; i < 100; i += 1) {
      if (seen.length > 0) break;
      await Bun.sleep(100);
    }
    const got = [...seen];
    expect(got.length, JSON.stringify(got)).toBe(1);
    expect(got[0]["type"]).toBe("person.deactivated");
    await temp.drop();
  }, LIMIT);
});
