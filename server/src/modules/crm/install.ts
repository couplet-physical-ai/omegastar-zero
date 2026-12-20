/**
 * The CRM engine: Twenty (AGPL-3.0), run unmodified from its official image in one K3s pod. The pod holds the Twenty
 * server, its queue worker (the same image running `yarn worker:prod`) and Redis beside them, reachable only inside
 * the pod. The pod's one port, Twenty's HTTP API on 3000, sits behind the runtime's Service (ClusterIP by default);
 * nothing registers a host name, an ingress or a node port for it. Twenty keeps its data in its own database
 * on the server's PostgreSQL, `<server database>_crm`, owned by its own role, as Tasks keeps Kaneo's. Attachments
 * Twenty writes go to the `omz-crm-data` volume.
 *
 * Like Drive, the CRM arrives on but not installed: nothing runs and no image is pulled, on a fresh install
 * or an upgrade, until an admin installs it (`crm.admin_install`). The install starts the pod, waits for Twenty's
 * health check and then makes the workspace and the API key OMZ uses (`bootstrap.ts`). People never sign in to Twenty.
 */

import { setTimeout as delay } from "node:timers/promises";

import { z } from "zod";

import { type AppState, logger, newId, nowTimestamp, OmzError, Secret, settings } from "../../core/index.ts";
import { Container, images, Policy, Probe, Runtime, type ServiceSpec } from "../../lib/runtime/index.ts";
import { engines, ensureSecret, secret as storedSecret } from "../services/index.ts";
import { purgeSecrets } from "../services/store.ts";
import { API_KEY as API_KEY_SECRET, ensureApiKey, ensureOwnerFields, keyWorks } from "./bootstrap.ts";
import { TwentyEngine, type CrmEngine } from "./engine.ts";
import * as lock from "./lock.ts";
import type { Lock } from "./lock.ts";
import { type CrmProvider, type CrmState, setCrmProvider } from "./provider.ts";

const log = logger("omz_crm::install");

export const ID = "crm";
/** The runtime's name for the engine's pod and its Service. */
export const SERVICE = "omz-crm";
export const SERVER_CONTAINER = "twenty";
export const WORKER_CONTAINER = "worker";
export const REDIS_CONTAINER = "redis";
/** Twenty's HTTP port, the pod's only port. */
export const PORT = 3000;
export const REDIS_PORT = 6379;
export const DATA_VOLUME = "omz-crm-data";
/** Where Twenty's local storage driver writes files, in the server and the worker. */
export const STORAGE_PATH = "/app/packages/twenty-server/.local-storage";
/** The engine's state, an `InstallState`. */
export const ENGINE_SETTING = "crm.engine";
/** Where the containers keep the database's root certificate, which they get in `OMZ_DATABASE_CA`. */
export const CA_FILE = "/tmp/omz-database-ca.pem";
/** The name Twenty knows itself by: its Service inside the namespace. Nobody opens it in a browser. */
export const SERVER_URL = `http://${SERVICE}:${PORT}`;
export const DEFAULT_SIZE_GIB = 10;

/** The secrets of the `crm` module, beside the database password `engines.provisionDatabase` keeps. */
export const APP_SECRET = "APP_SECRET";
export const ENCRYPTION_KEY = "ENCRYPTION_KEY";

const SERVER_MEMORY_MIB = 2048;
const WORKER_MEMORY_MIB = 2048;
const REDIS_MEMORY_MIB = 256;
/**
 * How long a replaced Twenty server keeps answering after K3s takes it out of the Service, so requests already
 * on their way to it finish. With the surge rollout below, a change to the pod (a new image, a new setting) never takes
 * the CRM away. Measured on a K3s box: 569 requests through a config change, none failed (Recreate: ~51 s of 503).
 */
export const DRAIN_SECONDS = 10;
const TICK_MS = 60_000;
const READY_LIMIT_MS = 15 * 60_000;
/**
 * How long the pass waits before it tries a failed install again, by the number of failures in a row.
 * That is 1, 2 and 5 minutes, then every 10 minutes.
 * An admin's `crm.admin_install` tries again at once.
 */
export const RETRY_MINUTES: readonly number[] = [1, 2, 5, 10];

export type Phase = "absent" | "installing" | "installed" | "failed";

