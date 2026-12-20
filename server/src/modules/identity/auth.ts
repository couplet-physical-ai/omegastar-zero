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
import { type KcGroup, Keycloak } from "./kc.ts";
import { forgetRoleGrants, withRoleGrants } from "./key-roles.ts";
import { addedCatalog } from "./modules.ts";
import { FOLLOWS_OWNER, ROLE_GRANTS, sessionUser, useKey } from "./store.ts";
import { credential } from "./token.ts";

/// How long a user is fresh. With [`USER_STALE_MS`], a change made straight in Keycloak (a role, a switched-off
/// account) shows within a minute at most, as in v0.2.5. Changes made through the app drop the user at once.
const USER_TTL_MS = 30_000;
/// How long a user past [`USER_TTL_MS`] is still served while one load refreshes them, so a request rarely waits
/// on Keycloak. A user older than both waits for the load.
const USER_STALE_MS = 30_000;
/// The oldest a cached user or their groups can be when served.
export const USER_MAX_AGE_MS = USER_TTL_MS + USER_STALE_MS;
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

export const USERS = new LoadingCache<UserInfo, AppState>(loadUser, USER_TTL_MS, undefined, USER_STALE_MS);
/// What loading a user's groups needs: the state, and an admin client that the misses of one call share.
interface GroupsLoad {
  state: AppState;
  client: () => Promise<Keycloak>;
}

/// The groups of each user id, kept as long as [`USERS`] entries. Every module reads them through [`userGroups`].
const GROUPS = new LoadingCache<KcGroup[], GroupsLoad>(loadGroups, USER_TTL_MS, undefined, USER_STALE_MS);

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
  // A key without scopes holds what its owner holds now.
  // Any other key holds the scopes it was given that its owner still holds.
  // On a key made on v0.3.0 (marked), a built-in role stands for the permissions it grants,
  // counting only the modules that were there when the key was made.
  // Any other key holds a role's name: as on v0.2.5, that opens nothing.
  let given: string[] = [];
  if (!key.scopes.includes(FOLLOWS_OWNER)) {
    const named = key.scopes.filter((scope) => scope !== ROLE_GRANTS);
    given = key.scopes.includes(ROLE_GRANTS) ? await withRoleGrants(state, named, key.later) : named;
  }
  const scopes = key.scopes.includes(FOLLOWS_OWNER) ? [...owner.roles] : given.filter((scope) => holder.can(scope));
  return Actor.apiKey({ key_id: key.id, owner: key.owner, scopes });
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
  const [user, realmRoles] = await both(kc.getUser(key), kc.effectiveRoles(key));
  const name = user.displayName();
  const enabled = user.enabled;
  const roles = actorRoles(realmRoles);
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
  forgetRoleGrants();
}

/// The lookup the server installs with `AppState.setMembership`.
/// It gives a person's email and Keycloak group paths, each cached for a minute.
export function membership(): MembershipLookup {
  return lookup;
}

const lookup: MembershipLookup = (state, person) => membershipOf(state, person);

async function membershipOf(state: AppState, person: string): Promise<Membership> {
  const [info, groups] = await both(userInfo(state, person), userGroups(state, person));
  return { email: info.email, groups: groups.map((group) => group.path) };
}

/// Both answers, asked at once.
/// A failure is the first one in argument order, as when they were asked one after the other.
async function both<A, B>(first: Promise<A>, second: Promise<B>): Promise<[A, B]> {
  const [a, b] = await Promise.allSettled([first, second]);
  if (a.status === "rejected") throw a.reason;
  if (b.status === "rejected") throw b.reason;
  return [a.value, b.value];
}

/// The Keycloak groups user `id` is a direct member of, from the one-minute cache or from Keycloak.
/// `forgetUser` drops them for every module at once.
export function userGroups(state: AppState, id: string): Promise<KcGroup[]> {
  return GROUPS.get(uuidText(id), { state, client: () => Keycloak.new(state) });
}

/// The groups of each user in `ids`, asked for at once, as [`userGroups`] answers each.
/// The users that are not cached share one admin client.
export function usersGroups(state: AppState, ids: readonly string[]): Promise<PromiseSettledResult<KcGroup[]>[]> {
  let client: Promise<Keycloak> | undefined;
  const load: GroupsLoad = { state, client: () => (client ??= Keycloak.new(state)) };
  return Promise.allSettled(ids.map((id) => GROUPS.get(uuidText(id), load)));
}

/// Keeps `groups` as user `id`'s groups, as if Keycloak had just listed them, for `ttlMs` when given (for tests).
export function rememberGroups(id: string, groups: KcGroup[], ttlMs?: number): void {
  GROUPS.put(uuidText(id), groups, ttlMs);
}

async function loadGroups(key: string, load: GroupsLoad): Promise<KcGroup[]> {
  const kc = await load.client();
  return kc.userGroups(key);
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
