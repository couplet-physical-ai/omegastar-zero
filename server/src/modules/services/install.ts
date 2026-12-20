// Installing, updating, switching and removing a service module, from its manifest to a running,
// registered module.
//
// Errors are thrown (`OmzError`), as the Rust `Result` carried them. Functions that returned
// `Result<(), String>` or a note keep returning those values.
//
// A service's OpenAPI document is read with core's `parseJson`, as reqwest's `json::<Value>()` read it: floats
// such as `1.0` stay floats (core's `F64`), integers beyond 2^53 stay exact. Its plugin manifest is read as
// `json::<PluginManifest>()` did, `serde_json::from_slice` through core's serde layer. Manifests fetched from a URL
// or an image are bytes read by manifest.ts' `parse` (core's serde layer).
//
// `services.*` handlers ran install, update, switch, remove and secret changes through `to_the_end` (`tokio::spawn`).
// A client that hangs up never stops them, so these functions take no signal.
//
// The request body `InstallBody` is read by http.ts with core's serde layer (`INSTALL_BODY`).

import { STATUS_CODES } from "node:http";

import {
  type Actor,
  type AppState,
  audit,
  type Config,
  DAEMON_HOST,
  deserializeJson,
  logger,
  ModuleState,
  OmzError,
  parseJson,
  type PersonRef,
  settings,
  SocketAddr,
  string,
} from "../../core/index.ts";
import {
  deactivate as chatDeactivate,
  ChatRole,
  provision as chatProvision,
} from "../chat/index.ts";
import {
  createApiKey,
  kc,
  type ModuleAccess,
  PUBLIC_URL_SETTING,
  registerModule,
  revokeKeys,
  unregisterModule,
} from "../identity/index.ts";
import {
  defaultAudience,
  type HostedPlugin,
  type Manifest as PluginManifest,
  ManifestSchema as PluginManifestSchema,
  registerHosted,
  removeHosted,
  setHostedState,
} from "../platform/index.ts";
import * as catalog from "./catalog.ts";
import * as database from "./database.ts";
import type { Access } from "./database.ts";
import * as engines from "./engines.ts";
import {
  invalid,
  type Manifest,
  parse as manifestParse,
  prefix as manifestPrefix,
  validated as manifestValidated,
} from "./manifest.ts";
import { filter, parse } from "./openapi.ts";
import * as runtime from "./runtime.ts";
import { type Fetch, type Kind, kindImage, kindOf } from "./runtime.ts";
import * as store from "./store.ts";
import { DB_PASSWORD, MODULE_TOKEN, type Row, rowAccess, rowPort, rowStatus, type Source, type Status } from "./store.ts";

const log = logger("omz_services");

/** Where services on this machine reach the server: plain HTTP on the loopback, at `[services] internal_port`. */
export function internalUrl(config: Config): string {
  return `http://127.0.0.1:${config.services.internalPort}`;
}

/**
 * Where a K3s pod reaches the server: the daemon's address at `[services] internal_port`,
 * which [`internalAddrs`] serves on. `null` while the address is not known or is the loopback.
 */
export function podUrl(config: Config): string | null {
  const daemon = config.runtime.daemonAddress;
  if (daemon === undefined || isLoopback(daemon)) return null;
  return `http://${SocketAddr.of(daemon, config.services.internalPort).toString()}`;
}

/**
 * Every address the server serves modules on: the loopback, and the daemon's address, where the pods
 * reach it. Both on `[services] internal_port`.
 */
export function internalAddrs(config: Config): SocketAddr[] {
  const port = config.services.internalPort;
  const loopback = SocketAddr.of("127.0.0.1", port);
  const daemon = config.runtime.daemonAddress;
  if (daemon !== undefined && !isLoopback(daemon)) return [loopback, SocketAddr.of(daemon, port)];
  return [loopback];
}

/** `IpAddr::is_loopback`: `127.0.0.0/8`, or exactly `::1` (an IPv4-mapped address is not). */
function isLoopback(ip: string): boolean {
  if (ip.includes(":")) return ip === "::1";
  return ip.split(".")[0] === "127";
}

