//! The shared harness for the services module's PostgreSQL tests. Each test gets its own database, a fake Keycloak,
//! and fake services on local ports. Tests skip when `OMZ_TEST_DATABASE_URL` is unset.
//!
//! Bun requires these differences from the Rust helpers:
//!
//! - `TempDb` wraps core's `TempDb`, which creates and drops each test database. It adds cleanup for work registered
//!   with `onDrop`, engine databases `<name>_<id>`, module roles, and the test's login roles.
//!   Core's `TempRole` is registered with `dropAfter`.
//!
//! - Rust's `Drop` becomes `[Symbol.asyncDispose]`. Use `await using`, or call it where the Rust test called
//!   `drop(temp)`. The explicit call is `await temp.drop()`.
//!   Databases are dropped without `WITH (FORCE)`, as core does.
//!
//! - `Bun.serve` cannot answer a raw HTTP upgrade (`101` with `upgrade: echo`). The fake service uses a WebSocket
//!   upgrade route that echoes each message in uppercase.
//!
//! - `Seen` is a plain array because there is one event loop and no mutex.
//!
//! The app uses the server's composer (`server/compose.ts`) for module routes and the `/api/{*rest}` proxy.
//! Paths match as they did with matchit. A method unsupported by a path returns 405, as in the Rust harness's axum
//! `Router`. Unmatched paths get axum's default fallback: an empty 404.

import { createPublicKey, verify as verifySignature } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import postgres from "postgres";

import {
  Actor,
  AppState,
  audit,
  type Authenticator,
  Config,
  Db,
  type ModuleSpec,
  newId,
  type OmzEnv,
  settings,
  type Sql,
  SocketAddr,
  uuidFromU128,
  websocket,
} from "../../../core/index.ts";
import { TempDb as CoreTempDb, type TempRole as CoreTempRole } from "../../../core/testing.ts";
import { compose, routeTree } from "../../../server/compose.ts";
import { kc } from "../../identity/index.ts";
import { spec as platformSpec } from "../../platform/index.ts";
import { isBackupOf } from "../backup.ts";
import { roleName } from "../database.ts";
import type { Engine, EngineFuture, OwnBackup } from "../engines.ts";
import { dispatch } from "../events.ts";
import { type Manifest, fromValue } from "../manifest.ts";
import { proxy, spec as servicesSpec } from "../index.ts";
import { HOST_PATHS } from "../runtime.ts";
import * as store from "../store.ts";

/** A JSON value as the tests read it (Rust's `serde_json::Value`). */
// oxlint-disable-next-line typescript/no-explicit-any
export type Json = any;

/** Drops a connection that stays idle this long, so a forgotten admin pool never holds the test run open. */
const IDLE_SECONDS = 5;

function adminPool(base: string): Sql {
  return postgres(base, {
    max: 1,
    idle_timeout: IDLE_SECONDS,
    connect_timeout: 10,
    onnotice: () => {},
  }) as unknown as Sql;
}

/**
 * A database of its own for one test, made and dropped by core's `TempDb` (server/src/core/testing.ts).
 * `drop()` removes it with the engine databases and module roles the code under test made for it.
 * When a test stops first, `[Symbol.asyncDispose]` (Rust's `Drop`) does it.
 * So failing tests leave nothing behind on the PostgreSQL server.
 */
export class TempDb {
  /** Work to do before the database goes, such as closing the state's pool and removing the data directory. */
  readonly #cleanups: (() => Promise<void> | void)[] = [];
  /** Login roles of the test itself (core's `TempRole`), dropped after the databases they may own. */
  readonly #roles: CoreTempRole[] = [];
  /** Set once core's drop has run (it ends core's own connection, so it runs once, whatever it answered). */
  #coreDropped = false;
  removed = false;

  private constructor(
    readonly core: CoreTempDb,
    /** A connection to the server's base database, for the test's own statements and the cleanup. */
    readonly admin: Sql,
    readonly base: string,
  ) {}

  /** The database's name, `omz_t_<v7 simple>`. */
  get name(): string {
    return this.core.name;
  }

  /** The database's connection string. */
  get url(): string {
    return this.core.url;
  }

  /** Returns `null` and writes a note to stderr when `OMZ_TEST_DATABASE_URL` is unset. The test then returns early. */
  static async create(): Promise<TempDb | null> {
    const core = await CoreTempDb.create();
    if (core === null) return null;
    const base = process.env["OMZ_TEST_DATABASE_URL"] ?? "";
    return new TempDb(core, adminPool(base), base);
  }

