//! The `services.*` operations: list, inspect, install, update, switch, remove and read logs; and the JWKS.
//!
//! Handlers follow the shared convention `(c, state) => Promise<Response>` and throw `OmzError`.
//! The bodies of these operations are read as raw bytes and parsed as serde_json did (any content type,
//! an empty body is the type's default), so the helpers below reproduce `serde_json::from_slice`'s messages.
//! Extractors run in the Rust handler's argument order (`Path`, `Query`, `Bytes`) before `actor.require`, as axum
//! ran them before the handler's body.

import type { Context } from "hono";
import { z } from "zod";

import {
  type AppState,
  actorOf,
  bodyBytes,
  bool,
  compareUtf8,
  deserializeJson,
  json,
  ModuleState,
  type OmzEnv,
  OmzError,
  pathParam,
  queryParams,
  SerdeError,
  serde,
  string,
  u32,
} from "../../core/index.ts";
import { entries, type CatalogEntry } from "./catalog.ts";
import { recordChange, storedVersion } from "./changes.ts";
import * as engines from "./engines.ts";
import {
  install as installModule,
  type InstallBody,
  pluginId,
  Purge,
  remove as removeModule,
  setEnabled as setModuleEnabled,
  setSecret,
  unsetSecret,
  update as updateModule,
} from "./install.ts";
import { allPermissions, type Manifest, ManifestSchema, manifestOf, prefix, serializeManifest } from "./manifest.ts";
import { kindName, kindOf, logs as runtimeLogs } from "./runtime.ts";
import * as store from "./store.ts";
import { type Row, serializeSource, type Source, type Status } from "./store.ts";
import { signer } from "./token.ts";

const READ = "services:read";
const ADMIN = "services:admin";
const MAX_LOG_LINES = 2000;

/** A service module as admins see it. */
export interface ServiceView {
  id: string;
  name: string;
  version: string;
  description: string;
  enabled: boolean;
  status: Status;
  /** What the last install, update or health check noticed. */
  detail: string;
  /** `k3s` or `systemd`. */
  runtime: string;
  port: number;
  api_prefix: string;
  /** The plugin id of the module's UI, when it has one. */
  plugin: string | null;
  permissions: string[];
  /** Ids of the operations merged into the server's API description. */
  operations: string[];
  /** The module's schema in the server's database, when it has one. */
  schema: string | null;
  /** The module's own database role; `null` when it shares the server's. */
  db_role: string | null;
  source: Source;
  manifest: Manifest;
  installed_at: string;
  updated_at: string;
}

/** A page of service modules; there is only ever one. */
export interface ServiceList {
  items: ServiceView[];
  next_cursor: string | null;
}

/** Operation ids in a stored `OpenAPI` document, sorted. */
export function operationIds(doc: unknown): string[] {
  const ids: string[] = [];
  const paths = isMap(doc) ? doc["paths"] : undefined;
  if (isMap(paths)) {
    for (const item of Object.values(paths)) {
      if (!isMap(item)) continue;
      for (const op of Object.values(item)) {
        const id = isMap(op) ? op["operationId"] : undefined;
        if (typeof id === "string") ids.push(id);
      }
    }
  }
  return ids.toSorted(compareUtf8);
}

/** The module as the API shows it; `runtime` names what runs it on this server. */
export function serviceViewNew(row: Row): ServiceView {
  const status = store.rowStatus(row);
  const manifest = row.manifest;
  const kind = kindOf(manifest);
  return {
    id: row.id,
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    enabled: row.enabled,
    status,
    detail: row.detail,
    runtime: kind === undefined ? "" : kindName(kind),
    port: Number.isInteger(row.port) && row.port >= 0 && row.port <= 0xffff ? row.port : 0,
    api_prefix: prefix(manifest),
    plugin: manifest.ui == null ? null : pluginId(row.id),
    permissions: allPermissions(manifest),
    operations: operationIds(row.openapi ?? undefined),
    schema: manifest.database === true ? row.id : null,
    db_role: row.db_role ?? null,
    source: row.source,
    manifest,
    installed_at: row.installed_at,
    updated_at: row.updated_at,
  };
}

/** The view as serde writes it: struct order, and the manifest with its `skip_serializing_if` rules. */
export function serializeServiceView(it: ServiceView): Record<string, unknown> {
  return {
    id: it.id,
    name: it.name,
    version: it.version,
    description: it.description,
    enabled: it.enabled,
    status: it.status,
    detail: it.detail,
    runtime: it.runtime,
    port: it.port,
    api_prefix: it.api_prefix,
    plugin: it.plugin,
    permissions: it.permissions,
    operations: it.operations,
    schema: it.schema,
    db_role: it.db_role,
    source: serializeSource(it.source),
    manifest: serializeManifest(it.manifest),
    installed_at: it.installed_at,
    updated_at: it.updated_at,
  };
}

