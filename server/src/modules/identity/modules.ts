//! Permissions of modules added while the server runs, such as service modules: their Keycloak roles,
//! the defaults they add to the built-in roles, and their place in the permission catalog.

import { z } from "zod";

import { type AppState, compareUtf8, F64, sortKeys } from "../../core/index.ts";
import { differences } from "./access.ts";
import { forgetUsers, LEVELS } from "./auth.ts";
import { ignoreConflict, setComposites } from "./bootstrap.ts";
import { Keycloak, upstream } from "./kc.ts";
import { defaultsGiven, forgetDefaults, recordDefaults } from "./role-defaults.ts";

/// Built-in roles a module may add default permissions to.
export const DEFAULT_ROLES = ["member", "guest"] as const;

/// A module's permissions: `<id>:read`, `<id>:write` and `<id>:admin`, then its own ones.
/// The two maps are `BTreeMap`s in Rust: wherever they are iterated, keys go in UTF-8 byte order.
export interface ModuleAccess {
  id: string;
  /// `<id>:<name>` permissions beyond the three levels, with what each allows.
  permissions: Record<string, string>;
  /// `member` or `guest` to the module permissions that role gains.
  defaults: Record<string, string[]>;
}

/// The keys of a `BTreeMap`, in its order.
function sortedKeys(map: Record<string, unknown>): string[] {
  return Object.keys(map).toSorted(compareUtf8);
}