  /** Runs `cleanup` before the database is removed (latest first). */
  onDrop(cleanup: () => Promise<void> | void): void {
    this.#cleanups.push(cleanup);
  }

  /**
   * Drops `role` (a login role the test made with core's `TempRole`) once the databases are gone, so the role
   * may own the test database.
   */
  dropAfter(role: CoreTempRole): void {
    this.#roles.push(role);
  }

  async #cleanUp(): Promise<void> {
    while (this.#cleanups.length > 0) {
      const cleanup = this.#cleanups.pop();
      try {
        await cleanup?.();
      } catch (error) {
        process.stderr.write(`cleanup of ${this.name} failed: ${String(error)}\n`);
      }
    }
  }

  /**
   * Cleanup order:
   * 1. Engine databases `<name>_<id>`, created by the code under test rather than core.
   * 2. The test database through core's `TempDb.drop`.
   * 3. Module roles, which may own objects in either database.
   * 4. The test's login roles through core's `TempRole.drop`.
   */
  async #remove(admin: Sql): Promise<void> {
    await dropEngineDatabases(admin, this.name);
    if (!this.#coreDropped) {
      this.#coreDropped = true;
      await this.core.drop();
    }
    await dropRoles(admin, this.name);
    while (this.#roles.length > 0) {
      await this.#roles.shift()?.drop();
    }
  }

  /** Removes the database and its roles; throws when that fails (`temp.drop().await.unwrap()`). */
  async drop(): Promise<void> {
    await this.#cleanUp();
    try {
      await this.#remove(this.admin);
      this.removed = true;
    } finally {
      await this.admin.end({ timeout: 5 });
    }
  }

  /** Rust's `Drop`: removes what is left on a connection of its own and reports failures on stderr. */
  async [Symbol.asyncDispose](): Promise<void> {
    if (this.removed) return;
    this.removed = true;
    await this.#cleanUp();
    const admin = adminPool(this.base);
    try {
      await this.#remove(admin);
    } catch (error) {
      process.stderr.write(`left ${this.name} behind: ${String(error)}\n`);
    } finally {
      await admin.end({ timeout: 5 }).catch(() => {});
    }
  }
}

/**
 * Like core's `TempDb.drop`, this ends connections before dropping the engine database.
 * It ends sessions of the test role and roles it belongs to there, waiting up to 5 seconds for each.
 * Then it runs plain `DROP DATABASE IF EXISTS`.
 * It avoids `WITH (FORCE)`, which refuses when an autovacuum worker is present and the role may not signal it.
 * Failures are retried for a few seconds while ended sessions exit.
 */
async function dropDatabase(admin: Sql, database: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await admin.unsafe(
        "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity " +
          "WHERE datname = $1 AND pid <> pg_backend_pid() AND pg_has_role(current_user, usesysid, 'USAGE')",
        [database],
      );
      await admin`DROP DATABASE IF EXISTS ${admin(database)}`;
      return;
    } catch (error) {
      if (attempt >= 50) throw error;
      await Bun.sleep(100);
    }
  }
}

/** Drops every engine database `<name>_<id>` the code under test made next to the test database `name`. */
async function dropEngineDatabases(admin: Sql, name: string): Promise<void> {
  const engines = await admin.unsafe<{ datname: string }[]>(
    "SELECT datname::text AS datname FROM pg_database WHERE starts_with(datname, $1)",
    [`${name}_`],
  );
  for (const { datname } of engines) {
    await dropDatabase(admin, datname);
  }
}

/**
 * Drops every module role the code under test made for the test database `name`: they carry the database's tag.
 */
async function dropRoles(admin: Sql, name: string): Promise<void> {
  const tag = roleName("x", name).replace("omz_svc_x", "");
  const roles = await admin.unsafe<{ rolname: string }[]>(
    "SELECT rolname::text AS rolname FROM pg_roles " +
      "WHERE starts_with(rolname, 'omz_svc_') AND right(rolname, 7) = $1",
    [tag],
  );
  for (const { rolname } of roles) {
    await admin`DROP ROLE IF EXISTS ${admin(rolname)}`;
  }
}

