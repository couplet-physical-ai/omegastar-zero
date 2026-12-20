// Roles, permissions, users and groups in the Access API.

import type { Context } from "hono";
import { z } from "zod";

import {
  type Actor,
  type AppState,
  type OmzEnv,
  OmzError,
  actorOf,
  audit,
  compareUtf8,
  jsonBody,
  pathParam,
  pathUuid,
  pathUuids,
  queryParams,
  serde,
  u32,
  uuid,
} from "../../core/index.ts";
import {
  LEVELS,
  actorRoles,
  catalog,
  forgetUser,
  forgetUsers,
  isInternal,
  permissions,
} from "./auth.ts";
import { BUILTIN_ROLES, CUSTOM_ATTRIBUTE } from "./bootstrap.ts";
import type { Items } from "./http.ts";
import { type KcGroup, type KcUser, Keycloak, sortedValue } from "./kc.ts";
import { description } from "./modules.ts";
import { rolesGranted } from "./notices.ts";

// Wire decoding shared with security.ts

/// A `Uuid` in JSON: any form `Uuid::parse_str` accepts; core's `uuid()` hands it on as `Uuid` displays it.
export function uuidField() {
  return uuid();
}

const READ = "access:read";
const ADMIN = "access:admin";
/// Group names are directory data: whoever reads People may list them, e.g. to pick approvers.
const PEOPLE_READ = "people:read";
const MEMBER = "member";
const DEFAULT_PAGE = 50;
const MAX_PAGE = 200;

export interface PermissionView {
  /// `<module>:<level>`, such as `people:write`.
  id: string;
  module: string;
  level: string;
  /// What a module's own permission allows; absent for the levels.
  description?: string;
}

/// `builtin`: `admin`, `member` or `guest`; `permission`: one `<module>:<level>` permission;
/// `custom`: a named set of permissions made by an admin.
export type RoleKind = "builtin" | "permission" | "custom";

export const RoleKind = {
  Builtin: "builtin",
  Permission: "permission",
  Custom: "custom",
} as const satisfies Record<string, RoleKind>;

export interface RoleView {
  name: string;
  description: string;
  kind: RoleKind;
  /// Every permission the role grants, implied levels included.
  permissions: string[];
}

export const NewRoleSchema = serde(
  z.object({
    name: z.string(),
    // `#[serde(default)]` on a field: utoipa wrote no `default`; a `type` in the meta writes only itself.
    description: z.string().default("").meta({ type: "string" }),
    permissions: z.array(z.string()),
  }),
  { name: "NewRole" },
);
export type NewRole = z.output<typeof NewRoleSchema>;

export const RolePatchSchema = serde(
  z.object({
    description: z
      .string()
      .optional()
      .describe("New description; unchanged when absent.")
      .meta({ type: ["string", "null"] }),
    permissions: z.array(z.string()).describe("The permissions the role grants from now on."),
  }),
  { name: "RolePatch" },
);
export type RolePatch = z.output<typeof RolePatchSchema>;

export interface GroupRoles {
  /// Roles the group grants its members.
  roles: string[];
  /// Every permission those roles grant.
  permissions: string[];
}

export interface UserRoles {
  /// Roles granted to the user directly.
  roles: string[];
  /// Every permission those roles grant.
  permissions: string[];
}

export const SetRolesSchema = serde(z.object({ roles: z.array(z.string()) }), { name: "SetRoles" });
export type SetRoles = z.output<typeof SetRolesSchema>;

export const NewGroupSchema = serde(
  z.object({
    name: z.string(),
    parent_id: uuidField().optional().meta({ type: ["string", "null"] }),
  }),
  { name: "NewGroup" },
);
export type NewGroup = z.output<typeof NewGroupSchema>;

export interface UserView {
  id: string;
  email: string;
  name: string;
  enabled: boolean;
}

/// `impl From<KcUser> for UserView`.
export function userViewFrom(user: KcUser): UserView {
  return { id: user.id, email: user.email, name: user.displayName(), enabled: user.enabled };
}

export const UserQuerySchema = serde(
  z.object({
    search: z.string().optional().describe("Matches email, name or username"),
    first: u32().optional().describe("Offset of the first user"),
    max: u32().optional().describe("Page size, 50 by default and 200 at most"),
  }),
  { name: "UserQuery" },
);
export type UserQuery = z.output<typeof UserQuerySchema>;

