/**
 * The file engine: OpenCloud (Apache-2.0), run unmodified from its official image in one K3s pod with Apache Tika
 * beside it for search inside files. Files live on the `omz-drive-data` volume (an admin may give it a storage class
 * on a data disk), its generated configuration on `omz-drive-config`. OpenCloud keeps no SQL database. People sign
 * in through OMZ's Keycloak: the server acts as them through `omz-drive`, sync apps through their own clients.
 * The engine's web UI is never used; people use OMZ's Drive section, and sync apps reach the engine
 * through the Drive host, which `gate.ts` filters.
 */

import { z } from "zod";

import { Actor, type AppState, logger, nowTimestamp, OmzError, Secret, settings, string } from "../../core/index.ts";
import { userInfo } from "../identity/auth.ts";
import { PUBLIC_URL_SETTING, REALM_SETTING } from "../identity/index.ts";
import { Container, Health, images, Policy, Probe, Runtime, type ServiceSpec } from "../../lib/runtime/index.ts";
import { engines, ensureSecret, putSecret, secret as storedSecret } from "../services/index.ts";
import { purgeSecrets } from "../services/store.ts";
import { hostnames, type Setup } from "../setup/index.ts";
import { forgetRemembered, setConnector } from "./context.ts";
import * as gate from "./gate.ts";
import {
  CONTAINER,
  DEFAULT_SIZE_GIB,
  type DriveSettings,
  type DriveStatus,
  type DriveSyncInfo,
  ENGINE_SETTING,
  errors,
  HOST,
  ID,
  PORT,
  SERVICE,
  SETTINGS_SETTING,
} from "./model.ts";
import { EngineAccounts, engineRole, mintedToken, type PersonFacts, TOKEN_HOURS } from "./accounts.ts";
import type { OpenCloud } from "./opencloud.ts";
import { AVAILABLE_ROLES } from "./roles.ts";
import * as sso from "./sso.ts";

const log = logger("omz_drive::engine");

const TIKA_PORT = 9998;
const DATA_VOLUME = "omz-drive-data";
const CONFIG_VOLUME = "omz-drive-config";
const CLIENT_SECRET = "CLIENT_SECRET";
const ADMIN_PASSWORD = "ADMIN_PASSWORD";
/** The redirect that lets the engine reach the issuer at a public IP its pod cannot reach (see `issuerRoute`). */
const ISSUER_REDIRECT = "omz-drive-issuer";
const DRIVE_MEMORY_MIB = 2048;
const TIKA_MEMORY_MIB = 1024;
const TICK_MS = 60_000;
const READY_LIMIT_MS = 10 * 60_000;

export type Phase = "absent" | "installing" | "installed" | "failed";

/** The engine's state, kept in the `drive.engine` setting. */
export interface State {
  phase: Phase;
  enabled: boolean;
  step: string | null;
  error: string | null;
  image: string | null;
  /** `host:port` where the daemon reaches the engine. */
  upstream: string | null;
  /** The Drive host, where sync apps connect. */
  sync_url: string | null;
  installed_at: string | null;
}

export const StateSchema = z.object({
  phase: z.enum(["absent", "installing", "installed", "failed"]),
  enabled: z.boolean(),
  step: z.string().nullish(),
  error: z.string().nullish(),
  image: z.string().nullish(),
  upstream: z.string().nullish(),
  sync_url: z.string().nullish(),
  installed_at: z.string().nullish(),
});

export function stateDefault(): State {
  return { phase: "absent", enabled: false, step: null, error: null, image: null, upstream: null, sync_url: null, installed_at: null };
}

export async function load(app: AppState): Promise<State> {
  const read = await settings.get(app.db().sql, ENGINE_SETTING, StateSchema);
  if (read === undefined) return stateDefault();
  return {
    phase: read.phase,
    enabled: read.enabled,
    step: read.step ?? null,
    error: read.error ?? null,
    image: read.image ?? null,
    upstream: read.upstream ?? null,
    sync_url: read.sync_url ?? null,
    installed_at: read.installed_at ?? null,
  };
}

async function update(app: AppState, change: (state: State) => void): Promise<State> {
  const state = await load(app);
  change(state);
  await settings.set(app.db().sql, ENGINE_SETTING, state);
  return state;
}

export const SettingsSchema = z.object({
  default_quota: z.number().int().min(0).nullish(),
  storage_class: z.string().nullish(),
  size_gib: z.number().int().min(1).nullish(),
  backup_dir: z.string().nullish(),
});

export async function loadSettings(app: AppState): Promise<DriveSettings> {
  const read = await settings.get(app.db().sql, SETTINGS_SETTING, SettingsSchema);
  return {
    default_quota: read?.default_quota ?? null,
    storage_class: read?.storage_class ?? null,
    size_gib: read?.size_gib ?? DEFAULT_SIZE_GIB,
    backup_dir: read?.backup_dir ?? null,
  };
}