/** Something that answers requests: a Hono app or a plain fetch handler. */
export interface Fetcher {
  fetch(request: Request, env?: unknown): Response | Promise<Response>;
}

/**
 * Serves `router` on a free local port and answers the port. The env carries the Bun server as `server`, as
 * the real listener's does, so WebSocket routes upgrade. The server does not keep the test run alive.
 */
export function listen(router: Fetcher): number {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: (request, bun) => router.fetch(request, { server: bun }),
    websocket,
  });
  server.unref();
  return server.port ?? 0;
}

/** A raw HTTP/1.1 server on a local port that keeps every request's bytes as received. */
export interface RawServer {
  port: number;
  /** Each request as it arrived: head and body, decoded byte for byte (latin1). */
  requests: string[];
  stop(): void;
}

/**
 * Listens on a free local port and keeps each request's exact bytes.
 * It reads the head and uses the `content-length` header to find the body. Bytes are decoded as latin1.
 * The `answer` callback supplies raw latin1 bytes. A `null` answer closes the connection without a response, as
 * with a reset after connection establishment.
 * The connection stays open for the next request, as with a pooled connection, unless the answer's head says
 * `connection: close`. Then it closes after sending the response.
 */
export function rawServer(answer: (request: string) => string | null): RawServer {
  const requests: string[] = [];
  const server = Bun.listen<{ chunks: Buffer[] }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        socket.data = { chunks: [] };
      },
      data(socket, chunk) {
        socket.data.chunks.push(Buffer.from(chunk));
        const text = Buffer.concat(socket.data.chunks).toString("latin1");
        const end = text.indexOf("\r\n\r\n");
        if (end === -1) return;
        const length = /\r\ncontent-length: *(\d+)\r\n/i.exec(text.slice(0, end + 2));
        const need = end + 4 + (length === null ? 0 : Number(length[1]));
        if (text.length < need) return;
        const request = text.slice(0, need);
        socket.data.chunks = [];
        requests.push(request);
        const reply = answer(request);
        if (reply === null) {
          socket.terminate();
          return;
        }
        socket.write(Buffer.from(reply, "latin1"));
        const head = reply.slice(0, reply.indexOf("\r\n\r\n") + 2);
        if (/\r\nconnection: *close\r\n/i.test(head)) socket.end();
      },
    },
  });
  return { port: server.port, requests, stop: () => server.stop(true) };
}

export const ADA = uuidFromU128(0xadan);

/** A Keycloak that knows Ada, and nothing about roles or users beyond her. */
export function fakeKeycloak(): string {
  const app = new Hono();
  app.post("/kc/realms/r/protocol/openid-connect/token", (c) => c.json({ access_token: "t", expires_in: 300 }));
  app.get("/kc/admin/realms/r/users/:id/role-mappings/realm/composite", (c) => c.json([{ name: "member" }]));
  app.get("/kc/admin/realms/r/users/:id", (c) =>
    c.json({
      email: "ada@example.com",
      enabled: true,
      firstName: "Ada",
      id: c.req.param("id"),
      lastName: "Lovelace",
    }),
  );
  return `http://127.0.0.1:${listen(app)}/kc`;
}

/**
 * A Keycloak that takes every change an install makes: the module's roles, its account and the account's grants.
 * It keeps nothing, so every list reads back empty and every role has no composites.
 */
export function openKeycloak(): string {
  const app = new Hono();
  const realm = "/kc/admin/realms/r";
  app.post("/kc/realms/r/protocol/openid-connect/token", (c) => c.json({ access_token: "t", expires_in: 300 }));
  app.post(`${realm}/users`, (c) => {
    const location = `${new URL(c.req.url).origin}${realm}/users/${newId()}`;
    return new Response(null, { status: 201, headers: { location } });
  });
  app.get(`${realm}/users/:id/role-mappings/realm/composite`, (c) => c.json([{ name: "member" }]));
  app.get(`${realm}/users/:id`, (c) => {
    const id = c.req.param("id");
    return c.json({ email: "svc@service.invalid", enabled: true, firstName: "Svc", id, lastName: "Module" });
  });
  app.get(`${realm}/roles/:name`, (c) => c.json({ id: newId(), name: c.req.param("name") }));
  app.get("*", (c) => c.json([]));
  app.post("*", () => new Response(null, { status: 201 }));
  app.on(["PUT", "DELETE"], "*", () => new Response(null, { status: 204 }));
  return `http://127.0.0.1:${listen(app)}/kc`;
}

