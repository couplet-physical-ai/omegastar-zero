//! The authenticator the server runs on every request, the one-minute user cache and the membership lookup.

import {
  ADMIN,
  Actor,
  type AppState,
  type Authenticator,
  compareUtf8,
  type Membership,
  type MembershipLookup,
  OmzError,
  parseUuid,
  setupActor,
} from "../../core/index.ts";
import { LoadingCache } from "./cache.ts";
import { Keycloak } from "./kc.ts";
import { addedCatalog } from "./modules.ts";
import { sessionUser, useKey } from "./store.ts";
import { credential } from "./token.ts";

const USER_TTL_MS = 60_000;
/// Permission levels every module has, from weakest to strongest.
export const LEVELS = ["read", "write", "admin"] as const;
const PHOTO_ATTRIBUTE = "photo_version";

/// What the server keeps of a Keycloak user for a minute, so requests do not each ask Keycloak.
export interface UserInfo {
  email: string;
  name: string;
  enabled: boolean;
  roles: string[];
  photo: boolean;
}

export const USERS = new LoadingCache<UserInfo, AppState>(loadUser, USER_TTL_MS);
/// Group paths per user id, kept as long as [`USERS`] entries.
const GROUPS = new LoadingCache<string[], AppState>(loadGroups, USER_TTL_MS);

/// The signed-in person, as `GET /api/me` returns it (serde field order; `photo_url` is `null` when absent).
export interface Me {
  id: string;
  email: string;
  name: string;
  roles: string[];
  permissions: string[];
  photo_url: string | null;
}

/// `Uuid`'s text: in Rust these ids were parsed `Uuid`s, so every spelling uuid accepts (upper case, simple,
/// braced, URN) names the same user and prints hyphenated lower-case. Anything else stays as it is, lower-cased,
/// and finds no user.
function uuidText(id: string): string {
  const parsed = parseUuid(id);
  return typeof parsed === "string" ? parsed : id.toLowerCase();
}

/// Resolves the [`Actor`] from a session (cookie `omz_session` or `Bearer omz_s_…`),
/// an API key (`Bearer omz_k_…`) or the setup token (`Setup …`, only before setup completes).
export function authenticator(): Authenticator {
  return authenticate;
}

const authenticate: Authenticator = (state, headers) => resolve(state, headers);

export async function resolve(state: AppState, headers: Headers): Promise<Actor> {
  const found = credential(headers);
  switch (found.kind) {
    case "None":
      return Actor.anonymous();
    case "Setup":
      return setupActor(state, headers);
    case "ApiKey": {
      const actor = await keyActor(state, found.token);
      if (actor === undefined) throw OmzError.unauthorized();
      return actor;
    }
    case "Session": {
      const actor = await sessionActor(state, found.token);
      if (actor !== undefined) return actor;
      if (found.source === "Cookie") return Actor.anonymous();
      throw OmzError.unauthorized();
    }
  }
}

export async function sessionActor(state: AppState, token: string): Promise<Actor | undefined> {
  const db = state.dbIfAttached();
  if (db === undefined) return undefined;
  const id = await sessionUser(db.sql, token);
  if (id === undefined) return undefined;
  const info = await liveUser(state, id);
  return info === undefined ? undefined : Actor.user({ id, email: info.email, roles: info.roles });
}

export async function keyActor(state: AppState, token: string): Promise<Actor | undefined> {
  const key = await useKey(state.db().sql, token);
  if (key === undefined) return undefined;
  const owner = await liveUser(state, key.owner);
  if (owner === undefined) return undefined;
  const holder = Actor.user({ id: key.owner, email: owner.email, roles: owner.roles });
  return Actor.apiKey({
    key_id: key.id,
    owner: key.owner,
    scopes: key.scopes.filter((scope) => holder.can(scope)),
  });
}

/// The user when it exists and may sign in.
export async function liveUser(state: AppState, id: string): Promise<UserInfo | undefined> {
  let info: UserInfo;
  try {
    info = await userInfo(state, id);
  } catch (error) {
    if (error instanceof OmzError && error.kind === "not_found") return undefined;
    throw error;
  }
  return info.enabled ? info : undefined;
}