/**
 * `HOST` and `OMZ_URL` of a module: the loopback on the host, or every address of a K3s pod.
 * A pod reaches the server by the daemon's name.
 */
export function network(kind: Kind | null | undefined, config: Config): [string, string] {
  if (kind?.kind === "K3s") {
    return ["0.0.0.0", `http://${DAEMON_HOST}:${config.services.internalPort}`];
  }
  return ["127.0.0.1", internalUrl(config)];
}

/** The JWKS that verifies actor tokens, under [`internalUrl`] and the public URL. */
export const JWKS_PATH = "/.well-known/jwks.json";
/** Ports the server hands out when a manifest's port is taken or not given (inclusive). */
const PORTS_START = 17500;
const PORTS_END = 17999;
const HEALTH_LIMIT_MS = 90_000;
const FETCH_LIMIT_MS = 15_000;
/** What a module token may do besides administering its own module. */
const TOKEN_SCOPES = ["people:read", "notify:send", "chat:read", "chat:write"] as const;
const NOTIFY_SEND = "notify:send";

/** `services.install` and `services.update`: a manifest, or where to read one. */
export interface InstallBody {
  /** The manifest itself. */
  manifest: Manifest | null;
  /** An `http(s)` URL of a manifest, or an image reference with `/omz-module.json` inside. */
  source: string | null;
}

/** `InstallBody::default()`: neither a manifest nor a source. */
export function defaultInstallBody(): InstallBody {
  return { manifest: null, source: null };
}

/** Whether removing a module also deletes its data. */
export type Purge = "Keep" | "Data";
export const Purge = { Keep: "Keep", Data: "Data" } as const satisfies Record<Purge, Purge>;

/** The plugin id of a module's UI: `service.<id>`, with `-` for `_` since plugin ids have no `_`. */
export function pluginId(id: string): string {
  return `service.${id.replaceAll("_", "-")}`;
}

function bad(code: string, message: string): OmzError {
  return OmzError.badRequest(code, message);
}

async function resolve(state: AppState, body: InstallBody): Promise<[Manifest, Source]> {
  const { manifest, source } = body;
  if (manifest !== null && source === null) {
    return [manifestValidated(manifest), { kind: "inline" }];
  }
  if (manifest === null && source !== null) {
    if (source.startsWith("https://") || source.startsWith("http://")) {
      const text = await fetchManifest(state, source);
      return [manifestParse(text), { kind: "url", value: source }];
    }
    const image = catalog.image(source);
    const text = await runtime.imageManifest(state, image);
    return [manifestParse(text), { kind: "image", value: image }];
  }
  throw bad("manifest_or_source", "send either manifest or source");
}

async function fetchManifest(state: AppState, url: string): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await state.http().fetch(url, { timeoutMs: FETCH_LIMIT_MS });
  } catch (error) {
    throw OmzError.upstream("manifest URL", error);
  }
  // `error_for_status`: a 4xx or 5xx answer is an error (not a connect error: 502).
  if (response.status >= 400 && response.status < 600) {
    await response.body?.cancel().catch(() => {});
    throw OmzError.upstream("manifest URL", new Error(`HTTP ${statusText(response.status)}`));
  }
  try {
    return new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    throw OmzError.upstream("manifest URL", error);
  }
}

/** Whether `port` can be bound on the loopback right now (`TcpListener::bind(("127.0.0.1", port)).is_ok()`). */
function bindable(port: number): boolean {
  try {
    const listener = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
    listener.stop(true);
    return true;
  } catch {
    return false;
  }
}

/** `preferred` when no module has it and it is free, else the first free port of the server's range. */
export function pickPort(preferred: number | null | undefined, taken: readonly number[]): number | null {
  const free = (port: number): boolean => !taken.includes(port) && bindable(port);
  if (preferred !== null && preferred !== undefined && free(preferred)) return preferred;
  for (let port = PORTS_START; port <= PORTS_END; port += 1) {
    if (free(port)) return port;
  }
  return null;
}

/**
 * Installs a new module from its manifest.
 * It gets a port, a schema, secrets, an account and permissions.
 * Then it starts, passes its health check, and its operations and UI are registered.
 */
