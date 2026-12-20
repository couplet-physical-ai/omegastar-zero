// Tasks end to end against a real task engine, Kaneo, which the runtime starts on K3s.
// Two people work over the CLI and over `omzero mcp`.
// Each change must be recorded as the person who made it.
// The member is refused the admin operations.
// An @mention in a comment reaches the person it names through the engine's webhook, as a notification.
//
// It runs as root on a K3s node when `OMZ_TEST_DATABASE_URL` and `OMZ_TEST_TASKS_DAEMON_ADDRESS` are set,
// and skips otherwise. The database URL must name an address the engine's pod reaches.
// `OMZ_TEST_TASKS_DAEMON_ADDRESS` is this machine's address as the pods reach it,
// where the engine sends its webhooks. Settings, with their defaults:
//
// - `OMZ_TEST_TASKS_NAME`: the engine's service, `omz-test-tasks`, in the namespace `omz`.
// - `OMZ_TEST_TASKS_PORT`: its port, 17645.
// - `OMZ_TEST_TASKS_DB`: the prefix of the two databases it makes, `omz_t_tasks`.
//
// The engine connects to PostgreSQL over TLS.
// It uses the TLS mode that the server derives for node-postgres (`EngineTls`).
// A PostgreSQL server with TLS enabled confirms the setting.
//
// It removes the engine's Deployment, Service and Secret and both databases at the end.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { expect, test } from "bun:test";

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
  Command,
  execute,
  handlerOf,
  type Handler,
  Listener,
  lossy,
  nowV7Simple,
  type Output,
  type Pool,
  scalar,
  scalars,
  sleep,
  uuidFromU128,
  type Value,
} from "./support-modules/harness.ts";

const { EngineTls, Wire } = engines;
type EngineTls = engines.EngineTls;
type Wire = engines.Wire;

const MEMBER = uuidFromU128(0x5a3n);
const ADMIN = uuidFromU128(0xadan);
const MEMBER_KEY = "omz_k_member";
const ADMIN_KEY = "omz_k_admin";
const MEMBER_SCOPES = ["people:read", "notify:read", "notify:write", "tasks:read", "tasks:write"] as const;
const ADMIN_SCOPES = ["people:read", "notify:read", "notify:write", "tasks:admin"] as const;

/// The story starts a pod, waits up to six minutes for it, and polls a minute for notifications.
const STORY_TIMEOUT_MS = 30 * 60_000;
/// The browser run holds the app up to an hour.
const HOLD_TIMEOUT_MS = 2 * 60 * 60_000;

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

interface Live {
  url: string;
  pool: Pool;
  home: string;
}

function command(live: Live, key: string, args: readonly string[]): Command {
  const home = live.home;
  return new Command()
    .args(args)
    .env("HOME", home)
    .env("XDG_CONFIG_HOME", join(home, "config"))
    .env("XDG_CACHE_HOME", join(home, "cache"))
    .env("OMZ_URL", live.url)
    .env("OMZ_API_KEY", key)
    .envRemove("OMZ_PROFILE")
    .envRemove("OMZ_FINGERPRINT")
    .envRemove("OMZ_CONFIG");
}

function run(cmd: Command, input?: string): Promise<Output> {
  return cmd.output(input);
}

/// `Result<Value, String>`: what a CLI run gave, with Rust's `unwrap` and `unwrap_err`.
class Outcome {
  private constructor(
    private readonly ok: boolean,
    private readonly value: Value,
    private readonly error: string,
  ) {}

  static ok(value: Value): Outcome {
    return new Outcome(true, value, "");
  }

  static err(error: string): Outcome {
    return new Outcome(false, null, error);
  }

  unwrap(): Value {
    if (!this.ok) throw new Error(`called \`Result::unwrap()\` on an \`Err\` value: ${JSON.stringify(this.error)}`);
    return this.value;
  }

  unwrapErr(): string {
    if (this.ok) {
      throw new Error(`called \`Result::unwrap_err()\` on an \`Ok\` value: ${JSON.stringify(this.value)}`);
    }
    return this.error;
  }
}

/// `omzero --json <args>` as the person with `key`; its JSON, or its stderr when it failed.
async function cli(live: Live, key: string, args: readonly string[]): Promise<Outcome> {
  const full = ["--json", ...args];
  const output = await run(command(live, key, full));
  if (output.success) {
    return Outcome.ok(JSON.parse(lossy(output.stdout)));
  }
  return Outcome.err(lossy(output.stderr));
}

