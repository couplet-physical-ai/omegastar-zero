// The CRM end to end against a real engine.
// OMZ's own install (`install.ts`, `bootstrap.ts`) starts Twenty on K3s through the server's runtime.
// The steps run in order, from `STEPS`:
//
// 1. install: `crm.admin_install` over the CLI.
//    Then `crm.status` turns ready within six minutes.
//    The pod rolls by surge with a drain, and Twenty's demo records are gone.
// 2. records: companies, people, deals and notes go through the REST routes, `omzero crm ...` and `omzero mcp`.
//    Each is made, read, changed and deleted; a deal moves stage and gets an amount.
//    Every surface answers 404 after a delete.
//    A member without `crm:admin` is refused the admin operations.
// 3. pod change: the CRM pod is replaced twice, first by a changed setting in the spec.
//    Then OMZ's own pass puts the shipped spec back.
//    Meanwhile a reader lists companies through the routes every 250 ms, and no read may fail.
// 4. remove and reinstall: `crm.admin_remove` takes the pod away.
//    The database, the volume and the key stay.
//    A new `crm.admin_install` (over MCP) brings back the same records, workspace and key.
//
// A further step, such as a purge after the remove, is one more entry in `STEPS`. The clean-up after the last step
// removes only what is still there, and the test fails when anything this run made is left.
//
// It runs as root on a K3s node when `OMZ_TEST_CRM_LIVE=1` and `OMZ_TEST_DATABASE_URL` are set, and skips
// otherwise. The database URL must name an address the engine's pod reaches, and its user must be allowed to create
// roles and databases (OMZ makes the engine's own). Settings, with their defaults:
//
// - `OMZ_TEST_CRM_NAMESPACE`: the K3s namespace, `omz-test-crm`. It must start with `omz-test-` and must not exist
//   when the run starts; the run makes it and deletes it, volume included.
// - `OMZ_TEST_CRM_DB`: the prefix of the server's database, `omz_t_crm`. OMZ makes the engine's database beside it
//   (`<server database>_crm`) and its role (`omz_svc_crm_<hash>`); the run drops all three.
//
// The images are the pinned ones the CRM ships with; the node pulls them when it lacks them.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { Actor, AppState, type Authenticator, Config, Db, installCryptoProvider, module, OmzError } from "../../core/index.ts";
import { TempDb } from "../../core/testing.ts";
import {
  Command,
  handlerOf,
  Listener,
  lossy,
  nowV7Simple,
  type Output,
  type Pool,
  rows,
  scalars,
  sleep,
  type Value,
} from "../../cli/tests/support-modules/harness.ts";
import { Applied, type K3s, Policy, run as runCommand, Runtime } from "../../lib/runtime/index.ts";
import { router } from "../../server/index.ts";
import { spec as mcpSpec } from "../mcp/index.ts";
import { spec as peopleSpec } from "../people/index.ts";
import { engines, secret as storedSecret, spec as servicesSpec } from "../services/index.ts";
import { API_KEY, SEED_KINDS } from "./bootstrap.ts";
import { spec as crmSpec } from "./index.ts";
import { DATA_VOLUME, DRAIN_SECONDS, ENGINE, ID, inputs, load, provider, SERVER_CONTAINER, SERVICE, service, tick } from "./install.ts";
import { setCrmProvider } from "./provider.ts";
import { ADMIN, KINDS, READ, WRITE } from "./routes.ts";

/// The run installs Twenty twice and rolls its pod twice, each bounded below; tasks_live allows its story as long.
const STORY_TIMEOUT_MS = 30 * 60_000;
/// How long `crm.status` may take to turn ready after an install: Twenty's first start sets up its database.
const READY_LIMIT_MS = 6 * 60_000;
/// How long one replacement of the pod may take: Twenty starts in about a minute, then the old pod drains.
const ROLLOUT_LIMIT_MS = 4 * 60_000;
/// How long the pod may take to go after a remove, and the volume after its claim.
const GONE_LIMIT_MS = 2 * 60_000;
/// The reader's pace and how long one of its reads may take before it counts as failed.
const READ_EVERY_MS = 250;
const READ_LIMIT_MS = 5_000;
/// Any one request of the story, and any one `k3s kubectl` call.
const REQUEST_LIMIT_MS = 60_000;
const KUBECTL_LIMIT_MS = 120_000;
/// The label the runtime puts on every object of a service.
const SERVICE_LABEL = `omzero.io/service=${SERVICE}`;

const ADA = "0193f1a2-0000-7000-8000-00000000ada0";
const SAM = "0193f1a2-0000-7000-8000-000000005a30";
const ADMIN_KEY = "omz_k_crm_admin";
const MEMBER_KEY = "omz_k_crm_member";

/// Ada administers the CRM; Sam may read and write records but not install or remove the engine.
const authenticate: Authenticator = (_state: AppState, headers: Headers): Promise<Actor> => {
  const value = headers.get("authorization");
  if (value === `Bearer ${ADMIN_KEY}`) {
    return Promise.resolve(Actor.apiKey({ key_id: ADA, owner: ADA, scopes: ["people:read", READ, WRITE, ADMIN] }));
  }
  if (value === `Bearer ${MEMBER_KEY}`) {
    return Promise.resolve(Actor.apiKey({ key_id: SAM, owner: SAM, scopes: ["people:read", READ, WRITE] }));
  }
  return Promise.reject(OmzError.unauthorized());
};