export async function install(state: AppState, body: InstallBody): Promise<Row> {
  const [manifest, source] = await resolve(state, body);
  const pool = state.db().pool();
  if (state.module(manifest.id) !== undefined || (await store.find(pool, manifest.id)) !== null) {
    throw OmzError.conflict("module_exists", `a module with the id ${manifest.id} is already installed`);
  }
  const port = pickPort(manifest.runtime.port, await store.ports(pool));
  if (port === null) throw bad("no_free_port", "every port the server hands out is taken");
  const access = await provision(state, manifest);
  await store.save(pool, manifest, source, port, access);
  await bringUp(state, manifest, "IfMissing");
  return store.get(pool, manifest.id);
}

/** Reads the manifest again (from the body, else from where it came from) and redeploys the module. */
export async function update(state: AppState, id: string, body: InstallBody): Promise<Row> {
  const pool = state.db().pool();
  const row = await store.get(pool, id);
  let wanted = body;
  if (body.manifest === null && body.source === null) {
    const from = row.source;
    if (from.kind === "url") {
      wanted = { source: from.value, manifest: null };
    } else if (from.kind === "image") {
      wanted = { source: catalog.newerPin(from.value) ?? from.value, manifest: null };
    } else {
      throw bad("manifest_or_source", "this module was installed from a manifest; send the new one");
    }
  }
  const [manifest, source] = await resolve(state, wanted);
  if (manifest.id !== row.id) {
    throw invalid(`id is ${manifest.id}, not ${row.id}`);
  }
  const access = await provision(state, manifest);
  await store.save(pool, manifest, source, rowPort(row), access);
  if (row.enabled) {
    await bringUp(state, manifest, "Always");
  }
  return store.get(pool, id);
}

async function provision(state: AppState, manifest: Manifest): Promise<Access | null> {
  if (!manifest.database) return null;
  const password = await store.ensureSecret(state, manifest.id, DB_PASSWORD);
  return database.provision(state, manifest.id, password);
}

/** The text of an error, as Rust's `Display` of `omz_core::Error`. */
function errorText(error: unknown): string {
  return OmzError.from(error).message;
}

/** The rest of an install or update, recording a failure on the module before answering it. */
async function bringUp(state: AppState, manifest: Manifest, fetch: Fetch): Promise<void> {
  const pool = state.db().pool();
  await store.setStatus(pool, manifest.id, "installing", "");
  let detail: string;
  try {
    detail = await deploy(state, manifest, fetch);
  } catch (error) {
    await store.setStatus(pool, manifest.id, "failed", errorText(error));
    throw error;
  }
  await store.setStatus(pool, manifest.id, "running", detail);
}

async function deploy(state: AppState, manifest: Manifest, fetch: Fetch): Promise<string> {
  const row = await store.get(state.db().pool(), manifest.id);
  await registerModule(state, moduleAccess(manifest));
  await registerModule(state, notifySend());
  const token = await moduleToken(state, row);
  const vars = await environment(state, row, token);
  await runtime.deploy(state, manifest, rowPort(row), vars, fetch);
  const addr = await runtime.address(state, manifest, rowPort(row));
  await runtime.waitHealthy(state, addr, manifest.runtime.health, HEALTH_LIMIT_MS);
  const notes = await refreshOpenapi(state, row);
  const note = await registerUi(state, row);
  if (note !== null) notes.push(note);
  return notes.join("; ");
}

/** The module's permissions and role defaults as identity keeps them. */
export function moduleAccess(manifest: Manifest): ModuleAccess {
  return {
    id: manifest.id,
    permissions: { ...manifest.permissions },
    defaults: Object.fromEntries(Object.entries(manifest.roles).map(([role, list]) => [role, [...list]])),
  };
}

/** `notify:send`, the permission behind `POST /api/v1/notify/send` that module tokens hold. */
export function notifySend(): ModuleAccess {
  return {
    id: "notify",
    permissions: { [NOTIFY_SEND]: "Send notifications to anyone (service modules)" },
    defaults: {},
  };
}

export function serviceEmail(id: string): string {
  return `${id}@service.invalid`;
}

/** The scopes of a module's token: its own module, then the shared services. */
export function tokenScopes(id: string): string[] {
  return [`${id}:admin`, `${id}:write`, `${id}:read`, ...TOKEN_SCOPES];
}