/** A `k3s` that runs every module of the server as one ready pod, and what the server asked of it. */
export interface FakeK3s {
  /** The program to set as `[runtime] k3s`. */
  program: string;
  /** The arguments of every call, one line each. */
  calls(): string[];
  /** Every list of manifests the server applied, as JSON text. */
  applied(): string[];
  /** Takes the Deployment away (`missing`) or puts it back: `get deployment` prints nothing, `scale` fails. */
  setMissing(missing: boolean): void;
}

/**
 * A `k3s` in `dir` whose module Deployment `name` has one ready pod.
 * Its Service sends to that pod at `127.0.0.1:<port>`.
 * Every other change it is asked for succeeds and changes nothing.
 */
export function fakeK3s(dir: string, name: string, port: number): FakeK3s {
  const write = (file: string, value: unknown): void => writeFileSync(join(dir, file), JSON.stringify(value));
  const revision = { "deployment.kubernetes.io/revision": "1" };
  const hash = { "pod-template-hash": "h" };
  const pod = `${name}-h-p`;
  const deployment = {
    metadata: { annotations: revision, generation: 1, labels: {}, name },
    spec: { replicas: 1 },
    status: { availableReplicas: 1, observedGeneration: 1, readyReplicas: 1, replicas: 1, updatedReplicas: 1 },
  };
  write("deployment.json", deployment);
  write("replicasets.json", { items: [{ metadata: { annotations: revision, labels: hash, name: `${name}-h` } }] });
  write("pods.json", {
    items: [
      {
        metadata: { annotations: {}, labels: hash, name: pod },
        status: { conditions: [{ status: "True", type: "Ready" }], phase: "Running" },
      },
    ],
  });
  write("slices.json", {
    items: [{ endpoints: [{ conditions: { ready: true }, targetRef: { kind: "Pod", name: pod } }] }],
  });
  write("service.json", { spec: { clusterIP: "127.0.0.1", ports: [{ name: "http", port }] } });
  const script =
    `#!/bin/sh\ndir='${dir}'\necho "$*" >> "$dir/calls.log"\ncase " $* " in\n` +
    `  *" crictl "*) ;;\n` +
    `  *" get namespace "*) echo namespace/omz ;;\n` +
    `  *" apply "*) cat >> "$dir/applied.log"; echo >> "$dir/applied.log" ;;\n` +
    `  *" get "*" deployment "*) if [ -f "$dir/deployment.json" ]; then cat "$dir/deployment.json"; fi ;;\n` +
    `  *" scale "*) if [ ! -f "$dir/deployment.json" ]; then echo 'Error from server (NotFound)' >&2; exit 1; fi ;;\n` +
    `  *" get "*" replicaset "*) cat "$dir/replicasets.json" ;;\n` +
    `  *" get "*" pod "*) cat "$dir/pods.json" ;;\n` +
    `  *" get "*" endpointslice "*) cat "$dir/slices.json" ;;\n` +
    `  *" get "*" service "*) cat "$dir/service.json" ;;\n` +
    "esac\n";
  const program = join(dir, "k3s");
  writeFileSync(program, script);
  chmodSync(program, 0o755);
  const lines = (file: string): string[] => {
    const path = join(dir, file);
    return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((line) => line !== "") : [];
  };
  return {
    program,
    calls: () => lines("calls.log"),
    applied: () => lines("applied.log"),
    setMissing: (missing) => {
      if (missing) rmSync(join(dir, "deployment.json"), { force: true });
      else write("deployment.json", deployment);
    },
  };
}

function list(text: string): string[] {
  return text.split(",").filter((s) => s !== "");
}

/** `Bearer user:<roles>` signs in Ada with those roles, `Bearer key:<scopes>` as her API key. */
export const authenticate: Authenticator = (_state, headers) => {
  const header = headers.get("authorization") ?? "";
  const value = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  let actor: Actor;
  if (value.startsWith("user:")) {
    actor = Actor.user({ id: ADA, email: "ada@example.com", roles: list(value.slice("user:".length)) });
  } else if (value.startsWith("key:")) {
    actor = Actor.apiKey({ key_id: uuidFromU128(0x6e7n), owner: ADA, scopes: list(value.slice("key:".length)) });
  } else {
    actor = Actor.anonymous();
  }
  return Promise.resolve(actor);
};

