// The task engine and server that `tasks_live.test.ts` and `hold_web_app.ts` share. `withEngine` starts Kaneo
// on K3s through the server's runtime with two databases and removes them again. `serve` runs the server beside it
// with two people, a member and an admin, signed in by API key or by the cookie `omz_session=member|admin`.
// Settings: see `tasks_live.test.ts`.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import {
  Actor,
  AppState,
  Config,
  Db,
  installCryptoProvider,
  module,
  OmzError,
  Secret,
  settings,
  type Authenticator,
} from "../../core/index.ts";
import { TempDb } from "../../core/testing.ts";
import { Policy, Runtime } from "../../lib/runtime/index.ts";
import { spec as mcpSpec } from "../../modules/mcp/index.ts";
import { hooks as mentions, spec as mentionsSpec } from "../../modules/mentions/index.ts";
import { spec as notifySpec } from "../../modules/notify/index.ts";
import { spec as peopleSpec } from "../../modules/people/index.ts";
import { engines, spec as servicesSpec } from "../../modules/services/index.ts";
import { adopt, MENTIONS, sideEngine, spec as tasksSpec, type Adopted } from "../../modules/tasks/index.ts";
import { router } from "../../server/index.ts";
import {
  execute,
  handlerOf,
  type Handler,
  type Listener,
  nowV7Simple,
  type Pool,
  scalar,
  sleep,
  uuidFromU128,
} from "./support-modules/harness.ts";

const { EngineTls, Wire } = engines;
type EngineTls = engines.EngineTls;
type Wire = engines.Wire;

export const MEMBER = uuidFromU128(0x5a3n);
export const ADMIN = uuidFromU128(0xadan);
export const MEMBER_KEY = "omz_k_member";
export const ADMIN_KEY = "omz_k_admin";
const MEMBER_SCOPES = ["people:read", "notify:read", "notify:write", "tasks:read", "tasks:write"] as const;
const ADMIN_SCOPES = ["people:read", "notify:read", "notify:write", "tasks:admin"] as const;

/// An API key of `owner` with `scopes`.
function apiKey(owner: string, scopes: readonly string[]): Actor {
  return Actor.apiKey({ key_id: owner, owner, scopes: scopes.map((scope) => scope) });
}

/// The two people's API keys, as the identity module would resolve them.
const authenticate: Authenticator = (_state: AppState, headers: Headers): Promise<Actor> => {
  const value = headers.get("authorization");
  let actor: Actor;
  if (value === `Bearer ${MEMBER_KEY}`) {
    actor = apiKey(MEMBER, MEMBER_SCOPES);
  } else if (value === `Bearer ${ADMIN_KEY}`) {
    actor = apiKey(ADMIN, ADMIN_SCOPES);
  } else if (value !== null) {
    return Promise.reject(OmzError.unauthorized());
  } else {
    switch (person(headers)) {
      case "Member":
        actor = Actor.user({ id: MEMBER, email: "sam@example.com", roles: MEMBER_SCOPES.map((s) => s) });
        break;
      case "Admin":
        actor = Actor.user({ id: ADMIN, email: "ada@example.com", roles: ["admin"] });
        break;
      case undefined:
        actor = Actor.anonymous();
        break;
    }
  }
  return Promise.resolve(actor);
};

export interface Live {
  url: string;
  pool: Pool;
  home: string;
}

/// `PgConnectOptions::from_str(base).to_url_lossy()` with its path set to `name`.
function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

/// Whether the server's own connection uses TLS.
async function wire(pool: Pool): Promise<Wire> {
  const tls = await scalar(
    pool,
    "SELECT coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false)",
  );
  return tls === true ? Wire.Tls : Wire.Plain;
}

/// The engine's connection string with the TLS the server gives its node-postgres engine. The driver reads
/// `sslmode=prefer` as `verify-full`, which a self-signed certificate on the native PostgreSQL fails.
function engineDatabaseUrl(base: string, name: string, wired: Wire): [string, EngineTls] {
  const options = new URL(base);
  const tls = EngineTls.of(engines.sslModeOf(options), wired, null);
  const url = new URL(base);
  url.pathname = `/${name}`;
  url.search = "";
  for (const [key, value] of EngineTls.nodePostgres(tls, "/tmp/omz-database-ca.pem")) {
    url.searchParams.append(key, value);
  }
  return [url.toString(), tls];
}

