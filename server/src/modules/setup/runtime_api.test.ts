import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Hono } from "hono";

import {
  Actor,
  Config,
  deserializeQuery,
  type OmzEnv,
  OmzError,
  onError,
} from "../../core/index.ts";
import { type Health, RuntimeError } from "../../lib/runtime/index.ts";
import type { Setup } from "./machine.ts";
import type { HealthView, RolloutStatus } from "./runtime_api.ts";
import type { TempDir } from "./testing.ts";

// runtime_api.ts reaches the identity, people, vault, chat and notify modules through upgrade.ts; none of these
// tests calls them, so they are stubbed while those modules are ported elsewhere.
class Stub {
  readonly stub = true;
}
for (const [path, exports] of [
  ["../chat/index.ts", { bootstrap: () => Promise.resolve() }],
  ["../vault/index.ts", { bootstrap: () => Promise.resolve() }],
  ["../people/index.ts", { createPerson: () => Promise.resolve({ id: "" }) }],
  [
    "../notify/index.ts",
    {
      bouncer: { zulipEnv: () => Promise.resolve([]) },
      Kind: {},
      Notification: Stub,
      send: () => Promise.resolve(),
    },
  ],
  [
    "../identity/index.ts",
    {
      bootstrap: () => Promise.resolve(),
      configureGoogle: () => Promise.resolve(),
      createApiKey: () => Promise.resolve({ id: "", token: "" }),
      createSession: () => Promise.resolve(""),
      Keycloak: Stub,
      PUBLIC_URL_SETTING: "access.public_url",
      reconfigure: () => Promise.resolve(),
      setPublicUrl: () => Promise.resolve(),
    },
  ],
] as const) {
  if (!(await Bun.file(new URL(path, import.meta.url)).exists())) {
    void mock.module(path, () => exports);
  }
}

const { SetupError } = await import("./error.ts");
const {
  begin,
  bundled,
  claim,
  containerOf,
  finish,
  healthView,
  LogQuerySchema,
  note,
  resetRollout,
  rollout,
  router,
  serviceView,
  takeTurn,
} = await import("./runtime_api.ts");
const { Bundled } = await import("./services.ts");
const { openapi } = await import("./openapi.ts");
const { config, fixtureWith, steps, tempdir } = await import("./testing.ts");

const NIL = "00000000-0000-0000-0000-000000000000";

function reader(): Actor {
  return Actor.user({ id: NIL, email: "a@example.com", roles: ["platform:read"] });
}

function admin(): Actor {
  return Actor.user({ id: NIL, email: "a@example.com", roles: ["admin"] });
}

/// A setup on K3s whose `k3s` executable is missing, so every runtime call fails with `cannot run`.
function k3sSetup(): { dir: TempDir; setup: Setup } {
  const dir = tempdir();
  const cfg = config(dir);
  cfg.runtime.k3s = join(dir.path(), "missing", "k3s");
  cfg.runtime.namespace = "team";
  const saved = { steps: steps([]), domain: undefined };
  const fixture = fixtureWith(saved, cfg, dir);
  return { dir: fixture.dir, setup: fixture.setup };
}

/// A setup on K3s whose `k3s` is a shell script with `body`, so the runtime's commands run it.
function scriptedSetup(body: string): { dir: TempDir; setup: Setup } {
  const made = k3sSetup();
  const program = join(made.dir.path(), "k3s");
  writeFileSync(program, `#!/bin/sh\n${body}\n`);
  chmodSync(program, 0o755);
  made.setup.app().config().runtime.k3s = program;
  return made;
}

/// The router with `actor` in the request, as the Rust test put it in the request extensions.
async function call(
  setup: Setup,
  method: string,
  path: string,
  actor: Actor,
  signal?: AbortSignal,
): Promise<[number, unknown]> {
  const app = new Hono<OmzEnv>();
  app.onError(onError);
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  app.route("/", router(setup));
  const response = await app.request(new Request(`http://localhost${path}`, { method, ...(signal ? { signal } : {}) }));
  const text = await response.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return [response.status, body];
}