/** The auth layer: the state's authenticator puts the actor on the request. */
export function putActor(state: AppState): MiddlewareHandler<OmzEnv> {
  return async (c, next) => {
    c.set("actor", await state.authenticator()(state, c.req.raw.headers));
    await next();
  };
}

export interface Harness {
  temp: TempDb;
  state: AppState;
  app: Hono<OmzEnv>;
  /** The server's data directory, removed with the database. */
  data: string;
}

/** What a test changes about the harness. */
export interface HarnessOptions {
  /** The Keycloak the server talks to; [`fakeKeycloak`] when unset. */
  keycloak?: string;
  /** Modules the server has besides services and platform, such as access for the module's API key. */
  modules?: ModuleSpec[];
}

export async function harness(options: HarnessOptions = {}): Promise<Harness | null> {
  const temp = await TempDb.create();
  if (temp === null) return null;
  return harnessOn(temp, temp.url, options);
}

/** The harness on `temp`, connected as `url`, which may name another user. */
export async function harnessOn(temp: TempDb, url: string, options: HarnessOptions = {}): Promise<Harness> {
  try {
    const data = mkdtempSync(join(tmpdir(), "omz-services-"));
    temp.onDrop(() => rmSync(data, { recursive: true, force: true }));
    // Binary modules' executables, units and state live in the test's own directory, never on the host.
    const host = { ...HOST_PATHS };
    const own = (name: string): string => join(data, "host", name);
    Object.assign(HOST_PATHS, { binaries: own("binaries"), state: own("state"), units: own("units") });
    temp.onDrop(() => {
      Object.assign(HOST_PATHS, host);
    });
    const config = Config.default();
    config.keycloak = { url: options.keycloak ?? fakeKeycloak() };
    config.dataDir = data;
    const state = new AppState(config, [servicesSpec(), platformSpec(), ...(options.modules ?? [])], authenticate);
    await state.attachDb(await Db.connect(url));
    const pool = state.db().pool();
    temp.onDrop(() => state.db().close());
    await settings.set(pool, kc.REALM_SETTING, "r");
    await settings.set(pool, kc.SECRET_SETTING, "s");
    const routes = servicesSpec().routes(state);
    routes.all("/api/*", (c: Context<OmzEnv>) => proxy(c, state));
    const app = compose(
      routeTree([{ app: routes, gate: undefined }]),
      () => new Response(null, { status: 404 }),
      [putActor(state)],
    );
    return { temp, state, app, data };
  } catch (error) {
    await temp[Symbol.asyncDispose]();
    throw error;
  }
}

/** What the fake service saw: the echoed requests and the events it was sent. */
export type Seen = Json[];

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

/** The request as the echo routes answer it: its path with the query and its headers by sorted name. */
function echoOf(request: Request): Json {
  const url = new URL(request.url);
  const names = [...new Set(request.headers.keys())].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const headers: Record<string, string> = {};
  for (const name of names) headers[name] = request.headers.get(name) ?? "";
  return { headers, path: `${url.pathname}${url.search}` };
}

/** `answer()` for `GET` and `HEAD`, else axum's `405` for a `get` route. */
function getOnly(request: Request, answer: () => Response): Response {
  return request.method === "GET" || request.method === "HEAD"
    ? answer()
    : new Response(null, { status: 405, headers: { allow: "GET,HEAD" } });
}