/** The engine's state, kept in the `crm.engine` setting. */
export interface InstallState {
  phase: Phase;
  step: string | null;
  /** Why the last install failed; it stays while the next one runs, and goes once one works. */
  error: string | null;
  image: string | null;
  /** `host:port` where the daemon reaches Twenty. */
  upstream: string | null;
  installed_at: string | null;
  /** Failed installs in a row since the last one that worked. */
  attempts: number;
  /** When the pass tries a failed install again, RFC 3339 UTC; `null` unless the install failed. */
  retry_at: string | null;
  /** A new id each time the server keeps a new API key, so every process sees the change with the state. */
  key_id: string | null;
}

export const InstallStateSchema = z.object({
  phase: z.enum(["absent", "installing", "installed", "failed"]),
  step: z.string().nullish(),
  error: z.string().nullish(),
  image: z.string().nullish(),
  upstream: z.string().nullish(),
  installed_at: z.string().nullish(),
  attempts: z.number().int().nonnegative().nullish(),
  retry_at: z.string().nullish(),
  key_id: z.string().nullish(),
});

export function stateDefault(): InstallState {
  return { phase: "absent", step: null, error: null, image: null, upstream: null, installed_at: null, attempts: 0, retry_at: null, key_id: null };
}

export async function load(app: AppState): Promise<InstallState> {
  const read = await settings.get(app.db().sql, ENGINE_SETTING, InstallStateSchema);
  if (read === undefined) return stateDefault();
  return {
    phase: read.phase,
    step: read.step ?? null,
    error: read.error ?? null,
    image: read.image ?? null,
    upstream: read.upstream ?? null,
    installed_at: read.installed_at ?? null,
    attempts: read.attempts ?? 0,
    retry_at: read.retry_at ?? null,
    key_id: read.key_id ?? null,
  };
}

async function update(app: AppState, change: (state: InstallState) => void): Promise<InstallState> {
  const state = await load(app);
  change(state);
  await settings.set(app.db().sql, ENGINE_SETTING, state);
  return state;
}

// ---- the service ----

/** How Twenty reaches its database: the connection string, extra environment, and the root certificate. */
export interface DatabaseAccess {
  /** The connection string: Twenty's start script reads it with psql (libpq), its server with node-postgres. */
  url: Secret;
  /** Plain variables beside it, such as `PGSSLMODE`. */
  env: [string, string][];
  ca: Secret | null;
}

/** Everything the pod gets. */
export interface Inputs {
  database: DatabaseAccess;
  appSecret: Secret;
  encryptionKey: Secret;
  storage_class: string | null;
  size_gib: number;
}

function pair(key: string, value: string): [string, string] {
  return [key, value];
}

/**
 * The connection string and variables that give both of Twenty's clients the server's TLS. Its start script runs
 * psql (libpq), its server node-postgres, and both read `PG_DATABASE_URL`, so the string carries only what both read
 * identically. Without verification (`no_verify`) the string names no `sslmode`: psql takes `PGSSLMODE=require`,
 * and Twenty's own `PG_SSL_ALLOW_SELF_SIGNED` makes node-postgres encrypt without checking. With verification
 * the string names the mode and `sslrootcert` (node-postgres checks the host name on `verify-ca` too).
 * With the system's roots psql takes `PGSSLROOTCERT=system`, which node-postgres does not read.
 */
export function databaseAccess(db: engines.EngineDatabaseFields, server: URL, tls: engines.EngineTls): DatabaseAccess | null {
  const url = engines.engineDatabaseUrl(db, server);
  if (url === null) return null;
  url.search = "";
  const env: [string, string][] = [];
  let ca: Secret | null = null;
  switch (tls.kind) {
    case "off":
      url.searchParams.set("sslmode", "disable");
      break;
    case "no_verify":
      env.push(pair("PGSSLMODE", "require"), pair("PG_SSL_ALLOW_SELF_SIGNED", "true"));
      break;
    case "verify":
      for (const [key, value] of engines.engineTlsLibpq(tls, CA_FILE)) url.searchParams.set(key, value);
      if (tls.ca === null) env.push(pair("PGSSLROOTCERT", "system"));
      else ca = new Secret(tls.ca);
      break;
  }
  return { url: new Secret(url.toString()), env, ca };
}

/** Writes the database's root certificate, when the containers get one, where `PG_DATABASE_URL` names it. */
export const WRITE_CA = `c="$OMZ_DATABASE_CA"; if [ -n "$c" ]; then printf '%s' "$c" > ${CA_FILE}; fi; `;

