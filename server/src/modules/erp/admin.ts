// Running the ERP: install, turn on and off, status, logs, the role map and people's keys.
// Backups are `services.backup` and `services.restore` of the module `erp`.

import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { OmzError, actorOf, audit, fromValue, jsonBody, pathUuid, queryParams, serde, settings, u32 } from "../../core/index.ts";
import type { Actor, AppState, OmzEnv } from "../../core/index.ts";
import type { Health } from "../../lib/runtime/index.ts";
import { require as requirePermission } from "./api.ts";
import { InstallRequestSchema, health as engineHealth, install, reconfigure, remove, service, setEnabled } from "./engine.ts";
import type { InstallRequest, Switch } from "./engine.ts";
import type { Json } from "./frappe.ts";
import { ADMIN } from "./index.ts";
import { forget, running } from "./keys.ts";
import { ErpError, get } from "./model.ts";
import type { Items } from "./model.ts";
import { PROCESSES, Place } from "./service.ts";
import { HOOK_URL_SETTING, ROLE_MAP_SETTING, URL_SETTING, companyOf as companyRead, load } from "./store.ts";
import type { Company, Engine, Phase } from "./store.ts";
import { Check, byteCompare } from "./writes.ts";
import { asciiLower } from "./docs.ts";

const MAX_LOG_LINES = 2000;
/** The bridge's own user inside the ERP, which the user sync leaves alone. */
const SERVICE_USER = "omz-service@erp.local";

type HonoContext = Context<OmzEnv>;

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/erp/admin", (c) => adminStatus(state, c));
  app.delete("/api/v1/erp/admin", (c) => adminRemove(state, c));
  app.post("/api/v1/erp/admin/install", (c) => adminInstall(state, c));
  app.post("/api/v1/erp/admin/enable", (c) => adminSwitch(state, c, "On"));
  app.post("/api/v1/erp/admin/disable", (c) => adminSwitch(state, c, "Off"));
  app.post("/api/v1/erp/admin/reconfigure", (c) => adminReconfigure(state, c));
  app.get("/api/v1/erp/admin/logs", (c) => adminLogs(state, c));
  app.get("/api/v1/erp/admin/role-map", (c) => adminRoleMapGet(state, c));
  app.put("/api/v1/erp/admin/role-map", (c) => adminRoleMapSet(state, c));
  app.get("/api/v1/erp/admin/keys", (c) => adminKeysList(state, c));
  app.delete("/api/v1/erp/admin/keys/:person", (c) => adminKeysRevoke(state, c));
  app.post("/api/v1/erp/admin/users/sync", (c) => adminUsersSync(state, c));
  return app;
}

/** The ERP as an admin sees it. */
export interface Status {
  phase: Phase;
  enabled: boolean;
  /** `missing`, `stopped`, `starting` or `ready`: what the processes are doing. */
  health: string;
  /** What an installation is doing now. */
  step: string | null;
  error: string | null;
  company: Company | null;
  /** Where people open the ERP's own web interface. */
  desk_url: string | null;
  image: string | null;
  installed_at: string | null;
  /** How many people have an ERP key. */
  people: number;
}

export function healthWord(health: Health): "missing" | "stopped" | "starting" | "ready" {
  switch (health) {
    case "Missing":
      return "missing";
    case "Stopped":
      return "stopped";
    case "Starting":
      return "starting";
    case "Ready":
      return "ready";
  }
  return String(health).toLowerCase() as "missing";
}

/** `company` in serde's field order, with absent fields as null. */
function companyOf(company: Company | null | undefined): Company | null {
  if (company === null || company === undefined) return null;
  return {
    name: company.name,
    abbr: company.abbr ?? null,
    currency: company.currency ?? null,
    country: company.country ?? null,
    timezone: company.timezone ?? null,
  };
}

export function statusOf(engine: Engine, health: Health, people: number): Status {
  return {
    phase: engine.phase,
    enabled: engine.enabled,
    health: healthWord(health),
    step: engine.step ?? null,
    error: engine.error ?? null,
    company: companyOf(engine.company),
    desk_url: engine.url ?? null,
    image: engine.image ?? null,
    installed_at: engine.installed_at ?? null,
    people,
  };
}