/** One event at once, the second after five seconds. */
function stream(): Response {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("data: one\n\n"));
      timer = setTimeout(() => {
        try {
          controller.enqueue(encoder.encode("data: two\n\n"));
          controller.close();
        } catch {
          // The reader is gone.
        }
      }, 5000);
    },
    cancel() {
      clearTimeout(timer);
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/**
 * A service with an echo route, a public route, a slow event stream, an upgrade that echoes in upper case,
 * its UI files, its `OpenAPI` document and an event webhook.
 */
export function fakeService(id: string, seen: Seen): number {
  const prefix = `/api/v1/${id}`;
  const doc = {
    info: { title: "svc", version: "1" },
    openapi: "3.0.3",
    paths: {
      [`${prefix}/echo`]: {
        get: { operationId: `${id}.echo`, responses: { "200": { description: "ok" } }, summary: "Echo" },
      },
      "/healthz": { get: { operationId: "health", responses: { "200": { description: "ok" } } } },
    },
  };
  const plugin = {
    contributes: { pages: [{ component: "./Page", id: "main", title: "Main" }] },
    exposes: { "./Page": { kind: "page" } },
    remote: { name: "svc" },
    version: "1.0.0",
  };
  const echo = (request: Request): Response => {
    const body = echoOf(request);
    seen.push(body);
    return json(body);
  };
  const router: Fetcher = {
    async fetch(request, env) {
      const path = new URL(request.url).pathname;
      switch (path) {
        case `${prefix}/echo`:
        case `${prefix}/public/ping`:
          return echo(request);
        case "/omz/events": {
          if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
          seen.push(await request.json());
          return new Response(null, { status: 204 });
        }
        case `${prefix}/stream`:
          return getOnly(request, stream);
        case `${prefix}/upgrade`:
          return getOnly(request, () => {
            const server = env as { upgrade(request: Request): boolean };
            if (server.upgrade(request)) return undefined as unknown as Response;
            return new Response("not an upgrade", { status: 400 });
          });
        case "/healthz":
          return getOnly(request, () => new Response("ok", { headers: { "content-type": "text/plain; charset=utf-8" } }));
        case "/ui/text/omegastar-plugin.json":
          return getOnly(
            request,
            () => new Response("not json", { headers: { "content-type": "text/plain; charset=utf-8" } }),
          );
        case "/openapi.json":
          return getOnly(request, () => json(doc));
        case "/ui/omegastar-plugin.json":
          return getOnly(request, () => json(plugin));
        default:
          if (path.startsWith("/ui/") && path.length > "/ui/".length) return echo(request);
          return new Response(null, { status: 404 });
      }
    },
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: (request, bun) => router.fetch(request, bun),
    websocket: {
      message(socket, message) {
        const text = typeof message === "string" ? message : new TextDecoder().decode(message);
        socket.send(text.toUpperCase());
      },
    },
  });
  server.unref();
  return server.port ?? 0;
}

/** A manifest of module `id`, with the keys of `extra` replacing the defaults. */
export function manifest(id: string, extra: Record<string, unknown> = {}): Manifest {
  const value: Record<string, unknown> = {
    api: { openapi: "/openapi.json" },
    events: { webhook: "/omz/events" },
    id,
    name: "Svc",
    permissions: { [`${id}:greet`]: "Greet" },
    public_paths: [`/api/v1/${id}/public/*`],
    roles: { member: [`${id}:read`] },
    runtime: { binary: "/nonexistent/svc", health: "/healthz" },
    ui: { plugin: "/ui/remoteEntry.js" },
    version: "1.0.0",
  };
  for (const [key, item] of Object.entries(extra)) value[key] = item;
  return fromValue(value);
}

/** A module row pointing at `port`, as a finished install leaves it. */
export async function running(state: AppState, made: Manifest, port: number): Promise<void> {
  const pool = state.db().pool();
  await store.save(pool, made, store.Source.Inline, port, null);
  await store.setStatus(pool, made.id, "running", "");
}