/**
 * The server's start command with a root certificate: write it, then the image's own entry point (which sets up
 * and migrates the database) with the image's own command. Without one the server runs the image as it is.
 */
export const SERVER_START = `${WRITE_CA}exec /app/entrypoint.sh "$@"`;

/**
 * The worker's start command: the certificate, then wait for the server's health check, so the worker never starts
 * on a database the server is still setting up, then `yarn worker:prod`.
 */
export const WORKER_START =
  `${WRITE_CA}until node -e "fetch('http://127.0.0.1:${PORT}/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"; do sleep 3; done; exec "$@"`;

/** Redis for Twenty's cache and queues: in memory, reachable only inside the pod, keeping every queued job. */
export const REDIS_ARGS = ["--bind", "127.0.0.1", "--port", String(REDIS_PORT), "--protected-mode", "yes", "--save", "", "--appendonly", "no", "--maxmemory-policy", "noeviction"];

/** What both Twenty processes read, beside their secrets. */
export function commonEnv(): [string, string][] {
  return [
    pair("NODE_PORT", String(PORT)),
    pair("SERVER_URL", SERVER_URL),
    pair("REDIS_URL", `redis://127.0.0.1:${REDIS_PORT}`),
    pair("STORAGE_TYPE", "local"),
    pair("IS_MULTIWORKSPACE_ENABLED", "false"),
    pair("IS_EMAIL_VERIFICATION_REQUIRED", "false"),
    pair("SIGN_IN_PREFILLED", "false"),
    pair("IS_BILLING_ENABLED", "false"),
    pair("TELEMETRY_ENABLED", "false"),
    pair("ANALYTICS_ENABLED", "false"),
    // Twenty throttles each workspace to 100 API calls a minute by default, and every OMZ person shares the one key.
    // Twenty is reachable only inside its pod's Service, so OMZ's own limits apply; raise Twenty's well past real use.
    pair("API_RATE_LIMITING_SHORT_LIMIT", "1000"),
    pair("API_RATE_LIMITING_LONG_LIMIT", "100000"),
  ];
}

/** The pod without its configuration: enough to stop it, find it, read its health and logs. */
export function shape(): ServiceSpec {
  const server = new Container(SERVER_CONTAINER, images.TWENTY);
  server.readiness = Probe.Http({ port: PORT, path: "/healthz" });
  server.memoryMib = SERVER_MEMORY_MIB;
  server.drainSeconds = DRAIN_SECONDS;
  const worker = new Container(WORKER_CONTAINER, images.TWENTY);
  worker.memoryMib = WORKER_MEMORY_MIB;
  const redis = new Container(REDIS_CONTAINER, images.REDIS);
  redis.sidecar = true;
  redis.args = [...REDIS_ARGS];
  redis.memoryMib = REDIS_MEMORY_MIB;
  return {
    name: SERVICE,
    hostname: undefined,
    containers: [server, worker],
    initContainers: [redis],
    ports: [{ name: "http", port: PORT }],
    volumes: [],
    hostAliases: [],
    // Twenty's server keeps no state of its own beside the database, so the new pod may run beside the old one
    // for the minute it takes to start. Each pod brings its own Redis and worker, so during the overlap both workers
    // run. Jobs still queued in the old pod's Redis (Twenty's background jobs, such as timeline entries) are dropped
    // with it. OMZ sends no mail or webhooks through Twenty, so nothing a person sees depends on them.
    rollout: "surge",
  };
}

function secrets(given: Inputs): [string, Secret][] {
  const list: [string, Secret][] = [
    ["PG_DATABASE_URL", new Secret(given.database.url.expose())],
    ["APP_SECRET", new Secret(given.appSecret.expose())],
    ["ENCRYPTION_KEY", new Secret(given.encryptionKey.expose())],
  ];
  if (given.database.ca !== null) list.push(["OMZ_DATABASE_CA", new Secret(given.database.ca.expose())]);
  return list;
}

