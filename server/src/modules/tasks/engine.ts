// The task engine runs Kaneo's API server, licensed under MIT, in one `ghcr.io/usekaneo/kaneo` container.
// It runs in a pod on K3s. The image holds only the API.
// Only the server talks to it. People use the Tasks screens of the OMZ app and the `tasks.*` operations.
// The engine keeps data in its own database on the server's PostgreSQL, `<server database>_tasks`.

import { z } from "zod";

import { type AppState, logger, OmzError, Secret, serde, settings } from "../../core/index.ts";
import { type Container, Health, images, Policy, Runtime, type ServiceSpec } from "../../lib/runtime/index.ts";
import { hooks as mentions } from "../mentions/index.ts";
import { engines, ensureSecret } from "../services/index.ts";
import * as bridge from "./bridge.ts";
import * as hooks from "./hooks.ts";
import { MENTIONS } from "./mention.ts";
import * as people from "./people.ts";

const ID = "tasks";
const log = logger("omz_tasks::engine");

/** The runtime's name for the engine. */
export const SERVICE = "omz-tasks";
const CONTAINER = "tasks";
/** The port the engine's API listens on. */
export const PORT = 8480;
/** The browser origin the engine trusts, which the server sends on every call. No browser uses it. */
export const ORIGIN = "https://tasks.omz.invalid";
/** Where ops find the engine, an `Endpoint`. */
export const ENDPOINT_SETTING = "tasks.engine";
const AUTH_SECRET = "AUTH_SECRET";
const NOTIFICATION_KEY = "NOTIFICATION_KEY";
const TICK_MS = 60_000;
const MEMORY_MIB = 1024;

/** Where the engine keeps the database's root certificate, which it gets in `DATABASE_CA`. */
export const CA_FILE = "/tmp/omz-database-ca.pem";

/**
 * Kaneo's API listens on port 1337 of every address.
 * This preload writes `DATABASE_CA` to `CA_FILE`, the file `sslrootcert` in `DATABASE_URL` names.
 * Then it moves the port to `OMZ_TASKS_PORT` on `OMZ_TASKS_HOST` and runs the API's entry point,
 * which starts only as the main module.
 */
export const PRELOAD = [
  `const c=process.env.DATABASE_CA;`,
  `if(c)require("node:fs").writeFileSync("/tmp/omz-database-ca.pem",c,{mode:0o600});`,
  `const n=require("node:net"),l=n.Server.prototype.listen;`,
  `n.Server.prototype.listen=function(...a){if(a[0]===1337){a[0]=Number(process.env.OMZ_TASKS_PORT);`,
  `if(typeof a[1]!=="string")a.splice(1,a[1]===undefined?1:0,process.env.OMZ_TASKS_HOST)}`,
  `return l.apply(this,a)};process.argv[1]="/app/apps/api/dist/index.js";import(process.argv[1])`,
].join("");

/** Where the module reaches the engine, and the origin the engine trusts. */
export interface Endpoint {
  url: string;
  origin: string;
  /** The server runs it. An adopted engine (see `adopt`) is run by someone else. */
  managed: boolean;
}

/** `Endpoint` as `settings::get` reads it: every field required. */
export const EndpointSchema = serde(z.object({ url: z.string(), origin: z.string(), managed: z.boolean() }), {
  name: "Endpoint",
});

/** The secrets the engine container gets. */
export interface Inputs {
  databaseUrl: Secret;
  /** The root certificate `databaseUrl` checks the server against, when it names one. */
  databaseCa: Secret | null;
  authSecret: Secret;
  notificationKey: Secret;
}

function pair(key: string, value: string): [string, string] {
  return [key, value];
}

function secret(key: string, value: Secret): [string, Secret] {
  return [key, new Secret(value.expose())];
}

/** The engine's service: one container, ready when `/api/health` answers. */
export function service(given: Inputs): ServiceSpec {
  return withSecrets(shape(), given);
}

/**
 * The engine as the runtime runs it for the server, but as service `name` on `port`.
 * A second engine can then run beside the server's own, as the live tests' does.
 */
export function sideEngine(name: string, port: number, databaseUrl: Secret, authSecret: Secret): ServiceSpec {
  const given: Inputs = {
    databaseUrl: new Secret(databaseUrl.expose()),
    databaseCa: null,
    authSecret: new Secret(authSecret.expose()),
    notificationKey: new Secret(authSecret.expose()),
  };
  return withSecrets(shapeAt(name, port), given);
}