/// What the records step leaves for the later steps, as the REST routes answered it.
interface Kept {
  company: Value;
  person: Value;
  deal: Value;
  note: Value;
}

/// Everything a step needs.
interface Run {
  state: AppState;
  /// The server's base URL.
  url: string;
  /// The CLI's home directory.
  home: string;
  runtime: K3s;
  namespace: string;
  /// `OMZ_TEST_DATABASE_URL`.
  base: string;
  serverDb: string;
  engineDb: string;
  /// The engine's role, once the install made it. The clean-up drops it even when a step took away OMZ's record of it.
  engineRole: string | null;
  /// This run's id, for the changed setting of the pod change.
  id: string;
  kept: Kept | null;
}

/// One step of the story, run in order.
interface Step {
  name: string;
  run: (run: Run) => Promise<void>;
}

const STEPS: readonly Step[] = [
  { name: "install", run: install },
  { name: "records", run: records },
  { name: "pod change", run: podChange },
  { name: "remove and reinstall", run: removeAndReinstall },
];

function report(line: string): void {
  process.stderr.write(`crm-live: ${line}\n`);
}

function secondsSince(started: number): number {
  return Math.round((performance.now() - started) / 100) / 10;
}

test(
  "the_crm_installs_keeps_answering_through_a_pod_change_and_comes_back_after_a_remove",
  async () => {
    await withCrm(async (run) => {
      for (const step of STEPS) {
        const started = performance.now();
        report(`step ${step.name}`);
        await step.run(run);
        report(`step ${step.name} done in ${secondsSince(started)} s`);
      }
    });
  },
  STORY_TIMEOUT_MS,
);

// ---- the server, the namespace and the databases ----

/// Starts the server on a new database with the CRM pointed at the test's namespace, runs `body`, then removes
/// everything the run made. Skips unless `OMZ_TEST_CRM_LIVE=1`, `OMZ_TEST_DATABASE_URL` is set and it runs as root.
async function withCrm(body: (run: Run) => Promise<void>): Promise<void> {
  if (process.env["OMZ_TEST_CRM_LIVE"] !== "1") {
    process.stderr.write("skipped: OMZ_TEST_CRM_LIVE is not set\n");
    return;
  }
  const base = process.env["OMZ_TEST_DATABASE_URL"];
  if (base === undefined || base === "") {
    process.stderr.write("skipped: OMZ_TEST_DATABASE_URL is not set\n");
    return;
  }
  if (process.getuid?.() !== 0) {
    process.stderr.write("skipped: the CRM live test runs as root on a K3s node\n");
    return;
  }
  installCryptoProvider();
  const namespace = process.env["OMZ_TEST_CRM_NAMESPACE"] ?? "omz-test-crm";
  if (!/^omz-test-[a-z0-9-]+$/.test(namespace)) {
    throw new Error(`OMZ_TEST_CRM_NAMESPACE must start with omz-test-, got ${JSON.stringify(namespace)}`);
  }
  const prefix = process.env["OMZ_TEST_CRM_DB"] ?? "omz_t_crm";
  if (!/^omz_t_[a-z0-9_]+$/.test(prefix)) {
    throw new Error(`OMZ_TEST_CRM_DB must start with omz_t_, got ${JSON.stringify(prefix)}`);
  }
  const id = nowV7Simple();
  const serverDb = `${prefix}_${id.slice(20)}`;
  const config = Config.default();
  config.runtime.namespace = namespace;
  config.dataDir = mkdtempSync(join(tmpdir(), "omz-crm-live-"));
  const runtime = Runtime.fromConfig(config);
  const admin: Pool = (await Db.connect(base)).pool();
  // Two runs at once would share the namespace. A session advisory lock on its name makes the second fail at once.
  const lock = await admin.reserve();
  const key = `omz-crm-live:${namespace}`;
  const [held] = await lock<{ ok: boolean }[]>`SELECT pg_try_advisory_lock(hashtext(${key})) AS ok`;
  try {
    if (held?.ok !== true) throw new Error(`the namespace ${namespace} is in use by another run of this test`);
    const found = await kubectl(runtime, ["get", "namespace", namespace, "--ignore-not-found", "-o", "name"], true);
    if (found.trim() !== "") {
      throw new Error(`the namespace ${namespace} exists: an earlier run left it; remove it (k3s kubectl delete namespace ${namespace}) and run again`);
    }
    await story(base, config, runtime, serverDb, id, body);
  } finally {
    if (held?.ok === true) await lock`SELECT pg_advisory_unlock(hashtext(${key}))`;
    lock.release();
    await admin.end();
    rmSync(config.dataDir, { recursive: true, force: true });
  }
}