export async function saveSettings(app: AppState, next: DriveSettings): Promise<DriveSettings> {
  await settings.set(app.db().sql, SETTINGS_SETTING, next);
  return next;
}

// ---- the service ----

/** Everything the pod gets. */
export interface Inputs {
  /** The Drive host's URL, which OpenCloud names itself by. */
  sync_url: string;
  /** Keycloak's issuer as tokens carry it: `<public url>/kc/realms/<realm>`. */
  issuer: string;
  /**
   * The engine does not check certificates when it fetches the issuer's keys. The pod reaches the server
   * over the node's own network, the name pinned by `aliases`, and the server's certificate is often its own.
   */
  insecure: boolean;
  /** Names the pod resolves to the daemon's address, so it reaches the issuer and the Drive host. */
  aliases: { ip: string; hostnames: string[] } | null;
  /** The engine's own admin password, which nobody uses: OpenCloud wants one. */
  admin_password: string;
  storage_class: string | null;
  size_gib: number;
}

function pair(key: string, value: string): [string, string] {
  return [key, value];
}

/** The pod without its configuration: enough to stop it, find it, read its health and logs. */
export function shape(): ServiceSpec {
  const drive = new Container(CONTAINER, images.OPENCLOUD);
  drive.readiness = Probe.Http({ port: PORT, path: "/status.php" });
  drive.memoryMib = DRIVE_MEMORY_MIB;
  const tika = new Container("tika", images.TIKA);
  tika.sidecar = true;
  tika.startup = Probe.Http({ port: TIKA_PORT, path: "/tika" });
  tika.memoryMib = TIKA_MEMORY_MIB;
  return {
    name: SERVICE,
    hostname: undefined,
    containers: [drive],
    initContainers: [tika],
    ports: [{ name: "http", port: PORT }],
    volumes: [],
    hostAliases: [],
  };
}

/** The engine's roles by the OMZ permission in the token's `roles` claim; the first that matches wins. */
export const ROLE_MAPPING: readonly (readonly [string, string])[] = [
  ["admin", "drive:admin"],
  ["user", "drive:write"],
  ["user-light", "drive:read"],
];

/** `proxy.yaml`: how the engine reads its roles from the token (only a file sets the mapping). */
export function proxyYaml(): string {
  const lines = ["role_assignment:", "  driver: oidc", "  oidc_role_mapper:", "    role_claim: roles", "    role_mapping:"];
  for (const [role, value] of ROLE_MAPPING) lines.push(`      - role_name: ${role}`, `        claim_value: "${value}"`);
  return `${lines.join("\n")}\n`;
}

/**
 * The start command: OpenCloud writes its own configuration once (its output, which shows the engine's own admin
 * password, goes nowhere), then serves.
 */
export function command(insecure: boolean): string {
  return (
    `opencloud init --insecure ${insecure ? "true" : "false"} --admin-password "$OC_ADMIN_PASSWORD" >/dev/null 2>&1 || true; ` +
    'printf "%s" "$DRIVE_PROXY_YAML" > /etc/opencloud/proxy.yaml; exec opencloud server'
  );
}