/// `Items::all`: every item, no next page.
function all<T>(items: T[]): Items<T> {
  return { items, next_cursor: null };
}

// Handlers

/// GET /api/v1/access/permissions (access.permissions)
export const listPermissions = (state: AppState) => async (c: Context<OmzEnv>) => {
  const actor = actorOf(c);
  actor.require(READ);
  const views: PermissionView[] = [];
  for (const id of catalog(state)) {
    const split = splitOnce(id, ":");
    if (split === undefined) continue;
    const view: PermissionView = { id, module: split[0], level: split[1] };
    const text = description(id) ?? "";
    if (text !== "") view.description = text;
    views.push(view);
  }
  return c.json(all(views), 200);
};

/// GET /api/v1/access/roles (access.roles_list)
export const listRoles = (state: AppState) => async (c: Context<OmzEnv>) => {
  const actor = actorOf(c);
  actor.require(READ);
  const kc = await Keycloak.new(state);
  const known = catalog(state);
  const url = kc.url(["roles"]);
  url.searchParams.append("briefRepresentation", "false");
  url.searchParams.append("max", "10000");
  const reps = await kc.getJson<unknown[]>(url, "role");
  const roles: RoleView[] = [];
  for (const rep of reps) {
    const name = stringField(rep, "name");
    if (name === undefined) continue;
    const kind = roleKind(name, known);
    if (kind !== undefined) {
      roles.push(await roleView(kc, rep, name, kind, known));
    }
  }
  roles.sort((a, b) => compareUtf8(a.name, b.name));
  return c.json(all(roles), 200);
};

async function roleView(
  kc: Keycloak,
  rep: unknown,
  name: string,
  kind: RoleKind,
  known: string[],
): Promise<RoleView> {
  let granted: string[];
  if (kind === "permission") {
    granted = [name];
  } else {
    const url = kc.url(["roles", name, "composites"]);
    const composites = await kc.getJson<unknown[]>(url, "role");
    granted = composites.flatMap((c) => {
      const n = stringField(c, "name");
      return n === undefined ? [] : [n];
    });
  }
  return {
    name,
    description: stringField(rep, "description") ?? "",
    kind,
    permissions: implied(granted, known),
  };
}

/// What the Access API shows a realm role as; `undefined` hides Keycloak's own roles.
export function roleKind(name: string, known: readonly string[]): RoleKind | undefined {
  if (isInternal(name)) return undefined;
  if ((BUILTIN_ROLES as readonly string[]).includes(name)) return "builtin";
  if (known.some((p) => p === name)) return "permission";
  return "custom";
}

/// Catalog permissions `granted` implies: each one itself, and a module's `admin` includes its own
/// permissions (such as `procure:approve`) and `write`, which includes `read`.
export function implied(granted: readonly string[], known: readonly string[]): string[] {
  return known.filter((permission) => {
    const split = splitOnce(permission, ":");
    if (split === undefined) return false;
    const [module, level] = split;
    return granted.some((g) => {
      if (g === permission) return true;
      const own = splitOnce(g, ":");
      if (own === undefined) return false;
      const [m, l] = own;
      if (m !== module) return false;
      const need = rank(level);
      if (need !== undefined) {
        const have = rank(l);
        return have !== undefined && have >= need;
      }
      return l === "admin";
    });
  });
}

/// The position of `level` in [`LEVELS`].
function rank(level: string): number | undefined {
  const index = (LEVELS as readonly string[]).indexOf(level);
  return index < 0 ? undefined : index;
}

/// POST /api/v1/access/roles (access.roles_create)
export const createRole = (state: AppState) => async (c: Context<OmzEnv>) => {
  const role: NewRole = await jsonBody(c, NewRoleSchema);
  const actor = actorOf(c);
  actor.require(ADMIN);
  const known = catalog(state);
  checkRole(role.name, role.permissions, known);
  const kc = await Keycloak.new(state);
  // serde_json without `preserve_order` writes object keys sorted.
  const rep = {
    attributes: { [CUSTOM_ATTRIBUTE]: ["true"] },
    description: role.description,
    name: role.name,
  };
  await kc.send(kc.request("POST", kc.url(["roles"])).json(rep), "role");
  await changeComposites(kc, role.name, role.permissions, "POST");
  await record(state, actor, "access.role.create", role.name, { permissions: role.permissions });
  const view: RoleView = {
    name: role.name,
    description: role.description,
    kind: "custom",
    permissions: implied(role.permissions, known),
  };
  return c.json(view, 201);
};