/// The server and the story on it, then the clean-up, which runs whatever the story did.
async function story(base: string, config: Config, runtime: K3s, serverDb: string, id: string, body: (run: Run) => Promise<void>): Promise<void> {
  const temp = await TempDb.create({ name: serverDb });
  if (temp === null) throw new Error("OMZ_TEST_DATABASE_URL is not set");
  const state = AppState.new(config, [peopleSpec(), crmSpec(), mcpSpec(), servicesSpec()], authenticate);
  const listener = Listener.bind("127.0.0.1", 0);
  const home = mkdtempSync(join(tmpdir(), "omz-crm-home-"));
  const run: Run = {
    state,
    url: `http://127.0.0.1:${listener.port()}`,
    home,
    runtime,
    namespace: config.runtime.namespaceOrDefault(),
    base,
    serverDb,
    engineDb: engines.databaseName(serverDb, ID),
    engineRole: null,
    id,
    kept: null,
  };
  let failed: { error: unknown } | undefined;
  try {
    await state.attachDb(await Db.connect(temp.url));
    for (const one of ["people", "crm", "mcp"]) await module.setState(state, one, "enabled");
    state.setMode("ready");
    // What the server's start does for the CRM (`install.start`), without its minute-by-minute pass: the story
    // runs that pass itself, at the moment it means to.
    engines.register(ENGINE);
    setCrmProvider(provider(state));
    listener.serve(handlerOf(await router(state)));
    await body(run);
  } catch (error) {
    failed = { error };
  }
  const started = performance.now();
  let left: string[];
  try {
    left = await cleanUp(run, temp);
  } catch (error) {
    left = [`the clean-up stopped: ${error instanceof Error ? error.message : String(error)}`];
  } finally {
    setCrmProvider({ state: () => Promise.resolve("off"), engine: () => Promise.resolve(null) });
    await listener.stop();
    rmSync(home, { recursive: true, force: true });
  }
  report(`clean-up done in ${secondsSince(started)} s; left: ${left.length === 0 ? "nothing" : left.join(", ")}`);
  if (failed !== undefined) throw failed.error;
  expect(left, "everything the run made is gone").toEqual([]);
}

/// Removes the namespace (the pod, the Service, the Secret and the volume's claim), the volume, the engine's
/// database and role, and the server's database. Answers what is still there afterwards.
async function cleanUp(run: Run, temp: TempDb): Promise<string[]> {
  const problems: string[] = [];
  const attempt = async (what: string, work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (error) {
      problems.push(`${what}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  await attempt("the namespace", async () => {
    const wait = `--timeout=${GONE_LIMIT_MS / 1000}s`;
    await kubectl(run.runtime, ["delete", "namespace", run.namespace, "--ignore-not-found", "--wait=true", wait], true, GONE_LIMIT_MS + 30_000);
  });
  await attempt("the volume", async () => {
    await until("the namespace's volumes to go", GONE_LIMIT_MS, async () => ((await volumes(run)).length === 0 ? true : undefined));
  });
  // The engine's role: as the install step read it, else as OMZ names it, else the engine database's owner.
  let role = run.engineRole ?? (await engineRole(run));
  const admin: Pool = (await Db.connect(run.base)).pool();
  try {
    if (role === null) {
      const owner = await scalars(admin, "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = $1", [run.engineDb]);
      role = typeof owner[0] === "string" && owner[0].startsWith("omz_svc_") ? owner[0] : null;
    }
    await attempt("the engine's database", () => dropDatabase(admin, run.engineDb));
    const named = role;
    if (named !== null) await attempt("the engine's role", () => dropRole(admin, named));
    await attempt("the server's pool", async () => {
      await run.state.db().pool().end();
    });
    await attempt("the server's database", () => temp.drop());
    const left = [...problems];
    if ((await kubectl(run.runtime, ["get", "namespace", run.namespace, "--ignore-not-found", "-o", "name"], true)).trim() !== "") {
      left.push(`namespace ${run.namespace}`);
    }
    for (const volume of await volumes(run)) left.push(`volume ${volume}`);
    const databases = await scalars(admin, "SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [[run.serverDb, run.engineDb]]);
    for (const name of databases) left.push(`database ${String(name)}`);
    if (named !== null) {
      for (const name of await scalars(admin, "SELECT rolname FROM pg_roles WHERE rolname = $1", [named])) left.push(`role ${String(name)}`);
    }
    return left;
  } finally {
    await admin.end();
  }
}

/// The engine's role as OMZ names it, from the module's kept secrets; `null` before the install made it.
async function engineRole(run: Run): Promise<string | null> {
  try {
    return (await engines.engineDatabase(run.state, ID))?.role ?? null;
  } catch {
    return null;
  }
}

/// Drops a database this run made, after ending its sessions (as `TempDb.drop` does).
async function dropDatabase(admin: Pool, name: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await admin.unsafe("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [name]);
      await admin`DROP DATABASE IF EXISTS ${admin(name)}`;
      return;
    } catch (error) {
      if (attempt >= 50) throw error;
      await sleep(100);
    }
  }
}

/// Drops the engine's role, after ending its sessions; it owns nothing once its database is gone.
async function dropRole(admin: Pool, name: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await admin.unsafe("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1", [name]);
      await admin`DROP ROLE IF EXISTS ${admin(name)}`;
      return;
    } catch (error) {
      if (attempt >= 50) throw error;
      await sleep(100);
    }
  }
}

// ---- K3s ----

/// `k3s kubectl` as the runtime runs it: in the test's namespace, or across the cluster when `cluster` is set.
async function kubectl(runtime: K3s, rest: readonly string[], cluster = false, limitMs = KUBECTL_LIMIT_MS): Promise<string> {
  const [sub, ...more] = rest;
  if (sub === undefined) throw new Error("kubectl needs a command");
  const argv = cluster ? runtime.clusterCommand(rest) : runtime.command(sub, more);
  return await runCommand(runtime.program, argv, undefined, limitMs);
}

async function kubectlJson(run: Run, rest: readonly string[]): Promise<Value> {
  return JSON.parse(await kubectl(run.runtime, [...rest, "-o", "json"]));
}

/// The CRM's pods, and whether each one's containers still run.
/// K3s marks a replaced pod Failed or Succeeded once its containers stopped, and deletes it a few seconds later.
/// The runtime's rollout counts such a pod as gone, and so does the pod change.
async function crmPods(run: Run): Promise<{ name: string; running: boolean }[]> {
  const list = await kubectlJson(run, ["get", "pods", "-l", SERVICE_LABEL]);
  return (list.items as Value[]).map((pod) => ({
    name: pod.metadata.name,
    running: pod.status?.phase !== "Succeeded" && pod.status?.phase !== "Failed",
  }));
}

/// The persistent volumes bound to claims in the test's namespace.
async function volumes(run: Run): Promise<string[]> {
  const list = JSON.parse(await kubectl(run.runtime, ["get", "persistentvolumes", "-o", "json"], true)) as Value;
  return (list.items as Value[]).filter((pv) => pv.spec?.claimRef?.namespace === run.namespace).map((pv) => String(pv.metadata.name));
}

/// The server container of the CRM's Deployment, as K3s holds it.
async function serverContainer(run: Run): Promise<Value> {
  const deployment = await kubectlJson(run, ["get", "deployment", SERVICE]);
  return (deployment.spec.template.spec.containers as Value[]).find((one) => one.name === SERVER_CONTAINER);
}

/// Calls `check` every two seconds until it answers something, for at most `limitMs`.
async function until<T>(what: string | (() => string), limitMs: number, check: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const found = await check();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`waited ${limitMs / 1000} s for ${typeof what === "string" ? what : what()}`);
    await sleep(2_000);
  }
}

/// Waits until the CRM pod has been replaced: the rollout is done on a pod other than `from`, which is gone.
async function rolledOut(run: Run, from: string): Promise<string> {
  let last = "";
  return await until(() => `the CRM pod to roll over from ${from} (last: ${last})`, ROLLOUT_LIMIT_MS, async () => {
    const now = await run.runtime.rollout(SERVICE);
    if (now.kind === "Done" && now.pod !== from) return now.pod;
    last = now.kind === "Done" ? `done on ${now.pod}` : now.reason;
    return undefined;
  });
}

// ---- the surfaces ----

/// One REST call as the person with `key`: the status and the JSON body (`null` when empty).
async function api(run: Run, method: string, path: string, body?: Value, key = ADMIN_KEY): Promise<[number, Value]> {
  const headers: Record<string, string> = { authorization: `Bearer ${key}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${run.url}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_LIMIT_MS),
  });
  const text = await response.text();
  return [response.status, text === "" ? null : JSON.parse(text)];
}