/** Reads an answer's body as JSON, or as a string when it is not JSON. */
export async function bodyValue(response: Response): Promise<Json> {
  const bytes = new Uint8Array(await response.arrayBuffer());
  const text = new TextDecoder().decode(bytes);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** One request to `app`: its status, headers and body (JSON, else the text). */
export async function call(
  app: Hono<OmzEnv>,
  method: string,
  uri: string,
  auth: string | null,
  body: Json | null = null,
): Promise<[number, Headers, Json]> {
  const headers = new Headers();
  if (auth !== null) headers.set("authorization", auth);
  let payload: string | undefined;
  if (body !== null && body !== undefined) {
    headers.set("content-type", "application/json");
    payload = JSON.stringify(body);
  }
  const response = await app.request(uri, { method, headers, body: payload });
  return [response.status, response.headers, await bodyValue(response)];
}

function base64UrlBytes(text: string): Buffer {
  return Buffer.from(text, "base64url");
}

/** Checks `token` against the server's JWKS and returns its claims. */
export async function verified(app: Hono<OmzEnv>, token: string): Promise<Json> {
  const [status, , jwks] = await call(app, "GET", "/.well-known/jwks.json", null);
  expect(status).toBe(200);
  const x = jwks["keys"][0]["x"] as string;
  const cut = token.lastIndexOf(".");
  expect(cut).toBeGreaterThan(0);
  const input = token.slice(0, cut);
  const signature = token.slice(cut + 1);
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
  expect(verifySignature(null, Buffer.from(input, "utf8"), key, base64UrlBytes(signature))).toBe(true);
  const body = input.split(".")[1] ?? "";
  return JSON.parse(base64UrlBytes(body).toString("utf8"));
}

export function local(port: number): SocketAddr {
  return SocketAddr.of("127.0.0.1", port);
}

/** An engine that writes down when the admin operations stop and start it. */
export class Recording implements Engine {
  #calls: string[] = [];

  push(name: string): void {
    this.#calls.push(name);
  }

  calls(): string[] {
    return [...this.#calls];
  }

  id(): string {
    return "zzengine";
  }

  stop(_state: AppState): EngineFuture<void> {
    this.push("stop");
    return Promise.resolve();
  }

  start(_state: AppState): EngineFuture<void> {
    this.push("start");
    return Promise.resolve();
  }

  logs(_state: AppState, lines: number): EngineFuture<string> {
    return Promise.resolve(`engine said ${lines}`);
  }
}

export const RECORDING = new Recording();

/** An engine whose data lives outside PostgreSQL: it writes its backups itself and notes the restores. */
export class Keeping implements Engine, OwnBackup {
  readonly restored: string[] = [];

  id(): string {
    return "zzkeeping";
  }

  stop(_state: AppState): EngineFuture<void> {
    return Promise.resolve();
  }

  start(_state: AppState): EngineFuture<void> {
    return Promise.resolve();
  }

  logs(_state: AppState, _lines: number): EngineFuture<string> {
    return Promise.resolve("");
  }

  ownBackup(): OwnBackup {
    return this;
  }

  backup(_state: AppState, file: string): EngineFuture<void> {
    writeFileSync(file, "the engine's own archive");
    return Promise.resolve();
  }

  restore(_state: AppState, file: string): EngineFuture<void> {
    this.restored.push(readFileSync(file, "utf8"));
    return Promise.resolve();
  }
}

export const KEEPING = new Keeping();

export const ADMIN_USER = "Bearer user:admin";

/** Runs one statement on `pool`. */
export async function sql(pool: Sql, statement: string): Promise<void> {
  await pool.unsafe(statement);
}

/** The `body` of every row of the `notes` table the database at `url` holds, sorted. */
export async function notes(url: string): Promise<string[]> {
  const pool = postgres(url, { max: 1, connect_timeout: 10, onnotice: () => {} });
  try {
    const rows = await pool.unsafe<{ body: string }[]>("SELECT body FROM notes ORDER BY body");
    return rows.map((row) => row.body);
  } finally {
    await pool.end({ timeout: 5 });
  }
}

/** Backs up `id` as an admin and answers the file name. */
export async function backUp(h: Harness, id: string): Promise<string> {
  const uri = `/api/v1/services/${id}/backups`;
  const [status, , made] = await call(h.app, "POST", uri, ADMIN_USER);
  expect(status, JSON.stringify(made)).toBe(201);
  expect(made["bytes"] as number, JSON.stringify(made)).toBeGreaterThan(0);
  const file = made["file"] as string;
  expect(isBackupOf(id, file), file).toBe(true);
  expect(statSync(join(h.data, "backups", id, file)).isFile()).toBe(true);
  return file;
}

/** The target and data of every audit entry of `action`, oldest first. */
export async function audited(pool: Sql, action: string): Promise<[string, Json][]> {
  const rows = await pool.unsafe<{ target: string; data: Json }[]>(
    "SELECT target, data FROM omz.audit_log WHERE action = $1 ORDER BY id",
    [action],
  );
  return rows.map((row) => [row.target, row.data]);
}

/**
 * Waits until a dispatch round can read every audit entry, for at most 30 seconds.
 * A transaction still open in the test's database holds newer entries back (`audit.heldBack`).
 */
export async function settled(state: AppState): Promise<void> {
  const deadline = Date.now() + 30_000;
  while ((await audit.heldBack(state.db().pool())) !== null && Date.now() <= deadline) {
    await Bun.sleep(50);
  }
}

/** One dispatch round once every audit entry can be read. */
export async function round(state: AppState): Promise<void> {
  await settled(state);
  await dispatch(state);
}