/** The module's own account and its `OMZ_MODULE_TOKEN`, made once and kept. */
async function moduleToken(state: AppState, row: Row): Promise<string> {
  const id = row.id;
  const keycloak = await kc.Keycloak.new(state);
  const user = row.service_user ?? (await serviceUser(keycloak, row.manifest));
  await keycloak.setEnabled(user, kc.Enabled.Yes);
  const scopes = tokenScopes(id);
  await keycloak.grantRoles(user, scopes);
  await chatAccount(state, row, user);
  // Both sides of the Rust tuple are evaluated, so the kept token is read even without a key.
  const kept = await store.secret(state, id, MODULE_TOKEN);
  if (row.token_key !== null && kept !== null) {
    return kept;
  }
  const key = await createApiKey(state, user, `${row.manifest.name} module`, scopes);
  await store.putSecret(state, id, MODULE_TOKEN, key.token);
  await store.setIdentity(state.db().pool(), id, user, key.id);
  return key.token;
}

/** A chat account for the module, so it can post; chat being down only costs the module that. */
async function chatAccount(state: AppState, row: Row, user: string): Promise<void> {
  const person: PersonRef = { id: user, email: serviceEmail(row.id), name: row.manifest.name };
  try {
    // A module removed and installed again gets its deactivated chat account back.
    await chatProvision(state, person, ChatRole.Member, "service");
  } catch (error) {
    log.warn("the module has no chat account", { module: row.id, error: errorText(error) });
  }
}

/** ASCII-only case folding, as `eq_ignore_ascii_case`. */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

async function serviceUser(keycloak: kc.Keycloak, manifest: Manifest): Promise<string> {
  const email = serviceEmail(manifest.id);
  const found = await keycloak.listUsers(email, 0, 5);
  const user = found.find((u: { email: string }) => asciiLower(u.email) === asciiLower(email));
  if (user !== undefined) return user.id;
  return keycloak.createUser({
    email,
    firstName: personName(manifest.name),
    lastName: "Module",
    password: undefined,
    temporaryPassword: kc.PasswordKind.Permanent,
    enabled: kc.Enabled.Yes,
    attributes: { omz_service: [manifest.id] },
  });
}

/** `name` without the characters Keycloak refuses in a person's name, or the word `Service` when none are left. */
export function personName(name: string): string {
  const REFUSED = '<>&"$%!#?§;*~/\\|^=[]{}()';
  let kept = "";
  for (const c of name) {
    if (!REFUSED.includes(c) && !/^\p{Cc}$/u.test(c)) kept += c;
  }
  const words = kept.split(/\p{White_Space}+/u).filter((word) => word !== "");
  const joined = words.join(" ");
  return joined === "" ? "Service" : joined;
}

/** The URL people reach the server at. */
export async function publicUrl(state: AppState): Promise<string> {
  const stored = await settings.get(state.db().pool(), PUBLIC_URL_SETTING, string());
  if (stored !== undefined) return stored;
  const domain = state.config().domain;
  if (domain !== undefined) return `https://${domain}`;
  return `https://${state.config().listen.toString()}`;
}

/** Every variable the service starts with. */
export async function environment(state: AppState, row: Row, token: string): Promise<[string, string][]> {
  const manifest = row.manifest;
  const id = manifest.id;
  const [host, internal] = network(kindOf(manifest), state.config());
  const vars: [string, string][] = [
    ["PORT", String(rowPort(row))],
    ["HOST", host],
    ["OMZ_URL", internal],
    ["OMZ_MODULE_ID", id],
    ["OMZ_MODULE_TOKEN", token],
    ["OMZ_JWKS_URL", `${internal}${JWKS_PATH}`],
    ["OMZ_PUBLIC_URL", await publicUrl(state)],
    ["OMZ_UI_BASE", `/modules/${id}/ui/`],
  ];
  const access = rowAccess(row);
  if (access !== null) {
    const password = await store.ensureSecret(state, id, DB_PASSWORD);
    const tls = await engines.databaseTls(state);
    const params = database.tlsParams(id, manifest.database_driver, tls);
    const server = database.serverUrl(state);
    const url = database.serviceUrl(server, id, access, password, params);
    if (url === null) {
      throw bad("no_database_host", "the server's database URL has no host");
    }
    vars.push(["DATABASE_URL", url.toString()]);
    const ca = engines.engineTlsCa(tls);
    if (ca !== null) vars.push(["DATABASE_CA", ca]);
    vars.push(["OMZ_DB_SCHEMA", id]);
  }
  for (const name of manifest.secrets) {
    vars.push([name, await store.ensureSecret(state, id, name)]);
  }
  return vars;
}