/** The engine's pod, as `inputs` describe it. */
export function service(given: Inputs): ServiceSpec {
  const spec = shape();
  const drive = spec.containers[0] as Container;
  drive.command = ["/bin/sh", "-c", command(given.insecure)];
  drive.env = [
    pair("OC_URL", given.sync_url),
    pair("OC_INSECURE", given.insecure ? "true" : "false"),
    pair("PROXY_TLS", "false"),
    pair("PROXY_HTTP_ADDR", `0.0.0.0:${PORT}`),
    pair("OC_LOG_LEVEL", "info"),
    pair("OC_EXCLUDE_RUN_SERVICES", "idp"),
    pair("OC_OIDC_ISSUER", given.issuer),
    pair("PROXY_OIDC_REWRITE_WELLKNOWN", "true"),
    pair("PROXY_OIDC_ACCESS_TOKEN_VERIFY_METHOD", "jwt"),
    pair("PROXY_AUTOPROVISION_ACCOUNTS", "true"),
    pair("PROXY_USER_OIDC_CLAIM", "sub"),
    pair("PROXY_AUTOPROVISION_CLAIM_USERNAME", "sub"),
    pair("PROXY_AUTOPROVISION_CLAIM_EMAIL", "email"),
    pair("PROXY_AUTOPROVISION_CLAIM_DISPLAYNAME", "name"),
    pair("PROXY_AUTOPROVISION_CLAIM_GROUPS", "groups"),
    pair("PROXY_USER_CS3_CLAIM", "username"),
    pair("PROXY_ROLE_ASSIGNMENT_DRIVER", "oidc"),
    pair("PROXY_ROLE_ASSIGNMENT_OIDC_CLAIM", "roles"),
    pair("DRIVE_PROXY_YAML", proxyYaml()),
    pair("OC_ADMIN_USER_ID", ""),
    pair("SETTINGS_SETUP_DEFAULT_ASSIGNMENTS", "false"),
    pair("GRAPH_ASSIGN_DEFAULT_USER_ROLE", "false"),
    pair("GRAPH_USERNAME_MATCH", "none"),
    // The roles including the history OMZ shares with (opencloud.ts ROLES), beside the engine's defaults.
    pair("GRAPH_AVAILABLE_ROLES", AVAILABLE_ROLES.join(",")),
    pair("WEBFINGER_ANDROID_OIDC_CLIENT_ID", "OpenCloudAndroid"),
    pair("WEBFINGER_ANDROID_OIDC_CLIENT_SCOPES", "openid profile email offline_access"),
    pair("WEBFINGER_IOS_OIDC_CLIENT_ID", "OpenCloudIOS"),
    pair("WEBFINGER_IOS_OIDC_CLIENT_SCOPES", "openid profile email offline_access"),
    pair("WEBFINGER_DESKTOP_OIDC_CLIENT_ID", "OpenCloudDesktop"),
    pair("WEBFINGER_DESKTOP_OIDC_CLIENT_SCOPES", "openid profile email offline_access"),
    pair("SEARCH_EXTRACTOR_TYPE", "tika"),
    pair("SEARCH_EXTRACTOR_TIKA_TIKA_URL", `http://127.0.0.1:${TIKA_PORT}`),
    pair("FRONTEND_FULL_TEXT_SEARCH_ENABLED", "true"),
    pair("OC_SHARING_PUBLIC_SHARE_MUST_HAVE_PASSWORD", "false"),
    pair("FRONTEND_ARCHIVER_MAX_SIZE", "10000000000"),
    pair("FRONTEND_CHECK_FOR_UPDATES", "false"),
  ];
  drive.secretEnv = [["OC_ADMIN_PASSWORD", new Secret(given.admin_password)]];
  drive.mounts = [
    { volume: DATA_VOLUME, path: "/var/lib/opencloud" },
    { volume: CONFIG_VOLUME, path: "/etc/opencloud" },
  ];
  const storageClass = given.storage_class ?? undefined;
  spec.volumes = [
    { name: DATA_VOLUME, sizeGib: given.size_gib, ...(storageClass === undefined ? {} : { storageClass }) },
    { name: CONFIG_VOLUME, sizeGib: 1, ...(storageClass === undefined ? {} : { storageClass }) },
  ];
  if (given.aliases !== null) spec.hostAliases = [{ ip: given.aliases.ip, hostnames: given.aliases.hostnames }];
  return spec;
}

/** The same pod holding still, for backups and restores: the engine does not run, the volumes are mounted. */
export function idle(given: Inputs): ServiceSpec {
  const spec = service(given);
  const drive = spec.containers[0] as Container;
  drive.command = ["/bin/sh", "-c", "sleep 2147483647"];
  drive.readiness = undefined as never;
  return spec;
}

// ---- addresses ----

let SETUP: Setup | null = null;

export function remember(setup: Setup): void {
  SETUP = setup;
}

function socketAddr(ip: string, port: number): string {
  return ip.includes(":") ? `[${ip}]:${port}` : `${ip}:${port}`;
}

/** Where people reach the server: its public URL, else its domain, else its address and port. */
export async function serverUrl(app: AppState): Promise<string> {
  const url = await settings.get(app.db().sql, PUBLIC_URL_SETTING, string());
  if (url !== undefined && url !== null && url !== "") return url.replace(/\/+$/u, "");
  const config = app.config();
  if (config.domain !== null && config.domain !== undefined) return `https://${config.domain}`;
  const listen = config.listen;
  const unspecified = listen.ip === "0.0.0.0" || /^[0:]+$/u.test(listen.ip);
  const address = SETUP !== null && unspecified ? String(SETUP.address()) : listen.ip;
  return `https://${socketAddr(address, listen.port)}`;
}

function domainOf(): string | null {
  return SETUP?.currentDomain() ?? null;
}

/** Gives the Drive host to the gate and answers where sync apps connect. */
async function claimHost(app: AppState): Promise<string> {
  const upstream = await gate.start();
  const entry = await hostnames.register(app, { service: HOST, prefix: HOST, upstream, port: null });
  const domain = domainOf();
  if (domain !== null) return `https://${entry.prefix}.${domain}`;
  const address = SETUP === null ? "127.0.0.1" : String(SETUP.address());
  return `https://${socketAddr(address, entry.port)}`;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^\[|\]$/gu, "");
  } catch {
    return null;
  }
}