/// How many of the engine's connections to `db` use TLS, and how many do not.
async function engineConnections(pool: Pool, db: string): Promise<[number, number]> {
  const [row] = (await pool
    .unsafe(
      "SELECT count(*) FILTER (WHERE s.ssl), count(*) FILTER (WHERE NOT s.ssl) " +
        "FROM pg_stat_activity a JOIN pg_stat_ssl s USING (pid) WHERE a.datname = $1",
      [db],
    )
    .values()) as unknown[][];
  if (row === undefined) throw new Error("no rows returned by a query that expected to return at least one row");
  return [Number(row[0]), Number(row[1])];
}

async function waitHealthy(url: string): Promise<void> {
  for (let attempt = 0; attempt < 180; attempt += 1) {
    try {
      const answer = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(30_000) });
      if (answer.ok) {
        return;
      }
    } catch {
      // not up yet
    }
    await sleep(2_000);
  }
  throw new Error(`the task engine at ${url} never answered /api/health`);
}

export function parsePort(text: string): number {
  if (!/^\+?[0-9]+$/.test(text) || Number(text) > 65_535) {
    throw new Error(`called \`Result::unwrap()\` on an \`Err\` value: ParseIntError for ${JSON.stringify(text)}`);
  }
  return Number(text);
}

/// Makes two databases and starts the engine on `OMZ_TEST_TASKS_PORT + offset`, runs `body`,
/// then removes both; skips without `OMZ_TEST_DATABASE_URL` and `OMZ_TEST_TASKS_DAEMON_ADDRESS`.
export async function withEngine(offset: number, body: (engine: Story) => Promise<void>): Promise<void> {
  installCryptoProvider();
  const base = process.env.OMZ_TEST_DATABASE_URL;
  if (base === undefined) {
    process.stderr.write("skipped: OMZ_TEST_DATABASE_URL is not set\n");
    return;
  }
  const daemon = process.env.OMZ_TEST_TASKS_DAEMON_ADDRESS;
  if (daemon === undefined) {
    process.stderr.write("skipped: OMZ_TEST_TASKS_DAEMON_ADDRESS is not set\n");
    return;
  }
  const service = process.env.OMZ_TEST_TASKS_NAME ?? "omz-test-tasks";
  const name = `${service}${offset === 0 ? "" : "-ui"}`;
  const portText = process.env.OMZ_TEST_TASKS_PORT;
  const port = (portText === undefined ? 17645 : parsePort(portText)) + offset;
  const prefix = process.env.OMZ_TEST_TASKS_DB ?? "omz_t_tasks";
  const runId = nowV7Simple();
  const serverDb = `${prefix}_${runId.slice(20)}`;
  const engineDb = `${serverDb}_kaneo`;
  const adminPool: Pool = (await Db.connect(base)).pool();
  // The engine's K3s name and port are fixed, so two runs at once (say a worktree and an integration copy) would
  // replace each other's engine. A session advisory lock on the name makes the second run fail at once instead.
  const lock = await adminPool.reserve();
  const key = `omz-cli-tasks-live:${name}`;
  const [held] = await lock<{ ok: boolean }[]>`SELECT pg_try_advisory_lock(hashtext(${key})) AS ok`;
  if (held?.ok !== true) {
    lock.release();
    await adminPool.end();
    throw new Error(`${name} is in use by another run of this test; wait for it to finish`);
  }
  try {
    await runEngine(base, daemon);
  } finally {
    await lock`SELECT pg_advisory_unlock(hashtext(${key}))`;
    lock.release();
    await adminPool.end();
  }

  async function runEngine(databaseBase: string, daemonAddress: string): Promise<void> {
  // The engine's two databases, under the names the Rust test gives them, made and dropped by core's TempDb.
  const temps: TempDb[] = [];
  try {
    for (const db of [serverDb, engineDb]) {
      const temp = await TempDb.create({ name: db });
      if (temp === null) throw new Error("OMZ_TEST_DATABASE_URL is not set");
      temps.push(temp);
    }
  } catch (error) {
    for (const temp of temps) await temp.drop();
    throw error;
  }

  // The engine, through the same runtime and service shape the server uses.
  const dir = mkdtempSync(join(tmpdir(), "omz-tasks-"));
  const runtime = Runtime.fromConfig(Config.default());
  const wired = await wire(adminPool);
  const [engineUrl, tls] = engineDatabaseUrl(databaseBase, engineDb, wired);
  process.stderr.write(`database ${Bun.inspect(wired)}; the engine connects with ${Bun.inspect(tls)}\n`);
  const spec = sideEngine(name, port, new Secret(engineUrl), new Secret(runId));
  await runtime.ensure(spec, Policy.IfChanged);
  const engineAddr = await engines.address(runtime, spec);
  mentions.register(MENTIONS);
  let failed: { error: unknown } | undefined;
  try {
    await body({
      engineUrl: `http://${engineAddr}`,
      daemon: daemonAddress,
      engineDb: databaseUrl(databaseBase, engineDb),
      serverDb: databaseUrl(databaseBase, serverDb),
      secret: runId,
      dataDir: dir,
    });
  } catch (error) {
    failed = { error };
  }
  const [secure, plain] = await engineConnections(adminPool, engineDb);
  process.stderr.write(`engine connections over TLS: ${secure}, without: ${plain}\n`);
  await runtime.remove(spec);
  for (const temp of temps) {
    await temp.drop();
  }
  rmSync(dir, { recursive: true, force: true });
  if (failed !== undefined) {
    throw failed.error;
  }
  if (wired === Wire.Tls) {
    expect(secure > 0 && plain === 0, `TLS: ${secure}, plain: ${plain}`).toBe(true);
  }
  }
}