/// A REST call that must answer `status`; its body.
async function expectApi(run: Run, status: number, method: string, path: string, body?: Value, key = ADMIN_KEY): Promise<Value> {
  const [got, answer] = await api(run, method, path, body, key);
  expect(got, `${method} ${path}: ${JSON.stringify(answer)}`).toBe(status);
  return answer;
}

function command(run: Run, key: string, args: readonly string[]): Command {
  return new Command()
    .args(args)
    .env("HOME", run.home)
    .env("XDG_CONFIG_HOME", join(run.home, "config"))
    .env("XDG_CACHE_HOME", join(run.home, "cache"))
    .env("OMZ_URL", run.url)
    .env("OMZ_API_KEY", key)
    .envRemove("OMZ_PROFILE")
    .envRemove("OMZ_FINGERPRINT")
    .envRemove("OMZ_CONFIG");
}

/// `omzero <args>` as the person with `key`.
async function omzero(run: Run, args: readonly string[], key = ADMIN_KEY): Promise<Output> {
  return await command(run, key, args).output();
}

/// `omzero --json <args>`, which must succeed: its JSON.
async function cli(run: Run, args: readonly string[], key = ADMIN_KEY): Promise<Value> {
  const output = await omzero(run, ["--json", ...args], key);
  expect(output.success, `omzero ${args.join(" ")}: ${lossy(output.stderr)}`).toBe(true);
  return JSON.parse(lossy(output.stdout));
}

/// `omzero <args>`, which must fail: its stderr.
async function cliError(run: Run, args: readonly string[], key = ADMIN_KEY): Promise<string> {
  const output = await omzero(run, args, key);
  expect(output.success, `omzero ${args.join(" ")} should fail: ${lossy(output.stdout)}`).toBe(false);
  return lossy(output.stderr);
}