/** The engine's pod, as `inputs` describe it. */
export function service(given: Inputs): ServiceSpec {
  const spec = shape();
  const [server, worker] = spec.containers as [Container, Container];
  const mounts = [{ volume: DATA_VOLUME, path: STORAGE_PATH }];
  if (given.database.ca !== null) {
    server.command = ["/bin/sh", "-c", SERVER_START, SERVICE];
    server.args = ["node", "dist/main"];
  }
  server.env = [
    ...commonEnv(),
    ...given.database.env,
    pair("DISABLE_DB_MIGRATIONS", "false"),
    pair("DISABLE_CRON_JOBS_REGISTRATION", "false"),
  ];
  server.secretEnv = secrets(given);
  server.mounts = mounts;
  worker.command = ["/bin/sh", "-c", WORKER_START, SERVICE];
  worker.args = ["yarn", "worker:prod"];
  worker.env = [
    ...commonEnv(),
    ...given.database.env,
    pair("DISABLE_DB_MIGRATIONS", "true"),
    pair("DISABLE_CRON_JOBS_REGISTRATION", "true"),
  ];
  worker.secretEnv = secrets(given);
  worker.mounts = mounts;
  const storageClass = given.storage_class ?? undefined;
  spec.volumes = [{ name: DATA_VOLUME, sizeGib: given.size_gib, ...(storageClass === undefined ? {} : { storageClass }) }];
  return spec;
}

/** Provisions the engine's database and secrets and reads what its pod needs. */
export async function inputs(app: AppState): Promise<Inputs> {
  const database = await engines.provisionDatabase(app, ID);
  const access = databaseAccess(database, engines.serverConnection(app), await engines.databaseTls(app));
  if (access === null) {
    throw OmzError.domain(503, "engine_database_unavailable", "the server's database URL cannot be turned into the engine's", "Check [database] url in server.toml.");
  }
  return {
    database: access,
    appSecret: new Secret(await ensureSecret(app, ID, APP_SECRET)),
    encryptionKey: new Secret(await ensureSecret(app, ID, ENCRYPTION_KEY)),
    storage_class: null,
    size_gib: DEFAULT_SIZE_GIB,
  };
}

// ---- one change at a time ----

/** What holds the CRM in this process: an install, a pass, a remove, a purge, or a restore between stop and start. */
type Kind = "install" | "pass" | "remove" | "purge" | "restore";

interface Work {
  kind: Kind;
  /** Stops an install or a pass for a remove or a purge. */
  controller: AbortController;
  /** Settles once the work gave the CRM back. */
  finished: Promise<void>;
  done: () => void;
  lock: Lock | null;
}

/** The change this process runs now. A change in another process shows as the lock it holds on the database. */
let WORK: Work | null = null;

function busyError(): OmzError {
  return OmzError.domain(409, "crm_busy", "the CRM engine is being changed", "Wait for crm.status to settle, then try again.");
}

/**
 * Holds the CRM in this process and on the database, without waiting.
 * Answers `null` while another change runs, here or in another process.
 * `letGo` gives it back.
 */
async function hold(app: AppState, kind: Kind): Promise<Work | null> {
  if (WORK !== null) return null;
  const { promise: finished, resolve: done } = Promise.withResolvers<void>();
  const work: Work = { kind, controller: new AbortController(), finished, done, lock: null };
  WORK = work;
  try {
    work.lock = await lock.tryLock(app);
  } finally {
    if (work.lock === null) {
      WORK = null;
      done();
    }
  }
  return work.lock === null ? null : work;
}

/** Gives the CRM back: on the database first, so the next change this process starts finds it free there too. */
async function letGo(work: Work): Promise<void> {
  try {
    await work.lock?.release();
  } finally {
    work.lock = null;
    if (WORK === work) WORK = null;
    work.done();
  }
}

/**
 * Holds the CRM for a change that does not wait for an install or a pass.
 * It stops the one this process runs (of the kinds `stops` names), and holds the CRM once that ended.
 * 409 `crm_busy` while any other change holds it, here or in another process.
 */
async function takeOver(app: AppState, kind: Kind, stops: readonly Kind[]): Promise<Work> {
  for (let current = WORK; current !== null; current = WORK) {
    if (!stops.includes(current.kind)) throw busyError();
    current.controller.abort(new Error(`the CRM engine is being changed (${kind})`));
    await current.finished;
  }
  const work = await hold(app, kind);
  if (work === null) throw busyError();
  return work;
}

/** Whether this process runs a change of the CRM engine now. */
export function busy(): boolean {
  return WORK !== null;
}

// ---- lifecycle ----

const STARTING = "starting the CRM engine";