function view(row: Row): Record<string, unknown> {
  return serializeServiceView(serviceViewNew(row));
}

/**
 * `serde_json::from_slice` of an operation's body, empty meaning the type's default: 400 `invalid_body`
 * with serde_json's message.
 */
/** A body as the Rust handlers read it: empty is the type's default, else `serde_json::from_slice` (400 on error). */
function bodyOf<S extends z.ZodType>(bytes: Uint8Array, schema: S, fallback: () => z.output<S>): z.output<S> {
  if (bytes.length === 0) return fallback();
  const parsed = parseSlice(bytes, schema);
  if (!parsed.ok) throw OmzError.badRequest("invalid_body", parsed.error);
  return parsed.value;
}

/** `InstallBody`: `manifest` and `source`, both `#[serde(default)] Option`, unknown keys ignored. */
export const INSTALL_BODY = serde(
  z.object({
    manifest: serde(ManifestSchema.nullish(), { default: true }),
    source: serde(string().nullish(), { default: true }),
  }),
  { name: "InstallBody" },
);

/** What [`INSTALL_BODY`] read, as the `InstallBody` the install code takes. */
export function installBodyOf(read: z.output<typeof INSTALL_BODY>): InstallBody {
  return { manifest: read.manifest == null ? null : manifestOf(read.manifest), source: read.source ?? null };
}

/** `SetState { enabled: bool }`, the body of `services.set_enabled`. */
export const SET_STATE = serde(z.object({ enabled: bool() }), { name: "SetState" });

/** `SecretValue { value: String }`: a new value for a declared secret. */
export const SECRET_VALUE = serde(z.object({ value: string() }), { name: "SecretValue" });

/**
 * `serde_json::from_slice::<T>(bytes)` of a plain struct through core's serde layer (no serde_path_to_error
 * path, as the Rust handlers called serde_json directly): the value, or serde_json's error text.
 */
export function parseSlice<S extends z.ZodType>(
  bytes: Uint8Array,
  schema: S,
): { ok: true; value: z.output<S> } | { ok: false; error: string } {
  try {
    return { ok: true, value: deserializeJson(bytes, schema, { paths: false }) };
  } catch (error) {
    if (error instanceof SerdeError) return { ok: false, error: error.message };
    throw error;
  }
}

/** `services.logs`' `Query<LogQuery>`: `lines: Option<u32>`. */
export const LOG_QUERY = serde(z.object({ lines: u32().nullish() }), { name: "LogQuery" });

/** `services.remove`'s `Query<RemoveQuery>`: `#[serde(default)] purge: bool`. */
export const REMOVE_QUERY = serde(z.object({ purge: bool().default(false) }), { name: "RemoveQuery" });

/** Runs `work` to its end; a crash in it (a panic in Rust) is 500 `service_task_failed`. */
async function toTheEnd<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const mapped = OmzError.from(error);
    if (mapped.kind !== "internal") throw mapped;
    throw OmzError.domain(
      500,
      "service_task_failed",
      `the change stopped: ${error instanceof Error ? error.message : String(error)}`,
      "services.get shows where the module was left.",
    );
  }
}

/** GET /api/v1/services (`services.list`): installed service modules with their status. */
export async function list(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  actorOf(c).require(READ);
  const rows = await store.all(state.db().pool());
  return json(c, { items: rows.map(view), next_cursor: null });
}

/** The add-on catalog; there is only ever one page. */
export interface Catalog {
  items: CatalogEntry[];
  next_cursor: string | null;
}

/** GET /api/v1/services/catalog (`services.catalog`): the add-ons this server offers, installed or not. */
export async function catalog(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  actorOf(c).require(READ);
  const installed = (await store.all(state.db().pool())).map((row) => row.id);
  const page: Catalog = { items: entries(installed), next_cursor: null };
  return json(c, page);
}

/** GET /api/v1/services/{id} (`services.get`). */
export async function get(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const id = pathParam(c, "id");
  actorOf(c).require(READ);
  const row = await store.get(state.db().pool(), id);
  return json(c, view(row));
}

/** POST /api/v1/services (`services.install`): from a manifest, a manifest URL or an image (admin). */
export async function install(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const bytes = await bodyBytes(c);
  const actor = actorOf(c);
  actor.require(ADMIN);
  const wanted = installBodyOf(bodyOf(bytes, INSTALL_BODY, () => ({})));
  const target = { kind: "service" as const, id: wantedId(wanted), before: null };
  const work = (): Promise<Row> => toTheEnd(() => installModule(state, wanted));
  const row = await recordChange(state, actor, "install", target, work, versionOf);
  return json(c, view(row), 201);
}