/// A custom role name is lowercase letters, digits, `-`, `_` and `.`, and is not a role the server keeps.
export function checkRole(name: string, granted: readonly string[], known: readonly string[]): void {
  const length = Buffer.byteLength(name, "utf8");
  const wellFormed = length >= 1 && length <= 63 && /^[a-z0-9._-]*$/.test(name);
  if (!wellFormed) {
    throw OmzError.field(
      "invalid_role_name",
      "name",
      "Use 1 to 63 lowercase letters, digits, -, _ or .",
    );
  }
  if (roleKind(name, known) !== "custom") {
    throw OmzError.field("invalid_role_name", "name", `${name} is a built-in role or permission`);
  }
  checkPermissions(granted, known);
}

function checkPermissions(granted: readonly string[], known: readonly string[]): void {
  const unknown = granted.find((p) => !known.includes(p));
  if (unknown !== undefined) {
    throw OmzError.field("unknown_permission", "permissions", `${unknown} is not a permission`);
  }
}

/// Keycloak's own roles cannot be granted through the Access API.
function checkGrantable(roles: readonly string[]): void {
  const internal = roles.find((r) => isInternal(r));
  if (internal !== undefined) {
    throw OmzError.field("invalid_role", "roles", `${internal} cannot be granted`);
  }
}

/// Adds (`POST`) or removes (`DELETE`) permission roles in the composite role `role`.
async function changeComposites(
  kc: Keycloak,
  role: string,
  names: readonly string[],
  change: "POST" | "DELETE",
): Promise<void> {
  if (names.length === 0) return;
  const reps = await kc.roleReps([...names]);
  const url = kc.url(["roles", role, "composites"]);
  await kc.send(kc.request(change, url).json(reps), "role");
}

/// PUT /api/v1/access/roles/{name} (access.role_update)
export const updateRole = (state: AppState) => async (c: Context<OmzEnv>) => {
  const name = pathParam(c, "name");
  const patch: RolePatch = await jsonBody(c, RolePatchSchema);
  const actor = actorOf(c);
  actor.require(ADMIN);
  const known = catalog(state);
  if (roleKind(name, known) !== "custom") {
    throw OmzError.conflict("builtin_role", `${name} is not a custom role`);
  }
  checkPermissions(patch.permissions, known);
  const kc = await Keycloak.new(state);
  const roleUrl = kc.url(["roles", name]);
  const rep = await kc.getJson<Record<string, unknown>>(new URL(roleUrl), "role");
  if (patch.description !== undefined) {
    rep["description"] = patch.description;
    await kc.send(kc.request("PUT", roleUrl).json(sortedValue(rep)), "role");
  }
  const composites = await kc.getJson<unknown[]>(kc.url(["roles", name, "composites"]), "role");
  const current = composites.flatMap((composite) => {
    const n = stringField(composite, "name");
    return n === undefined ? [] : [n];
  });
  const [add, remove] = differences(current, patch.permissions);
  try {
    await changeComposites(kc, name, add, "POST");
    await changeComposites(kc, name, remove, "DELETE");
  } finally {
    forgetUsers();
  }
  await record(state, actor, "access.role.update", name, { added: add, removed: remove });
  const view: RoleView = {
    name,
    description: stringField(rep, "description") ?? "",
    kind: "custom",
    permissions: implied(patch.permissions, known),
  };
  return c.json(view, 200);
};

/// What to add and what to remove to go from `current` to `wanted`, each sorted.
export function differences(current: readonly string[], wanted: readonly string[]): [string[], string[]] {
  const have = sortedSet(current);
  const want = sortedSet(wanted);
  const haveSet = new Set(have);
  const wantSet = new Set(want);
  return [want.filter((r) => !haveSet.has(r)), have.filter((r) => !wantSet.has(r))];
}

/// DELETE /api/v1/access/roles/{name} (access.roles_delete)
export const deleteRole = (state: AppState) => async (c: Context<OmzEnv>) => {
  const name = pathParam(c, "name");
  const actor = actorOf(c);
  actor.require(ADMIN);
  if (roleKind(name, catalog(state)) !== "custom") {
    throw OmzError.badRequest("builtin_role", `${name} is not a custom role`);
  }
  const kc = await Keycloak.new(state);
  try {
    await kc.send(kc.request("DELETE", kc.url(["roles", name])), "role");
  } finally {
    forgetUsers();
  }
  await record(state, actor, "access.role.delete", name, {});
  return c.body(null, 204);
};