/**
 * Reads the response body as JSON, like `response.json::<Value>()`.
 * The body must be UTF-8 or an error is returned. Core's `parseJson` reads the text.
 * Values match serde_json: sorted keys, floats as `F64`, and exact big integers.
 * Numbers beyond the `f64` range are rejected.
 */
async function bodyJson(response: Response): Promise<unknown> {
  const bytes = new Uint8Array(await response.arrayBuffer());
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  return parseJson(text);
}

/**
 * `StatusCode`'s `Display`: `404 Not Found`, or `<code> <unknown status code>`. The phrases are node's
 * `STATUS_CODES`; a few read differently from the `http` crate's (203, 418, …) or exist only there (509).
 */
export function statusText(status: number): string {
  return `${status} ${STATUS_CODES[status] ?? "<unknown status code>"}`;
}

/** Reads the service's `OpenAPI` document and keeps its own operations; notes what was left out. */
export async function refreshOpenapi(state: AppState, row: Row): Promise<string[]> {
  const manifest = row.manifest;
  const path = manifest.api.openapi;
  if (path === null || path === undefined) return [];
  const addr = await runtime.address(state, manifest, rowPort(row));
  const url = `http://${addr.toString()}${path}`;
  let response: Response;
  try {
    response = await state.http().fetch(url, { timeoutMs: FETCH_LIMIT_MS });
  } catch (error) {
    return [`cannot read ${path}: ${runtime.errorText(error)}`];
  }
  if (!(response.status >= 200 && response.status < 300)) {
    await response.body?.cancel().catch(() => {});
    return [`${path} answered HTTP ${statusText(response.status)}`];
  }
  let doc: unknown;
  try {
    doc = await bodyJson(response);
  } catch (error) {
    return [`${path} is not JSON: ${runtime.errorText(error)}`];
  }
  const kept = filter(doc, manifest.id, manifest.name, manifest.version);
  const notes: string[] = [];
  const parsed = parse(kept.doc);
  if (!parsed.ok) {
    notes.push(`${path} cannot be merged: ${parsed.error}`);
    return notes;
  }
  await store.setOpenapi(state.db().pool(), manifest.id, kept.doc);
  if (kept.dropped.length > 0) {
    notes.push(
      `left out of the API description (outside ${manifestPrefix(manifest)} or not ${manifest.id}.*): ${kept.dropped.join(", ")}`,
    );
  }
  return notes;
}

/** Registers the module's UI as the plugin `service.<id>`, read from `omegastar-plugin.json` next to its entry. */
export async function registerUi(state: AppState, row: Row): Promise<string | null> {
  const manifest = row.manifest;
  const ui = manifest.ui;
  if (ui === null || ui === undefined) return null;
  const slash = ui.plugin.lastIndexOf("/");
  const folder = slash === -1 ? "" : ui.plugin.slice(0, slash);
  const addr = await runtime.address(state, manifest, rowPort(row));
  const url = `http://${addr.toString()}${folder}/omegastar-plugin.json`;
  let response: Response;
  try {
    response = await state.http().fetch(url, { timeoutMs: FETCH_LIMIT_MS });
  } catch (error) {
    return `cannot read ${folder}/omegastar-plugin.json: ${runtime.errorText(error)}`;
  }
  if (!(response.status >= 200 && response.status < 300)) {
    await response.body?.cancel().catch(() => {});
    return `${folder}/omegastar-plugin.json answered HTTP ${statusText(response.status)}; the UI is not registered`;
  }
  let plugin: PluginManifest;
  try {
    // `response.json::<PluginManifest>()`: `serde_json::from_slice` of the body into the plugin manifest.
    plugin = deserializeJson(new Uint8Array(await response.arrayBuffer()), PluginManifestSchema, { paths: false });
  } catch (error) {
    return `${folder}/omegastar-plugin.json is not a plugin manifest: ${runtime.errorText(error)}`;
  }
  const entry = ui.plugin.startsWith("/ui/") ? ui.plugin.slice("/ui/".length) : ui.plugin;
  const hosted: HostedPlugin = {
    id: pluginId(manifest.id),
    name: manifest.name,
    description: manifest.description,
    entry: `/modules/${manifest.id}/ui/${entry}?v=${manifest.version}`,
    version: manifest.version,
    manifest: plugin,
    audience: { ...defaultAudience(), roles: [`${manifest.id}:read`] },
  };
  await registerHosted(state, hosted);
  return null;
}

