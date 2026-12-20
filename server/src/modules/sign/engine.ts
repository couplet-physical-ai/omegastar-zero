// The signing engine: Documenso Community Edition (AGPL-3.0), run unmodified from its official image in one
// K3s pod. It keeps its data in a database of its own on the server's PostgreSQL, `<server database>_sign`.
// Only the server and recipients' browsers reach it.
// The server goes through its K3s address, and recipients through the Sign host, which the gate filters.

import { STATUS_CODES } from "node:http";

import { z } from "zod";

import {
  type AppState,
  bool,
  datetime,
  logger,
  nowTimestamp,
  OmzError,
  Secret,
  serde,
  settings,
  string,
  u16,
} from "../../core/index.ts";
import { PUBLIC_URL_SETTING } from "../identity/index.ts";
import { Container, Health, images, Policy, Runtime, type ServiceSpec } from "../../lib/runtime/index.ts";
import { engines, ensureSecret, podUrl, putSecret, secret as storedSecret } from "../services/index.ts";
import { hostnames, type Setup } from "../setup/index.ts";
import { ensure as ensureCertificate } from "./cert.ts";
import { pointAt, resumeAt, resumeFrom, start as startGate } from "./gate.ts";
import { PATH as HOOKS_PATH } from "./hooks.ts";
import { ID } from "./perms.ts";
import { followHookUrl, forgetPool, retire, sync } from "./people.ts";

/** The runtime's name for the engine. */
export const SERVICE = "omz-sign";
const CONTAINER = "sign";
/** The port the engine listens on in its pod. */
export const PORT = 8780;
/** The host registry's name for Sign, and its host prefix. */
export const HOST = "sign";
const SETTING = "sign.engine";
/** Where webhooks go instead of the daemon's own address, when an admin set it. */
export const HOOK_URL_SETTING = "sign.hook_url";
/** Where recipients open signing links, when an admin set it instead of the Sign host's own address. */
export const PUBLIC_URL_SETTING_SIGN = "sign.public_url";
/** The SMTP server the engine mails through, when an admin gave one. */
export const SMTP_SETTING = "sign.smtp";
const SMTP_PASSWORD = "SMTP_PASSWORD";
const NEXTAUTH_SECRET = "NEXTAUTH_SECRET";
const ENCRYPTION_KEY = "ENCRYPTION_KEY";
const ENCRYPTION_SECONDARY_KEY = "ENCRYPTION_SECONDARY_KEY";
/** The secret the engine sends with every webhook. */
export const HOOK_SECRET = "HOOK_SECRET";
const MEMORY_MIB = 2048;
/**
 * How long a replaced engine keeps answering after K3s takes it out of the Service, so requests already on their way
 * to it finish. With the surge rollout in `shape`, a change to the pod (a new certificate, SMTP, a new image) never
 * takes Sign away. v0.2.5 stopped the old pod first: a certificate upload left Sign down for 20 to 47 s.
 */
export const DRAIN_SECONDS = 10;
const TICK_MS = 60_000;
const READY_LIMIT_MS = 10 * 60_000;
/** Where the engine keeps the database's root certificate, which it gets in `DATABASE_CA`. */
const CA_FILE = "/tmp/omz-sign-database-ca.pem";

/** The image's own command, after the database's root certificate is written where the URL names it. */
export const START = `if [ -n "$DATABASE_CA" ]; then printf '%s' "$DATABASE_CA" > /tmp/omz-sign-database-ca.pem; fi; exec sh start.sh`;

/** tracing's target for this file. */
const log = logger("omz_sign::engine");