/// GET /api/v1/access/users/{id}/roles (access.user_roles)
export const userRoles = (state: AppState) => async (c: Context<OmzEnv>) => {
  const id = pathUuid(c, "id");
  const actor = actorOf(c);
  actor.require(READ);
  const kc = await Keycloak.new(state);
  return c.json(await rolesOf(state, kc, id), 200);
};

async function rolesOf(state: AppState, kc: Keycloak, id: string): Promise<UserRoles> {
  const roles = directRoles(await kc.userRoles(id));
  const effective = actorRoles(await kc.effectiveRoles(id));
  return { roles, permissions: permissions(effective, catalog(state)) };
}

/// PUT /api/v1/access/users/{id}/roles (access.user_roles_set)
export const setUserRoles = (state: AppState) => async (c: Context<OmzEnv>) => {
  const id = pathUuid(c, "id");
  const wanted = (await jsonBody(c, SetRolesSchema)).roles;
  const actor = actorOf(c);
  actor.require(ADMIN);
  checkGrantable(wanted);
  const kc = await Keycloak.new(state);
  const defaultRole = `default-roles-${kc.realm()}`;
  const current = await kc.userRoles(id);
  const [grant, revoke] = roleChanges(current, wanted, defaultRole);
  try {
    await kc.grantRoles(id, grant);
    await kc.revokeRoles(id, revoke);
  } finally {
    // Also when a step failed after another took effect.
    forgetUser(id);
  }
  await rolesGranted(state, actor, id, grant);
  await record(state, actor, "access.user_roles.set", `user:${id}`, {
    granted: grant,
    revoked: revoke,
  });
  return c.json(await rolesOf(state, kc, id), 200);
};

/// Directly granted roles as the Access API shows them: the realm's default role reads as `member`.
export function directRoles(raw: string[]): string[] {
  return actorRoles(raw.map((role) => (role.startsWith("default-roles-") ? MEMBER : role)));
}

/// The realm roles to grant and to revoke so the user holds exactly `wanted`.
/// `member` also keeps the realm's default role, which every new user starts with.
export function roleChanges(
  current: readonly string[],
  wanted: readonly string[],
  defaultRole: string,
): [string[], string[]] {
  const held = current.filter((role) => role === defaultRole || !isInternal(role));
  const target = [...wanted];
  if (target.some((role) => role === MEMBER)) target.push(defaultRole);
  return differences(held, target);
}

/// GET /api/v1/access/users (access.users)
export const listUsers = (state: AppState) => async (c: Context<OmzEnv>) => {
  const query: UserQuery = queryParams(c, UserQuerySchema);
  const actor = actorOf(c);
  actor.require(READ);
  const kc = await Keycloak.new(state);
  const max = query.max === undefined ? DEFAULT_PAGE : Math.min(Math.max(query.max, 1), MAX_PAGE);
  const users = await kc.listUsers(query.search, query.first ?? 0, max);
  return c.json(all(users.map(userViewFrom)), 200);
};

/// GET /api/v1/access/groups (access.groups_list)
export const listGroups = (state: AppState) => async (c: Context<OmzEnv>) => {
  const actor = actorOf(c);
  if (!actor.can(READ)) actor.require(PEOPLE_READ);
  const groups: KcGroup[] = await (await Keycloak.new(state)).listGroups();
  return c.json(all(groups), 200);
};

/// POST /api/v1/access/groups (access.groups_create)
export const createGroup = (state: AppState) => async (c: Context<OmzEnv>) => {
  const group: NewGroup = await jsonBody(c, NewGroupSchema);
  const actor = actorOf(c);
  actor.require(ADMIN);
  const name = group.name.trim();
  if (name === "") {
    throw OmzError.field("invalid_group_name", "name", "A name is required");
  }
  if (name.includes("/")) {
    throw OmzError.field("invalid_group_name", "name", "A name cannot contain a slash");
  }
  const kc = await Keycloak.new(state);
  const id = await kc.createGroup(name, group.parent_id);
  const created = (await kc.listGroups()).find((g) => g.id === id);
  if (created === undefined) throw OmzError.notFound("group");
  await record(state, actor, "access.group.create", `group:${id}`, { path: created.path });
  return c.json(created, 201);
};