function runtimeError(error: unknown): OmzError {
  return OmzError.domain(503, "crm_unavailable", `the CRM engine cannot run: ${error instanceof Error ? error.message : String(error)}`, "services.logs --id crm shows what the engine wrote.");
}

/** Whether Twenty at `addr` answers its health check now. */
export async function healthy(app: AppState, addr: string, signal: AbortSignal | null = null): Promise<boolean> {
  try {
    const response = await app.http().fetch(`http://${addr}/healthz`, { timeoutMs: 5000, ...(signal === null ? {} : { signal }) });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

/** Waits until Twenty answers `/healthz`: its first start sets up the database, which takes minutes. */
export async function waitReady(app: AppState, addr: string, signal: AbortSignal | null = null, limitMs = READY_LIMIT_MS): Promise<void> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    if (await healthy(app, addr, signal)) return;
    signal?.throwIfAborted();
    if (Date.now() > deadline) throw OmzError.domain(503, "crm_unavailable", "the CRM engine does not answer its health check", "services.logs --id crm shows what the engine wrote.");
    await delay(3000, undefined, signal === null ? undefined : { signal });
  }
}

/** Starts the engine, or keeps it when it runs as specified, and records where it answers. */
export async function ensureRunning(app: AppState, signal: AbortSignal | null = null): Promise<InstallState> {
  const given = await inputs(app);
  let addr: string;
  try {
    addr = (await engines.serve(Runtime.fromConfig(app.config()), service(given), Policy.IfChanged, { signal: signal ?? undefined })).toString();
  } catch (error) {
    throw runtimeError(error);
  }
  const state = await update(app, (draft) => {
    draft.upstream = addr;
    draft.image = images.TWENTY;
  });
  await waitReady(app, addr, signal);
  return state;
}

/** How long the pass waits before it tries again after `attempts` failed installs in a row. */
export function retryDelayMs(attempts: number): number {
  const at = Math.min(Math.max(attempts, 1), RETRY_MINUTES.length) - 1;
  return (RETRY_MINUTES[at] ?? 10) * 60_000;
}

/** Records a failed install and when the pass tries again. The log gets the first failure, then only a new error. */
async function failed(app: AppState, error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  try {
    const before = await load(app);
    const attempts = before.attempts + 1;
    const retryAt = new Date(Date.now() + retryDelayMs(attempts)).toISOString();
    if (attempts === 1 || message !== before.error) log.warn("the CRM installation failed", { error: message, attempts, retry_at: retryAt });
    await update(app, (draft) => {
      draft.phase = "failed";
      draft.step = null;
      draft.error = message;
      draft.attempts = attempts;
      draft.retry_at = retryAt;
    });
  } catch (cause) {
    log.warn("the CRM installation failed, and its state cannot be kept", { error: message, cause: cause instanceof Error ? cause.message : String(cause) });
  }
}

/**
 * The install itself, run while the CRM is held: the pod, then the workspace and the key.
 * Each step keeps what an earlier attempt made, so it goes on from where one stopped.
 * It records how it ended, unless a remove or a purge stopped it.
 * Those set the state themselves.
 */
async function installHeld(app: AppState, signal: AbortSignal): Promise<void> {
  try {
    signal.throwIfAborted();
    const running = await ensureRunning(app, signal);
    await update(app, (draft) => {
      draft.step = "making the workspace";
    });
    const renewed = await ensureApiKey(app, `http://${running.upstream ?? ""}`, `${SERVER_URL}/`, signal);
    await update(app, (draft) => {
      if (renewed || draft.key_id === null) draft.key_id = newId();
      draft.phase = "installed";
      draft.step = null;
      draft.error = null;
      draft.attempts = 0;
      draft.retry_at = null;
      draft.installed_at ??= nowTimestamp();
    });
    forget();
    log.info("the CRM is installed");
  } catch (error) {
    if (signal.aborted) return;
    await failed(app, error);
  }
}

/**
 * Starts installing (or repairing an install).
 * The work goes on in the background, and `crm.status` follows it.
 * Answers the state at once.
 * While another change holds the CRM, in this process or another one, it starts nothing.
 * Then it answers the state as it is.
 */
export async function install(app: AppState): Promise<InstallState> {
  const work = await hold(app, "install");
  if (work === null) return await load(app);
  let state: InstallState;
  try {
    state = await update(app, (draft) => {
      draft.phase = "installing";
      draft.step = STARTING;
      draft.retry_at = null;
    });
  } catch (error) {
    await letGo(work);
    throw error;
  }
  void installHeld(app, work.controller.signal)
    .finally(() => letGo(work))
    .catch((error: unknown) => log.warn("the CRM lock was not given back", { error: error instanceof Error ? error.message : String(error) }));
  return state;
}