/// The user `id`, from the one-minute cache or from Keycloak.
export function userInfo(state: AppState, id: string): Promise<UserInfo> {
  return USERS.get(uuidText(id), state);
}

async function loadUser(key: string, state: AppState): Promise<UserInfo> {
  const kc = await Keycloak.new(state);
  const user = await kc.getUser(key);
  const name = user.displayName();
  const enabled = user.enabled;
  const roles = actorRoles(await kc.effectiveRoles(key));
  const info: UserInfo = {
    email: user.email,
    name,
    enabled,
    roles,
    photo: Object.hasOwn(user.attributes, PHOTO_ATTRIBUTE),
  };
  return info;
}

/// Drops the cached user `id` (roles, groups, name, photo) after it changes, so `/api/me` shows the change at once.
export function forgetUser(id: string): void {
  USERS.forget(uuidText(id));
  GROUPS.forget(uuidText(id));
}

/// Drops every cached user, after a change that can reach many, such as a role's permissions.
export function forgetUsers(): void {
  USERS.clear();
  GROUPS.clear();
}

/// The lookup the server installs with `AppState.setMembership`.
/// It gives a person's email and Keycloak group paths, each cached for a minute.
export function membership(): MembershipLookup {
  return lookup;
}

const lookup: MembershipLookup = (state, person) => membershipOf(state, person);

async function membershipOf(state: AppState, person: string): Promise<Membership> {
  const email = (await userInfo(state, person)).email;
  const groups = await GROUPS.get(uuidText(person), state);
  return { email, groups };
}

async function loadGroups(key: string, state: AppState): Promise<string[]> {
  const kc = await Keycloak.new(state);
  return (await kc.userGroups(key)).map((group) => group.path);
}

/// Realm roles as actor roles: Keycloak's own bookkeeping roles dropped, sorted, no duplicates.
export function actorRoles(realmRoles: readonly string[]): string[] {
  const roles = realmRoles.filter((role) => !isInternal(role)).toSorted(compareUtf8);
  return roles.filter((role, i) => i === 0 || roles[i - 1] !== role);
}

/// Roles Keycloak creates in every realm, which mean nothing to the server.
export function isInternal(role: string): boolean {
  return role.startsWith("default-roles-") || role === "offline_access" || role === "uma_authorization";
}

/// Every `<module>:<level>` permission of the server's modules, then those of modules added at runtime.
export function catalog(state: AppState): string[] {
  const all = catalogOf(state.modules().map((module) => module.spec.id));
  for (const permission of addedCatalog()) {
    if (!all.includes(permission)) all.push(permission);
  }
  return all;
}

export function catalogOf(ids: Iterable<string>): string[] {
  const out: string[] = [];
  for (const id of ids) for (const level of LEVELS) out.push(`${id}:${level}`);
  return out;
}

/// The catalog permissions `roles` hold: all of them for admins.
export function permissions(roles: readonly string[], known: readonly string[]): string[] {
  const admin = roles.some((role) => role === ADMIN);
  return known.filter((permission) => admin || roles.includes(permission));
}

/// The person behind `actor` with their roles (an API key's scopes) and catalog permissions.
export async function me(state: AppState, actor: Actor): Promise<Me> {
  let id: string;
  let roles: string[];
  const data = actor.data;
  switch (data.kind) {
    case "user":
      id = uuidText(data.id);
      roles = data.roles;
      break;
    case "api_key":
      id = uuidText(data.owner);
      roles = data.scopes;
      break;
    case "anonymous":
    case "setup":
    case "local_root":
      throw OmzError.unauthorized();
  }
  const info = await userInfo(state, id);
  return {
    id,
    email: info.email,
    name: info.name,
    roles: [...roles],
    permissions: permissions(roles, catalog(state)),
    photo_url: info.photo ? `/api/v1/people/${id}/photo` : null,
  };
}