/// DELETE /api/v1/access/groups/{id} (access.groups_delete)
export const deleteGroup = (state: AppState) => async (c: Context<OmzEnv>) => {
  const id = pathUuid(c, "id");
  const actor = actorOf(c);
  actor.require(ADMIN);
  try {
    await (await Keycloak.new(state)).deleteGroup(id);
  } finally {
    forgetUsers();
  }
  await record(state, actor, "access.group.delete", `group:${id}`, {});
  return c.body(null, 204);
};

/// GET /api/v1/access/groups/{id}/members (access.group_members)
export const groupMembers = (state: AppState) => async (c: Context<OmzEnv>) => {
  const id = pathUuid(c, "id");
  const actor = actorOf(c);
  actor.require(READ);
  const members = await (await Keycloak.new(state)).groupMembers(id);
  return c.json(all(members.map(userViewFrom)), 200);
};

/// PUT /api/v1/access/groups/{id}/members/{user_id} (access.group_member_add)
export const addMember = (state: AppState) => async (c: Context<OmzEnv>) => {
  const [id, user] = pathUuids(c, ["id", "user_id"]) as [string, string];
  const actor = actorOf(c);
  actor.require(ADMIN);
  try {
    await (await Keycloak.new(state)).addMember(id, user);
  } finally {
    forgetUser(user);
  }
  await record(state, actor, "access.group.member_add", `group:${id}`, { user });
  return c.body(null, 204);
};

/// DELETE /api/v1/access/groups/{id}/members/{user_id} (access.group_member_remove)
export const removeMember = (state: AppState) => async (c: Context<OmzEnv>) => {
  const [id, user] = pathUuids(c, ["id", "user_id"]) as [string, string];
  const actor = actorOf(c);
  actor.require(ADMIN);
  try {
    await (await Keycloak.new(state)).removeMember(id, user);
  } finally {
    forgetUser(user);
  }
  await record(state, actor, "access.group.member_remove", `group:${id}`, { user });
  return c.body(null, 204);
};

/// GET /api/v1/access/groups/{id}/roles (access.group_roles_get)
export const groupRoles = (state: AppState) => async (c: Context<OmzEnv>) => {
  const id = pathUuid(c, "id");
  const actor = actorOf(c);
  actor.require(READ);
  const kc = await Keycloak.new(state);
  return c.json(await groupRolesOf(state, kc, id), 200);
};

async function groupRolesOf(state: AppState, kc: Keycloak, id: string): Promise<GroupRoles> {
  const effective = actorRoles(await kc.groupEffectiveRoles(id));
  return {
    roles: actorRoles(await kc.groupRoles(id)),
    permissions: permissions(effective, catalog(state)),
  };
}

/// PUT /api/v1/access/groups/{id}/roles (access.group_roles_set)
export const setGroupRoles = (state: AppState) => async (c: Context<OmzEnv>) => {
  const id = pathUuid(c, "id");
  const wanted = (await jsonBody(c, SetRolesSchema)).roles;
  const actor = actorOf(c);
  actor.require(ADMIN);
  checkGrantable(wanted);
  const kc = await Keycloak.new(state);
  const current = actorRoles(await kc.groupRoles(id));
  const [grant, revoke] = differences(current, wanted);
  try {
    await kc.grantGroupRoles(id, grant);
    await kc.revokeGroupRoles(id, revoke);
  } finally {
    forgetUsers();
  }
  await record(state, actor, "access.group_roles.set", `group:${id}`, {
    granted: grant,
    revoked: revoke,
  });
  return c.json(await groupRolesOf(state, kc, id), 200);
};

async function record(
  state: AppState,
  actor: Actor,
  action: string,
  target: string,
  data: unknown,
): Promise<void> {
  await audit.record(state.db().sql, actor, action, target, data);
}

// Small helpers

/// `str::split_once`.
function splitOnce(text: string, separator: string): [string, string] | undefined {
  const at = text.indexOf(separator);
  return at < 0 ? undefined : [text.slice(0, at), text.slice(at + separator.length)];
}

/// `value.get(key).and_then(Value::as_str)`.
function stringField(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" ? field : undefined;
}

/// A `BTreeSet<&String>` of `items`: sorted, no duplicates.
function sortedSet(items: readonly string[]): string[] {
  return [...new Set(items)].toSorted(compareUtf8);
}