/** `%error` as a tracing field. */
function errorField(error: unknown): { error: string } {
  return { error: describe(error) };
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** A `tokio::sync::Mutex<()>` used only with `try_lock`. */
class Lock {
  #held = false;

  /** The release function, or `null` when another holder has it. */
  tryLock(): (() => void) | null {
    if (this.#held) return null;
    this.#held = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#held = false;
    };
  }

  get held(): boolean {
    return this.#held;
  }
}

let SETUP: Setup | null = null;
const BUSY = new Lock();

// State.

/** Where an installation stands. */
export type Phase = "absent" | "installing" | "installed" | "failed";

/** The engine's state, kept in the `sign.engine` setting. */
export interface State {
  phase: Phase;
  enabled: boolean;
  step: string | null;
  error: string | null;
  image: string | null;
  /** `host:port` where the daemon reaches the engine. */
  upstream: string | null;
  /** Where recipients open signing links. */
  public_url: string | null;
  /** RFC 3339, as chrono writes it. */
  installed_at: string | null;
}

export const PhaseSchema = serde(z.enum(["absent", "installing", "installed", "failed"]), { name: "Phase" });

/** The `sign.engine` setting as serde reads it: `phase` and `enabled` required, every `Option` missing or null. */
export const StateSchema = serde(
  z.object({
    phase: PhaseSchema,
    enabled: bool(),
    step: string().nullish(),
    error: string().nullish(),
    image: string().nullish(),
    upstream: string().nullish(),
    public_url: string().nullish(),
    // `Option<DateTime<Utc>>`: chrono's text in any offset, read back in UTC as serde writes it.
    installed_at: datetime().nullish(),
  }),
  { name: "State" },
);

/** A `State` as `StateSchema` reads it, with every `None` as `null`. */
export function stateOf(read: z.output<typeof StateSchema>): State {
  return {
    phase: read.phase,
    enabled: read.enabled,
    step: read.step ?? null,
    error: read.error ?? null,
    image: read.image ?? null,
    upstream: read.upstream ?? null,
    public_url: read.public_url ?? null,
    installed_at: read.installed_at ?? null,
  };
}

/** `State::default()`. */
export function stateDefault(): State {
  return {
    phase: "absent",
    enabled: false,
    step: null,
    error: null,
    image: null,
    upstream: null,
    public_url: null,
    installed_at: null,
  };
}

/** The engine's root URL for the daemon, once it runs. */
export function stateBase(state: State): string | null {
  return state.upstream === null ? null : `http://${state.upstream}`;
}

/**
 * `settings::get::<T>(pool, key)` uses core's `serde_json::from_value`. A missing setting returns `null`.
 * If serde cannot read a stored value as `T`, its error becomes a 500 `internal_error`.
 * A stored JSON `null` cannot be read as a struct or `String` here. `sign.smtp` is the exception; see `loadSmtp`.
 */
async function setting<S extends z.ZodType>(app: AppState, key: string, schema: S): Promise<z.output<S> | null> {
  const value = await settings.get(app.db().sql, key, schema);
  return value === undefined ? null : value;
}

export async function load(app: AppState): Promise<State> {
  const read = await setting(app, SETTING, StateSchema);
  return read === null ? stateDefault() : stateOf(read);
}

async function update(app: AppState, change: (state: State) => void): Promise<State> {
  const state = await load(app);
  change(state);
  await settings.set(app.db().sql, SETTING, state);
  return state;
}

// SMTP.

/** An SMTP server for the engine's mail. */
export interface Smtp {
  host: string;
  port: number;
  username?: string | null;
  /** Write-only: kept as a secret, never answered. */
  password?: string | null;
  /** Implicit TLS (port 465); otherwise STARTTLS when the server offers it. */
  secure: boolean;
  from_address: string;
  from_name?: string | null;
}

/** `Smtp` as serde reads it: unknown fields refused, `password` and `secure` optional. */
export const SmtpSchema = serde(
  z.strictObject({
    host: string(),
    // A `u16`: a stored float such as `587.0` is none, as serde refused it.
    port: u16(),
    username: string().nullish(),
    password: string().nullish(),
    secure: bool().default(false),
    from_address: string(),
    from_name: string().nullish(),
  }),
  { name: "Smtp" },
);

/** `Smtp` as serde writes it: without the password. */
export function smtpSerialize(smtp: Smtp): Omit<Smtp, "password"> {
  return {
    host: smtp.host,
    port: smtp.port,
    username: smtp.username ?? null,
    secure: smtp.secure,
    from_address: smtp.from_address,
    from_name: smtp.from_name ?? null,
  };
}

/**
 * The kept SMTP server, or `null` when there is none: no row, or a stored JSON `null`.
 * v0.2.5 forgot the server by storing JSON `null`, which its own reads then refused with a 500 `internal_error`;
 * such a row now reads as "no SMTP". Any other value that is not an `Smtp` still fails as serde's error did.
 */
export async function loadSmtp(app: AppState): Promise<Smtp | null> {
  return await setting(app, SMTP_SETTING, SmtpSchema.nullable());
}

// The service.

/** The TLS the server's PostgreSQL connection uses, as the services module describes it to engines. */
export type EngineTls = engines.EngineTls;

/** Everything the engine container gets. */
export interface Inputs {
  database_url: Secret;
  database_ca: Secret | null;
  nextauth_secret: Secret;
  encryption_key: Secret;
  encryption_secondary_key: Secret;
  certificate: Secret;
  passphrase: Secret;
  public_url: string;
  /** Hosts the engine may send webhooks to although they are private addresses: the daemon's. */
  hook_hosts: string[];
  smtp: [Smtp, Secret | null] | null;
}

function pair(key: string, value: string): [string, string] {
  return [key, value];
}

function secret(key: string, value: Secret): [string, Secret] {
  return [key, new Secret(value.expose())];
}

/** The service without its secrets: enough to stop it, read its health or find its address. */
export function shape(): ServiceSpec {
  const container = new Container(CONTAINER, images.DOCUMENSO);
  container.args = ["sh", "-c", START];
  container.readiness = { kind: "Http", port: PORT, path: "/api/health" };
  container.memoryMib = MEMORY_MIB;
  container.drainSeconds = DRAIN_SECONDS;
  return {
    name: SERVICE,
    hostname: undefined,
    containers: [container],
    ports: [{ name: "http", port: PORT }],
    volumes: [],
    hostAliases: [],
    // Documenso keeps everything in its database, so the new pod may run beside the old one for the minute it takes
    // to start. Its start runs Prisma's migrations, which take a database lock, so two starts never migrate at once.
    // Its background jobs live in the database too, and each pod runs the jobs it queued.
    rollout: "surge",
  };
}

/** The engine's service: one container, ready when `/api/health` answers. */
export function service(given: Inputs): ServiceSpec {
  const spec = shape();
  const container = spec.containers[0];
  if (container !== undefined) {
    container.env = [
      pair("PORT", PORT.toString()),
      pair("NEXT_PUBLIC_WEBAPP_URL", given.public_url),
      pair("NEXT_PRIVATE_INTERNAL_WEBAPP_URL", `http://localhost:${PORT}`),
      pair("NEXT_PRIVATE_SIGNING_TRANSPORT", "local"),
      pair("NEXT_PUBLIC_UPLOAD_TRANSPORT", "database"),
      pair("NEXT_PUBLIC_DISABLE_SIGNIN", "true"),
      pair("DOCUMENSO_DISABLE_TELEMETRY", "true"),
      pair("NEXT_PRIVATE_WEBHOOK_SSRF_BYPASS_HOSTS", given.hook_hosts.join(",")),
    ];
    container.secretEnv = [
      secret("NEXT_PRIVATE_DATABASE_URL", given.database_url),
      secret("NEXT_PRIVATE_DIRECT_DATABASE_URL", given.database_url),
      secret("NEXTAUTH_SECRET", given.nextauth_secret),
      secret("NEXT_PRIVATE_ENCRYPTION_KEY", given.encryption_key),
      secret("NEXT_PRIVATE_ENCRYPTION_SECONDARY_KEY", given.encryption_secondary_key),
      secret("NEXT_PRIVATE_SIGNING_LOCAL_FILE_CONTENTS", given.certificate),
      secret("NEXT_PRIVATE_SIGNING_PASSPHRASE", given.passphrase),
    ];
    if (given.database_ca !== null) {
      container.secretEnv.push(secret("DATABASE_CA", given.database_ca));
    }
    if (given.smtp !== null) {
      const [smtp, password] = given.smtp;
      container.env.push(
        pair("NEXT_PRIVATE_SMTP_TRANSPORT", "smtp-auth"),
        pair("NEXT_PRIVATE_SMTP_HOST", smtp.host),
        pair("NEXT_PRIVATE_SMTP_PORT", smtp.port.toString()),
        pair("NEXT_PRIVATE_SMTP_SECURE", smtp.secure ? "true" : "false"),
        pair("NEXT_PRIVATE_SMTP_FROM_ADDRESS", smtp.from_address),
        pair("NEXT_PRIVATE_SMTP_FROM_NAME", smtp.from_name ?? "Sign"),
      );
      if (smtp.username != null) {
        container.env.push(pair("NEXT_PRIVATE_SMTP_USERNAME", smtp.username));
      }
      if (password !== null) {
        container.secretEnv.push(secret("NEXT_PRIVATE_SMTP_PASSWORD", password));
      }
    }
  }
  return spec;
}

/**
 * The connection string Prisma reads, as the engine's role, with the server's TLS in Prisma's words:
 * `sslaccept=accept_invalid_certs` encrypts without checking, `sslcert` names the root certificate.
 */
export function prismaUrl(url: URL, tls: EngineTls): URL {
  const out = new URL(url.href);
  out.search = "";
  let params: [string, string][] = [];
  switch (tls.kind) {
    case "off":
      params = [["sslmode", "disable"]];
      break;
    case "no_verify":
      params = [
        ["sslmode", "require"],
        ["sslaccept", "accept_invalid_certs"],
      ];
      break;
    case "verify":
      params =
        tls.ca === null
          ? [
              ["sslmode", "require"],
              ["sslaccept", "strict"],
            ]
          : [
              ["sslmode", "require"],
              ["sslcert", CA_FILE],
              ["sslaccept", "strict"],
            ];
      break;
  }
  const query = new URLSearchParams();
  for (const [key, value] of params) query.append(key, value);
  out.search = `?${query.toString()}`;
  return out;
}

function notSetUp(message: string): OmzError {
  return OmzError.domain(503, "engine_database_unavailable", message, "Check [database] url in server.toml.");
}

/** The engine database's connection string for the daemon itself. */
export async function engineDatabaseUrl(app: AppState): Promise<URL> {
  const database = await engines.engineDatabase(app, ID);
  if (database === null) throw notSetUp("the signing engine has no database yet");
  const server = engines.serverConnection(app);
  const url = database.url(server);
  if (url === null) throw notSetUp("the server's database URL cannot be turned into the engine's");
  return url;
}

/** The host of `url` as `Url::host_str` answers it, or `null`. */
function hostOf(url: string): string | null {
  try {
    const host = new URL(url).hostname;
    return host === "" ? null : host;
  } catch {
    return null;
  }
}

/** The hosts the engine may post webhooks to: the daemon's address and an admin's webhook host. */
function hookHosts(app: AppState, hook: string | null): string[] {
  const daemon = app.config().runtime.daemonAddress;
  const hosts: string[] = daemon === undefined ? [] : [daemon];
  const host = hook === null ? null : hostOf(hook);
  if (host !== null && !hosts.includes(host)) hosts.push(host);
  return hosts;
}

/** Provisions the database and secrets and reads what the container needs. */
export async function inputs(app: AppState, publicUrl: string): Promise<Inputs> {
  const database = await engines.provisionDatabase(app, ID);
  const server = engines.serverConnection(app);
  const tls = await engines.databaseTls(app);
  const url = database.url(server);
  if (url === null) throw notSetUp("the server's database URL cannot be turned into the engine's");
  const certificate = await ensureCertificate(app);
  const hook = await hookUrl(app);
  const kept = await loadSmtp(app);
  let smtp: [Smtp, Secret | null] | null = null;
  if (kept !== null) {
    const password = await storedSecret(app, ID, SMTP_PASSWORD);
    smtp = [kept, password !== null && password !== "" ? new Secret(password) : null];
  }
  const ca = engines.engineTlsCa(tls);
  return {
    database_url: new Secret(prismaUrl(url, tls).href),
    database_ca: ca === null ? null : new Secret(ca),
    nextauth_secret: new Secret(await ensureSecret(app, ID, NEXTAUTH_SECRET)),
    encryption_key: new Secret(await ensureSecret(app, ID, ENCRYPTION_KEY)),
    encryption_secondary_key: new Secret(await ensureSecret(app, ID, ENCRYPTION_SECONDARY_KEY)),
    certificate: new Secret(certificate.p12_base64),
    passphrase: new Secret(certificate.passphrase),
    public_url: publicUrl,
    hook_hosts: hookHosts(app, hook),
    smtp,
  };
}

/** Keeps the SMTP server an admin gave; `null` forgets it. */
export async function setSmtp(app: AppState, smtp: Smtp | null): Promise<void> {
  if (smtp !== null) {
    if (smtp.password !== null && smtp.password !== undefined) {
      await putSecret(app, ID, SMTP_PASSWORD, smtp.password);
    }
    await settings.set(app.db().sql, SMTP_SETTING, smtpSerialize(smtp));
  } else {
    await putSecret(app, ID, SMTP_PASSWORD, "");
    // No row means no SMTP server, for this version and for v0.2.5 alike (which refused a stored JSON `null`).
    try {
      await app.db().sql.unsafe("DELETE FROM omz.settings WHERE key = $1", [SMTP_SETTING]);
    } catch (error) {
      throw OmzError.from(error);
    }
  }
}

/** Whether the engine can mail recipients. */
export async function hasSmtp(app: AppState): Promise<boolean> {
  return (await loadSmtp(app)) !== null;
}

/**
 * Where the engine sends webhooks: the `sign.hook_url` setting,
 * else the daemon's internal listener at the daemon's address. Without either, no webhooks.
 */
export async function hookUrl(app: AppState): Promise<string | null> {
  const url = await setting(app, HOOK_URL_SETTING, string());
  if (url !== null && url !== "") return url;
  const root = podUrl(app.config());
  return root === null ? null : `${root}${HOOKS_PATH}`;
}

/** `ip:port` as Rust's `SocketAddr` writes it: IPv6 addresses in brackets. */
export function socketAddr(ip: string, port: number): string {
  return ip.includes(":") ? `[${ip}]:${port}` : `${ip}:${port}`;
}

function isUnspecified(ip: string): boolean {
  return ip === "0.0.0.0" || /^[0:]+$/u.test(ip);
}

/** Where people reach the server itself: its public URL, else its domain, else its address and port. */
export async function serverUrl(app: AppState): Promise<string> {
  const url = await setting(app, PUBLIC_URL_SETTING, string());
  if (url !== null) return url;
  const config = app.config();
  if (config.domain !== null && config.domain !== undefined) return `https://${config.domain}`;
  const listen = config.listen;
  const address = SETUP !== null && isUnspecified(listen.ip) ? String(SETUP.address()) : listen.ip;
  return `https://${socketAddr(address, listen.port)}`;
}

/** Where people open `entry`: its host under `domain`, else the dedicated port at `address`. */
export function viewUrl(entry: hostnames.Entry, domain: string | null, address: string): string {
  if (domain !== null) return `https://${entry.prefix}.${domain}`;
  return `https://${socketAddr(address, entry.port)}`;
}

/** Remembers the running setup, for the domain and address Sign's host follows. */
export function remember(setup: Setup): void {
  if (SETUP !== null) {
    log.warn("Sign already knows the setup");
    return;
  }
  SETUP = setup;
}

/** The error and its causes on one line, as `RuntimeError::chain` writes them. */
function chain(error: unknown): string {
  if (error !== null && typeof error === "object" && "chain" in error && typeof error.chain === "function") {
    return String((error as { chain(): unknown }).chain());
  }
  return describe(error);
}

function runtimeError(error: unknown): OmzError {
  return OmzError.domain(
    503,
    "sign_engine_runtime",
    `the signing engine cannot run: ${chain(error)}`,
    "services.logs sign shows what the engine wrote.",
  );
}

function hostError(error: unknown): OmzError {
  return OmzError.domain(
    503,
    "sign_host",
    `Sign cannot get a host: ${describe(error)}`,
    "omzero server hostnames list shows the hosts in use.",
  );
}

/** Gives Sign's host to the gate and answers where recipients open it. */
async function claimHost(app: AppState): Promise<string> {
  const gate = await startGate(app);
  let entry: hostnames.Entry;
  try {
    entry = await hostnames.register(app, {
      service: HOST,
      prefix: HOST,
      upstream: String(gate),
      port: null,
    });
  } catch (error) {
    throw hostError(error);
  }
  const url = await setting(app, PUBLIC_URL_SETTING_SIGN, string());
  if (url !== null && url !== "") return url.replace(/\/+$/u, "");
  if (SETUP === null) throw notSetUp("the server's setup is not running");
  return viewUrl(entry, SETUP.currentDomain() ?? null, String(SETUP.address()));
}

/**
 * Starts the engine, or keeps it when it runs as specified, and records where it answers. `signal` (a handler's
 * `c.req.raw.signal`) stops the runtime's commands and the wait for the engine when the client goes away, as axum
 * dropped the handler's future.
 */
export async function ensureRunning(app: AppState, signal: AbortSignal | null = null): Promise<State> {
  const publicUrl = await claimHost(app);
  const spec = service(await inputs(app, publicUrl));
  const runtime = Runtime.fromConfig(app.config());
  let addr: string;
  try {
    addr = (await engines.serve(runtime, spec, Policy.IfChanged, { signal: signal ?? undefined })).toString();
  } catch (error) {
    throw runtimeError(error);
  }
  pointAt(addr, publicUrl);
  const state = await update(app, (draft) => {
    draft.upstream = addr;
    draft.public_url = publicUrl;
    draft.image = images.DOCUMENSO;
  });
  await waitReady(app, state, signal);
  return state;
}

/** `StatusCode`'s `Display`: `503 Service Unavailable`, `<unknown status code>` for a code without a phrase. */
export function statusText(status: number): string {
  return `${status} ${STATUS_CODES[status] ?? "<unknown status code>"}`;
}

/** `tokio::time::sleep`, cut short (rejecting with the abort reason) when `signal` aborts. */
function sleep(ms: number, signal: AbortSignal | null): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const aborted = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", aborted);
      resolve();
    }, ms);
    signal?.addEventListener("abort", aborted, { once: true });
  });
}