async function status(state: AppState): Promise<Status> {
  const engine = await load(state);
  const health: Health = engine.phase === "absent" ? "Missing" : await engineHealth(state, engine);
  const rows = (await state.db().sql.unsafe("SELECT count(*) FROM omz.erp_keys", [])) as unknown as Array<{
    count: string | number | bigint;
  }>;
  return statusOf(engine, health, Number(rows[0]?.count ?? 0));
}

async function note(state: AppState, actor: Actor, action: string, data: Json): Promise<void> {
  await audit.record(state.db().sql, actor, action, "erp", data);
}

async function adminStatus(state: AppState, c: HonoContext): Promise<Response> {
  const actor = actorOf(c);
  requirePermission(actor, ADMIN);
  return c.json(await status(state));
}

async function adminInstall(state: AppState, c: HonoContext): Promise<Response> {
  const actor = actorOf(c);
  const read = await jsonBody(c, InstallRequestSchema);
  const body: InstallRequest = { company: companyRead(read.company) };
  requirePermission(actor, ADMIN);
  const company = body.company.name;
  await install(state, body);
  await note(state, actor, "erp.install", { company });
  return c.json(await status(state), 202);
}

/** `erp.admin_enable` and `erp.admin_disable`. */
async function adminSwitch(state: AppState, c: HonoContext, sw: Switch): Promise<Response> {
  const actor = actorOf(c);
  requirePermission(actor, ADMIN);
  await setEnabled(state, sw);
  await note(state, actor, sw === "On" ? "erp.enable" : "erp.disable", {});
  return c.json(await status(state));
}

async function adminRemove(state: AppState, c: HonoContext): Promise<Response> {
  const actor = actorOf(c);
  requirePermission(actor, ADMIN);
  await remove(state);
  await note(state, actor, "erp.remove", {});
  return c.json(await status(state));
}

/**
 * Addresses `erp.admin_reconfigure` saves first. A field left out stays; an empty one goes back to the default.
 * `url`: where people open the ERP; by default its host under the server's domain, or its own port.
 * `hook_url`: where the ERP sends webhooks; by default the daemon's internal listener at the daemon's address;
 * when that address is not known, set one the ERP's pods can reach. Both `Option`: missing or null is none.
 */
export const AddressesSchema = serde(
  z.object({
    url: z
      .string()
      .nullish()
      .describe("Where people open the ERP. By default its host under the server's domain, or its own port."),
    hook_url: z
      .string()
      .nullish()
      .describe(
        "Where the ERP sends webhooks. By default the daemon's internal listener at the daemon's address;\n" +
          "when that address is not known, set one the ERP's pods can reach.",
      ),
  }),
  { name: "Addresses" },
).describe(
  "Addresses `erp.admin_reconfigure` saves first. A field left out stays; an empty one goes back to the default.",
);
export type Addresses = z.output<typeof AddressesSchema>;