function isIp(host: string): boolean {
  return /^[0-9.]+$/u.test(host) || host.includes(":");
}

/** Reads what the pod needs; claims the Drive host on the way. */
export async function inputs(app: AppState): Promise<Inputs> {
  const syncUrl = await claimHost(app);
  const pub = await serverUrl(app);
  const realm = (await settings.get(app.db().sql, REALM_SETTING, string())) ?? "omz";
  const issuer = `${pub}/kc/realms/${realm}`;
  const names = [hostOf(pub), hostOf(syncUrl)].filter((h): h is string => h !== null && !isIp(h));
  const daemon = app.config().runtime.daemonAddress ?? null;
  const kept = await loadSettings(app);
  return {
    admin_password: await ensureSecret(app, ID, ADMIN_PASSWORD),
    sync_url: syncUrl,
    issuer,
    insecure: true,
    aliases: daemon !== null && names.length > 0 ? { ip: daemon, hostnames: [...new Set(names)] } : null,
    storage_class: kept.storage_class,
    size_gib: kept.size_gib,
  };
}

// ---- connecting ----

/// The OpenCloud client, loaded on the first Drive call: its WebDAV and Graph libraries take ~50 ms to load at start.
function loadClient(): Promise<typeof import("./opencloud.ts")> {
  return import("./opencloud.ts");
}

let CACHED: { key: string; backend: OpenCloud } | null = null;

/** How the server reaches the engine as Drive itself and as each person (`accounts.ts`). */
async function accounts(app: AppState, base: string, secret: string): Promise<EngineAccounts> {
  const keycloak = (app.config().keycloak.url ?? "").replace(/\/+$/u, "");
  const realm = (await settings.get(app.db().sql, REALM_SETTING, string())) ?? "omz";
  return new EngineAccounts({
    base,
    tokenUrl: `${keycloak}/realms/${realm}/protocol/openid-connect/token`,
    clientId: sso.CLIENT_ID,
    clientSecret: secret,
    facts: (person) => personFacts(app, person),
    mint: (username) => mintToken(app, username),
  });
}

/** A person's name, email and engine role, from their account and roles. */
async function personFacts(app: AppState, person: string): Promise<PersonFacts | null> {
  try {
    const info = await userInfo(app, person);
    if (!info.enabled) return null;
    const actor = Actor.user({ id: person, email: info.email, roles: info.roles });
    return { name: info.name, email: info.email, role: engineRole((permission) => actor.can(permission)) };
  } catch (error) {
    if (error instanceof OmzError && error.kind === "not_found") return null;
    throw error;
  }
}

/** An app token for the engine user `username`, made by the engine's own admin command in the Drive pod. */
async function mintToken(app: AppState, username: string): Promise<string> {
  const out = await Runtime.fromConfig(app.config()).exec({ service: SERVICE, container: CONTAINER }, [
    "opencloud",
    "auth-app",
    "create",
    "--user-name",
    username,
    "--expiration",
    `${TOKEN_HOURS}h`,
  ]);
  const text = `${new TextDecoder().decode(out.stdout)}\n${new TextDecoder().decode(out.stderr)}`;
  const token = out.success() ? mintedToken(text) : null;
  if (token === null) {
    if (text.includes("not found")) throw OmzError.domain(403, "drive_denied", "this person has no Drive account", "They have not used Drive yet.");
    throw errors.engine("the file engine made no sign-in for the person");
  }
  return token;
}

/** The engine as the routes use it, refused with the contract's error when it cannot answer. */
export async function connect(app: AppState): Promise<OpenCloud> {
  const state = await load(app);
  if (state.phase === "absent" || state.phase === "failed") throw errors.notInstalled();
  if (state.phase === "installing") throw errors.notReady("Drive is being installed");
  if (!state.enabled) throw errors.off();
  if (state.upstream === null) throw errors.notReady();
  const secret = await storedSecret(app, ID, CLIENT_SECRET);
  if (secret === null) throw errors.notReady();
  const key = `${state.upstream}|${secret}`;
  if (CACHED?.key === key) return CACHED.backend;
  const { OpenCloud } = await loadClient();
  const backend = new OpenCloud({ base: `http://${state.upstream}`, tokens: await accounts(app, `http://${state.upstream}`, secret) });
  CACHED = { key, backend };
  return backend;
}

// ---- lifecycle ----

let BUSY = false;

function claim(): () => void {
  if (BUSY) throw errors.busy();
  BUSY = true;
  let released = false;
  return () => {
    if (!released) {
      released = true;
      BUSY = false;
    }
  };
}