/** Takes the pod and its Service away; nothing changes when the runtime refuses. */
async function takeAway(app: AppState, signal: AbortSignal | null): Promise<void> {
  try {
    await Runtime.fromConfig(app.config()).remove(shape(), { signal: signal ?? undefined });
  } catch (error) {
    throw runtimeError(error);
  }
  forget();
}

/**
 * Stops the engine and takes its pod and Service away.
 * Its database, its volume and its secrets (the API key too) stay, so a new install finds the CRM's data again.
 * An install or a pass this process runs stops first.
 * A remove the runtime refuses changes nothing; an install it stopped goes on with the next pass.
 * 409 `crm_busy` while a remove, a purge or a restore runs, or while a change runs in another process.
 */
export async function remove(app: AppState, signal: AbortSignal | null = null): Promise<InstallState> {
  const work = await takeOver(app, "remove", ["install", "pass"]);
  try {
    await takeAway(app, signal);
    return await update(app, (draft) => {
      Object.assign(draft, stateDefault());
    });
  } finally {
    await letGo(work);
  }
}

/** The pod with its volume, which is all the purge needs to find the volume's claim. */
function withVolume(): ServiceSpec {
  return { ...shape(), volumes: [{ name: DATA_VOLUME, sizeGib: DEFAULT_SIZE_GIB }] };
}

/**
 * Deletes everything the CRM made.
 * That is the pod and its Service, and the volume `omz-crm-data` with Twenty's files.
 * It is the database `<server database>_crm` and its role.
 * It is every secret of the module: the API key, Twenty's sign-in, APP_SECRET, ENCRYPTION_KEY,
 * and the database password.
 * The state reads off, and a new install starts empty.
 * It stops what `remove` stops, and is busy when `remove` is.
 * Each step finds what an earlier purge that stopped halfway left, so running it again finishes the job.
 */
export async function purge(app: AppState, signal: AbortSignal | null = null): Promise<InstallState> {
  const work = await takeOver(app, "purge", ["install", "pass"]);
  try {
    await takeAway(app, signal);
    await settings.set(app.db().sql, ENGINE_SETTING, stateDefault());
    try {
      await Runtime.fromConfig(app.config()).removeVolumes(withVolume(), { signal: signal ?? undefined });
    } catch (error) {
      throw runtimeError(error);
    }
    await engines.dropDatabase(app, ID);
    await purgeSecrets(app.db().sql, ID);
    log.info("the CRM is purged");
    return stateDefault();
  } finally {
    await letGo(work);
  }
}

// ---- the provider ----

/**
 * How long this process keeps the engine's connection and its last health check before it looks again.
 * The connection holds the API key, read from the secrets and decrypted.
 * Nothing that decides access is kept.
 * Every request reads the install state afresh, and the module gate and the caller's permissions run as always.
 */
export const KEEP_MS = 5_000;

/** The engine at one upstream with one API key, or `null` when no key is stored. */
interface KeptEngine {
  key: string;
  engine: TwentyEngine | null;
  /** The address and the key the engine uses, to keep the same engine object when they did not change. */
  conn: string | null;
  at: number;
}

/** The last health check of one upstream. */
interface KeptHealth {
  upstream: string;
  ok: boolean;
  at: number;
}

let ENGINE_KEPT: KeptEngine | null = null;
/** The engine being read now, shared by the requests that wait for it. */
let ENGINE_LOADING: { key: string; promise: Promise<TwentyEngine | null> } | null = null;
let HEALTH_KEPT: KeptHealth | null = null;
/** The health check running now, shared by everyone who waits for it. */
let PROBING: { upstream: string; promise: Promise<boolean> } | null = null;
/** Grows with each `forget`, so a read that started before it keeps nothing. */
let GENERATION = 0;

/** Forgets the engine and its health at once, as this process changes the CRM. */
function forget(): void {
  GENERATION += 1;
  ENGINE_KEPT = null;
  ENGINE_LOADING = null;
  HEALTH_KEPT = null;
  PROBING = null;
}

