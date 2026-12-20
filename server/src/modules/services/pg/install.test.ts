// PostgreSQL tests for install, update, operation, secret, and catalog behavior.
// `ports_prefer_the_manifest_and_skip_taken_ones` (no database) lives in `../install.test.ts`.
// Shared helpers come from `./harness.ts`.

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Hono, type MiddlewareHandler } from "hono";
import postgres from "postgres";

import {
  Actor,
  AppState,
  BadScheme,
  Config,
  type ModuleSpec,
  ModuleState,
  OmzError,
  type OmzEnv,
  USER_AGENT,
} from "../../../core/index.ts";
import { fixedAuthenticator } from "../../../core/testing.ts";
import { compose, routeTree } from "../../../server/compose.ts";
import { spec as connectionsSpec } from "../../connections/index.ts";
import { authenticator, kc, me, spec as identitySpec, withdraw } from "../../identity/index.ts";
import { serverUrl, roleName, serviceUrl } from "../database.ts";
import { announce, isService, type Listed, modules, openapi, setState, start } from "../index.ts";
import * as install from "../install.ts";
import { defaultInstallBody, type InstallBody, Purge } from "../install.ts";
import { type Manifest, serializeManifest } from "../manifest.ts";
import { envPath, HOST_PATHS, k3sName } from "../runtime.ts";
import * as store from "../store.ts";
import {
  ADA,
  ADMIN_USER,
  audited,
  call,
  fakeK3s,
  fakeService,
  type Harness,
  harness,
  type Json,
  listen,
  manifest,
  openKeycloak,
  rawServer,
  running,
} from "./harness.ts";
import { servicesRealm } from "./realm.ts";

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

/** A module's pod as the server reaches it: its health, its UI's plugin manifest and its API document. */
interface Pod {
  port: number;
  /** The operations the API document has now, by their name after `<id>.`. */
  ops: string[];
  /** How often the API document was read. */
  documents(): number;
  /** Whether the health path answers 2xx; it answers 503 while this is false. */
  healthy: boolean;
  /** How often the health path was asked. */
  checks(): number;
}

function pod(id: string): Pod {
  const plugin = {
    contributes: { pages: [{ component: "./Page", id: "main", title: "Main" }] },
    exposes: { "./Page": { kind: "page" } },
    remote: { name: "svc" },
    version: "1.0.0",
  };
  const ops = ["echo"];
  let documents = 0;
  let checks = 0;
  const document = (): unknown => {
    documents += 1;
    const paths: Record<string, unknown> = {};
    for (const op of ops) {
      const get = { operationId: `${id}.${op}`, responses: { "200": { description: "ok" } } };
      paths[`/api/v1/${id}/${op}`] = { get };
    }
    return { info: { title: "svc", version: "1" }, openapi: "3.0.3", paths };
  };
  const served: Pod = { port: 0, ops, documents: () => documents, healthy: true, checks: () => checks };
  served.port = listen({
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/healthz") {
        checks += 1;
        return new Response("ok", { status: served.healthy ? 200 : 503 });
      }
      if (path === "/openapi.json") return Response.json(document());
      if (path === "/ui/omegastar-plugin.json") return Response.json(plugin);
      return new Response(null, { status: 404 });
    },
  });
  return served;
}

/** How often the fake `k3s` was asked to scale module `id` to zero. */
function scaledToZero(k3s: ReturnType<typeof fakeK3s>, id: string): number {
  const wanted = `deployment/${k3sName(id)} --replicas=0`;
  return k3s.calls().filter((line) => line.includes(" scale ") && line.includes(wanted)).length;
}

/** Whether module `id`'s UI is turned on in the app, or `null` when none is registered. */
async function uiOn(h: Harness, id: string): Promise<boolean | null> {
  const rows = await h.state.db().pool().unsafe("SELECT enabled FROM omz.platform_plugins WHERE id = $1", [
    install.pluginId(id),
  ]);
  return (rows[0]?.["enabled"] as boolean | undefined) ?? null;
}

/**
 * A harness whose module `id` runs on K3s: the server's `k3s` is a fake whose one pod is `served`.
 * Keycloak (`keycloak`, else one that takes every change) and the access module let an install run to the end.
 * `more` are further modules of the server.
 */
async function onK3s(
  id: string,
  served: Pod,
  keycloak: string = openKeycloak(),
  more: ModuleSpec[] = [],
): Promise<[Harness, ReturnType<typeof fakeK3s>] | null> {
  const h = await harness({ keycloak, modules: [identitySpec(), ...more] });
  if (h === null) return null;
  const k3s = fakeK3s(h.data, k3sName(id), served.port);
  h.state.config().runtime.k3s = k3s.program;
  h.state.config().runtime.daemonAddress = "192.0.2.10";
  return [h, k3s];
}