export function busy(): boolean {
  return BUSY;
}

function runtimeError(error: unknown): OmzError {
  return OmzError.domain(503, "drive_unavailable", `the file engine cannot run: ${error instanceof Error ? error.message : String(error)}`, "services.logs --id drive shows what the engine wrote.");
}

/** Starts the engine, or keeps it when it runs as specified, and records where it answers. */
export async function ensureRunning(app: AppState, signal: AbortSignal | null = null): Promise<State> {
  const given = await inputs(app);
  const secret = await ensureSecret(app, ID, CLIENT_SECRET);
  await sso.ensure(app, secret, given.sync_url);
  const spec = service(given);
  let addr: string;
  try {
    await issuerRoute(app, given.issuer, signal);
    addr = (await engines.serve(Runtime.fromConfig(app.config()), spec, Policy.IfChanged, { signal: signal ?? undefined })).toString();
  } catch (error) {
    throw runtimeError(error);
  }
  gate.pointAt(addr);
  const state = await update(app, (draft) => {
    draft.upstream = addr;
    draft.sync_url = given.sync_url;
    draft.image = images.OPENCLOUD;
  });
  await waitReady(app, addr, signal);
  return state;
}

function sleep(ms: number, signal: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });
}

/**
 * Where the issuer is a public IP (no domain), the pod may not reach it: a cloud's public address or a NAT
 * without hairpin. A redirect then sends the pod's traffic for that address and port to the daemon itself.
 * With a name, `aliases` points the pod at the daemon instead; an address of the node itself needs nothing.
 */
export function issuerRedirect(issuer: string, daemon: string | null, listenPort: number): { from: { ip: string; port: number }; to: { ip: string; port: number } } | null {
  if (daemon === null) return null;
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^\[|\]$/gu, "");
  if (!isIp(host) || host === daemon || host.startsWith("127.") || host === "::1") return null;
  const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
  return { from: { ip: host, port }, to: { ip: daemon, port: listenPort } };
}

async function issuerRoute(app: AppState, issuer: string, signal: AbortSignal | null): Promise<void> {
  const runtime = Runtime.fromConfig(app.config());
  const route = issuerRedirect(issuer, app.config().runtime.daemonAddress ?? null, app.config().listen.port);
  if (route === null) {
    await runtime.removeRedirect(ISSUER_REDIRECT, { signal: signal ?? undefined });
    return;
  }
  await runtime.ensureRedirect({ name: ISSUER_REDIRECT, ...route }, { signal: signal ?? undefined });
}

/** Waits until the engine answers `/status.php`. */
export async function waitReady(app: AppState, addr: string, signal: AbortSignal | null = null): Promise<void> {
  const deadline = Date.now() + READY_LIMIT_MS;
  for (;;) {
    try {
      const response = await app.http().fetch(`http://${addr}/status.php`, { timeoutMs: 5000, ...(signal === null ? {} : { signal }) });
      await response.body?.cancel();
      if (response.ok) return;
    } catch {
      // Not yet.
    }
    if (signal?.aborted === true) throw signal.reason;
    if (Date.now() > deadline) throw errors.notReady("the file engine does not answer its health check");
    await sleep(3000, signal);
  }
}

/** Starts installing; the work goes on in the background and `drive.admin_status` follows it. */
export async function install(app: AppState, given: { storage_class?: string | null; size_gib?: number | null }): Promise<State> {
  const release = claim();
  let state: State;
  try {
    const current = await load(app);
    if (current.phase === "installed") throw OmzError.domain(409, "already_exists", "Drive is installed", "drive.admin_status shows it.");
    const kept = await loadSettings(app);
    await saveSettings(app, {
      ...kept,
      storage_class: given.storage_class === undefined ? kept.storage_class : given.storage_class,
      size_gib: given.size_gib ?? kept.size_gib,
    });
    state = await update(app, (draft) => {
      draft.phase = "installing";
      draft.enabled = true;
      draft.step = "starting the file engine";
      draft.error = null;
    });
  } catch (error) {
    release();
    throw error;
  }
  void (async () => {
    try {
      await ensureRunning(app);
      await update(app, (draft) => {
        draft.step = "checking sign-in";
      });
      const backend = await connectWhileInstalling(app);
      await backend.identity({ kind: "system" });
      await update(app, (draft) => {
        draft.phase = "installed";
        draft.step = null;
        draft.error = null;
        draft.installed_at = nowTimestamp();
      });
      log.info("Drive is installed");
    } catch (error) {
      log.warn("the Drive installation failed", { error: String(error) });
      await update(app, (draft) => {
        draft.phase = "failed";
        draft.step = null;
        draft.error = error instanceof Error ? error.message : String(error);
      }).catch(() => undefined);
    } finally {
      release();
    }
  })();
  return state;
}