/// One `omzero mcp` session as the person with `key`: initialize, then each tool call in turn.
/// Returns each call's result.
async function mcp(live: Live, key: string, calls: ReadonlyArray<readonly [string, Value]>): Promise<Value[]> {
  const lines: Value[] = [
    {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "tasks-live", version: "1" },
      },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
  ];
  calls.forEach(([name, args], index) => {
    lines.push({ jsonrpc: "2.0", id: index + 1, method: "tools/call", params: { name, arguments: args } });
  });
  let input = lines.map((line) => JSON.stringify(line)).join("\n");
  input += "\n";
  const output = await run(command(live, key, ["mcp"]), input);
  const replies: Value[] = [];
  for (const line of lossy(output.stdout).split(/\r?\n/)) {
    try {
      replies.push(JSON.parse(line));
    } catch {
      // not a reply
    }
  }
  const results: Value[] = [];
  for (let id = 1; id <= calls.length; id += 1) {
    const reply = replies.find((candidate) => candidate?.id === id);
    if (reply === undefined) {
      throw new Error(`no reply ${id}: ${JSON.stringify(replies)} ${lossy(output.stderr)}`);
    }
    results.push(reply.result ?? null);
  }
  return results;
}

function structured(result: Value): Value {
  expect(result?.isError, JSON.stringify(result)).toEqual(false);
  return result.structuredContent ?? null;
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

test(
  "two_people_work_over_the_cli_and_mcp_against_a_real_engine",
  async () => {
    await withEngine(0, story);
  },
  STORY_TIMEOUT_MS,
);

/// Holds the web app up for a browser run; it checks nothing.
/// With `OMZ_TEST_TASKS_UI_PORT` set, it serves `app/dist` on that port beside a second engine, as docs/modules/tasks.md describes.
/// The cookie `omz_session=member` signs in the member, and `omz_session=admin` the admin.
/// It stops when the file `OMZ_TEST_TASKS_UI_STOP` appears, or after an hour.
/// Otherwise it skips.
test(
  "hold_the_web_app_for_a_browser_run",
  async () => {
    if (process.env.OMZ_TEST_TASKS_UI_PORT === undefined) {
      process.stderr.write("skipped: OMZ_TEST_TASKS_UI_PORT is not set\n");
      return;
    }
    await withEngine(1, hold);
  },
  HOLD_TIMEOUT_MS,
);

/// `env::var(..).parse::<u16>().unwrap()`.
function parsePort(text: string): number {
  if (!/^\+?[0-9]+$/.test(text) || Number(text) > 65_535) {
    throw new Error(`called \`Result::unwrap()\` on an \`Err\` value: ParseIntError for ${JSON.stringify(text)}`);
  }
  return Number(text);
}

/// Makes two databases and starts the engine on `OMZ_TEST_TASKS_PORT + offset`, runs `body`,
/// then removes both; skips without `OMZ_TEST_DATABASE_URL` and `OMZ_TEST_TASKS_DAEMON_ADDRESS`.
async function withEngine(offset: number, body: (engine: Story) => Promise<void>): Promise<void> {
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
async function serve(engine: Story, listener: Listener, webDir: string | undefined): Promise<[AppState, Live]> {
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

/// Holds the web app up, as `hold_the_web_app_for_a_browser_run` says.
async function hold(engine: Story): Promise<void> {
  const portText = process.env.OMZ_TEST_TASKS_UI_PORT ?? "";
  const listener = Listener.bind("0.0.0.0", parsePort(portText));
  const web = resolve(import.meta.dir, "../../../../app/dist");
  const [_state, live] = await serve(engine, listener, web);
  try {
    const stop = process.env.OMZ_TEST_TASKS_UI_STOP ?? "/nonexistent";
    process.stderr.write(`the web app is up at ${live.url}\n`);
    for (let second = 0; second < 3600; second += 1) {
      if (existsSync(stop)) {
        break;
      }
      await sleep(1_000);
    }
    await live.pool.end();
  } finally {
    await listener.stop();
    rmSync(live.home, { recursive: true, force: true });
  }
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

interface Story {
  engineUrl: string;
  /// This machine's address as the engine's pod reaches it.
  daemon: string;
  engineDb: string;
  serverDb: string;
  secret: string;
  dataDir: string;
}

/// Workspace labels are renamed, recoloured and deleted, and a link comes off a task, over the CLI and MCP.
/// The task that carries the label changes with it, and deleting the label takes it off the task.
async function labelsAndLinks(live: Live, workspace: string, reference: string): Promise<void> {
  const made = await mcp(live, MEMBER_KEY, [
    ["tasks_label_create", { workspace, body: { name: "bug", color: "#b83a32" } }],
    ["tasks_label_create", { workspace, body: { name: "ui", color: "#2f807d" } }],
    ["tasks_link_add", { task: reference, body: { url: "https://example.org/pour", title: "Pour plan" } }],
  ]);
  const bug: string = structured(made[0]).id;
  const link: string = structured(made[2]).id;
  expect(typeof bug).toBe("string");
  expect(typeof link).toBe("string");
  (await cli(live, MEMBER_KEY, ["tasks", "label-attach", reference, bug])).unwrap();
  const labels = (await cli(live, MEMBER_KEY, ["tasks", "labels", workspace])).unwrap();
  const counts = (labels.items as Value[]).map((label) => [label.name, label.task_count]);
  expect(counts, JSON.stringify(labels)).toEqual([
    ["bug", 1],
    ["ui", 0],
  ]);
  const update = (data: Value): Promise<Outcome> =>
    cli(live, MEMBER_KEY, ["tasks", "label-update", workspace, bug, "--data", JSON.stringify(data)]);
  const taken = (await update({ name: "ui" })).unwrapErr();
  expect(taken.includes("label_exists"), taken).toBe(true);
  const renamed = (await update({ name: "defect", color: "#3f6fb5" })).unwrap();
  expect([renamed.id, renamed.name, renamed.color], JSON.stringify(renamed)).toEqual([bug, "defect", "#3f6fb5"]);
  await removals(live, workspace, reference, bug, link);
}

/// The renamed label and the link are on the task.
/// Then the link comes off over the CLI, and the label is deleted over MCP, which takes it off the task too.
async function removals(live: Live, workspace: string, reference: string, bug: string, link: string): Promise<void> {
  const carried = (await cli(live, MEMBER_KEY, ["tasks", "get", reference])).unwrap();
  expect(carried.labels, JSON.stringify(carried)).toEqual([{ id: bug, name: "defect", color: "#3f6fb5" }]);
  expect(carried.links[0].id, JSON.stringify(carried)).toEqual(link);
  (await cli(live, MEMBER_KEY, ["tasks", "link-remove", reference, link])).unwrap();
  const gone = await mcp(live, MEMBER_KEY, [
    ["tasks_label_delete", { workspace, label: bug }],
    ["tasks_get", { task: reference }],
    ["tasks_labels", { workspace }],
  ]);
  expect(gone[0]?.isError, JSON.stringify(gone)).toEqual(false);
  const task = structured(gone[1]);
  expect([task.labels, task.links], JSON.stringify(task)).toEqual([[], []]);
  const left = (structured(gone[2]).items as Value[]).map((label) => label.name);
  expect(left).toEqual(["ui"]);
  const actions = await scalars(
    live.pool,
    "SELECT action FROM omz.audit_log WHERE action LIKE 'tasks.l%' ORDER BY id",
  );
  expect(actions).toEqual(["tasks.label.update", "tasks.link.remove", "tasks.label.delete"]);
}

/// Everything between starting the engine and removing it.
async function story(engine: Story): Promise<void> {
  const listener = Listener.bind("0.0.0.0", 0);
  const [_state, live] = await serve(engine, listener, undefined);
  try {
    await plot(live);
  } finally {
    await listener.stop();
    rmSync(live.home, { recursive: true, force: true });
  }
}

/// The story itself, on the live server.
async function plot(live: Live): Promise<void> {
  const pool = live.pool;

  // The member makes a project and a task over the CLI.
  const workspaces = (await cli(live, MEMBER_KEY, ["tasks", "workspaces"])).unwrap();
  const workspace: string = workspaces.items[0].id;
  expect(typeof workspace).toBe("string");
  const project = (
    await cli(live, MEMBER_KEY, [
      "tasks",
      "project-create",
      "--data",
      JSON.stringify({ workspace_id: workspace, name: "Site rollout", key: "OPS" }),
    ])
  ).unwrap();
  const projectId: string = project.id;
  expect(typeof projectId).toBe("string");
  const task = (
    await cli(live, MEMBER_KEY, [
      "tasks",
      "create",
      projectId,
      "--data",
      JSON.stringify({ title: "Pour the slab", priority: "high" }),
    ])
  ).unwrap();
  const reference: string = task.ref;
  expect(reference, JSON.stringify(task)).toEqual("OPS-1");
  expect(task.creator_id, JSON.stringify(task)).toEqual(MEMBER);
  expect(task.priority, JSON.stringify(task)).toEqual("high");
  const again = (await cli(live, MEMBER_KEY, ["tasks", "get", reference])).unwrap();
  expect(again.title).toEqual("Pour the slab");
  const moved = (
    await cli(live, MEMBER_KEY, [
      "tasks",
      "update",
      reference,
      "--data",
      JSON.stringify({ status: "in-progress", start_date: "2026-12-20" }),
    ])
  ).unwrap();
  expect([moved.status, moved.start_date], JSON.stringify(moved)).toEqual(["in-progress", "2026-12-20"]);

  // The admin reads and updates it over MCP: assigns it to the member and mentions them twice.
  let mention = `@[Sam Member](person:${MEMBER}) can you take this?`;
  const described = `Check the forms with @[Sam Member](person:${MEMBER}) first.`;
  const results = await mcp(live, ADMIN_KEY, [
    ["tasks_get", { task: reference }],
    [
      "tasks_update",
      {
        task: reference,
        body: { assignee_id: MEMBER, title: "Pour the east slab", description: described },
      },
    ],
    ["tasks_comment", { task: reference, body: { body: mention } }],
    ["tasks_admin_status", {}],
  ]);
  expect(structured(results[0]).ref).toEqual(reference);
  const updated = structured(results[1]);
  expect(updated.assignee_id, JSON.stringify(updated)).toEqual(MEMBER);
  expect(updated.title).toEqual("Pour the east slab");
  expect(updated.description, JSON.stringify(updated)).toEqual(described);

  // The member finds the task to mention through mentions.search, which asks the engine as them.
  const taskId: string = task.id;
  expect(typeof taskId).toBe("string");
  const mentionable = [
    {
      kind: "task",
      id: taskId,
      label: "Pour the east slab",
      detail: reference,
      url: `/tasks/${taskId}`,
      markup: `@[Pour the east slab](task:${taskId})`,
    },
  ];
  const searched = await mcp(live, MEMBER_KEY, [["mentions_search", { q: "east slab", kinds: "task" }]]);
  expect(structured(searched[0]).items, JSON.stringify(searched)).toEqual(mentionable);
  const found = (
    await cli(live, MEMBER_KEY, ["mentions", "search", "--q", "east", "--kinds", "task,person"])
  ).unwrap();
  expect(found.items, JSON.stringify(found)).toEqual(mentionable);
  const comment = structured(results[2]);
  expect(comment.author_id, JSON.stringify(comment)).toEqual(ADMIN);
  expect(comment.body, JSON.stringify(comment)).toEqual(mention);
  const adminStatus = structured(results[3]);
  expect(adminStatus !== null && typeof adminStatus === "object" && !Array.isArray(adminStatus)).toBe(true);

  // Each change is the person who made it, in the engine's own history too.
  const activity = (await cli(live, MEMBER_KEY, ["tasks", "activity", reference])).unwrap();
  const actors = (activity.items as Value[]).map((entry) => entry.actor_id);
  expect(actors.includes(MEMBER), JSON.stringify(activity)).toBe(true);
  expect(actors.includes(ADMIN), JSON.stringify(activity)).toBe(true);
  const mine = (await cli(live, MEMBER_KEY, ["tasks", "mine"])).unwrap();
  expect(mine.items[0].ref, JSON.stringify(mine)).toEqual(reference);
  await labelsAndLinks(live, workspace, reference);

  // A member may not run the admin operations, over either path; the admin may.
  let refused = (await cli(live, MEMBER_KEY, ["tasks", "admin-status"])).unwrapErr();
  expect(refused.includes("tasks:admin"), refused).toBe(true);
  refused = (await cli(live, MEMBER_KEY, ["tasks", "project-delete", projectId])).unwrapErr();
  expect(refused.includes("tasks:admin"), refused).toBe(true);
  const refusedMcp = await mcp(live, MEMBER_KEY, [["tasks_admin_sync", {}]]);
  expect(refusedMcp[0]?.isError, JSON.stringify(refusedMcp)).toEqual(true);
  const status = (await cli(live, ADMIN_KEY, ["tasks", "admin-status"])).unwrap();
  expect(status.healthy, JSON.stringify(status)).toEqual(true);

  // The member heard about both mentions and, through the engine's webhook, the assignment.
  mention = `Ada Admin mentioned you on ${reference}`;
  const assigned = `Ada Admin assigned you ${reference}`;
  const inDescription = `Ada Admin mentioned you in ${reference}`;
  const expected = [mention, assigned, inDescription];
  let titles: unknown[] = [];
  for (let attempt = 0; attempt < 60; attempt += 1) {
    titles = await scalars(live.pool, "SELECT title FROM omz.notify_inbox WHERE person_id = $1 ORDER BY id", [
      MEMBER,
    ]);
    if (expected.every((title) => titles.includes(title))) {
      break;
    }
    await sleep(1_000);
  }
  for (const title of expected) {
    expect(titles.includes(title), `${title}: ${JSON.stringify(titles)}`).toBe(true);
  }
  const adminTold = await scalar(live.pool, "SELECT count(*) FROM omz.notify_inbox WHERE person_id = $1", [ADMIN]);
  expect(Number(adminTold), "nobody hears about their own change").toEqual(0);
  await pool.end();
}