/** Ada as an admin, for calls that record who acted. */
const ADMIN = Actor.user({ id: ADA, email: "ada@example.com", roles: ["admin"] });

/** The roles of built-in modules a module token holds besides its own, as a server's Keycloak has them. */
const SHARED_ROLES = ["people:read", "chat:read", "chat:write", "connections:read"];

/**
 * The routes of the connections module. An API key (`Bearer omz_k_…`) signs in through identity's own
 * authenticator, as on a server; anything else through the harness's.
 */
function connectionsApp(h: Harness): Hono<OmzEnv> {
  const signIn: MiddlewareHandler<OmzEnv> = async (c, next) => {
    const headers = c.req.raw.headers;
    const key = (headers.get("authorization") ?? "").startsWith("Bearer omz_k_");
    c.set("actor", await (key ? authenticator() : h.state.authenticator())(h.state, headers));
    await next();
  };
  const routes = routeTree([{ app: connectionsSpec().routes(h.state), gate: undefined }]);
  return compose(routes, () => new Response(null, { status: 404 }), [signIn]);
}

/** A manifest of module `id` that runs the image `localhost/<id>:<version>` on K3s. */
function imageManifest(id: string, version: string, extra: Record<string, unknown> = {}): Manifest {
  return manifest(id, { runtime: { health: "/healthz", image: `localhost/${id}:${version}` }, version, ...extra });
}

/** The operation ids of a module's stored API document, sorted. */
function operationIds(row: store.Row): string[] {
  const doc = row.openapi as { paths?: Record<string, Record<string, { operationId?: string }>> } | null;
  const paths = Object.values(doc?.paths ?? {});
  return paths.flatMap((item) => Object.values(item).map((op) => op.operationId ?? "")).toSorted();
}