/** A removed module has no version after the change. */
function noVersion(): null {
  return null;
}

/** The module and the version a change left it at. */
function versionOf(row: Row): { id: string; version: string } {
  return { id: row.id, version: row.manifest.version };
}

/** The module an install body names before the install reads it: its manifest's id, else its source. */
function wantedId(wanted: InstallBody): string {
  return wanted.manifest?.id ?? wanted.source ?? "";
}

/** PUT /api/v1/services/{id} (`services.update`): a new manifest, or its source read again, then a redeploy. */
export async function update(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const id = pathParam(c, "id");
  const bytes = await bodyBytes(c);
  const actor = actorOf(c);
  actor.require(ADMIN);
  const wanted = installBodyOf(bodyOf(bytes, INSTALL_BODY, () => ({})));
  const target = { kind: "service" as const, id, before: await storedVersion(state, id) };
  const work = (): Promise<Row> => toTheEnd(() => updateModule(state, id, wanted));
  const row = await recordChange(state, actor, "update", target, work, versionOf);
  return json(c, view(row));
}

/** PATCH /api/v1/services/{id} (`services.set_enabled`): turn a module on or off (admin). */
export async function setEnabled(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const id = pathParam(c, "id");
  const bytes = await bodyBytes(c);
  const actor = actorOf(c);
  actor.require(ADMIN);
  if (bytes.length === 0) {
    throw OmzError.badRequest("invalid_body", 'send {"enabled": true|false}');
  }
  const parsed = bodyOf(bytes, SET_STATE, () => ({ enabled: false }));
  const wanted = ModuleState.from(parsed.enabled);
  const change = parsed.enabled ? "enable" : "disable";
  const target = { kind: "service" as const, id, before: await storedVersion(state, id) };
  const work = (): Promise<Row> => toTheEnd(() => setModuleEnabled(state, id, wanted));
  const row = await recordChange(state, actor, change, target, work, versionOf);
  return json(c, view(row));
}

/** DELETE /api/v1/services/{id}?purge= (`services.remove`): with purge=true also the module's data (admin). */
export async function remove(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const id = pathParam(c, "id");
  const query = queryParams(c, REMOVE_QUERY);
  const actor = actorOf(c);
  actor.require(ADMIN);
  const purge = query.purge ? Purge.Data : Purge.Keep;
  const target = { kind: "service" as const, id, before: await storedVersion(state, id) };
  const change = query.purge ? "purge" : "remove";
  await recordChange(state, actor, change, target, () => toTheEnd(() => removeModule(state, id, purge)), noVersion);
  return c.body(null, 204);
}

/** PUT /api/v1/services/{id}/secrets/{name} (`services.secret_set`): set a declared secret, restart (admin). */
export async function secretSet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const id = pathParam(c, "id");
  const name = pathParam(c, "name");
  const bytes = await bodyBytes(c);
  const actor = actorOf(c);
  actor.require(ADMIN);
  const wanted = bodyOf(bytes, SECRET_VALUE, () => ({ value: "" }));
  const row = await toTheEnd(() => setSecret(state, actor, id, name, wanted.value));
  return json(c, view(row));
}

/** DELETE /api/v1/services/{id}/secrets/{name} (`services.secret_unset`): forget a set secret (admin). */
export async function secretUnset(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const id = pathParam(c, "id");
  const name = pathParam(c, "name");
  actor.require(ADMIN);
  const row = await toTheEnd(() => unsetSecret(state, actor, id, name));
  return json(c, view(row));
}

/** The output of a service. */
export interface Logs {
  text: string;
}

/** GET /api/v1/services/{id}/logs?lines= (`services.logs`): the last lines a module or an engine wrote (admin). */
export async function logs(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const id = pathParam(c, "id");
  const query = queryParams(c, LOG_QUERY);
  actorOf(c).require(ADMIN);
  const lines = Math.min(Math.max(query.lines ?? 200, 1), MAX_LOG_LINES);
  const engine = engines.find(id);
  // axum dropped the handler future when the client went away. Readers stop on the request's signal,
  // which kills `journalctl`. `untilAborted` also stops waiting for engines that ignore the signal.
  const signal = c.req.raw.signal;
  if (engine !== null) {
    const out: Logs = { text: await untilAborted(engine.logs(state, lines, { signal }), signal) };
    return json(c, out);
  }
  const row = await store.get(state.db().pool(), id);
  const out: Logs = { text: await untilAborted(runtimeLogs(state, row.manifest, lines, { signal }), signal) };
  return json(c, out);
}

/** Stops waiting for `work` when the client goes away, as axum dropped the handler's future. */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

/** `GET /.well-known/jwks.json`: the public key services verify `X-Omz-Actor` with. */
export async function jwks(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  return json(c, (await signer(state)).jwks());
}

function isMap(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