function serving(app: AppState): boolean {
  try {
    app.db();
    return app.mode() === "ready";
  } catch {
    return false;
  }
}

/**
 * What `crm.status` answers: off until an admin installs it, installing until the bootstrap finished, then ready,
 * or unreachable when the engine does not answer or the install failed.
 */
export function crmState(state: InstallState, reachable: boolean): CrmState {
  switch (state.phase) {
    case "absent":
      return "off";
    case "failed":
      return "unreachable";
    case "installing":
      return "installing";
    case "installed":
      return reachable && state.upstream !== null ? "ready" : "unreachable";
  }
}

/**
 * Twenty at the upstream of an installed `state`, with the stored API key, or `null` when no key is stored.
 * The engine is kept for `KEEP_MS` under the upstream and the key's id in the state, so a new key shows at once.
 * Concurrent requests share one read of the secret.
 */
async function engineAt(app: AppState, state: InstallState & { upstream: string }): Promise<TwentyEngine | null> {
  const key = `${state.upstream}|${state.key_id ?? ""}`;
  const kept = ENGINE_KEPT;
  if (kept !== null && kept.key === key && Date.now() - kept.at < KEEP_MS) return kept.engine;
  if (ENGINE_LOADING?.key === key) return await ENGINE_LOADING.promise;
  const generation = GENERATION;
  const promise = (async (): Promise<TwentyEngine | null> => {
    const apiKey = await storedSecret(app, ID, API_KEY_SECRET);
    const baseUrl = `http://${state.upstream}`;
    const conn = apiKey === null ? null : `${baseUrl}|${apiKey}`;
    let engine: TwentyEngine | null = null;
    if (apiKey !== null) {
      // The same key at the same place: the same engine object.
      engine = kept !== null && kept.conn === conn ? kept.engine : new TwentyEngine({ baseUrl, apiKey, http: app.http() });
    }
    if (generation === GENERATION) ENGINE_KEPT = { key, engine, conn, at: Date.now() };
    return engine;
  })();
  ENGINE_LOADING = { key, promise };
  try {
    return await promise;
  } finally {
    if (ENGINE_LOADING?.promise === promise) ENGINE_LOADING = null;
  }
}

/** Checks Twenty's health once for everyone who asks while the check runs, and keeps the answer. */
function probe(app: AppState, upstream: string): Promise<boolean> {
  if (PROBING?.upstream === upstream) return PROBING.promise;
  const generation = GENERATION;
  const promise = healthy(app, upstream).then((ok) => {
    if (generation === GENERATION) HEALTH_KEPT = { upstream, ok, at: Date.now() };
    if (PROBING?.promise === promise) PROBING = null;
    return ok;
  });
  PROBING = { upstream, promise };
  return promise;
}

/**
 * Whether Twenty at `upstream` answers: the last check while it is younger than `KEEP_MS`.
 * An older one answers at once while a new check runs in the background.
 * Without one, the caller waits for a check.
 */
async function healthOf(app: AppState, upstream: string): Promise<boolean> {
  const kept = HEALTH_KEPT;
  if (kept === null || kept.upstream !== upstream) return await probe(app, upstream);
  if (Date.now() - kept.at >= KEEP_MS) void probe(app, upstream);
  return kept.ok;
}

/** The engine's state for `crm.status`: the install state read afresh, the engine's health as kept. */
export async function currentState(app: AppState): Promise<CrmState> {
  if (!serving(app)) return "off";
  const state = await load(app);
  if (state.phase !== "installed" || state.upstream === null) return crmState(state, false);
  const upstream = state.upstream;
  if ((await engineAt(app, { ...state, upstream })) === null) return "unreachable";
  return crmState(state, await healthOf(app, upstream));
}

/** Twenty with OMZ's API key, or `null` while it is not installed. Every call reads the install state afresh. */
export async function currentEngine(app: AppState): Promise<CrmEngine | null> {
  if (!serving(app)) return null;
  const state = await load(app);
  if (state.phase !== "installed" || state.upstream === null) return null;
  return await engineAt(app, { ...state, upstream: state.upstream });
}

export function provider(app: AppState): CrmProvider {
  return {
    state: () => currentState(app),
    engine: () => currentEngine(app),
  };
}


// ---- start ----

/** The CRM as the `services.*` admin operations see it: logs, stop and start. Its data is its own database. */
export class CrmEngineService implements engines.Engine {
  id(): string {
    return ID;
  }