function declaresSecret(row: Row, name: string): boolean {
  return row.manifest.secrets.some((secret) => secret === name);
}

/**
 * Stores a new value for the declared secret `name` and redeploys a running module so it starts with it.
 * A stopped or failed module gets the value at its next start or update.
 */
export async function setSecret(state: AppState, id: string, name: string, value: string): Promise<Row> {
  const pool = state.db().pool();
  const row = await store.get(pool, id);
  if (!declaresSecret(row, name)) {
    throw bad("unknown_secret", `${id} declares no secret ${name}; its manifest lists the secrets`);
  }
  if (value === "" || value.includes("\n") || value.includes("\r")) {
    throw bad("invalid_secret", "a secret is one line of text, not empty");
  }
  await store.putSecret(state, id, name, value);
  if (row.enabled && isUp(rowStatus(row))) {
    await bringUp(state, row.manifest, "IfMissing");
  }
  return store.get(pool, id);
}

function isUp(status: Status): boolean {
  return status === "running" || status === "unhealthy";
}

/** Forgets the value of declared secret `name`, so the module starts again with a newly generated one. */
export async function unsetSecret(state: AppState, actor: Actor, id: string, name: string): Promise<Row> {
  const pool = state.db().pool();
  const row = await store.get(pool, id);
  if (!declaresSecret(row, name)) {
    throw bad("unknown_secret", `${id} declares no secret ${name}; its manifest lists the secrets`);
  }
  try {
    await pool.begin(async (tx) => {
      await store.deleteSecret(tx, id, name);
      await audit.record(tx, actor, "services.secret_unset", `services:${id}`, { name });
    });
  } catch (error) {
    throw OmzError.from(error);
  }
  if (row.enabled && isUp(rowStatus(row))) {
    await bringUp(state, row.manifest, "IfMissing");
  }
  return store.get(pool, id);
}

/**
 * Turns a module on or off: its routes, operations, UI and process.
 * A module whose install failed has no process yet, so only its switch changes until an update deploys it.
 */
export async function setEnabled(state: AppState, id: string, wanted: ModuleState): Promise<Row> {
  const pool = state.db().pool();
  const row = await store.get(pool, id);
  await store.setEnabled(pool, id, wanted);
  await setHostedState(state, pluginId(id), wanted);
  const status = rowStatus(row);
  if (status !== "failed" && status !== "installing") {
    await switchProcess(state, row, wanted);
  }
  return store.get(pool, id);
}

async function switchProcess(state: AppState, row: Row, wanted: ModuleState): Promise<void> {
  const pool = state.db().pool();
  let status: Status;
  if (ModuleState.isEnabled(wanted)) {
    await startProcess(state, row);
    const health = row.manifest.runtime.health;
    const addr = await runtime.address(state, row.manifest, rowPort(row));
    try {
      await runtime.waitHealthy(state, addr, health, HEALTH_LIMIT_MS);
      status = "running";
    } catch {
      status = "unhealthy";
    }
  } else {
    await runtime.stop(state, row.manifest, rowPort(row));
    status = "stopped";
  }
  await store.setStatus(pool, row.id, status, row.detail);
}

/**
 * Starts a module's process again. A module from an image runs again with fresh variables, as its Deployment
 * was scaled to zero; a unit starts again.
 */
