//! Service modules, written in any language, run next to the server and join it as first-class modules.
//! Each one is an image on K3s or a single binary under systemd, described by `omz-module.json`.
//! The server gives it a port, a schema, secrets, an account and permissions.
//! Its API and UI go through the server's proxy with a signed `X-Omz-Actor` token,
//! and its operations join `/api/openapi.json`.
//!
//! Handlers live in `./http.ts`, `./backup.ts` and `./proxy.ts`. They take `(c, state)`.
//! `routes` registers them in order. The server composes routes as axum did, using matchit's precedence.
//! An unregistered method returns 405 with axum's `Allow` (`server/compose.ts`).

import { type Context, Hono } from "hono";

import {
  type AppState,
  type Db,
  emptyOpenApi,
  jsonParam,
  logger,
  mergeOpenApi,
  type ModuleSpec,
  type ModuleState,
  newId,
  type OmzEnv,
  OmzError,
  type OpenApi,
  parseJsonLossless,
} from "../../core/index.ts";
import { announce as identityAnnounce } from "../identity/index.ts";
import { backup, backupDelete, backupsList, restore } from "./backup.ts";
import { newerPin } from "./catalog.ts";
import type { ChangeRecord } from "./changes.ts";
import { openapi as operations } from "./document.ts";
import { dispatch } from "./events.ts";
import { catalog, get, install, jwks, list, logs, remove, secretSet, secretUnset, setEnabled, update } from "./http.ts";
import {
  checkAll,
  defaultInstallBody,
  failInterrupted,
  JWKS_PATH,
  moduleAccess,
  notifySend,
  setEnabled as installSetEnabled,
  update as updateModule,
} from "./install.ts";
import { NEW_BUILT_INS } from "./manifest.ts";
import { MIGRATOR } from "./migrations/index.ts";
import { parse as parseOpenApi } from "./openapi.ts";
import { hostingEnabled, ui } from "./proxy.ts";
import * as store from "./store.ts";

export { type Backup } from "./backup.ts";
export { ADDONS, type Addon, type CatalogEntry } from "./catalog.ts";
export { Access } from "./database.ts";
export type { Catalog, ServiceList, ServiceView } from "./http.ts";
export { type InstallBody, internalAddrs, internalUrl, JWKS_PATH, podUrl, Purge } from "./install.ts";
export { MANIFEST_FILE, Manifest } from "./manifest.ts";
export { ACTOR_HEADER, api as proxy } from "./proxy.ts";
export { ensureSecret, putSecret, secret, Source, type Status } from "./store.ts";
export { type Claims, ISSUER, LIFETIME } from "./token.ts";
export * as engines from "./engines.ts";
export type { Engine, EngineProblem, OwnBackup } from "./engines.ts";
export * as manifest from "./manifest.ts";

const log = logger("omz_services");

/** The module id of the service host, also the prefix of its permissions. */
export const ID = "services";
const CHECK_EVERY_MS = 30_000;
const EVENTS_EVERY_MS = 5_000;

export { MIGRATOR };

/**
 * Marks a request the MCP server makes for an agent, so services see `actor_type: "agent"`.
 * The MCP server dispatches in-process with `app.request(url, init, { agentCall: true })`; it can also use
 * `app.fetch(request, { agentCall: true })`.
 * Hono receives the flag in its env, which [`isAgentCall`] reads.
 */
export const AgentCall = Symbol.for("omz.agentCall");

/** Whether this request is one the MCP server makes for an agent (`request.extensions().get::<AgentCall>()`). */
export function isAgentCall(c: Context<OmzEnv>): boolean {
  return (c.env as { agentCall?: boolean } | undefined)?.agentCall === true;
}

export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "Service modules",
    defaultEnabled: true,
    migrations: MIGRATOR,
    routes,
    openapi: operations,
  };
}

type Handler = (c: Context<OmzEnv>) => Promise<Response>;

/** The routes in registration order. `/modules/{id}/ui/{*rest}` takes any method and a non-empty rest. */
export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  const on = (handler: (c: Context<OmzEnv>, state: AppState) => Promise<Response>): Handler => {
    return (c) => handler(c, state);
  };
  app.get("/api/v1/services", on(list));
  app.post("/api/v1/services", on(install));
  app.get("/api/v1/services/catalog", on(catalog));
  app.get("/api/v1/services/backups", on(backupsList));
  app.get("/api/v1/services/:id", on(get));
  app.put("/api/v1/services/:id", on(update));
  app.patch("/api/v1/services/:id", on(setEnabled));
  app.delete("/api/v1/services/:id", on(remove));
  app.get("/api/v1/services/:id/logs", on(logs));
  app.post("/api/v1/services/:id/backups", on(backup));
  app.delete("/api/v1/services/:id/backups/:file", on(backupDelete));
  app.post("/api/v1/services/:id/restore", on(restore));
  app.put("/api/v1/services/:id/secrets/:name", on(secretSet));
  app.delete("/api/v1/services/:id/secrets/:name", on(secretUnset));
  app.get(JWKS_PATH, on(jwks));
  app.all("/modules/:id/ui/:rest{.+}", on(ui));
  return app;
}