/// `BTreeMap::get`: own keys only, so `constructor` and friends never match.
function lookup<T>(map: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/// `ModuleAccess::roles`: every permission of the module with its description, levels first.
export function roles(access: ModuleAccess): [string, string][] {
  const out: [string, string][] = LEVELS.map((level: string): [string, string] => [
    `${access.id}:${level}`,
    `omz ${access.id}:${level}`,
  ]);
  for (const key of sortedKeys(access.permissions)) {
    out.push([key, lookup(access.permissions, key) ?? ""]);
  }
  return out;
}

/// A copy with both maps in key order, as `ModuleAccess::clone` of the Rust `BTreeMap`s.
function cloneAccess(access: ModuleAccess): ModuleAccess {
  const permissions: Record<string, string> = {};
  for (const key of sortedKeys(access.permissions)) permissions[key] = lookup(access.permissions, key) ?? "";
  const defaults: Record<string, string[]> = {};
  for (const key of sortedKeys(access.defaults)) defaults[key] = [...(lookup(access.defaults, key) ?? [])];
  return { id: access.id, permissions, defaults };
}

/// `ADDED`: the announced modules by id (a `BTreeMap` in Rust; read through [`added`] in key order).
const ADDED = new Map<string, ModuleAccess>();

function added(): ModuleAccess[] {
  return [...ADDED.keys()].toSorted(compareUtf8).map((id) => ADDED.get(id) as ModuleAccess);
}

/// Puts the module's permissions in this server's catalog without asking Keycloak, as at start-up.
export function announce(access: ModuleAccess): void {
  ADDED.set(access.id, cloneAccess(access));
}

/// Takes the module's permissions out of the catalog.
export function withdraw(id: string): void {
  ADDED.delete(id);
}

/// Copies of the announced modules, in id order.
export function announced(): ModuleAccess[] {
  return added().map(cloneAccess);
}

/// Permissions of the announced modules.
export function addedCatalog(): string[] {
  return added().flatMap((access) => roles(access).map(([name]) => name));
}

/// The description an announced module gave `permission`.
export function description(permission: string): string | undefined {
  const colon = permission.indexOf(":");
  if (colon < 0) return undefined;
  const access = ADDED.get(permission.slice(0, colon));
  if (access === undefined) return undefined;
  return lookup(access.permissions, permission);
}

/// Whether a module is built into the server or added while it runs.
export const Origin = { BuiltIn: "BuiltIn", Added: "Added" } as const;
export type Origin = (typeof Origin)[keyof typeof Origin];

function origin(state: AppState, id: string): Origin {
  return state.module(id) !== undefined ? Origin.BuiltIn : Origin.Added;
}

/// Creates the module's roles in Keycloak and deletes the ones it does not declare.
/// The module admin role holds `write`, `read` and the module's own permissions,
/// and the built-in `admin` holds the module admin role.
/// The `member` and `guest` defaults follow the manifest at its first install; a built-in module keeps its own.
/// Then the module joins the catalog. Running it again changes nothing.
///
/// A module's update passes `defaults: false`, which leaves the built-in roles as they are.
/// `admin`, `member` and `guest` gain nothing and lose nothing, so an admin's change to them stays.
export async function registerModule(
  state: AppState,
  access: ModuleAccess,
  options: { defaults?: boolean } = {},
): Promise<void> {
  try {
    await syncModule(state, access, options.defaults ?? true);
  } finally {
    // Roles and grants may have gone, also when a later step failed: every request asks Keycloak again.
    forgetUsers();
  }
}

async function syncModule(state: AppState, access: ModuleAccess, defaults: boolean): Promise<void> {
  const from = origin(state, access.id);
  const kc = await Keycloak.new(state);
  const pool = state.db().sql;
  // Read before the roles are made: on the first v0.3.0 start a module with roles already had its defaults.
  const given = await defaultsGiven(pool, kc);
  const wanted = roles(access);
  for (const [name, text] of wanted) {
    // serde_json maps serialize their keys sorted: description, then name.
    const body = { description: text, name };
    const create = kc.request("POST", kc.url(["roles"])).json(body);
    await ignoreConflict(kc.send(create, "role"));
  }
  const own = `${access.id}:`;
  const names = wanted.map(([name]) => name);
  await deleteRoles(kc, staleRoles(await roleNames(kc), own, names, from));
  const reps = await briefRoles(kc);
  const byName = new Map<string, unknown>();
  for (const rep of reps) {
    if (!isObject(rep)) continue;
    const name = rep["name"];
    if (typeof name !== "string") continue;
    byName.set(name, { id: Object.hasOwn(rep, "id") ? sortKeys(rep["id"]) : null, name });
  }
  const [read, write, admin] = LEVELS.map((level: string) => `${access.id}:${level}`) as [string, string, string];
  await setComposites(kc, write, [read], byName, "keep");
  const held = [read, write, ...sortedKeys(access.permissions)];
  await setComposites(kc, admin, held, byName, "keep");
  if (defaults) await setComposites(kc, "admin", [admin], byName, "keep");
  // Defaults come with the first install only. An update or a restart gives none and takes none.
  if (defaults && from === Origin.Added && !given.includes(access.id)) {
    for (const role of DEFAULT_ROLES) {
      const wantedDefaults = [...(lookup(access.defaults, role) ?? [])];
      await syncOwn(kc, role, own, wantedDefaults, byName);
    }
    await recordDefaults(pool, given, [access.id]);
  }
  announce(access);
}

/// Deletes the module's `<id>:*` roles and takes the module out of the catalog.
/// A built-in module keeps its three levels.
export async function unregisterModule(state: AppState, id: string): Promise<void> {
  const kc = await Keycloak.new(state);
  const own = `${id}:`;
  const doomed = staleRoles(await roleNames(kc), own, [], origin(state, id));
  try {
    await deleteRoles(kc, doomed);
  } finally {
    forgetUsers();
  }
  // The roles went with every grant of them: a new install gives the defaults again.
  await forgetDefaults(state.db().sql, id);
  withdraw(id);
}

async function deleteRoles(kc: Keycloak, names: string[]): Promise<void> {
  for (const name of names) {
    const url = kc.url(["roles", name]);
    await kc.send(kc.request("DELETE", url), "role");
  }
}

/// Roles named `own…` that `keep` leaves out; for a built-in module the three levels always stay.
export function staleRoles(existing: string[], own: string, keep: string[], from: Origin): string[] {
  const level = (name: string): boolean =>
    name.startsWith(own) && (LEVELS as readonly string[]).includes(name.slice(own.length));
  return existing.filter(
    (n) => n.startsWith(own) && !keep.includes(n) && !(from === Origin.BuiltIn && level(n)),
  );
}

async function briefRoles(kc: Keycloak): Promise<unknown[]> {
  const url = kc.url(["roles"]);
  url.searchParams.append("briefRepresentation", "true");
  url.searchParams.append("max", "10000");
  return jsonArray(await kc.getJson<unknown>(url, "role"));
}

async function roleNames(kc: Keycloak): Promise<string[]> {
  const names: string[] = [];
  for (const rep of await briefRoles(kc)) {
    if (isObject(rep) && typeof rep["name"] === "string") names.push(rep["name"]);
  }
  return names;
}

/// Makes the `own`-prefixed composites of `role` exactly `wanted`, leaving its other composites alone.
async function syncOwn(
  kc: Keycloak,
  role: string,
  own: string,
  wanted: string[],
  byName: Map<string, unknown>,
): Promise<void> {
  const url = kc.url(["roles", role, "composites"]);
  const current = jsonArray(await kc.getJson<unknown>(url, "role"));
  const names: string[] = [];
  for (const rep of current) {
    if (isObject(rep) && typeof rep["name"] === "string" && rep["name"].startsWith(own)) names.push(rep["name"]);
  }
  const [add, remove] = differences(names, wanted);
  const adding: unknown[] = [];
  for (const name of add) {
    if (byName.has(name)) adding.push(byName.get(name));
  }
  if (adding.length > 0) {
    await kc.send(kc.request("POST", url).json(adding), "role");
  }
  // Keycloak's representations go back as serde_json re-serializes a parsed `Value`: keys sorted.
  const removing = current
    .filter((rep) => isObject(rep) && typeof rep["name"] === "string" && remove.includes(rep["name"]))
    .map((rep) => sortKeys(rep));
  if (removing.length > 0) {
    await kc.send(kc.request("DELETE", url).json(removing), "role");
  }
}

/// A JSON object (`Value::Object`); core's `F64` and raw big integers are numbers.
function isObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof F64) && !JSON.isRawJSON(value)
  );
}

/// `Vec<Value>` from a Keycloak answer: anything but a JSON array is a decode failure, as reqwest's `json()`.
function jsonArray(value: unknown): unknown[] {
  const parsed = z.array(z.unknown()).safeParse(value);
  if (!parsed.success) throw upstream(parsed.error);
  return parsed.data;
}