/// One `omzero mcp` session as the person with `key`: initialize, then each tool call in turn; each call's result.
async function mcp(run: Run, calls: ReadonlyArray<readonly [string, Value]>, key = ADMIN_KEY): Promise<Value[]> {
  const lines: Value[] = [
    {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "crm-live", version: "1" } },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
  ];
  calls.forEach(([name, args], index) => {
    lines.push({ jsonrpc: "2.0", id: index + 1, method: "tools/call", params: { name, arguments: args } });
  });
  const output = await command(run, key, ["mcp"]).output(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  const replies: Value[] = lossy(output.stdout)
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith("{"))
    .map((line) => JSON.parse(line));
  const results: Value[] = [];
  for (let id = 1; id <= calls.length; id += 1) {
    const reply = replies.find((one) => one?.id === id);
    if (reply === undefined) throw new Error(`no reply ${id}: ${JSON.stringify(replies)} ${lossy(output.stderr)}`);
    results.push(reply.result ?? null);
  }
  return results;
}

function structured(result: Value): Value {
  expect(result?.isError, JSON.stringify(result)).toEqual(false);
  return result.structuredContent ?? null;
}

/// The code of a tool call's error.
function toolError(result: Value): string {
  expect(result?.isError, JSON.stringify(result)).toEqual(true);
  return result.structuredContent?.error?.code;
}

function ids(page: Value): string[] {
  return (page.items as Value[]).map((item) => item.id);
}

/// Polls `crm.status` until ready; fails at once when the install failed. Answers the seconds since `started`.
async function waitReady(run: Run, started: number): Promise<number> {
  let last: Value = null;
  await until(() => `crm.status to turn ready (last: ${JSON.stringify(last)})`, READY_LIMIT_MS, async () => {
    last = await expectApi(run, 200, "GET", "/api/v1/crm/status");
    if (last.state === "ready") return true;
    const engine = await load(run.state);
    if (engine.phase === "failed") throw new Error(`the CRM install failed: ${engine.error}`);
    return undefined;
  });
  return secondsSince(started);
}

// ---- 1. install ----

async function install(run: Run): Promise<void> {
  // Nothing runs before an admin installs it.
  expect(await expectApi(run, 200, "GET", "/api/v1/crm/status")).toEqual({ state: "off" });
  expect((await expectApi(run, 503, "GET", "/api/v1/crm/companies")).error.code).toBe("crm_unavailable");
  expect(await crmPods(run)).toEqual([]);

  const started = performance.now();
  expect(await cli(run, ["crm", "admin", "install"])).toEqual({ state: "installing" });
  const seconds = await waitReady(run, started);
  report(`install: crm.status ready ${seconds} s after crm.admin_install`);
  expect(await cli(run, ["crm", "status"])).toEqual({ state: "ready" });
  const engine = await load(run.state);
  expect([engine.phase, engine.step, engine.error], JSON.stringify(engine)).toEqual(["installed", null, null]);

  // The Deployment rolls by surge and the Twenty server drains before it stops, so a pod change keeps the CRM up.
  const deployment = await kubectlJson(run, ["get", "deployment", SERVICE]);
  expect(deployment.spec.strategy).toEqual({ type: "RollingUpdate", rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } });
  expect((await serverContainer(run)).lifecycle?.preStop?.exec?.command).toEqual(["sleep", String(DRAIN_SECONDS)]);

  // Twenty's demo records are gone: OMZ lists nothing, and Twenty itself counts nothing in any list they were in.
  for (const kind of KINDS) {
    expect(await expectApi(run, 200, "GET", `/api/v1/crm/${kind}`), kind).toEqual({ items: [], next_cursor: null });
  }
  const key = await storedSecret(run.state, ID, API_KEY);
  if (key === null || engine.upstream === null) throw new Error("the install kept no API key or address");
  for (const kind of SEED_KINDS) {
    const response = await fetch(`http://${engine.upstream}/rest/${kind}?limit=1`, {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_LIMIT_MS),
    });
    const page = (await response.json()) as Value;
    expect([response.status, page.totalCount], kind).toEqual([200, 0]);
  }

  // The engine reaches PostgreSQL with the server's TLS.
  // When the server's own connection is encrypted, so is every one of the engine's.
  const admin: Pool = (await Db.connect(run.base)).pool();
  try {
    const [tls] = await scalars(admin, "SELECT coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false)");
    const [row] = await rows(
      admin,
      "SELECT count(*) FILTER (WHERE s.ssl), count(*) FILTER (WHERE NOT s.ssl) FROM pg_stat_activity a JOIN pg_stat_ssl s USING (pid) WHERE a.datname = $1",
      [run.engineDb],
    );
    const [secure, plain] = [Number(row?.[0]), Number(row?.[1])];
    report(`install: the engine's database connections over TLS: ${secure}, without: ${plain}`);
    expect(secure > 0, "the engine is connected").toBe(true);
    if (tls === true) expect(plain, "no unencrypted engine connection").toBe(0);
    // The engine's database belongs to its own role.
    run.engineRole = await engineRole(run);
    expect(run.engineRole ?? "").toMatch(/^omz_svc_crm_[0-9a-f]{6}$/);
    expect(await scalars(admin, "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = $1", [run.engineDb])).toEqual([run.engineRole]);
  } finally {
    await admin.end();
  }
}

// ---- 2. records ----