/** Where the app loads the current version of module `id`'s UI, or `null` when no UI is registered. */
async function uiEntry(h: Harness, id: string): Promise<string | null> {
  const rows = await h.state.db().pool().unsafe(
    "SELECT v.url FROM omz.platform_plugins p JOIN omz.platform_plugin_versions v " +
      "ON v.plugin_id = p.id AND v.version = p.current_version WHERE p.id = $1",
    [install.pluginId(id)],
  );
  return (rows[0]?.["url"] as string | undefined) ?? null;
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

  // Not in the Rust tests. v0.2.5 saved an update made while a module was off.
  // Turning it on then started the binary it had before, with the operations and UI it had before.
  test("an_update_made_while_off_runs_when_the_module_is_turned_on", async () => {
    const id = "zzoff";
    const served = pod(id);
    const made = await onK3s(id, served);
    if (made === null) return;
    const [h, k3s] = made;
    await using temp = h.temp;
    const body = (version: string): InstallBody => ({
      manifest: imageManifest(id, version, { secrets: ["SIGNING_KEY"] }),
      source: null,
    });
    let row = await install.install(h.state, body("1.0.0"));
    expect([row.status, operationIds(row)]).toEqual(["running", [`${id}.echo`]]);
    expect(await uiEntry(h, id)).toBe(`/modules/${id}/ui/remoteEntry.js?v=1.0.0`);
    row = await install.setEnabled(h.state, id, ModuleState.from(false));
    expect(row.status).toBe("stopped");
    served.ops.push("greet");
    const applied = k3s.applied().length;
    row = await install.update(h.state, id, body("2.0.0"));
    expect([row.enabled, row.status, row.manifest.version]).toEqual([false, "stopped", "2.0.0"]);
    expect(k3s.applied().length, "nothing runs while the module is off").toBe(applied);
    row = await install.setEnabled(h.state, id, ModuleState.from(true));
    expect([row.status, operationIds(row)]).toEqual(["running", [`${id}.echo`, `${id}.greet`]]);
    expect(await uiEntry(h, id)).toBe(`/modules/${id}/ui/remoteEntry.js?v=2.0.0`);
    const image = `"image":"localhost/${id}:2.0.0"`;
    expect(k3s.applied().slice(applied).some((text) => text.includes(image))).toBe(true);
    // Off and on again with nothing new, it only starts again: its API document is not read again.
    const documents = served.documents();
    await install.setEnabled(h.state, id, ModuleState.from(false));
    row = await install.setEnabled(h.state, id, ModuleState.from(true));
    expect([row.status, served.documents()]).toEqual(["running", documents]);
    // A secret set while it is off reaches it when it is turned on, through the same deploy.
    await install.setEnabled(h.state, id, ModuleState.from(false));
    const before = k3s.applied().length;
    await install.setSecret(h.state, ADMIN, id, "SIGNING_KEY", "new-key");
    expect(k3s.applied().length).toBe(before);
    row = await install.setEnabled(h.state, id, ModuleState.from(true));
    expect([row.status, served.documents()]).toEqual(["running", documents + 1]);
    const sealed = `"module.SIGNING_KEY":"${Buffer.from("new-key").toString("base64")}"`;
    expect(k3s.applied().slice(before).some((text) => text.includes(sealed))).toBe(true);
    await install.remove(h.state, id, Purge.Data);
    await temp.drop();
  });

  // Not in the Rust tests. v0.2.5 only flipped the switch of a module whose install failed, so a pod or unit left
  // by the failed deploy went on restarting while the module showed as off.
  test("turning_off_a_failed_module_stops_its_process", async () => {
    const id = "zzfail";
    const served = pod(id);
    const made = await onK3s(id, served);
    if (made === null) return;
    const [h, k3s] = made;
    await using temp = h.temp;
    const pool = h.state.db().pool();
    await running(h.state, imageManifest(id, "1.0.0"), served.port);
    await store.setStatus(pool, id, "failed", "the service did not answer");
    let row = await install.setEnabled(h.state, id, ModuleState.from(false));
    expect([row.enabled, row.status, row.detail]).toEqual([false, "failed", "the service did not answer"]);
    expect(scaledToZero(k3s, id)).toBe(1);
    row = await install.setEnabled(h.state, id, ModuleState.from(true));
    expect([row.enabled, row.status, scaledToZero(k3s, id)]).toEqual([true, "failed", 1]);
    // A failed deploy may never have made the Deployment: there is nothing to stop then.
    k3s.setMissing(true);
    row = await install.setEnabled(h.state, id, ModuleState.from(false));
    expect([row.enabled, row.status]).toEqual([false, "failed"]);
    await install.remove(h.state, id, Purge.Data);
    await temp.drop();
  });

  // Not in the Rust tests. A module turned off while its install waited for its health check ran once the install
  // ended, with its UI on.
  test("a_module_turned_off_while_it_installs_stays_off", async () => {
    const id = "zzbusy";
    const served = pod(id);
    const made = await onK3s(id, served);
    if (made === null) return;
    const [h, k3s] = made;
    await using temp = h.temp;
    served.healthy = false;
    const installing = install.install(h.state, { manifest: imageManifest(id, "1.0.0"), source: null });
    for (let i = 0; i < 1000 && served.checks() === 0; i += 1) await Bun.sleep(10);
    let row = await install.setEnabled(h.state, id, ModuleState.from(false));
    expect([row.enabled, row.status, scaledToZero(k3s, id)]).toEqual([false, "installing", 1]);
    served.healthy = true;
    row = await installing;
    expect([row.enabled, row.status, await uiOn(h, id)]).toEqual([false, "stopped", false]);
    const calls = k3s.calls();
    const lastScale = calls.findLastIndex((line) => line.includes(" scale "));
    expect(lastScale).toBeGreaterThan(calls.findLastIndex((line) => line.includes(" apply ")));
    expect(scaledToZero(k3s, id)).toBe(2);
    await install.remove(h.state, id, Purge.Data);
    await temp.drop();
  });

  // Not in the Rust tests. A server that stopped during an install or update left the module `installing` for good:
  // no health checks, no events, and nothing said what to do.
  test("a_change_the_server_did_not_finish_shows_as_failed_once_it_starts", async () => {
    const served = pod("zzbusy");
    const made = await onK3s("zzbusy", served);
    if (made === null) return;
    const [h, k3s] = made;
    await using temp = h.temp;
    const pool = h.state.db().pool();
    // Two changes the last run did not finish, one of a module turned off meanwhile, and a module that runs.
    await running(h.state, imageManifest("zzcut", "1.0.0"), 17981);
    await store.setStatus(pool, "zzcut", "installing", "");
    await running(h.state, imageManifest("zzcutoff", "1.0.0"), 17982);
    await store.setStatus(pool, "zzcutoff", "installing", "");
    await store.setEnabled(pool, "zzcutoff", ModuleState.from(false));
    await running(h.state, imageManifest("zzok", "1.0.0"), 17983);
    // And an install this server runs now, waiting for its health check.
    served.healthy = false;
    const installing = install.install(h.state, { manifest: imageManifest("zzbusy", "1.0.0"), source: null });
    for (let i = 0; i < 1000 && served.checks() === 0; i += 1) await Bun.sleep(10);
    start(h.state);
    const detailOf = async (id: string): Promise<string> => (await store.get(pool, id)).detail;
    for (let i = 0; i < 500 && (await detailOf("zzcutoff")) === ""; i += 1) await Bun.sleep(10);
    const off = await store.get(pool, "zzcutoff");
    expect([off.enabled, off.status, off.detail]).toEqual([false, "failed", install.interruptedDetail("zzcutoff")]);
    expect(scaledToZero(k3s, "zzcutoff"), "a module turned off does not run").toBe(1);
    // The health checks of the same round may already have found it running; the detail stays until an update.
    const cut = await store.get(pool, "zzcut");
    expect(cut.detail).toBe(install.interruptedDetail("zzcut"));
    expect(cut.status).not.toBe("installing");
    expect((await store.get(pool, "zzok")).detail).toBe("");
    expect(store.rowStatus(await store.get(pool, "zzbusy"))).toBe("installing");
    served.healthy = true;
    expect((await installing).status).toBe("running");
    for (const id of ["zzcut", "zzcutoff", "zzok", "zzbusy"]) await install.remove(h.state, id, Purge.Data);
    await temp.drop();
  });

  // Not in the Rust tests. An update whose manifest dropped `ui` or `api.openapi` kept the operations and the page
  // of the version before, which then answered 404.
  test("role_defaults_come_with_the_first_install_only", async () => {
    const id = "zzdefaults";
    const realm = servicesRealm(SHARED_ROLES);
    const served = pod(id);
    const made = await onK3s(id, served, realm.url);
    if (made === null) return;
    const [h] = made;
    await using temp = h.temp;
    temp.onDrop(() => withdraw(id));
    const body = (version: string): InstallBody => ({
      manifest: imageManifest(id, version, { roles: { member: [`${id}:read`, `${id}:write`] } }),
      source: null,
    });
    const own = (name: string): boolean => name.startsWith(`${id}:`);
    const held = () => ({
      member: realm.composites("member").filter(own),
      admin: realm.composites("admin").filter(own),
    });
    // The first install gives the built-in roles the manifest's defaults.
    await install.install(h.state, body("1.0.0"));
    expect(held()).toEqual({ member: [`${id}:read`, `${id}:write`], admin: [`${id}:admin`] });
    // v0.2.5 dropped the member's read at a restart, or an admin took it away in Access.
    const client = await kc.Keycloak.new(h.state);
    const url = client.url(["roles", "member", "composites"]);
    const reps = await client.getJson<{ name: string }[]>(url, "role");
    await client.send(client.request("DELETE", url).json(reps.filter((rep) => rep.name === `${id}:read`)), "role");
    expect(held().member).toEqual([`${id}:write`]);
    // An update by hand gives nothing back, nor does the catalog's move to its pin (the same update with no body).
    // The member's reads stay 403 until an admin grants them in Access.
    let row = await install.update(h.state, id, body("2.0.0"));
    expect([row.status, row.manifest.version]).toEqual(["running", "2.0.0"]);
    expect(held()).toEqual({ member: [`${id}:write`], admin: [`${id}:admin`] });
    // Nor does turning the module off and on, or setting a secret.
    await install.setEnabled(h.state, id, ModuleState.from(false));
    row = await install.setEnabled(h.state, id, ModuleState.from(true));
    expect(row.status).toBe("running");
    expect(held()).toEqual({ member: [`${id}:write`], admin: [`${id}:admin`] });
    await install.remove(h.state, id, Purge.Data);
  }, 60_000);

  test("an_update_without_a_ui_or_an_api_document_takes_them_away", async () => {
    const id = "zzbare";
    const served = pod(id);
    const made = await onK3s(id, served);
    if (made === null) return;
    const [h] = made;
    await using temp = h.temp;
    let row = await install.install(h.state, { manifest: imageManifest(id, "1.0.0"), source: null });
    expect(operationIds(row)).toEqual([`${id}.echo`]);
    expect(await uiEntry(h, id)).toBe(`/modules/${id}/ui/remoteEntry.js?v=1.0.0`);
    const paths = async (): Promise<string[]> => Object.keys((await openapi(h.state)).paths);
    expect(await paths()).toContain(`/api/v1/${id}/echo`);
    const full = imageManifest(id, "2.0.0");
    const bare: Manifest = { ...full, api: { ...full.api, openapi: null }, ui: null };
    row = await install.update(h.state, id, { manifest: bare, source: null });
    expect([row.status, row.openapi, await uiEntry(h, id), await uiOn(h, id)]).toEqual(["running", null, null, null]);
    expect(await paths()).not.toContain(`/api/v1/${id}/echo`);
    await install.remove(h.state, id, Purge.Data);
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
    for (const id of ["people", "drive", "expenses", "crm", "audit", "mentions"]) {
      const refused = await failure(install.install(h.state, { manifest: manifest(id), source: null }));
      const answer = [id, refused.status(), refused.body().error.code, refused.message.includes(": id: ")];
      expect(answer).toEqual([id, 422, "invalid_manifest", true]);
    }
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

  // Not in the Rust tests. A purge dropped the schema and role only when the manifest still asked for a database,
  // so an update that turned `database` off left both behind for good.
  test("a_purge_drops_the_schema_and_role_an_earlier_version_made", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    const pool = h.state.db().pool();
    const withData = manifest("zzdata", { database: true });
    await failure(install.install(h.state, { manifest: withData, source: null }));
    const role = roleName("zzdata", await scalar<string>(pool, "SELECT current_database()"));
    const present = async (): Promise<[boolean, boolean]> => [
      await scalar<boolean>(pool, "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'zzdata')"),
      await scalar<boolean>(pool, "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)", [role]),
    ];
    expect(await present()).toEqual([true, true]);
    const without: Manifest = { ...structuredClone(withData), database: false, version: "2.0.0" };
    await failure(install.update(h.state, "zzdata", { manifest: without, source: null }));
    expect((await store.get(pool, "zzdata")).db_role).toBeNull();
    await install.remove(h.state, "zzdata", Purge.Data);
    expect(await present()).toEqual([false, false]);
    await temp.drop();
  });

  // Not in the Rust tests. v0.2.5 deleted the module's realm roles on a plain remove, which took every grant of them
  // from people and custom roles; a reinstall made the roles again, held by nobody.
  test("a_remove_keeps_the_grants_of_the_module_and_a_purge_drops_them", async () => {
    const id = "zzgrant";
    const served = pod(id);
    const realm = servicesRealm(SHARED_ROLES);
    const made = await onK3s(id, served, realm.url);
    if (made === null) return;
    const [h] = made;
    await using temp = h.temp;
    const body = (): InstallBody => ({ manifest: imageManifest(id, "1.0.0"), source: null });
    const greet = `${id}:greet`;
    const admin = Actor.user({ id: ADA, email: "ada@example.com", roles: ["admin"] });
    const catalogued = async (): Promise<boolean> => (await me(h.state, admin)).permissions.includes(greet);
    expect((await install.install(h.state, body())).status).toBe("running");
    realm.holds("helpers", [greet]);
    realm.grant(ADA, [greet]);
    expect(await catalogued()).toBe(true);
    await install.remove(h.state, id, Purge.Keep);
    expect(realm.roles()).toContain(greet);
    expect([realm.composites("helpers"), realm.granted(ADA)]).toEqual([[greet], [greet]]);
    expect(await catalogued(), "a removed module leaves the Access catalog").toBe(false);
    expect((await install.install(h.state, body())).status).toBe("running");
    expect([realm.composites("helpers"), realm.granted(ADA), await catalogued()]).toEqual([[greet], [greet], true]);
    await install.remove(h.state, id, Purge.Data);
    expect(realm.roles().filter((role) => role.startsWith(`${id}:`))).toEqual([]);
    expect([realm.composites("helpers"), realm.granted(ADA), await catalogued()]).toEqual([[], [], false]);
    await temp.drop();
  });

  // Not in the Rust tests. A purge after a removal without purge answered 404.
  // What that removal kept stayed out of reach: the schema with its rows, the role, the secrets, the realm roles,
  // the account and the state directory.
  test("a_purge_after_a_removal_deletes_what_the_removal_kept", async () => {
    const id = "zzkept";
    const served = pod(id);
    const realm = servicesRealm(SHARED_ROLES);
    const made = await onK3s(id, served, realm.url);
    if (made === null) return;
    const [h, k3s] = made;
    await using temp = h.temp;
    const pool = h.state.db().pool();
    const body = (): InstallBody => ({
      manifest: imageManifest(id, "1.0.0", { database: true, secrets: ["SIGNING_KEY"] }),
      source: null,
    });
    const role = roleName(id, await scalar<string>(pool, "SELECT current_database()"));
    // A binary version of the module may have run before and left the state directory of its unit.
    const stateDir = join(HOST_PATHS.state, "private", `omz-svc-${id}`);
    const secretNames = async (): Promise<string[]> => {
      const rows = await pool.unsafe("SELECT name FROM omz.services_secrets WHERE module = $1", [id]);
      return rows.map((row) => String(row["name"])).toSorted();
    };
    const kept = async (): Promise<Json> => [
      await scalar<boolean>(pool, "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1)", [id]),
      await scalar<boolean>(pool, "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)", [role]),
      await secretNames(),
      realm.roles().filter((name) => name.startsWith(`${id}:`)),
      realm.users(),
      existsSync(stateDir),
    ];
    expect((await install.install(h.state, body())).status).toBe("running");
    await pool.unsafe(`CREATE TABLE ${id}.notes (body text)`);
    await pool.unsafe(`INSERT INTO ${id}.notes VALUES ('kept')`);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "notes.db"), "kept");
    const uri = `/api/v1/services/${id}`;
    expect((await call(h.app, "DELETE", uri, ADMIN_USER))[0]).toBe(204);
    // K3s deletes the Deployment of a removed module; the fake keeps it until it is told.
    k3s.setMissing(true);
    // A plain removal finds no module now. Two ids are never purged: a built-in module's, whose engine keeps secrets
    // under it, and one no manifest may take. None of these calls touches anything.
    const [plain, , missing] = await call(h.app, "DELETE", uri, ADMIN_USER);
    expect([plain, code(missing)]).toEqual([404, "not_found"]);
    for (const other of ["drive", "pg_kept"]) {
      await store.putSecret(h.state, other, "ADMIN_PASSWORD", "engine");
      const [refused, , refusal] = await call(h.app, "DELETE", `/api/v1/services/${other}?purge=true`, ADMIN_USER);
      const engine = await store.secret(h.state, other, "ADMIN_PASSWORD");
      expect([other, refused, code(refusal), engine]).toEqual([other, 404, "not_found", "engine"]);
    }
    const levels = ["admin", "greet", "read", "write"].map((level) => `${id}:${level}`);
    const secrets = [store.DB_PASSWORD, store.MODULE_TOKEN, "SIGNING_KEY"];
    expect(await kept()).toEqual([true, true, secrets, levels, [install.serviceEmail(id)], true]);
    const [status, , answer] = await call(h.app, "DELETE", `${uri}?purge=true`, ADMIN_USER);
    expect([status, answer]).toEqual([204, ""]);
    expect(await kept()).toEqual([false, false, [], [], [], false]);
    const [again, , gone] = await call(h.app, "DELETE", `${uri}?purge=true`, ADMIN_USER);
    expect([again, code(gone)]).toEqual([404, "not_found"]);
    // Installed again, the module starts without the old data, and its purge answers as the one above did.
    k3s.setMissing(false);
    expect((await install.install(h.state, body())).status).toBe("running");
    expect(await scalar<number>(pool, "SELECT count(*)::int FROM pg_tables WHERE schemaname = $1", [id])).toBe(0);
    const [normal, , normalAnswer] = await call(h.app, "DELETE", `${uri}?purge=true`, ADMIN_USER);
    expect([normal, normalAnswer]).toEqual([status, answer]);
    const audit = await pool.unsafe("SELECT action, data FROM omz.audit_log WHERE target = $1 ORDER BY id", [
      `module:${id}`,
    ]);
    const service = { kind: "service" };
    expect(audit.map((entry) => [entry["action"], entry["data"]])).toEqual([
      ["modules.remove", { ...service, outcome: "ok", version: "1.0.0" }],
      ["modules.remove", { ...service, error: "not_found", outcome: "failed", version: null }],
      ["modules.purge", { ...service, outcome: "ok", version: null }],
      ["modules.purge", { ...service, error: "not_found", outcome: "failed", version: null }],
      ["modules.purge", { ...service, outcome: "ok", version: "1.0.0" }],
    ]);
    await temp.drop();
  });

  // Not in the Rust tests. v0.2.5 gave the module token no `connections:read`.
  // So a module asking for a connection, the documented way to reach an outside system, got 403.
  test("a_module_token_can_ask_for_a_connection", async () => {
    const id = "zzlink";
    const served = pod(id);
    const realm = servicesRealm(SHARED_ROLES);
    const made = await onK3s(id, served, realm.url, [connectionsSpec()]);
    if (made === null) return;
    const [h] = made;
    await using temp = h.temp;
    expect((await install.install(h.state, { manifest: imageManifest(id, "1.0.0"), source: null })).status).toBe(
      "running",
    );
    const app = connectionsApp(h);
    realm.grant(ADA, ["admin"]);
    const upstream = {
      name: "Example ERP",
      slug: "example-erp",
      description: "The ERP.",
      base_url: "https://erp.example.com",
      auth_kind: "header",
      auth_parameter: "X-Api-Key",
    };
    const [created, , connection] = await call(app, "POST", "/api/v1/connections", ADMIN_USER, upstream);
    expect(created, JSON.stringify(connection)).toBe(201);
    const token = await store.secret(h.state, id, store.MODULE_TOKEN);
    const asking = { connection_slug: "example-erp", level: "read", reason: "sync the orders" };
    const [status, , body] = await call(app, "POST", "/api/v1/connections/requests", `Bearer ${token}`, asking);
    expect([status, body["status"], body["connection_slug"]], JSON.stringify(body)).toEqual([
      201,
      "pending",
      "example-erp",
    ]);
    // The same module as v0.2.5 left it: its key and its account without connections:read.
    const pool = h.state.db().pool();
    let row = await store.get(pool, id);
    const scopes = install.tokenScopes(id).filter((scope) => scope !== "connections:read");
    await pool.unsafe("UPDATE omz.access_api_keys SET scopes = $2 WHERE id = $1", [row.token_key, scopes]);
    const client = await kc.Keycloak.new(h.state);
    const mappings = client.url(["users", row.service_user ?? "", "role-mappings", "realm"]);
    const reps = await client.getJson<{ name: string }[]>(mappings, "role");
    const doomed = reps.filter((r) => r.name === "connections:read");
    await client.send(client.request("DELETE", mappings).json(doomed), "role");
    const before = { key: row.token_key, token, account: realm.granted(row.service_user ?? "") };
    expect(before.account).not.toContain("connections:read");
    // An update keeps the token, its bytes and its scopes, and the account gains no role.
    // The catalog's move to its pin is the same update with no body.
    row = await install.update(h.state, id, { manifest: imageManifest(id, "2.0.0"), source: null });
    expect(row.status).toBe("running");
    const after = {
      key: row.token_key,
      token: await store.secret(h.state, id, store.MODULE_TOKEN),
      account: realm.granted(row.service_user ?? ""),
    };
    expect(after).toEqual(before);
    const [held] = await pool.unsafe("SELECT scopes FROM omz.access_api_keys WHERE id = $1", [row.token_key]);
    expect(held?.["scopes"]).toEqual(scopes);
    // So its connection request is still refused, as on v0.2.5.
    const [again] = await call(app, "POST", "/api/v1/connections/requests", `Bearer ${token}`, asking);
    expect(again).toBe(403);
    await install.remove(h.state, id, Purge.Data);
    await temp.drop();
  });

  // A module token is made once and kept, as v0.2.5 kept it: its scopes are those it was made with.
  test("a_module_token_is_made_once_and_kept_through_updates", async () => {
    const id = "zzkey";
    const served = pod(id);
    const h = await harness({ keycloak: openKeycloak(), modules: [identitySpec()] });
    if (h === null) return;
    await using temp = h.temp;
    const pool = h.state.db().pool();
    // A binary module: a systemctl that does nothing, and the pod answers on the module's port.
    const bin = join(h.data, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "systemctl"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const binary = join(h.data, "svc");
    writeFileSync(binary, "binary");
    // The server takes only a binary everyone may read and run; the umask (077 in some shells) masks the mode
    // writeFileSync sets, so chmod sets it whole.
    chmodSync(binary, 0o755);
    const path = process.env["PATH"];
    process.env["PATH"] = `${bin}:${path ?? ""}`;
    try {
      const wanted = manifest(id, { runtime: { binary, health: "/healthz" } });
      await running(h.state, wanted, served.port);
      const update = (): Promise<store.Row> => install.update(h.state, id, { manifest: wanted, source: null });
      const scopes = install.tokenScopes(id);
      // The module's key, the token it was handed, and every key of its account with their scopes.
      const keys = async (): Promise<[string | null, string | null, Json]> => {
        const row = await store.get(pool, id);
        const env = readFileSync(envPath(h.data, id), "utf8").split("\n");
        const token = env.find((line) => line.startsWith("OMZ_MODULE_TOKEN="))?.slice("OMZ_MODULE_TOKEN=".length);
        expect(token).toBe((await store.secret(h.state, id, store.MODULE_TOKEN)) ?? "");
        const owned = "SELECT id, scopes FROM omz.access_api_keys WHERE owner = $1";
        const all = await pool.unsafe(owned, [row.service_user]);
        return [row.token_key, token ?? null, all.map((key) => [key["id"], key["scopes"]])];
      };
      const older = async (key: string | null): Promise<void> => {
        const without = scopes.filter((scope) => scope !== "connections:read");
        await pool.unsafe("UPDATE omz.access_api_keys SET scopes = $2 WHERE id = $1", [key, without]);
      };
      await update();
      const [first, token] = await keys();
      expect(await keys()).toEqual([first, token, [[first, scopes]]]);
      await update();
      expect(await keys(), "a key that holds what it should is kept").toEqual([first, token, [[first, scopes]]]);
      // A key from before connections:read: an update keeps it, with its scopes and its token.
      await older(first);
      const without = scopes.filter((scope) => scope !== "connections:read");
      expect((await update()).status).toBe("running");
      expect(await keys()).toEqual([first, token, [[first, without]]]);
      // Turned off and on again, the same.
      await install.setEnabled(h.state, id, ModuleState.from(false));
      expect((await install.setEnabled(h.state, id, ModuleState.from(true))).status).toBe("running");
      expect(await keys()).toEqual([first, token, [[first, without]]]);
      await install.remove(h.state, id, Purge.Data);
    } finally {
      process.env["PATH"] = path;
    }
    await temp.drop();
  });

  // Not in the Rust tests. v0.2.5 ran two changes of one module side by side.
  // An update or a removal made during an install's health wait changed or deleted the row under it.
  test("changes_of_one_module_wait_for_each_other", async () => {
    const id = "zzqueue";
    const served = pod(id);
    const made = await onK3s(id, served);
    if (made === null) return;
    const [h] = made;
    await using temp = h.temp;
    const pool = h.state.db().pool();
    served.healthy = false;
    const installing = install.install(h.state, { manifest: imageManifest(id, "1.0.0"), source: null });
    for (let i = 0; i < 1000 && served.checks() === 0; i += 1) await Bun.sleep(10);
    const ended: string[] = [];
    const updating = install.update(h.state, id, { manifest: imageManifest(id, "2.0.0"), source: null });
    const removing = install.remove(h.state, id, Purge.Data);
    void updating.then(() => ended.push("update"));
    void removing.then(() => ended.push("remove"));
    // While the install waits for its health check, one more check goes by: the other two changes wait meanwhile.
    const checks = served.checks();
    for (let i = 0; i < 1000 && served.checks() <= checks; i += 1) await Bun.sleep(10);
    const row = await store.get(pool, id);
    expect([ended, row.status, row.manifest.version]).toEqual([[], "installing", "1.0.0"]);
    served.healthy = true;
    expect([(await installing).status, (await updating).status]).toEqual(["running", "running"]);
    await removing;
    expect([ended, await store.find(pool, id)]).toEqual([["update", "remove"], null]);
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

  test("module_changes_are_in_the_audit_log", async () => {
    const h = await harness();
    if (h === null) return;
    await using temp = h.temp;
    await running(h.state, manifest("hello", {}), 17997);
    const pool = h.state.db().pool();
    const version = (await store.get(pool, "hello")).manifest.version;
    // A failed module switches without its process, which this harness does not run.
    await store.setStatus(pool, "hello", "failed", "broken");
    const admin = "Bearer user:admin";
    expect((await call(h.app, "PATCH", "/api/v1/services/hello", admin, { enabled: false }))[0]).toBe(200);
    expect((await call(h.app, "PUT", "/api/v1/services/hello", admin, null))[0]).toBe(400);
    expect((await call(h.app, "DELETE", "/api/v1/services/hello?purge=true", admin, null))[0]).toBe(204);
    expect((await call(h.app, "DELETE", "/api/v1/services/nobody", admin, null))[0]).toBe(404);
    // A refused caller changes nothing, so nothing is recorded.
    expect((await call(h.app, "DELETE", "/api/v1/services/nobody", "Bearer user:services:read", null))[0]).toBe(403);
    const rows = await pool.unsafe(
      "SELECT action, target, actor_kind, data FROM omz.audit_log WHERE action LIKE 'modules.%' ORDER BY id",
    );
    const entries = rows.map((r) => [r["action"], r["target"], r["actor_kind"], r["data"]]);
    expect(entries).toEqual([
      ["modules.disable", "module:hello", "user", { kind: "service", outcome: "ok", version }],
      [
        "modules.update",
        "module:hello",
        "user",
        { error: "manifest_or_source", kind: "service", outcome: "failed", version },
      ],
      ["modules.purge", "module:hello", "user", { kind: "service", outcome: "ok", version }],
      [
        "modules.remove",
        "module:nobody",
        "user",
        { error: "not_found", kind: "service", outcome: "failed", version: null },
      ],
    ]);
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
    // The audit log names the secret, never its value.
    const entry: [string, Json] = ["services:hello", { name: "SIGNING_KEY" }];
    expect(await audited(pool, "services.secret_set")).toEqual([entry]);
    for (const [path, sent, expected] of [
      ["/api/v1/services/hello/secrets/OTHER", { value: "x" }, "unknown_secret"],
      [uri, { value: "" }, "invalid_secret"],
      [uri, { value: "a\nb" }, "invalid_secret"],
    ] as const) {
      const [refused, , answer] = await call(h.app, "PUT", path, admin, sent);
      expect([refused, code(answer)]).toEqual([400, expected]);
    }
    await store.setStatus(pool, "hello", "running", "");
    const error = await failure(install.setSecret(h.state, ADMIN, "hello", "SIGNING_KEY", "new-key"));
    expect(store.rowStatus(await store.get(pool, "hello")), error.message).toBe("failed");
    expect(await audited(pool, "services.secret_set"), "refused values leave no entry").toEqual([entry, entry]);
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
    expect(first["image"]).toBe("ghcr.io/couplet-physical-ai/omz-procure:0.2.5");
    expect(first["source"]).toBe("openprocure");
    expect(first["revision"]).toBe("86ade856080de604d18b992a53b6601308aa27a8");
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