// Each Rust test ran in a process of its own, so each starts with no rollout.
beforeEach(() => resetRollout());

const dirs: TempDir[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) dir.cleanup();
});

describe("runtime_api", () => {
  test("health_and_kind_read_as_their_api_names", () => {
    const pairs: [Health, HealthView][] = [
      ["Missing", "missing"],
      ["Stopped", "stopped"],
      ["Starting", "starting"],
      ["Ready", "ready"],
    ];
    for (const [health, view] of pairs) expect(healthView(health)).toBe(view);
    const unknown: HealthView = "unknown";
    expect(JSON.parse(JSON.stringify(unknown))).toBe("unknown");
    const running: RolloutStatus = "running";
    expect(JSON.parse(JSON.stringify(running))).toBe("running");
  });

  test("a_rollout_runs_one_at_a_time_and_records_how_it_ended", () => {
    expect(rollout().status).toBe("idle");
    expect(begin("reconcile")).toBe(true);
    expect(begin("restart zulip")).toBe(false);
    expect(rollout().action).toBe("reconcile");
    finish(undefined);
    expect(rollout().status).toBe("done");
    expect(rollout().detail).toBe("every service is healthy");
    expect(begin("restart zulip")).toBe(true);
    expect(rollout().detail).toBe("");
    note("attempt 1 failed");
    expect(rollout().detail).toBe("attempt 1 failed");
    expect(rollout().status).toBe("running");
    finish(new SetupError({ kind: "NotRoot" }));
    const failed = rollout();
    expect(failed.status).toBe("failed");
    expect(failed.action).toBe("restart zulip");
    expect(failed.detail).toBe(new SetupError({ kind: "NotRoot" }).chain());
  });

  test("a_rollout_asked_for_while_one_runs_is_queued_once", () => {
    expect(claim("restart vaultwarden")).toBe("Now");
    expect(rollout().action).toBe("restart vaultwarden");
    expect(claim("restart zulip")).toBe("Queued");
    expect(claim("reconcile")).toBe("Queued");
    expect(claim("restart zulip")).toBe("Joined");
    expect(rollout().queued).toEqual(["restart zulip", "reconcile"]);
    expect(takeTurn("restart zulip")).toBe(false); // waits while one runs
    expect(begin("start")).toBe(false);
  });

  test("the_first_queued_rollout_runs_next_and_nobody_cuts_in", () => {
    expect(claim("restart vaultwarden")).toBe("Now");
    expect(claim("restart zulip")).toBe("Queued");
    expect(claim("reconcile")).toBe("Queued");
    finish(undefined);
    expect(takeTurn("reconcile")).toBe(false); // waits for its turn
    expect(claim("restart keycloak")).toBe("Queued"); // no cutting in
    expect(takeTurn("restart zulip")).toBe(true);
    const running = rollout();
    expect(running.status).toBe("running");
    expect(running.action).toBe("restart zulip");
    expect(running.detail).toBe("");
    expect(running.queued).toEqual(["reconcile", "restart keycloak"]);
  });

  test("queued_rollouts_drain_in_order", () => {
    expect(claim("restart vaultwarden")).toBe("Now");
    expect(claim("restart zulip")).toBe("Queued");
    expect(claim("reconcile")).toBe("Queued");
    for (const next of ["restart zulip", "reconcile"]) {
      finish(undefined);
      expect(takeTurn(next)).toBe(true);
    }
    finish(undefined);
    expect(rollout().queued).toEqual([]);
    expect(claim("restart keycloak")).toBe("Now");
  });

  test("logs_name_a_bundled_service_and_one_of_its_containers", () => {
    expect(bundled("zulip")).toBe(Bundled.Zulip);
    let notFound: unknown;
    try {
      bundled("odoo");
    } catch (error) {
      notFound = error;
    }
    expect(notFound).toBeInstanceOf(OmzError);
    expect((notFound as OmzError).kind).toBe("not_found");
    expect((notFound as OmzError).what).toBe("bundled service");
    const chat = Bundled.Zulip.shape();
    expect(containerOf(Bundled.Zulip, chat, undefined)).toBe("zulip");
    expect(containerOf(Bundled.Zulip, chat, "zulip-redis")).toBe("zulip-redis");
    let bad: unknown;
    try {
      containerOf(Bundled.Zulip, chat, "keycloak");
    } catch (error) {
      bad = error;
    }
    if (!(bad instanceof OmzError) || bad.kind !== "bad_request") {
      throw new Error("an unknown container is a bad request");
    }
    expect(bad.code).toBe("unknown_container");
    expect(bad.message).toBe("zulip has the containers zulip-redis, zulip-memcached, zulip-rabbitmq, zulip");
    const keycloak = Bundled.Keycloak.shape();
    expect(containerOf(Bundled.Keycloak, keycloak, undefined)).toBe("keycloak");
  });

  test("a_service_shows_its_health_urls_and_images", () => {
    const cfg = Config.default();
    const shape = Bundled.Vaultwarden.shape();
    const ready = serviceView(cfg, Bundled.Vaultwarden, shape, "Ready");
    expect(ready.id).toBe("vaultwarden");
    expect(ready.name).toBe("omz-vaultwarden");
    expect(ready.health).toBe("ready");
    expect(ready.error).toBeNull();
    expect(ready.url).toBe("http://127.0.0.1:8280/vault");
    expect(ready.health_url).toBe("http://127.0.0.1:8280/vault/alive");
    expect(ready.containers.length).toBe(1);
    expect(ready.containers[0]?.name).toBe("vaultwarden");
    expect(ready.containers[0]?.image).toBe("docker.io/vaultwarden/server:1.37.5");
    const failed = new RuntimeError({ kind: "Spawn", command: "k3s kubectl", source: new Error("no k3s") });
    const unknown = serviceView(cfg, Bundled.Vaultwarden, shape, failed);
    expect(unknown.health).toBe("unknown");
    expect(unknown.error).toBe("cannot run `k3s kubectl`: no k3s");
  });

  test("the_runtime_shows_to_readers_and_rollouts_wait_for_setup", async () => {
    const { dir, setup } = k3sSetup();
    dirs.push(dir);
    let [status] = await call(setup, "GET", "/api/v1/server/runtime", Actor.anonymous());
    expect(status).toBe(401);
    let body: any;
    [status, body] = await call(setup, "GET", "/api/v1/server/runtime", reader());
    expect(status).toBe(200);
    expect(body.kind).toBe("k3s");
    expect(body.namespace).toBe("team");
    expect(body.k3s_config).toBe("/etc/rancher/k3s/k3s.yaml");
    expect(body.services.length).toBe(3);
    expect(body.services[2].id).toBe("zulip");
    expect(body.services[2].name).toBe("omz-chat");
    expect(body.services[2].health).toBe("unknown");
    expect((body.services[2].error as string).startsWith("cannot run `k3s kubectl")).toBe(true);
    expect(typeof body.rollout.status).toBe("string");
    expect(typeof body.rollout.detail).toBe("string");
    const reconcile = "/api/v1/server/runtime/reconcile";
    [status] = await call(setup, "POST", reconcile, reader());
    expect(status).toBe(403);
    [status, body] = await call(setup, "POST", reconcile, admin());
    expect(status).toBe(409);
    expect(body.error.code).toBe("setup_incomplete");
    const restart = "/api/v1/server/runtime/services/zulip/restart";
    [status, body] = await call(setup, "POST", restart, admin());
    expect(status).toBe(409);
    expect(body.error.code).toBe("setup_incomplete");
    const unknown = "/api/v1/server/runtime/services/odoo/restart";
    [status] = await call(setup, "POST", unknown, admin());
    expect(status).toBe(404);
  });

  test("logs_are_for_admins_and_name_their_container", async () => {
    const { dir, setup } = k3sSetup();
    dirs.push(dir);
    const path = "/api/v1/server/runtime/services/zulip/logs?container=zulip-rabbitmq&lines=5";
    let [status] = await call(setup, "GET", path, reader());
    expect(status).toBe(403);
    let body: any;
    [status, body] = await call(setup, "GET", path, admin());
    expect(status).toBe(200);
    expect(body.service).toBe("zulip");
    expect(body.container).toBe("zulip-rabbitmq");
    expect((body.text as string).startsWith("cannot run `k3s kubectl logs`")).toBe(true);
    const wrong = "/api/v1/server/runtime/services/zulip/logs?container=nope";
    [status, body] = await call(setup, "GET", wrong, admin());
    expect(status).toBe(400);
    expect(body.error.code).toBe("unknown_container");
    [status] = await call(setup, "GET", "/api/v1/server/runtime/services/x/logs", admin());
    expect(status).toBe(404);
  });

  test("logs_take_the_lines_query_as_axum_does", async () => {
    const { dir, setup } = scriptedSetup('echo "$@"');
    dirs.push(dir);
    const base = "/api/v1/server/runtime/services/zulip/logs";
    const tail = async (query: string): Promise<string> => {
      const [status, body] = await call(setup, "GET", `${base}${query}`, admin());
      expect(status).toBe(200);
      const text = (body as { text: string }).text;
      return /--tail=([0-9]+)/.exec(text)?.[1] ?? text;
    };
    // Missing: the default; outside 1..=2000: clamped.
    expect(await tail("")).toBe("200");
    expect(await tail("?lines=5")).toBe("5");
    // `u32::from_str` takes a leading `+`; in a query it is written `%2B`, as `+` decodes to a space.
    expect(await tail("?lines=%2B7")).toBe("7");
    expect(await tail("?lines=0")).toBe("1");
    expect(await tail("?lines=4294967295")).toBe("2000");
    expect(await tail("?other=1&lines=3")).toBe("3");
    // A duplicate key, a value that is not a u32 (`+` decodes to a space, a sign, empty, past u32::MAX): 400.
    const rejected = async (query: string): Promise<void> => {
      const [status, body] = await call(setup, "GET", `${base}${query}`, admin());
      expect(status).toBe(400);
      expect((body as { error: { code: string } }).error.code).toBe("bad_request");
    };
    await rejected("?lines=1&lines=2");
    await rejected("?container=zulip&container=zulip");
    await rejected("?lines=x");
    await rejected("?lines=+7");
    await rejected("?lines=-1");
    await rejected("?lines=");
    await rejected("?lines=4294967296");
  });

  // Axum runs `Actor`, `Path`, and `Query` before the handler calls `actor.require`.
  // Invalid queries return 400 before permission checks. Valid queries reach the 401/403 checks.
  test("the logs query is read before the permission check", async () => {
    const { dir, setup } = k3sSetup();
    dirs.push(dir);
    const base = "/api/v1/server/runtime/services/zulip/logs";
    const answer = async (query: string, actor: Actor): Promise<[number, string]> => {
      const [status, body] = await call(setup, "GET", `${base}${query}`, actor);
      const error = (body as { error: { code: string } }).error;
      return [status, error.code];
    };
    expect(await answer("?lines=abc", reader())).toEqual([400, "bad_request"]);
    expect(await answer("?lines=abc", Actor.anonymous())).toEqual([400, "bad_request"]);
    expect(await answer("?lines=1&lines=2", reader())).toEqual([400, "bad_request"]);
    expect((await answer("?lines=5", reader()))[0]).toBe(403);
    expect((await answer("?lines=5", Actor.anonymous()))[0]).toBe(401);
    // `require` comes before the service lookup: an unknown service is 403 for a reader, 404 for an admin.
    let [status] = await call(setup, "GET", "/api/v1/server/runtime/services/odoo/logs", reader());
    expect(status).toBe(403);
    [status] = await call(setup, "POST", "/api/v1/server/runtime/services/odoo/restart", reader());
    expect(status).toBe(403);
  });

  // Beyond the Rust tests: `Option` fields of the views are written as `null`, never left out.
  test("the views write null for none", async () => {
    const cfg = Config.default();
    const shape = Bundled.Keycloak.shape();
    expect(JSON.stringify(serviceView(cfg, Bundled.Keycloak, shape, "Ready"))).toContain('"health":"ready","error":null,"url":');
    const { dir, setup } = k3sSetup();
    dirs.push(dir);
    const app = new Hono<OmzEnv>();
    app.onError(onError);
    app.use("*", async (c, next) => {
      c.set("actor", reader());
      await next();
    });
    app.route("/", router(setup));
    const response = await app.request("http://localhost/api/v1/server/runtime");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    const text = await response.text();
    expect(text).toStartWith('{"kind":"k3s","namespace":"team","k3s_config":"/etc/rancher/k3s/k3s.yaml","services":[');
    expect(text).toEndWith(',"rollout":{"status":"idle","action":null,"detail":"","queued":[]}}');
  });

  test("the runtime view stops when the request goes away", async () => {
    const scripted = scriptedSetup('echo $$ > "$(dirname "$0")/pid"\nexec sleep 30');
    dirs.push(scripted.dir);
    const pidPath = join(scripted.dir.path(), "pid");
    const request = new AbortController();
    const started = performance.now();
    const answer = call(scripted.setup, "GET", "/api/v1/server/runtime", reader(), request.signal);
    while (!existsSync(pidPath) || readFileSync(pidPath, "utf8").trim() === "") await Bun.sleep(20);
    const pid = Number(readFileSync(pidPath, "utf8").trim());
    request.abort();
    const [status] = await answer;
    expect(status).toBe(499);
    expect(performance.now() - started).toBeLessThan(10_000);
    // The health `kubectl` is killed, and no later service is asked: the pid file names only the first child.
    let alive = true;
    for (let i = 0; i < 100 && alive; i += 1) {
      try {
        process.kill(pid, 0);
        await Bun.sleep(20);
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
    await Bun.sleep(200);
    expect(Number(readFileSync(pidPath, "utf8").trim())).toBe(pid);
  });

  test("logs_stop_when_the_request_goes_away", async () => {
    const scripted = scriptedSetup('echo $$ > "$(dirname "$0")/pid"\nexec sleep 30');
    dirs.push(scripted.dir);
    const pidPath = join(scripted.dir.path(), "pid");
    const request = new AbortController();
    const started = performance.now();
    const answer = call(scripted.setup, "GET", "/api/v1/server/runtime/services/zulip/logs", admin(), request.signal);
    while (!existsSync(pidPath) || readFileSync(pidPath, "utf8").trim() === "") await Bun.sleep(20);
    const pid = Number(readFileSync(pidPath, "utf8").trim());
    request.abort();
    const [status] = await answer;
    expect(status).toBe(499);
    expect(performance.now() - started).toBeLessThan(10_000);
    // The `kubectl logs` child is killed, as the dropped future killed it (kill_on_drop).
    let alive = true;
    for (let i = 0; i < 100 && alive; i += 1) {
      try {
        process.kill(pid, 0);
        await Bun.sleep(20);
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
  });

  // Beyond the Rust tests: the logs query reads as before once the OpenAPI document registered it.
  test("the documented logs query reads as serde_urlencoded reads it", () => {
    expect(Object.keys(openapi().paths)).toContain("/api/v1/server/runtime/services/{service}/logs");
    expect(deserializeQuery("", LogQuerySchema)).toEqual({});
    expect(deserializeQuery("lines=50&container=zulip-redis", LogQuerySchema)).toEqual({
      lines: 50,
      container: "zulip-redis",
    });
    let refused: unknown;
    try {
      deserializeQuery("lines=-1", LogQuerySchema);
    } catch (error) {
      refused = error;
    }
    // Refused, and the error names the field it refused as data.
    expect(refused).toBeInstanceOf(Error);
    expect((refused as { path?: unknown }).path).toBe("lines");
  });
});