/// The server on `listener`, with Tasks, People, Notify, Mentions and MCP on a new database.
/// It adopts the engine and puts the two people in the directory.
/// It serves the web app from `webDir` when there is one.
export async function serve(engine: Story, listener: Listener, webDir: string | undefined): Promise<[AppState, Live]> {
  const { engineUrl, daemon, engineDb, serverDb, secret, dataDir } = engine;
  await waitHealthy(engineUrl);

  // The server: Tasks, People, Notify and MCP on a new database, the engine adopted.
  const config = Config.default();
  config.dataDir = dataDir;
  config.webDir = webDir;
  const state = AppState.new(
    config,
    [peopleSpec(), notifySpec(), tasksSpec(), mcpSpec(), servicesSpec(), mentionsSpec()],
    authenticate,
  );
  await state.attachDb(await Db.connect(serverDb));
  const pool: Pool = state.db().pool();
  for (const [id, email, fullName] of [
    [MEMBER, "sam@example.com", "Sam Member"],
    [ADMIN, "ada@example.com", "Ada Admin"],
  ] as const) {
    await execute(pool, "INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)", [id, email, fullName]);
  }
  for (const id of ["people", "notify", "tasks", "mcp", "mentions"]) {
    await module.setState(state, id, "enabled");
  }
  const port = listener.port();
  const hook = `http://${daemon}:${port}/api/v1/tasks/hooks/kaneo`;
  await settings.set(pool, "tasks.hook_url", hook);
  const adopted: Adopted = {
    url: engineUrl,
    origin: "https://tasks.omz.invalid",
    system_password: new Secret(secret),
    database_url: new Secret(engineDb),
  };
  await adopt(state, adopted);
  state.setMode("ready");
  const app = handlerOf(await router(state));
  // `.route("/api/me", get(me))` on top of the router.
  const handler: Handler = (request, server) => {
    if (new URL(request.url).pathname === "/api/me") {
      if (request.method === "GET" || request.method === "HEAD") return me(request.headers);
      return new Response(null, { status: 405, headers: { allow: "GET,HEAD" } });
    }
    return app(request, server);
  };
  listener.serve(handler);
  const live: Live = {
    url: `http://127.0.0.1:${port}`,
    pool,
    home: mkdtempSync(join(tmpdir(), "omz-home-")),
  };
  return [state, live];
}

/// `/api/me` for the two people, which the identity module answers on a real server.
function me(headers: Headers): Response {
  const all = ["people", "notify", "tasks", "mcp", "services"].flatMap((id) =>
    ["read", "write", "admin"].map((level) => `${id}:${level}`),
  );
  const member = MEMBER_SCOPES.map((s) => s);
  switch (person(headers)) {
    // Keys in serde_json's order.
    case "Member":
      return Response.json({
        email: "sam@example.com",
        id: MEMBER,
        name: "Sam Member",
        permissions: member,
        photo_url: null,
        roles: member,
      });
    case "Admin":
      return Response.json({
        email: "ada@example.com",
        id: ADMIN,
        name: "Ada Admin",
        permissions: all,
        photo_url: null,
        roles: ["admin"],
      });
    case undefined:
      return OmzError.unauthorized().toResponse();
  }
}

type Seat = "Member" | "Admin";

/// Who the browser's session cookie says is signed in.
function person(headers: Headers): Seat | undefined {
  const cookies = headers.get("cookie");
  if (cookies === null) return undefined;
  for (const cookie of cookies.split(";")) {
    switch (cookie.trim()) {
      case "omz_session=member":
        return "Member";
      case "omz_session=admin":
        return "Admin";
    }
  }
  return undefined;
}

export interface Story {
  engineUrl: string;
  /// This machine's address as the engine's pod reaches it.
  daemon: string;
  engineDb: string;
  serverDb: string;
  secret: string;
  dataDir: string;
}
