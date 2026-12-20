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
  emptyOpenApi,
  logger,
  mergeOpenApi,
  type ModuleSpec,
  type ModuleState,
  type OmzEnv,
  type OpenApi,
  parseJsonLossless,
} from "../../core/index.ts";
import { announce as identityAnnounce, registerModule } from "../identity/index.ts";
import { backup, backupDelete, backupsList, restore } from "./backup.ts";
import { openapi as operations } from "./document.ts";
import { dispatch } from "./events.ts";
import { catalog, get, install, jwks, list, logs, remove, secretSet, secretUnset, setEnabled, update } from "./http.ts";
import {
  checkAll,
  followCatalog,
  JWKS_PATH,
  moduleAccess,
  notifySend,
  setEnabled as installSetEnabled,
} from "./install.ts";
import { MIGRATOR } from "./migrations/index.ts";
import { parse as parseOpenApi } from "./openapi.ts";
import { ui } from "./proxy.ts";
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

function listed(row: store.Row): Listed {
  return { id: row.id, name: row.manifest.name, enabled: row.enabled };
}

/** The installed service modules, for `GET /api/modules`; empty before setup or while the host is off. */
export async function modules(state: AppState): Promise<Listed[]> {
  const db = state.dbIfAttached();
  if (db === undefined) return [];
  try {
    return (await store.all(db.pool())).map(listed);
  } catch (error) {
    log.debug("service modules left out of the module list", { error });
    return [];
  }
}

/** Whether `id` is an installed service module. */
export async function isService(state: AppState, id: string): Promise<boolean> {
  const db = state.dbIfAttached();
  if (db === undefined) return false;
  try {
    return (await store.find(db.pool(), id)) !== null;
  } catch {
    return false;
  }
}

/**
 * Each enabled module's stored document as last read: its text, and what it parsed to (`null` when it does not fit).
 * A document is parsed again only when its text changed, since the merged description is read on every MCP call.
 */
const DESCRIBED = new Map<string, { text: string; doc: OpenApi | null }>();

/** The operations of every enabled service module, for `/api/openapi.json`. */
export async function openapi(state: AppState): Promise<OpenApi> {
  const merged = emptyOpenApi();
  const db = state.dbIfAttached();
  if (db === undefined) return merged;
  if (state.module(ID)?.isEnabled() !== true) return merged;
  let rows: store.Described[];
  try {
    rows = await store.described(db.pool());
  } catch (error) {
    log.debug("service operations left out of the API description", { error });
    return merged;
  }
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
  return merged;
}

/**
 * Starts the background work.
 * Permissions of installed modules join the catalog at once, health checks run every 30 seconds
 * and events go out every 5. The modules' roles and grants are made again in the background.
 */
export function start(state: AppState): void {
  void watch(state);
  void registerInstalled(state).catch((error: unknown) => log.warn("module grants not restored", { error }));
}

/// How long the start waits between attempts while Keycloak cannot be reached, and how many it makes.
const GRANT_RETRY_MS = 30_000;
const GRANT_ATTEMPTS = 20;

/**
 * At start, every installed module gets its roles and default grants again, and `notify:send` too.
 * v0.2.5 lost these grants at each restart; a server upgraded from it gets them back here.
 * Registering is idempotent.
 * While Keycloak cannot be reached, the start tries again for a while.
 * Tests that compose other modules only have no access module, and so nothing to grant.
 */
export async function registerInstalled(state: AppState): Promise<void> {
  const db = state.dbIfAttached();
  // Before setup there is no database, and no module is installed.
  if (state.module("access") === undefined || db === undefined) return;
  const rows = await store.all(db.pool());
  if (rows.length === 0) return;
  let left = [notifySend(), ...rows.map((row) => moduleAccess(row.manifest))];
  for (let attempt = 1; left.length > 0; attempt += 1) {
    const failed: typeof left = [];
    for (const access of left) {
      try {
        await registerModule(state, access);
      } catch (error) {
        failed.push(access);
        if (attempt === GRANT_ATTEMPTS) log.warn("cannot restore a module's grants", { id: access.id, error });
      }
    }
    left = failed;
    if (left.length === 0 || attempt === GRANT_ATTEMPTS) return;
    await sleep(GRANT_RETRY_MS);
  }
}

async function watch(state: AppState): Promise<void> {
  try {
    await followCatalog(state);
  } catch (error) {
    log.debug("add-on pins not checked", { error });
  }
  let checked: number | null = null;
  for (;;) {
    let health: Health = "skip";
    if (checked === null || performance.now() - checked >= CHECK_EVERY_MS) {
      checked = performance.now();
      health = "check";
    }
    await tick(state, health);
    await sleep(EVENTS_EVERY_MS);
  }
}

type Health = "check" | "skip";

async function tick(state: AppState, health: Health): Promise<void> {
  const announced = await settle(() => announce(state));
  const checkedOk = health === "check" ? await settle(() => checkAll(state)) : null;
  const sent = await settle(() => dispatch(state));
  for (const error of [announced, checkedOk, sent]) {
    if (error !== null) log.debug("service background work skipped", { error });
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
  const rows = await store.all(state.db().pool());
  if (rows.length > 0) identityAnnounce(notifySend());
  for (const row of rows) identityAnnounce(moduleAccess(row.manifest));
}

/** Turns a service module on or off from `PATCH /api/modules/<id>`. */
export async function setState(state: AppState, id: string, wanted: ModuleState): Promise<Listed> {
  return listed(await installSetEnabled(state, id, wanted));
}