/** A service module in the server's module list. */
export interface Listed {
  id: string;
  name: string;
  enabled: boolean;
}

function listed(row: store.Lean): Listed {
  return { id: row.id, name: row.manifest.name, enabled: row.enabled };
}

/** The installed service modules, for `GET /api/modules`; empty before setup or while the host is off. */
export async function modules(state: AppState): Promise<Listed[]> {
  const db = state.dbIfAttached();
  if (db === undefined) return [];
  try {
    return (await store.lean(db.pool())).map(listed);
  } catch (error) {
    log.debug("service modules left out of the module list", { error });
    return [];
  }
}

/**
 * The built-in modules new in v0.3.0 that stay dormant on this server: those a service module installed on v0.2.5
 * holds the id of. Read before the migrations run, from the rows v0.2.5 left; none when they cannot be read,
 * as on a new server.
 */
export async function dormantBuiltIns(db: Db): Promise<string[]> {
  try {
    const rows = await db.pool().unsafe("SELECT id FROM omz.services_modules");
    const ids = new Set(rows.map((row) => String(row["id"])));
    return NEW_BUILT_INS.filter((id) => ids.has(id));
  } catch (error) {
    log.debug("no built-in module is dormant", { error });
    return [];
  }
}

/** Whether `id` is an installed service module. */
export async function isService(state: AppState, id: string): Promise<boolean> {
  const db = state.dbIfAttached();
  if (db === undefined) return false;
  try {
    return (await store.route(db.pool(), id)) !== null;
  } catch {
    return false;
  }
}

/**
 * Each enabled module's stored document as last read: its text, and what it parsed to (`null` when it does not fit).
 * A document is parsed again only when its text changed, since the merged description is read on every MCP call.
 */
const DESCRIBED = new Map<string, { text: string; doc: OpenApi | null }>();

/**
 * The last merged document and the rows it was built from.
 * While the rows keep their ids, order and texts, the same object is answered again,
 * so the MCP module serializes it once instead of on every call.
 */
let MERGED: { rows: readonly store.Described[]; doc: OpenApi } | undefined;

/** Whether two lists of stored documents hold the same ids in the same order, each with the same text. */
function sameRows(a: readonly store.Described[], b: readonly store.Described[]): boolean {
  return a.length === b.length && a.every((row, index) => row.id === b[index]?.id && row.text === b[index]?.text);
}

/**
 * The operations of every enabled service module, for `/api/openapi.json`.
 * The answer is the same object while no stored document changed, so callers must not change it.
 */
export async function openapi(state: AppState): Promise<OpenApi> {
  const db = state.dbIfAttached();
  if (db === undefined) return emptyOpenApi();
  if (state.module(ID)?.isEnabled() !== true) return emptyOpenApi();
  let rows: store.Described[];
  try {
    rows = await store.described(db.pool());
  } catch (error) {
    log.debug("service operations left out of the API description", { error });
    return emptyOpenApi();
  }
  if (MERGED !== undefined && sameRows(MERGED.rows, rows)) return MERGED.doc;
  const merged = emptyOpenApi();
  for (const { id, text } of rows) {
    let known = DESCRIBED.get(id);
    if (known?.text !== text) {
      const parsed = parseOpenApi(parseJsonLossless(text));
      known = { text, doc: parsed.ok ? parsed.value : null };
      DESCRIBED.set(id, known);
    }
    // `mergeOpenApi` copies what it takes, so the parsed document stays as it was.
    if (known.doc !== null) mergeOpenApi(merged, known.doc);
  }
  const present = new Set(rows.map((row) => row.id));
  for (const id of DESCRIBED.keys()) {
    if (!present.has(id)) DESCRIBED.delete(id);
  }
  MERGED = { rows, doc: merged };
  return merged;
}

/**
 * Starts the background work.
 * Permissions of installed modules join the catalog at once, health checks run every 30 seconds
 * and events go out every 5. Add-ons follow the catalog on their own ([`followCatalog`]).
 * All of it ends when the server drains.
 * A start grants nothing: a module's default grants are made when it is installed or updated.
 * So a grant an admin took away stays away at every start, and so does one v0.2.5 dropped at its own restarts.
 */