function withSecrets(spec: ServiceSpec, given: Inputs): ServiceSpec {
  const container = spec.containers[0];
  if (container !== undefined) {
    container.secretEnv = [
      secret("DATABASE_URL", given.databaseUrl),
      secret("AUTH_SECRET", given.authSecret),
      secret("NOTIFICATION_SECRET_ENCRYPTION_KEY", given.notificationKey),
    ];
    if (given.databaseCa !== null) {
      container.secretEnv.push(secret("DATABASE_CA", given.databaseCa));
    }
  }
  return spec;
}

/** The service without its secrets: enough to stop it, read its health or find its address. */
export function shape(): ServiceSpec {
  return shapeAt(SERVICE, PORT);
}

function shapeAt(name: string, listen: number): ServiceSpec {
  const port = String(listen);
  const containerName = name.startsWith("omz-") ? name.slice("omz-".length) : CONTAINER;
  // Fields in the Rust struct order: the spec's fingerprint is the SHA-256 of its JSON.
  const container: Container = {
    name: containerName,
    image: images.KANEO,
    args: ["node", "-e", PRELOAD],
    env: [
      pair("OMZ_TASKS_PORT", port),
      pair("OMZ_TASKS_HOST", "0.0.0.0"),
      pair("KANEO_CLIENT_URL", ORIGIN),
      pair("KANEO_API_URL", `${ORIGIN}/api`),
      pair("KANEO_INTERNAL_API_URL", `http://127.0.0.1:${listen}`),
      pair("DATABASE_POOL_MAX", "5"),
      pair("DISABLE_PASSWORD_REGISTRATION", "true"),
      pair("KANEO_ALLOW_PRIVATE_WEBHOOK_DESTINATIONS", "true"),
    ],
    secretEnv: [],
    mounts: [],
    readiness: { kind: "Http", port: listen, path: "/api/health" },
    memoryMib: MEMORY_MIB,
    hostPorts: [],
  };
  return {
    name,
    hostname: undefined,
    containers: [container],
    ports: [{ name: "http", port: listen }],
    volumes: [],
    hostAliases: [],
  };
}

/**
 * Provisions the engine's database and secrets and reads what its container needs.
 * Kaneo connects with node-postgres, so its TLS comes from `EngineTls.nodePostgres`.
 */
export async function inputs(state: AppState): Promise<Inputs> {
  const database = await engines.provisionDatabase(state, ID);
  const server = engines.serverConnection(state);
  const tls = await engines.databaseTls(state);
  const databaseUrl = database.nodePostgresUrl(server, tls, CA_FILE);
  if (databaseUrl === null || databaseUrl === undefined) {
    throw OmzError.domain(
      503,
      "engine_database_unavailable",
      "the server's database URL cannot be turned into the engine's",
      "Check [database] url in server.toml.",
    );
  }
  const ca = engines.engineTlsCa(tls);
  return {
    databaseUrl: new Secret(databaseUrl.toString()),
    databaseCa: ca === null || ca === undefined ? null : new Secret(ca),
    authSecret: new Secret(await ensureSecret(state, ID, AUTH_SECRET)),
    notificationKey: new Secret(await ensureSecret(state, ID, NOTIFICATION_KEY)),
  };
}

function runtimeError(error: unknown): OmzError {
  const chain =
    typeof error === "object" && error !== null && typeof (error as { chain?: unknown }).chain === "function"
      ? (error as { chain: () => string }).chain()
      : error instanceof Error
        ? error.message
        : String(error);
  return OmzError.domain(
    503,
    "tasks_engine_runtime",
    `the task engine cannot run: ${chain}`,
    "services.logs tasks shows what the engine wrote.",
  );
}

/**
 * Starts the managed engine or keeps it when its configuration already matches, then records its endpoint.
 * `signal` comes from a handler awaiting this inline, such as `services.restore`.
 * Aborting it stops runtime commands, matching Rust future cancellation.
 */
export async function ensureManaged(state: AppState, signal: AbortSignal | null = null): Promise<Endpoint> {
  const spec = service(await inputs(state));
  const runtime = Runtime.fromConfig(state.config());
  let addr: unknown;
  try {
    addr = await engines.serve(runtime, spec, Policy.IfChanged, { signal: signal ?? undefined });
  } catch (error) {
    throw runtimeError(error);
  }
  const endpoint: Endpoint = { url: `http://${String(addr)}`, origin: ORIGIN, managed: true };
  await settings.set(state.db().sql, ENDPOINT_SETTING, endpoint);
  bridge.forgetSetting(state, ENDPOINT_SETTING);
  return endpoint;
}