function webAddress(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** The settings to write: a value to save, or null to go back to the default. */
export function addressChanges(body: Addresses): Array<[string, string | null]> {
  const check = new Check();
  const changes: Array<[string, string | null]> = [];
  const fields: Array<[string, string, string | null]> = [
    ["url", URL_SETTING, body.url ?? null],
    ["hook_url", HOOK_URL_SETTING, body.hook_url ?? null],
  ];
  for (const [field, key, given] of fields) {
    if (given === null) continue;
    const value = given.trim();
    if (value === "") {
      changes.push([key, null]);
    } else if (webAddress(value)) {
      changes.push([key, value.replace(/\/+$/, "")]);
    } else {
      check.fail(field, "must be an http or https address");
    }
  }
  check.finish();
  return changes;
}

async function saveAddresses(state: AppState, changes: Array<[string, string | null]>): Promise<void> {
  const pool = state.db().sql;
  for (const [key, value] of changes) {
    if (value === null) {
      await pool.unsafe("DELETE FROM omz.settings WHERE key = $1", [key]);
    } else {
      await settings.set(pool, key, value);
    }
  }
}

async function adminReconfigure(state: AppState, c: HonoContext): Promise<Response> {
  const actor = actorOf(c);
  // `Option<Json<_>>`: no body without a content type.
  const body: Addresses =
    c.req.header("content-type") === undefined ? {} : await jsonBody(c, AddressesSchema);
  requirePermission(actor, ADMIN);
  const changes = addressChanges(body);
  await saveAddresses(state, changes);
  await reconfigure(state);
  await note(state, actor, "erp.reconfigure", { hook_url: body.hook_url ?? null, url: body.url ?? null });
  return c.json(await status(state));
}

/**
 * `process`: one of backend, websocket, worker, scheduler, frontend, db, cache and queue; backend when absent.
 * `lines`: the last this many lines; 200 when absent, at most 2000.
 */
export const LogQuerySchema = serde(
  z.object({
    process: z
      .string()
      .nullish()
      .describe("One of backend, websocket, worker, scheduler, frontend, db, cache and queue; backend when absent."),
    lines: u32().nullish().describe("The last this many lines; 200 when absent, at most 2000."),
  }),
  { name: "LogQuery" },
);
export type LogQuery = z.output<typeof LogQuerySchema>;

export interface Logs {
  process: string;
  text: string;
}

export function process(wanted: string | null): string {
  const trimmed = wanted === null ? "" : wanted.trim();
  const name = trimmed === "" ? "backend" : trimmed;
  const known = PROCESSES.find((each) => each === name);
  if (known === undefined) throw ErpError.field("process", `use one of ${PROCESSES.join(", ")}`);
  return known;
}

async function adminLogs(state: AppState, c: HonoContext): Promise<Response> {
  const actor = actorOf(c);
  const query: LogQuery = queryParams(c, LogQuerySchema);
  requirePermission(actor, ADMIN);
  const name = process(query.process ?? null);
  const lines = Math.min(Math.max(query.lines ?? 200, 1), MAX_LOG_LINES);
  const text = await new Place(state.config()).logs(name, lines, { signal: c.req.raw.signal });
  const logs: Logs = { process: name, text };
  return c.json(logs);
}

/** Which ERP roles each Omegastar Zero permission gives. */
export interface RoleMap {
  roles: Record<string, string[]>;
}

/** `BTreeMap<String, Vec<String>>`: core's reader gives the keys in byte order. */
const RolesSchema = z.record(z.string(), z.array(z.string())).meta({ propertyNames: { type: "string" } });

export const RoleMapSchema = serde(z.object({ roles: RolesSchema }), { name: "RoleMap" }).describe(
  "Which ERP roles each Omegastar Zero permission gives.",
);

/** The permissions a role map may name. */
const MAPPED = ["erp:read", "erp:write", "erp:approve", "erp:admin", "admin"];
/** Roles nobody gets through the map. */
const PROTECTED = ["Administrator", "Guest", "All"];

export function checkedMap(map: RoleMap): void {
  const check = new Check();
  for (const permission of Object.keys(map.roles).toSorted(byteCompare)) {
    const roles = map.roles[permission] ?? [];
    if (!MAPPED.includes(permission)) {
      check.fail(`roles.${permission}`, `map one of ${MAPPED.join(", ")}`);
    } else if (roles.some((role) => PROTECTED.includes(role) || role.trim() === "")) {
      check.fail(`roles.${permission}`, "Administrator, Guest, All and empty names cannot be given");
    }
  }
  check.finish();
}

/** The bridge's role map: `serde_json::from_value::<BTreeMap<String, Vec<String>>>`, its error `Error::Json`. */
export function roleMapFrom(found: Json): Record<string, string[]> {
  try {
    return fromValue(RolesSchema, found);
  } catch (error) {
    throw ErpError.fromCore(OmzError.json(error));
  }
}

async function adminRoleMapGet(state: AppState, c: HonoContext): Promise<Response> {
  const actor = actorOf(c);
  requirePermission(actor, ADMIN);
  const engine = await running(state);
  const frappe = await service(state, engine);
  const found = await frappe.call("omz_bridge.api.role_map", {});
  const map: RoleMap = { roles: roleMapFrom(found) };
  return c.json(map);
}

async function adminRoleMapSet(state: AppState, c: HonoContext): Promise<Response> {
  const actor = actorOf(c);
  const body: RoleMap = await jsonBody(c, RoleMapSchema);
  requirePermission(actor, ADMIN);
  checkedMap(body);
  await running(state);
  await settings.set(state.db().sql, ROLE_MAP_SETTING, body.roles);
  await reconfigure(state);
  await state.db().sql.unsafe("UPDATE omz.erp_keys SET permissions = '{}'", []);
  await note(state, actor, "erp.role_map_set", { roles: body.roles });
  return c.json(body);
}

/** A person's ERP key, without the key. */
export interface Key {
  person_id: string;
  email: string | null;
  name: string | null;
  /** Their user in the ERP. */
  user: string;
  permissions: string[];
  roles: string[];
  updated_at: string;
}

async function adminKeysList(state: AppState, c: HonoContext): Promise<Response> {
  const actor = actorOf(c);
  requirePermission(actor, ADMIN);
  const rows = (await state
    .db()
    .sql
    .unsafe(
      "SELECT k.person_id, p.email, p.name, k.erp_user, k.permissions, k.roles, k.updated_at " +
        "FROM omz.erp_keys k LEFT JOIN omz.people p ON p.id = k.person_id ORDER BY k.erp_user",
      [],
    )) as unknown as Array<{
    person_id: string;
    email: string | null;
    name: string | null;
    erp_user: string;
    permissions: string[];
    roles: string[];
    updated_at: string;
  }>;
  const items: Key[] = rows.map((row) => ({
    person_id: row.person_id,
    email: row.email,
    name: row.name,
    user: row.erp_user,
    permissions: row.permissions,
    roles: row.roles,
    updated_at: row.updated_at,
  }));
  const page: Items<Key> = { items, next_cursor: null };
  return c.json(page);
}

async function adminKeysRevoke(state: AppState, c: HonoContext): Promise<Response> {
  const actor = actorOf(c);
  const person = pathUuid(c, "person");
  requirePermission(actor, ADMIN);
  const engine = await running(state);
  const user = await forget(state, person);
  if (user === null) throw ErpError.fromCore(OmzError.notFound("ERP key"));
  const frappe = await service(state, engine);
  await frappe.call("omz_bridge.api.revoke", { email: user });
  await note(state, actor, "erp.key_revoked", { person, user });
  return c.body(null, 204);
}

export interface Synced {
  /** ERP users turned off because no active person has their email. */
  disabled: string[];
  /** ERP users that still belong to an active person. */
  kept: number;
}

/** The ERP users to turn off: enabled ones whose email no active person has. */
function userField(user: Json, key: string): Json | undefined {
  return get(user, key);
}

export function toDisable(users: readonly Json[], active: readonly string[]): string[] {
  const found: string[] = [];
  for (const user of users) {
    if (userField(user, "enabled") !== true) continue;
    const email = userField(user, "user");
    if (typeof email !== "string") continue;
    if (active.some((a) => asciiLower(a) === asciiLower(email))) continue;
    if (asciiLower(email) === asciiLower(SERVICE_USER)) continue;
    found.push(email);
  }
  return found;
}

async function adminUsersSync(state: AppState, c: HonoContext): Promise<Response> {
  const actor = actorOf(c);
  requirePermission(actor, ADMIN);
  const engine = await running(state);
  const frappe = await service(state, engine);
  const found = await frappe.call("omz_bridge.api.users", {});
  const users: Json[] = Array.isArray(found) ? found : [];
  const pool = state.db().sql;
  const people = (await pool.unsafe("SELECT email FROM omz.people WHERE active", [])) as unknown as Array<{
    email: string;
  }>;
  const disabled = toDisable(
    users,
    people.map((row) => row.email),
  );
  for (const email of disabled) {
    await frappe.call("omz_bridge.api.set_enabled", { email, enabled: 0 });
    await state.db().sql.unsafe("DELETE FROM omz.erp_keys WHERE lower(erp_user) = lower($1)", [email]);
  }
  await note(state, actor, "erp.users_synced", { disabled });
  const synced: Synced = { disabled, kept: Math.max(users.length - disabled.length, 0) };
  return c.json(synced);
}