/** Waits until the engine answers its health check; `signal` aborts the check under way and the wait. */
export async function waitReady(app: AppState, state: State, signal: AbortSignal | null = null): Promise<void> {
  const base = stateBase(state);
  if (base === null) throw notSetUp("the signing engine has no address yet");
  const deadline = Date.now() + READY_LIMIT_MS;
  for (;;) {
    let response: Response | null = null;
    let failure = "";
    const target = `${base}/api/health`;
    try {
      response = await app.http().fetch(target, { timeoutMs: 5000, ...(signal === null ? {} : { signal }) });
      await response.body?.cancel();
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (response !== null && response.ok) return;
    if (signal?.aborted) throw signal.reason;
    if (Date.now() < deadline) {
      await sleep(3000, signal);
      continue;
    }
    if (response !== null) {
      throw notReady(`the signing engine answers ${statusText(response.status)} to its health check`);
    }
    throw notReady(`the signing engine does not answer its health check: ${failure}`);
  }
}

export function notReady(message: string): OmzError {
  return OmzError.domain(409, "sign_not_ready", message, "sign.admin_status shows the engine; it may still be starting.");
}

export function busy(): OmzError {
  return OmzError.conflict("sign_busy", "another Sign change is running");
}

function claim(): () => void {
  const release = BUSY.tryLock();
  if (release === null) throw busy();
  return release;
}

/** Starts installing; the work runs in the background and `sign.admin_status` follows it. */
export async function install(app: AppState): Promise<State> {
  const release = claim();
  let state: State;
  try {
    const current = await load(app);
    if (current.phase === "installed") {
      release();
      return current;
    }
    state = await update(app, (draft) => {
      draft.phase = "installing";
      draft.enabled = true;
      draft.step = "starting the signing engine";
      draft.error = null;
    });
  } catch (error) {
    release();
    throw error;
  }
  void (async () => {
    try {
      let saved: Promise<State>;
      try {
        await runInstall(app);
        log.info("Sign is installed");
        saved = update(app, (draft) => {
          draft.phase = "installed";
          draft.step = null;
          draft.error = null;
          draft.installed_at = nowTimestamp();
        });
      } catch (error) {
        log.warn("the Sign installation failed", errorField(error));
        saved = update(app, (draft) => {
          draft.phase = "failed";
          draft.step = null;
          draft.error = describe(error);
        });
      }
      try {
        await saved;
      } catch (error) {
        log.warn("cannot record how the Sign installation ended", errorField(error));
      }
    } finally {
      release();
    }
  })();
  return state;
}

async function runInstall(app: AppState): Promise<void> {
  await ensureRunning(app);
  await update(app, (draft) => {
    draft.step = "adding people";
  });
  await sync(app);
}

/** On or off. */
export type Switch = "On" | "Off";

/** Turns the engine on or off; its data stays either way. `signal` stops waiting for the engine to answer. */
export async function setEnabled(app: AppState, to: Switch, signal: AbortSignal | null = null): Promise<State> {
  const release = claim();
  try {
    const state = await load(app);
    if (state.phase !== "installed") throw notInstalled();
    if (to === "On") {
      await update(app, (draft) => {
        draft.enabled = true;
      });
      return await ensureRunning(app, signal);
    }
    try {
      await Runtime.fromConfig(app.config()).stop(shape(), { signal: signal ?? undefined });
    } catch (error) {
      throw runtimeError(error);
    }
    return await update(app, (draft) => {
      draft.enabled = false;
    });
  } finally {
    release();
  }
}

/**
 * Takes the engine and its host away. Its database, certificate and people stay, so installing again finds them.
 * `signal` as `setEnabled`: it kills the runtime's command when the client goes away.
 */
export async function remove(app: AppState, signal: AbortSignal | null = null): Promise<State> {
  const release = claim();
  try {
    try {
      await Runtime.fromConfig(app.config()).remove(shape(), { signal: signal ?? undefined });
    } catch (error) {
      throw runtimeError(error);
    }
    try {
      await hostnames.unregister(app, HOST);
    } catch (error) {
      throw hostError(error);
    }
    return await update(app, (draft) => {
      Object.assign(draft, stateDefault());
    });
  } finally {
    release();
  }
}

export function notInstalled(): OmzError {
  return OmzError.domain(
    404,
    "sign_not_installed",
    "Sign is not installed",
    "An admin installs it with sign.admin_install (omzero sign admin-install).",
  );
}

/** The runtime's view of the engine; `signal` as `remove`. */
export async function health(app: AppState, signal: AbortSignal | null = null): Promise<Health> {
  try {
    return await Runtime.fromConfig(app.config()).health(shape(), { signal: signal ?? undefined });
  } catch {
    return Health.Missing;
  }
}

/** Applies the current address, certificate, SMTP server and webhook address again; `signal` as `setEnabled`. */
export async function reconfigure(app: AppState, signal: AbortSignal | null = null): Promise<State> {
  const release = claim();
  try {
    const state = await load(app);
    if (state.phase !== "installed") throw notInstalled();
    if (!state.enabled) return state;
    const running = await ensureRunning(app, signal);
    await followHookUrl(app);
    return running;
  } finally {
    release();
  }
}

/** Puts Sign among the engines `services.logs`, `services.backup` and `services.restore` know. */
export function register(): void {
  engines.register(ENGINE);
}

/** Starts Sign's background work: an installed engine runs, follows the domain and keeps people in step. */
export function start(app: AppState, setup: Setup): void {
  remember(setup);
  register();
  resume(app, setup);
  void watch(app);
}

/**
 * After a server start the engine still runs where it did.
 * The gate opens on its port from before, where the service host still points.
 * It answers from the engine's stored address.
 * So a recipient's request between the start and the engine's first pass gets the engine's answer, not a 502 or 503.
 */
function resume(app: AppState, setup: Setup): void {
  const before = setup
    .hostnames()
    .entries()
    .find((one) => one.service === HOST)?.upstream;
  const port = Number(before?.split(":").at(-1) ?? "0");
  if (before === undefined || !before.startsWith("127.0.0.1:") || !Number.isInteger(port)) return;
  startGate(app, port).catch((error: unknown) => log.warn("cannot open the Sign host yet", errorField(error)));
  resumeFrom(async () => {
    if (app.mode() !== "ready" || !hasDb(app)) return null;
    const state = await load(app);
    if (state.phase !== "installed" || !state.enabled) return null;
    return { addr: state.upstream, publicUrl: state.public_url };
  });
}

/** Runs for as long as the server does. */
async function watch(app: AppState): Promise<never> {
  let failing = false;
  for (;;) {
    let error: unknown = null;
    try {
      await tick(app);
    } catch (caught) {
      error = caught ?? new Error("unknown");
    }
    engines.notePass(ID, error);
    if (error === null) failing = false;
    else if (failing) log.debug("Sign is still not in step", errorField(error));
    else {
      log.warn("Sign is not in step", errorField(error));
      failing = true;
    }
    await sleep(TICK_MS, null);
  }
}

function hasDb(app: AppState): boolean {
  try {
    app.db();
    return true;
  } catch {
    return false;
  }
}

/** One pass of `watch`: an installed, enabled engine runs as specified, with everyone's webhook. */
async function tick(app: AppState): Promise<void> {
  if (app.mode() !== "ready" || !hasDb(app)) return;
  const state = await load(app);
  if (state.phase === "installing" && !BUSY.held) {
    await update(app, (draft) => {
      draft.phase = "failed";
      draft.error = "the server stopped during the installation; install again";
    });
    return;
  }
  if (state.phase !== "installed" || !state.enabled) return;
  // The gate answers from the engine's last address while this pass checks the engine (several kubectl calls).
  resumeAt(state.upstream, state.public_url);
  const release = BUSY.tryLock();
  if (release === null) return;
  try {
    await ensureRunning(app);
    await followHookUrl(app);
    await retire(app);
  } finally {
    release();
  }
}

/**
 * The engine as the `services.*` admin operations see it: logs, and a stop and start around a restore.
 * Its data is its own database, which `services.backup` dumps.
 */
export class SignEngine implements engines.Engine {
  id(): string {
    return ID;
  }

  async stop(app: AppState): Promise<void> {
    await forgetPool();
    try {
      await Runtime.fromConfig(app.config()).stop(shape());
    } catch (error) {
      throw runtimeError(error);
    }
  }

  /** `options.signal`: the `services.*` handler's request, which stops the wait for the engine when it goes away. */
  async start(app: AppState, options: { signal?: AbortSignal | undefined } = {}): Promise<void> {
    await ensureRunning(app, options.signal ?? null);
  }

  /** `options.signal`: the `services.logs` request, which kills the log reader when it goes away. */
  async logs(app: AppState, lines: number, options: { signal?: AbortSignal | undefined } = {}): Promise<string> {
    return await Runtime.fromConfig(app.config()).logs({ service: SERVICE, container: CONTAINER }, lines, options);
  }

  ownBackup(): null {
    return null;
  }
}

/** `static ENGINE`, the one Sign engine `register` hands to the services module. */
export const engine = new SignEngine();
/** The same engine under the Rust static's name. */
export const ENGINE = engine;