async function records(run: Run): Promise<void> {
  // Made over REST, the CLI and MCP.
  const company = await expectApi(run, 201, "POST", "/api/v1/crm/companies", { name: "Example Corp", domain: "example.com" });
  expect([company.name, company.domain]).toEqual(["Example Corp", "example.com"]);
  const other = await cli(run, ["crm", "companies", "create", "--data", JSON.stringify({ name: "Sample Inc" })]);
  expect([other.name, other.domain]).toEqual(["Sample Inc", null]);
  const person = await cli(run, [
    "crm",
    "people",
    "create",
    "--data",
    JSON.stringify({ first_name: "Ada", last_name: "Example", email: "ada@example.com", phone: "+12025550123", job_title: "Buyer", company_id: company.id }),
  ]);
  expect([person.first_name, person.last_name, person.email, person.phone, person.job_title, person.company_id]).toEqual([
    "Ada",
    "Example",
    "ada@example.com",
    "+12025550123",
    "Buyer",
    company.id,
  ]);
  const made = await mcp(run, [
    [
      "crm_deals_create",
      { body: { name: "Example renewal", amount: 1200.5, currency: "USD", close_date: "2027-01-31", company_id: company.id, person_id: person.id } },
    ],
    ["crm_people_create", { body: { first_name: "Bob", last_name: "Sample", company_id: other.id } }],
  ]);
  const deal = structured(made[0]);
  expect([deal.name, deal.stage, deal.amount, deal.currency, deal.close_date, deal.company_id, deal.person_id]).toEqual([
    "Example renewal",
    "new",
    1200.5,
    "USD",
    "2027-01-31",
    company.id,
    person.id,
  ]);
  const bob = structured(made[1]);
  const [noteMade] = await mcp(run, [["crm_notes_create", { body: { title: "First call", body: "Talked to Ada.", deal_id: deal.id } }]]);
  const note = structured(noteMade);
  expect([note.title, note.body, note.deal_id, note.company_id, note.person_id]).toEqual(["First call", "Talked to Ada.", deal.id, null, null]);
  const otherNote = await expectApi(run, 201, "POST", "/api/v1/crm/notes", { title: "Intro", body: "Met at the fair.", company_id: other.id });
  const pilot = await expectApi(run, 201, "POST", "/api/v1/crm/deals", { name: "Pilot", company_id: other.id });
  expect([pilot.stage, pilot.amount]).toEqual(["new", null]);

  // The deal moves to proposal with a new amount over the CLI; REST and the stage filter see it.
  const moved = await cli(run, ["crm", "deals", "update", deal.id, "--data", JSON.stringify({ stage: "proposal", amount: 2500 })]);
  expect([moved.stage, moved.amount, moved.currency]).toEqual(["proposal", 2500, "USD"]);
  const read = await expectApi(run, 200, "GET", `/api/v1/crm/deals/${deal.id}`);
  expect([read.stage, read.amount, read.close_date, read.company_id, read.person_id]).toEqual(["proposal", 2500, "2027-01-31", company.id, person.id]);
  expect(ids(await expectApi(run, 200, "GET", "/api/v1/crm/deals?stage=proposal"))).toEqual([deal.id]);
  expect(ids(await cli(run, ["crm", "deals", "list", "--stage", "new"]))).toEqual([pilot.id]);

  // Changes over MCP, REST and the CLI.
  const changed = await mcp(run, [
    ["crm_companies_update", { id: company.id, body: { domain: "example.org" } }],
    ["crm_notes_update", { id: note.id, body: { body: "Talked to Ada. Next: send a quote." } }],
    ["crm_notes_list", { deal_id: deal.id }],
    ["crm_people_get", { id: person.id }],
  ]);
  expect(structured(changed[0]).domain).toBe("example.org");
  expect(structured(changed[1]).body).toBe("Talked to Ada. Next: send a quote.");
  expect(ids(structured(changed[2]))).toEqual([note.id]);
  expect(structured(changed[3]).email).toBe("ada@example.com");
  const retitled = await expectApi(run, 200, "PATCH", `/api/v1/crm/people/${person.id}`, { job_title: "Head of buying" });
  expect([retitled.job_title, retitled.first_name]).toEqual(["Head of buying", "Ada"]);
  expect(ids(await cli(run, ["crm", "people", "list", "--q", "ada"]))).toEqual([person.id]);
  expect((await cli(run, ["crm", "notes", "get", note.id])).body).toBe("Talked to Ada. Next: send a quote.");
  expect(ids(await cli(run, ["crm", "notes", "list", "--company-id", other.id]))).toEqual([otherNote.id]);

  // Deletes over each surface. The company takes its note with it.
  const [companyGone] = await mcp(run, [["crm_companies_delete", { id: other.id }]]);
  expect(companyGone?.isError, JSON.stringify(companyGone)).toBe(false);
  const bobGone = await omzero(run, ["crm", "people", "delete", bob.id]);
  expect(bobGone.success, lossy(bobGone.stderr)).toBe(true);
  expect(await expectApi(run, 204, "DELETE", `/api/v1/crm/deals/${pilot.id}`)).toBeNull();

  // Gone on every surface.
  for (const [kind, gone] of [
    ["companies", other.id],
    ["notes", otherNote.id],
    ["people", bob.id],
    ["deals", pilot.id],
  ] as const) {
    expect((await expectApi(run, 404, "GET", `/api/v1/crm/${kind}/${gone}`)).error.code, kind).toBe("not_found");
    expect(await cliError(run, ["crm", kind, "get", gone]), kind).toContain("404 not_found");
  }
  const missing = await mcp(run, [
    ["crm_companies_get", { id: other.id }],
    ["crm_notes_get", { id: otherNote.id }],
    ["crm_people_get", { id: bob.id }],
    ["crm_deals_get", { id: pilot.id }],
    ["crm_deals_delete", { id: pilot.id }],
  ]);
  expect(missing.map(toolError)).toEqual(["not_found", "not_found", "not_found", "not_found", "not_found"]);
  expect((await expectApi(run, 404, "DELETE", `/api/v1/crm/companies/${other.id}`)).error.code).toBe("not_found");

  // What is left, read back over REST for the later steps.
  const kept: Kept = {
    company: await expectApi(run, 200, "GET", `/api/v1/crm/companies/${company.id}`),
    person: await expectApi(run, 200, "GET", `/api/v1/crm/people/${person.id}`),
    deal: await expectApi(run, 200, "GET", `/api/v1/crm/deals/${deal.id}`),
    note: await expectApi(run, 200, "GET", `/api/v1/crm/notes/${note.id}`),
  };
  await expectOnly(run, kept);
  run.kept = kept;

  // A member reads and writes, but may not install or remove the engine, over either path.
  expect(await expectApi(run, 200, "GET", "/api/v1/crm/status", undefined, MEMBER_KEY)).toEqual({ state: "ready" });
  const refused = await cliError(run, ["crm", "admin", "remove"], MEMBER_KEY);
  expect(refused).toContain("403 forbidden");
  expect(refused).toContain(ADMIN);
  const [refusedTool] = await mcp(run, [["crm_admin_install", {}]], MEMBER_KEY);
  expect(toolError(refusedTool)).toBe("forbidden");
  expect(await expectApi(run, 200, "GET", "/api/v1/crm/status")).toEqual({ state: "ready" });

  // Every change has its audit entry, in order; the delete of the company names its note too.
  const actions = await scalars(run.state.db().pool(), "SELECT action FROM omz.audit_log WHERE action LIKE 'crm.%' ORDER BY id");
  expect(actions).toEqual([
    "crm.admin_install",
    "crm.companies.create",
    "crm.companies.create",
    "crm.people.create",
    "crm.deals.create",
    "crm.people.create",
    "crm.notes.create",
    "crm.notes.create",
    "crm.deals.create",
    "crm.deals.update",
    "crm.companies.update",
    "crm.notes.update",
    "crm.people.update",
    "crm.notes.delete",
    "crm.companies.delete",
    "crm.people.delete",
    "crm.deals.delete",
  ]);
}