/** Stops the managed engine while the module is turned off. */
async function stopManaged(state: AppState): Promise<void> {
  const endpoint = await settings.get(state.db().sql, ENDPOINT_SETTING, EndpointSchema);
  if (endpoint === null || endpoint === undefined || !endpoint.managed) {
    return;
  }
  const spec = shape();
  const runtime = Runtime.fromConfig(state.config());
  let health: unknown;
  try {
    health = await runtime.health(spec);
  } catch (error) {
    throw runtimeError(error);
  }
  if (health === Health.Ready) {
    try {
      await runtime.stop(spec);
    } catch (error) {
      throw runtimeError(error);
    }
  }
}

/**
 * Keeps the container, its accounts, the people and the project webhooks in step while the module is on.
 * Also hands the engine to the `services.*` admin operations, for its logs, backups and restores,
 * and adds tasks to `mentions.search`.
 */
export function start(state: AppState): void {
  engines.register(ENGINE);
  mentions.register(MENTIONS);
  void watch(state);
}

/** Runs for as long as the server does. */
async function watch(state: AppState): Promise<void> {
  let failing = false;
  for (;;) {
    let problem: OmzError | null = null;
    let said = "";
    try {
      await tick(state);
    } catch (error) {
      problem = OmzError.from(error);
      said = error instanceof Error ? error.message : String(error);
    }
    engines.notePass(ID, problem);
    if (problem === null) {
      failing = false;
    } else if (failing) {
      log.debug("the task engine is still not in step", { error: said });
    } else {
      log.warn("the task engine is not in step", { error: said });
      failing = true;
    }
    await sleep(TICK_MS);
  }
}

/** A sleep that does not keep the process alive, as a spawned tokio task does not. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as { unref?: () => void }).unref?.();
  });
}

/** One pass of `watch`. */
async function tick(state: AppState): Promise<void> {
  if (state.mode() !== "ready" || !hasDb(state)) {
    return;
  }
  const module = state.module(ID);
  if (module === null || module === undefined || module.state() !== "enabled") {
    return stopManaged(state);
  }
  const stored = await settings.get(state.db().sql, ENDPOINT_SETTING, EndpointSchema);
  const endpoint =
    stored !== null && stored !== undefined && !stored.managed ? stored : await ensureManaged(state);
  const connected = await bridge.bootstrap(state, endpoint);
  await people.sync(state, connected);
  await hooks.reconcile(state, connected);
}

function hasDb(state: AppState): boolean {
  try {
    state.db();
    return true;
  } catch {
    return false;
  }
}

/** The engine as the `services.*` admin operations see it: logs, and a stop and start around a restore. */
export class TasksEngine implements engines.Engine {
  id(): string {
    return ID;
  }

  stop(state: AppState): Promise<void> {
    return stopEngine(state);
  }

  /** `options.signal`: the `services.*` handler's request, which stops the start and the wait when it goes away. */
  start(state: AppState, options: { signal?: AbortSignal | undefined } = {}): Promise<void> {
    return startEngine(state, options.signal ?? null);
  }

  /** `options.signal`: the `services.logs` request, which kills the log reader when it goes away. */
  logs(state: AppState, lines: number, options: { signal?: AbortSignal | undefined } = {}): Promise<string> {
    return engineLogs(state, lines, options);
  }

  ownBackup(): null {
    return null;
  }
}

export const ENGINE: TasksEngine = new TasksEngine();

/** Stops the managed engine for a restore. */
async function stopEngine(state: AppState): Promise<void> {
  try {
    await Runtime.fromConfig(state.config()).stop(shape());
  } catch (error) {
    throw runtimeError(error);
  }
}

/** Starts the managed engine after a restore and waits for it; `signal` as `ensureManaged`. */
async function startEngine(state: AppState, signal: AbortSignal | null): Promise<void> {
  const endpoint = await ensureManaged(state, signal);
  bridge.forgetSession();
  await bridge.waitHealthy(state, endpoint, signal);
}

/** What the engine container wrote last. */
async function engineLogs(
  state: AppState,
  lines: number,
  options: { signal?: AbortSignal | undefined } = {},
): Promise<string> {
  return Runtime.fromConfig(state.config()).logs({ service: SERVICE, container: CONTAINER }, lines, options);
}