export async function startProcess(state: AppState, row: Row): Promise<void> {
  const kind = kindOf(row.manifest);
  if (kind !== undefined && kindImage(kind) !== undefined) {
    const token = await moduleToken(state, row);
    const vars = await environment(state, row, token);
    await runtime.deploy(state, row.manifest, rowPort(row), vars, "IfMissing");
  } else {
    await runtime.start(row.manifest);
  }
}

/**
 * Removes a module: its process, UI, permissions and account; with `Purge.Data` also its schema,
 * database role and secrets.
 */
export async function remove(state: AppState, id: string, purge: Purge): Promise<void> {
  const pool = state.db().pool();
  const row = await store.get(pool, id);
  await removeHosted(state, pluginId(id));
  await tearDown(state, row);
  if (row.service_user !== null) {
    await retireUser(state, row, row.service_user, purge);
  }
  if (purge === Purge.Data) {
    await purgeData(state, row);
  }
  await store.del(pool, id);
}

/** Stops and deletes the process and the module's roles; what fails is logged, the removal goes on. */
async function tearDown(state: AppState, row: Row): Promise<void> {
  const errors: unknown[] = [];
  try {
    await runtime.remove(state, row.manifest, rowPort(row));
  } catch (error) {
    errors.push(error);
  }
  try {
    await unregisterModule(state, row.id);
  } catch (error) {
    errors.push(error);
  }
  for (const error of errors) {
    log.warn("part of the module could not be removed", { module: row.id, error: errorText(error) });
  }
}

async function purgeData(state: AppState, row: Row): Promise<void> {
  const access = rowAccess(row);
  if (access !== null) {
    await database.purge(state, row.id, access);
  }
  await store.purgeSecrets(state.db().pool(), row.id);
}

/**
 * Revokes the module's token and switches its account off, or with `Purge.Data` deletes the account
 * and its chat account.
 */
async function retireUser(state: AppState, row: Row, user: string, purge: Purge): Promise<void> {
  try {
    await revokeKeys(state, user);
    const keycloak = await kc.Keycloak.new(state);
    if (purge === Purge.Data) {
      const person: PersonRef = { id: user, email: serviceEmail(row.id), name: row.manifest.name };
      try {
        await chatDeactivate(state, person);
      } catch (error) {
        log.warn("the module's chat account stays", { module: row.id, error: errorText(error) });
      }
      await keycloak.deleteUser(user);
    } else {
      await keycloak.setEnabled(user, kc.Enabled.No);
    }
  } catch (error) {
    log.warn("the module's account could not be retired", { module: row.id, error: errorText(error) });
  }
}

/**
 * Moves every enabled add-on installed from an older catalog image to the image the catalog pins
 * now, as an update with no body does. A server upgrade brings its add-ons along this way.
 */
export async function followCatalog(state: AppState): Promise<void> {
  const pool = state.db().pool();
  for (const row of await store.all(pool)) {
    if (row.source.kind !== "image") continue;
    const image = row.source.value;
    if (!row.enabled || catalog.newerPin(image) === null) continue;
    try {
      await update(state, row.id, defaultInstallBody());
    } catch (error) {
      log.warn("moving an add-on to its pinned image failed", { module: row.id, error: errorText(error) });
    }
  }
}

/** Health of every enabled module, written back when it changed; operations read again once healthy. */
export async function checkAll(state: AppState): Promise<void> {
  const pool = state.db().pool();
  for (const row of await store.all(pool)) {
    if (!row.enabled || rowStatus(row) === "installing") continue;
    let now: Status;
    let addr: SocketAddr | undefined;
    try {
      addr = await runtime.address(state, row.manifest, rowPort(row));
    } catch {
      addr = undefined;
    }
    if (addr === undefined) {
      now = "unhealthy";
    } else {
      const url = `http://${addr.toString()}${row.manifest.runtime.health}`;
      const answer = await runtime.healthy(state, url);
      now = answer === undefined ? "running" : "unhealthy";
    }
    if (now !== rowStatus(row)) {
      await store.setStatus(pool, row.id, now, row.detail);
    }
    if (now === "running" && row.openapi === null) {
      await refreshOpenapi(state, row);
    }
  }
}