/// Each list holds exactly the kept record, and each kept record reads back as it was.
async function expectOnly(run: Run, kept: Kept): Promise<void> {
  const pairs: [string, Value][] = [
    ["companies", kept.company],
    ["people", kept.person],
    ["deals", kept.deal],
    ["notes", kept.note],
  ];
  for (const [kind, record] of pairs) {
    expect(ids(await expectApi(run, 200, "GET", `/api/v1/crm/${kind}`)), kind).toEqual([record.id]);
    expect(await expectApi(run, 200, "GET", `/api/v1/crm/${kind}/${record.id}`), kind).toEqual(record);
  }
}

// ---- 3. pod change ----

interface Reads {
  total: number;
  failed: string[];
  slowestMs: number;
}

/// Lists companies through the routes every 250 ms until stopped.
/// A read fails unless it answers 200 with the one kept company within five seconds.
function reader(run: Run, company: string): { stop(): Promise<Reads> } {
  const reads: Reads = { total: 0, failed: [], slowestMs: 0 };
  const stopped = new AbortController();
  const loop = (async () => {
    while (!stopped.signal.aborted) {
      const started = performance.now();
      let failure: string | null = null;
      try {
        const response = await fetch(`${run.url}/api/v1/crm/companies?limit=1`, {
          headers: { authorization: `Bearer ${ADMIN_KEY}` },
          signal: AbortSignal.timeout(READ_LIMIT_MS),
        });
        const text = await response.text();
        if (response.status !== 200) failure = `${response.status} ${text}`;
        else if (JSON.stringify(ids(JSON.parse(text))) !== JSON.stringify([company])) failure = `200 ${text}`;
      } catch (error) {
        failure = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      }
      const took = performance.now() - started;
      reads.total += 1;
      reads.slowestMs = Math.max(reads.slowestMs, Math.round(took));
      if (failure !== null) reads.failed.push(`${new Date().toISOString()} ${failure}`);
      await sleep(Math.max(0, READ_EVERY_MS - took));
    }
  })();
  return {
    async stop(): Promise<Reads> {
      stopped.abort();
      await loop;
      return reads;
    },
  };
}