  /**
   * Stops the engine for a restore of its database and holds the CRM until `start`, so no pass starts it again
   * while the restore runs. 409 `crm_busy` while an install, a remove or a purge runs.
   */
  async stop(app: AppState): Promise<void> {
    if ((await load(app)).phase === "absent") return;
    const work = await takeOver(app, "restore", ["pass"]);
    try {
      await Runtime.fromConfig(app.config()).stop(shape());
    } catch (error) {
      await letGo(work);
      throw error;
    }
  }

  /** Starts an installed engine again and gives back what `stop` held. */
  async start(app: AppState, options: { signal?: AbortSignal } = {}): Promise<void> {
    const work = WORK?.kind === "restore" ? WORK : await takeOver(app, "restore", ["pass"]);
    try {
      if ((await load(app)).phase !== "installed") return;
      await ensureRunning(app, options.signal ?? null);
    } finally {
      await letGo(work);
    }
  }

  async logs(app: AppState, lines: number, options: { signal?: AbortSignal } = {}): Promise<string> {
    return await Runtime.fromConfig(app.config()).logs({ service: SERVICE, container: SERVER_CONTAINER }, lines, options);
  }
}

export const ENGINE = new CrmEngineService();

/** Whether a pass has work for `state`: all but an engine that is not installed, or a failed install that waits. */
export function due(state: InstallState, now = Date.now()): boolean {
  switch (state.phase) {
    case "absent":
      return false;
    case "failed":
      return state.retry_at === null || !(Date.parse(state.retry_at) > now);
    case "installing":
    case "installed":
      return true;
  }
}

/** An installed engine runs as specified and holds a working API key. */
async function keepRunning(app: AppState, signal: AbortSignal): Promise<void> {
  const running = await ensureRunning(app, signal);
  const base = `http://${running.upstream ?? ""}`;
  const key = await storedSecret(app, ID, API_KEY_SECRET);
  if (key === null || !(await keyWorks(app.http(), base, key, signal))) {
    if (await ensureApiKey(app, base, `${SERVER_URL}/`, signal)) {
      await update(app, (draft) => {
        draft.key_id = newId();
      });
    }
    forget();
    return;
  }
  // An engine installed before records had owners gets the owner field here, on its first pass after the update.
  await ensureOwnerFields(app.http(), base, key, signal);
}

/**
 * One pass.
 * An installed engine runs as specified and holds a working API key.
 * An install the server stopped during goes on.
 * A failed install is tried again once its wait is over.
 * An engine that is not installed is never touched, so an upgrade starts and pulls nothing for it.
 * While another change holds the CRM, in this process or another one, the pass does nothing.
 * A remove or a purge stops it.
 */
export async function tick(app: AppState): Promise<void> {
  if (!serving(app)) return;
  if (!due(await load(app))) return;
  const work = await hold(app, "pass");
  if (work === null) return;
  const signal = work.controller.signal;
  try {
    // Read again: another process may have changed it before it gave the CRM back.
    const state = await load(app);
    if (!due(state)) return;
    if (state.phase === "installed") {
      await keepRunning(app, signal);
      return;
    }
    if (state.phase === "installing") {
      // An install holds the CRM until it ends, so nobody runs this one: the server stopped during it.
      log.info("the CRM installation goes on where the server stopped");
    } else {
      // A failed install tries again, and each step keeps what an earlier attempt made.
      // So a fix that arrives with an update, or an engine that was slow to start, heals without an admin.
      await update(app, (draft) => {
        draft.phase = "installing";
        draft.step = STARTING;
        draft.retry_at = null;
      });
    }
    await installHeld(app, signal);
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    await letGo(work);
  }
}

async function watch(app: AppState): Promise<never> {
  let failing = false;
  for (;;) {
    let failure: unknown = null;
    try {
      await tick(app);
    } catch (error) {
      failure = error;
    }
    engines.notePass(ID, failure ?? undefined);
    if (failure === null) failing = false;
    else if (!failing) {
      log.warn("the CRM engine is not in step", { error: failure instanceof Error ? failure.message : String(failure) });
      failing = true;
    }
    await delay(TICK_MS);
  }
}

/** Makes the engine known to `services.*` and to the CRM routes, then keeps an installed engine running. */
export function start(app: AppState): void {
  engines.register(ENGINE);
  setCrmProvider(provider(app));
  void watch(app);
}