/** The engine before the install is recorded as done. */
async function connectWhileInstalling(app: AppState): Promise<OpenCloud> {
  const state = await load(app);
  const secret = await ensureSecret(app, ID, CLIENT_SECRET);
  const { OpenCloud } = await loadClient();
  return new OpenCloud({ base: `http://${state.upstream ?? ""}`, tokens: await accounts(app, `http://${state.upstream ?? ""}`, secret) });
}

/** Turns the engine on or off; its files stay either way. */
export async function setEnabled(app: AppState, on: boolean, signal: AbortSignal | null = null): Promise<State> {
  const release = claim();
  try {
    const state = await load(app);
    if (state.phase !== "installed") throw errors.notInstalled();
    if (on) {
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
    gate.pointAt(null);
    return await update(app, (draft) => {
      draft.enabled = false;
    });
  } finally {
    release();
  }
}

/** Takes the engine, its host and its sign-in clients away. Volumes, secrets and OMZ's Drive records stay. */
export async function remove(app: AppState, signal: AbortSignal | null = null): Promise<State> {
  const release = claim();
  try {
    return await removeHeld(app, signal);
  } finally {
    release();
  }
}

async function removeHeld(app: AppState, signal: AbortSignal | null): Promise<State> {
  try {
    await Runtime.fromConfig(app.config()).remove(shape(), { signal: signal ?? undefined });
  } catch (error) {
    throw runtimeError(error);
  }
  gate.pointAt(null);
  await Runtime.fromConfig(app.config()).removeRedirect(ISSUER_REDIRECT, { signal: signal ?? undefined }).catch(() => undefined);
  await hostnames.unregister(app, HOST).catch(() => false);
  await sso.remove(app, false).catch((error: unknown) => log.warn("Drive's sign-in clients stay", { error: String(error) }));
  CACHED = null;
  return await update(app, (draft) => {
    Object.assign(draft, stateDefault());
  });
}

/** Removes everything Drive made: the engine, its volumes and files, secrets, sign-in clients and `omz.drive_*` rows. */
export async function purge(app: AppState, signal: AbortSignal | null = null): Promise<State> {
  const release = claim();
  try {
    await removeHeld(app, signal);
    const kept = await loadSettings(app);
    const spec = service({ admin_password: "", sync_url: "", issuer: "", insecure: false, aliases: null, storage_class: kept.storage_class, size_gib: kept.size_gib });
    try {
      await Runtime.fromConfig(app.config()).removeVolumes(spec, { signal: signal ?? undefined });
    } catch (error) {
      throw runtimeError(error);
    }
    await sso.remove(app, true).catch((error: unknown) => log.warn("Drive's roles stay", { error: String(error) }));
    const sql = app.db().sql;
    await purgeSecrets(sql, ID);
    for (const table of ["drive_comments", "drive_links", "drive_uploads", "drive_handovers", "drive_seen", "drive_people"]) {
      await sql.unsafe(`DELETE FROM omz.${table}`);
    }
    forgetRemembered(app);
    await sql.unsafe("DELETE FROM omz.settings WHERE key IN ($1, $2)", [ENGINE_SETTING, SETTINGS_SETTING]);
    return stateDefault();
  } finally {
    release();
  }
}

/** Applies the current domain, sign-in clients and settings again. */
export async function reconfigure(app: AppState, signal: AbortSignal | null = null): Promise<State> {
  const release = claim();
  try {
    const state = await load(app);
    if (state.phase !== "installed") throw errors.notInstalled();
    if (!state.enabled) return state;
    return await ensureRunning(app, signal);
  } finally {
    release();
  }
}

/** A new sign-in client secret; the engine and the server use it at once. */
export async function rotateSecret(app: AppState, signal: AbortSignal | null = null): Promise<State> {
  const release = claim();
  try {
    const state = await load(app);
    if (state.phase !== "installed") throw errors.notInstalled();
    const { randomBytes } = await import("node:crypto");
    await putSecret(app, ID, CLIENT_SECRET, randomBytes(32).toString("hex"));
    CACHED = null;
    return state.enabled ? await ensureRunning(app, signal) : state;
  } finally {
    release();
  }
}

/** How long Drive's own use of the volume is kept before it is counted again. */
const USED_TTL_MS = 60_000;
let usedCache: { at: number; bytes: number | null } | null = null;

/**
 * The bytes Drive's files take (`du` of the data directory, counted at most once a minute) and the bytes free
 * on the volume (`df`). A storage class that does not enforce sizes, such as `local-path`, shows the disk's free
 * space. `null`s when the engine does not run.
 */
export async function storage(app: AppState): Promise<{ used: number | null; free: number | null }> {
  const runtime = Runtime.fromConfig(app.config());
  const target = { service: SERVICE, container: CONTAINER };
  let free: number | null = null;
  try {
    free = parseDf(new TextDecoder().decode((await runtime.exec(target, ["df", "-kP", "/var/lib/opencloud"])).stdout)).free;
  } catch {
    return { used: null, free: null };
  }
  if (usedCache === null || Date.now() - usedCache.at > USED_TTL_MS) {
    let bytes: number | null = null;
    try {
      bytes = parseDu(new TextDecoder().decode((await runtime.exec(target, ["du", "-sk", "/var/lib/opencloud"])).stdout));
    } catch {
      bytes = null;
    }
    usedCache = { at: Date.now(), bytes };
  }
  return { used: usedCache.bytes, free };
}

/** `du -sk` output: the bytes of its first line. */
export function parseDu(output: string): number | null {
  const kib = Number(output.trim().split(/\s+/u)[0]);
  return output.trim() !== "" && Number.isFinite(kib) ? kib * 1024 : null;
}

/** `df -kP` output: used and available bytes of its one filesystem line. */
export function parseDf(output: string): { used: number | null; free: number | null } {
  const line = output.trim().split("\n")[1];
  const parts = line?.trim().split(/\s+/u) ?? [];
  const used = Number(parts[2]);
  const free = Number(parts[3]);
  return { used: Number.isFinite(used) ? used * 1024 : null, free: Number.isFinite(free) ? free * 1024 : null };
}

export async function status(app: AppState): Promise<DriveStatus> {
  const state = await load(app);
  const kept = await loadSettings(app);
  const running = state.phase === "installed" && state.enabled;
  const disk = running ? await storage(app) : { used: null, free: null };
  let ready = false;
  if (running && state.upstream !== null) {
    try {
      const response = await app.http().fetch(`http://${state.upstream}/status.php`, { timeoutMs: 3000 });
      await response.body?.cancel();
      ready = response.ok;
    } catch {
      ready = false;
    }
  }
  const counted = await app.db().sql.unsafe<{ n: string }[]>("SELECT count(*)::text AS n FROM omz.drive_people");
  return {
    phase: state.phase,
    enabled: state.enabled,
    ready,
    busy: BUSY,
    message: state.error ?? state.step,
    image: images.OPENCLOUD,
    sync_url: state.sync_url,
    storage: { storage_class: kept.storage_class, size_gib: kept.size_gib, used: disk.used, free: disk.free },
    people: Number(counted[0]?.n ?? 0),
    default_quota: kept.default_quota,
  };
}

/** What a person enters in the sync apps. */
export async function syncInfo(app: AppState, person: string): Promise<DriveSyncInfo> {
  const state = await load(app);
  return {
    url: state.sync_url,
    ready: state.phase === "installed" && state.enabled,
    needs_domain: domainOf() === null,
    username: state.phase === "installed" ? person : null,
  };
}

export async function health(app: AppState): Promise<Health> {
  try {
    return await Runtime.fromConfig(app.config()).health(shape());
  } catch {
    return Health.Missing;
  }
}

// ---- backup ----

const ARCHIVED = ["var/lib/opencloud", "etc/opencloud"];

/** Runs `step` with the engine holding still (volumes mounted, nothing writing), then starts it again. */
async function stilled(app: AppState, step: (runtime: Runtime) => Promise<void>): Promise<void> {
  const release = claim();
  const runtime = Runtime.fromConfig(app.config());
  let given: Inputs;
  try {
    given = await inputs(app);
  } catch (error) {
    release();
    throw error;
  }
  try {
    await engines.serve(runtime, idle(given), Policy.Always, {});
    await holdingStill(runtime);
    await step(runtime);
  } finally {
    await engines.serve(runtime, service(given), Policy.Always, {}).catch((error: unknown) => log.warn("the file engine did not start again", { error: String(error) }));
    const state = await load(app);
    if (state.upstream !== null) await waitReady(app, state.upstream).catch(() => undefined);
    release();
  }
}

/** How long the pod that holds still may take to come up. */
const STILL_MS = 300_000;

/**
 * Waits until the pod holding still runs (its first process is the `sleep` of `idle`). The runtime replaces
 * the pod and does not wait for the new one, and an exec before then finds no container.
 */
async function holdingStill(runtime: Runtime): Promise<void> {
  const end = Date.now() + STILL_MS;
  for (;;) {
    try {
      const out = await runtime.exec({ service: SERVICE, container: CONTAINER }, ["cat", "/proc/1/cmdline"]);
      if (out.success() && new TextDecoder().decode(out.stdout).includes("sleep")) return;
    } catch {
      // Not there yet.
    }
    if (Date.now() > end) throw errors.engine("the file engine did not stop for the backup");
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

/** Free bytes of the filesystem holding `path`. */
async function freeBytes(path: string): Promise<number | null> {
  try {
    const { statfs } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    const stats = await statfs(dirname(path));
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

export async function backup(app: AppState, file: string): Promise<void> {
  const state = await load(app);
  if (state.phase !== "installed") throw errors.notInstalled();
  const used = (await storage(app)).used;
  const free = await freeBytes(file);
  if (used !== null && free !== null && free < used) throw errors.backupSpace();
  await stilled(app, async (runtime) => {
    const out = await runtime.execToFile({ service: SERVICE, container: CONTAINER }, ["tar", "-C", "/", "-cf", "-", ...ARCHIVED], file);
    if (!out.success()) throw errors.engine(`the backup failed: ${new TextDecoder().decode(out.stderr).slice(0, 300)}`);
  });
}

export async function restore(app: AppState, file: string): Promise<void> {
  const state = await load(app);
  if (state.phase !== "installed") throw errors.notInstalled();
  await stilled(app, async (runtime) => {
    const target = { service: SERVICE, container: CONTAINER };
    const wipe = await runtime.exec(target, ["sh", "-c", "find /var/lib/opencloud /etc/opencloud -mindepth 1 -maxdepth 1 -exec rm -rf {} +"]);
    if (!wipe.success()) throw errors.engine("the restore could not clear the old files");
    const out = await runtime.execFromFile(target, ["tar", "-C", "/", "-xf", "-"], file);
    if (!out.success()) throw errors.engine(`the restore failed: ${new TextDecoder().decode(out.stderr).slice(0, 300)}`);
  });
}

/** Drive as the `services.*` admin operations see it: logs, stop and start, and its own backup of files. */
export class DriveEngine implements engines.Engine, engines.OwnBackup {
  id(): string {
    return ID;
  }

  async stop(app: AppState): Promise<void> {
    await Runtime.fromConfig(app.config()).stop(shape());
  }

  async start(app: AppState, options: { signal?: AbortSignal } = {}): Promise<void> {
    await ensureRunning(app, options.signal ?? null);
  }

  async logs(app: AppState, lines: number, options: { signal?: AbortSignal } = {}): Promise<string> {
    return await Runtime.fromConfig(app.config()).logs({ service: SERVICE, container: CONTAINER }, lines, options);
  }

  ownBackup(): engines.OwnBackup {
    return this;
  }

  /** The admin's backup directory (`backup_dir`, for example on the data disk next to Drive's volume), if set. */
  async dir(app: AppState): Promise<string | null> {
    return (await loadSettings(app)).backup_dir;
  }

  backup(app: AppState, file: string): Promise<void> {
    return backup(app, file);
  }

  restore(app: AppState, file: string): Promise<void> {
    return restore(app, file);
  }
}

export const ENGINE = new DriveEngine();

// ---- start ----

function serving(app: AppState): boolean {
  try {
    app.db();
    return app.mode() === "ready";
  } catch {
    return false;
  }
}

/** One pass: an installed, enabled engine runs as specified; old upload sessions go. */
export async function tick(app: AppState): Promise<void> {
  if (!serving(app)) return;
  const state = await load(app);
  if (state.phase === "installing" && !BUSY) {
    await update(app, (draft) => {
      draft.phase = "failed";
      draft.error = "the server stopped during the installation; install again";
    });
    return;
  }
  const { sweepUploads } = await import("./transfer.ts");
  await sweepUploads(app);
  if (state.phase !== "installed" || !state.enabled || BUSY) return;
  BUSY = true;
  try {
    await ensureRunning(app);
  } finally {
    BUSY = false;
  }
}

async function watch(app: AppState): Promise<never> {
  let failing = false;
  let registered = false;
  for (;;) {
    let failure: unknown = null;
    try {
      if (!registered && serving(app)) {
        await sso.registerAccess(app);
        registered = true;
      }
      await tick(app);
    } catch (error) {
      failure = error;
    }
    engines.notePass(ID, failure ?? undefined);
    if (failure === null) failing = false;
    else if (!failing) {
      log.warn("Drive is not in step", { error: String(failure) });
      failing = true;
    }
    await sleep(TICK_MS, null);
  }
}

/**
 * Puts Drive's permissions in the catalog at once, then starts Drive's background work and makes the engine known
 * to the routes and `services.*`. The Keycloak roles wait for a ready server (`watch`).
 */
export function start(app: AppState, setup: Setup): void {
  sso.announceAccess();
  remember(setup);
  engines.register(ENGINE);
  setConnector((state) => connect(state));
  void watch(app);
}

export { Secret };