async function podChange(run: Run): Promise<void> {
  const kept = run.kept;
  if (kept === null) throw new Error("the records step keeps the records this step reads");
  const first = await run.runtime.rollout(SERVICE);
  if (first.kind !== "Done") throw new Error(`the CRM pod is not settled: ${first.reason}`);
  const started = performance.now();
  const reads = reader(run, kept.company.id);
  let polled: Reads;
  let seconds: number;
  try {
    // A changed setting in the spec, as an update that changes the engine's environment applies it.
    const changed = service(await inputs(run.state));
    const [server] = changed.containers;
    if (server === undefined) throw new Error("the CRM spec has no server container");
    server.env.push(["OMZ_TEST_CHANGE", run.id]);
    expect(await run.runtime.ensure(changed, Policy.IfChanged)).toBe(Applied.Created);
    const step = performance.now();
    const second = await rolledOut(run, first.pod);
    report(`pod change: ${first.pod} -> ${second} with the changed setting in ${secondsSince(step)} s`);
    expect(((await serverContainer(run)).env as Value[]).some((one) => one.name === "OMZ_TEST_CHANGE")).toBe(true);

    // OMZ's own pass over the installed engine finds its spec changed and puts the shipped one back.
    const back = performance.now();
    await tick(run.state);
    const third = await rolledOut(run, second);
    report(`pod change: ${second} -> ${third} by OMZ's own pass in ${secondsSince(back)} s`);
    expect(((await serverContainer(run)).env as Value[]).some((one) => one.name === "OMZ_TEST_CHANGE")).toBe(false);
    const pods = await crmPods(run);
    expect(pods.filter((pod) => pod.running).map((pod) => pod.name), JSON.stringify(pods)).toEqual([third]);
    // A last few reads on the settled pod.
    await sleep(2_000);
  } finally {
    polled = await reads.stop();
    seconds = secondsSince(started);
    report(`pod change: ${polled.total} reads in ${seconds} s, ${polled.failed.length} failed, slowest ${polled.slowestMs} ms`);
    for (const failure of polled.failed.slice(0, 10)) report(`pod change: failed read at ${failure}`);
  }
  expect(polled.failed, "no read fails while the pod changes").toEqual([]);
  // The reader kept its pace: at least two reads a second over the whole change.
  expect(polled.total >= seconds * 2, `${polled.total} reads in ${seconds} s`).toBe(true);
  await expectOnly(run, kept);
}

// ---- 4. remove and reinstall ----

/// The engine's workspaces (ids and schemas) and API keys, read from its database.
async function engineFacts(run: Run): Promise<{ workspaces: unknown[]; schemas: unknown[]; keys: unknown[] }> {
  const url = new URL(run.base);
  url.pathname = `/${run.engineDb}`;
  const db: Pool = (await Db.connect(url.toString())).pool();
  try {
    return {
      workspaces: await scalars(db, "SELECT id::text FROM core.workspace ORDER BY 1"),
      schemas: await scalars(db, "SELECT nspname::text FROM pg_namespace WHERE nspname LIKE 'workspace\\_%' ORDER BY 1"),
      keys: await scalars(db, `SELECT id::text FROM core."apiKey" ORDER BY 1`),
    };
  } finally {
    await db.end();
  }
}

async function removeAndReinstall(run: Run): Promise<void> {
  const kept = run.kept;
  if (kept === null) throw new Error("the records step keeps the records this step reads");
  const before = await engineFacts(run);
  expect([before.workspaces.length, before.schemas.length, before.keys.length], JSON.stringify(before)).toEqual([1, 1, 1]);
  const key = await storedSecret(run.state, ID, API_KEY);

  // Removed over REST: the pod, its Service and its Secret go.
  const started = performance.now();
  expect(await expectApi(run, 200, "POST", "/api/v1/crm/admin/remove")).toEqual({ state: "off" });
  await until("the CRM pods to go", GONE_LIMIT_MS, async () => ((await crmPods(run)).length === 0 ? true : undefined));
  report(`remove: the pod went ${secondsSince(started)} s after crm.admin_remove`);
  expect(await kubectl(run.runtime, ["get", "deployment,service,secret", "-l", SERVICE_LABEL, "-o", "name"])).toBe("");
  expect(await expectApi(run, 200, "GET", "/api/v1/crm/status")).toEqual({ state: "off" });
  expect((await expectApi(run, 503, "GET", "/api/v1/crm/companies")).error.code).toBe("crm_unavailable");
  expect((await load(run.state)).phase).toBe("absent");

  // The data stays: the volume's claim, the engine's database with its workspace and key, and OMZ's copy of the key.
  const claim = await kubectlJson(run, ["get", "persistentvolumeclaim", DATA_VOLUME]);
  expect(claim.status.phase).toBe("Bound");
  expect(await engineFacts(run)).toEqual(before);
  expect((await storedSecret(run.state, ID, API_KEY)) === key, "the API key is kept").toBe(true);

  // Installed again over MCP: the same records come back, in the same workspace, with the same key.
  const again = performance.now();
  const [installed] = await mcp(run, [["crm_admin_install", {}]]);
  expect(structured(installed)).toEqual({ state: "installing" });
  const seconds = await waitReady(run, again);
  report(`reinstall: crm.status ready ${seconds} s after crm.admin_install`);
  await expectOnly(run, kept);
  const [listed] = await mcp(run, [["crm_deals_list", { stage: "proposal" }]]);
  expect(ids(structured(listed))).toEqual([kept.deal.id]);
  expect(await engineFacts(run)).toEqual(before);
  expect((await storedSecret(run.state, ID, API_KEY)) === key, "the API key is the same").toBe(true);
}