export function start(state: AppState): void {
  void watch(state);
}

async function watch(state: AppState): Promise<void> {
  // A change the last run of the server did not finish shows as failed first; tried again each round until it works.
  const markInterrupted = async (): Promise<void> => {
    await failInterrupted(state);
  };
  let interrupted = await settle(markInterrupted);
  void followCatalog(state);
  // Health checks and events run apart, so neither waits for the other's slow module.
  void checkHealth(state);
  while (!state.draining().aborted) {
    if (interrupted !== null) interrupted = await settle(markInterrupted);
    await eventsRound(state);
    await sleep(EVENTS_EVERY_MS);
  }
}

async function checkHealth(state: AppState): Promise<void> {
  while (!state.draining().aborted) {
    await healthRound(state);
    await sleep(CHECK_EVERY_MS);
  }
}

/**
 * Checks the health of every enabled module.
 * While the host module is off (`PATCH /api/modules/services`), its modules get no health checks.
 */
export async function healthRound(state: AppState): Promise<void> {
  if (!hostingEnabled(state)) return;
  const error = await settle(() => checkAll(state));
  if (error !== null) log.debug("service background work skipped", { error });
}

/**
 * Puts the modules' permissions in the catalog and sends the modules their events.
 * While the host module is off, its modules get no events; they wait at their position until it is on.
 */
export async function eventsRound(state: AppState): Promise<void> {
  const announced = await settle(() => announce(state));
  const sent = hostingEnabled(state) ? await settle(() => dispatch(state)) : null;
  for (const error of [announced, sent]) {
    if (error !== null) log.debug("service background work skipped", { error });
  }
}

/**
 * Moves every enabled add-on installed from an older catalog image to the image the catalog pins now,
 * as an update with no body does. A server upgrade brings its add-ons along this way.
 * It runs once the host is on, apart from the rounds: an image pull and a pod restart delay no other
 * module's health checks or events.
 */
export async function followCatalog(state: AppState): Promise<void> {
  while (!hostingEnabled(state)) {
    if (state.draining().aborted) return;
    await sleep(EVENTS_EVERY_MS);
  }
  let rows: store.Lean[];
  try {
    rows = await store.lean(state.db().pool());
  } catch (error) {
    log.debug("add-on pins not checked", { error });
    return;
  }
  for (const row of rows) {
    if (row.source.kind !== "image" || !row.enabled || newerPin(row.source.value) === null) continue;
    await moveToPin(state, row);
  }
}

/**
 * Updates `row` to its catalog pin. The audit log records it as `modules.update` with the data a person's
 * update gets (changes.ts), made by the server itself: `actor_kind` `system` and no person.
 */
async function moveToPin(state: AppState, row: store.Lean): Promise<void> {
  let record: ChangeRecord;
  try {
    const moved = await updateModule(state, row.id, defaultInstallBody());
    record = { kind: "service", version: moved.manifest.version, outcome: "ok" };
  } catch (error) {
    const failed = OmzError.from(error);
    record = { kind: "service", version: row.manifest.version, outcome: "failed", error: failed.body().error.code };
    log.warn("moving an add-on to its pinned image failed", { module: row.id, error: failed.message });
  }
  try {
    const pool = state.db().pool();
    await pool.unsafe(
      "INSERT INTO omz.audit_log (id, actor_kind, actor_id, action, target, data) " +
        "VALUES ($1, 'system', NULL, 'modules.update', $2, $3)",
      [newId(), `module:${row.id}`, jsonParam(pool, record)],
    );
  } catch (error) {
    log.warn("a module change is missing from the audit log", { module: row.id, change: "update", error });
  }
}

/** Runs `work`; its error, or `null` when it succeeded. */
async function settle(work: () => Promise<void>): Promise<unknown> {
  try {
    await work();
    return null;
  } catch (error) {
    return error ?? new Error("failed");
  }
}

/** A sleep that does not keep the process alive on its own. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as { unref?: () => void }).unref?.();
  });
}

/** Puts the permissions of every installed module, and `notify:send`, in identity's catalog. */
export async function announce(state: AppState): Promise<void> {
  const rows = await store.lean(state.db().pool());
  if (rows.length > 0) identityAnnounce(notifySend());
  for (const row of rows) identityAnnounce(moduleAccess(row.manifest));
}

/** Turns a service module on or off from `PATCH /api/modules/<id>`. */
export async function setState(state: AppState, id: string, wanted: ModuleState): Promise<Listed> {
  return listed(await installSetEnabled(state, id, wanted));
}
