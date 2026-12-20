//! The module's OpenAPI fragment is generated from zod to match utoipa's `#[openapi]` declaration.
//! Request bodies and queries use the schemas that handlers deserialize, registered as they are.
//! Answers are TypeScript interfaces in the module. Their zod schemas here are for the document only.

import { z } from "zod";

import { moduleOpenApi, type OpenApi, OpenApiRegistry, usize } from "../../core/index.ts";
import * as access from "./access.ts";
import type * as auth from "./auth.ts";
import type * as credentials from "./credentials.ts";
import * as flows from "./flows.ts";
import * as http from "./http.ts";
import type * as kc from "./kc.ts";
import * as lockApi from "./lock-api.ts";
import * as security from "./security.ts";
import type * as store from "./store.ts";

/**
 * `T` as utoipa documents it: an `Option` field (`T | null` on the wire, always written) is nullable and not
 * `required`, so its schema may leave it out.
 */
type Documented<T> = T extends (infer I)[]
  ? Documented<I>[]
  : T extends object
    ? { [K in keyof T as null extends T[K] ? never : K]: Documented<T[K]> } & {
        [K in keyof T as null extends T[K] ? K : never]?: Documented<T[K]>;
      }
    : T;

const registry = new OpenApiRegistry();

// ---- request schemas: the ones the handlers deserialize with ----

const ClaimHandoff = registry.register("ClaimHandoff", flows.ClaimHandoffSchema);
const CreateHandoff = registry.register("CreateHandoff", flows.CreateHandoffSchema);
const CreateKey = registry.register("CreateKey", http.CreateKeySchema);
const GoogleLockSet = registry.register("GoogleLockSet", lockApi.GoogleLockSetSchema);
const Login = registry.register("Login", http.LoginSchema);
const NewGroup = registry.register("NewGroup", access.NewGroupSchema);
const NewPassword = registry.register("NewPassword", security.NewPasswordSchema);
const NewRole = registry.register("NewRole", access.NewRoleSchema);
const RegisterPasskey = registry.register("RegisterPasskey", flows.RegisterPasskeySchema);
const Rename = registry.register("Rename", security.RenameSchema);
const ResetPassword = registry.register("ResetPassword", security.ResetPasswordSchema);
const RolePatch = registry.register("RolePatch", access.RolePatchSchema);
const SetRoles = registry.register("SetRoles", access.SetRolesSchema);

// ---- answers ----

/** `Items<T>`: utoipa wrote each `Items<T>` used as an answer as `Items_T`, with `T` inline. */
function items<T extends z.ZodType>(item: T) {
  return z
    .object({ items: z.array(item), next_cursor: z.string().nullish() })
    .describe('One page of a list, `{"items":[…],"next_cursor":null}`.');
}

const Cleared = registry.register(
  "Cleared",
  z.object({ removed: usize() }).describe("How many passkeys were removed.") satisfies z.ZodType<security.Cleared>,
);

const CreatedKey = registry.register(
  "CreatedKey",
  z
    .object({ id: z.uuid(), token: z.string(), name: z.string(), scopes: z.array(z.string()) })
    .describe("A new API key. The token is shown only here.") satisfies z.ZodType<http.CreatedKey>,
);

const GroupRoles = registry.register(
  "GroupRoles",
  z.object({
    roles: z.array(z.string()).describe("Roles the group grants its members."),
    permissions: z.array(z.string()).describe("Every permission those roles grant."),
  }) satisfies z.ZodType<access.GroupRoles>,
);

const Handoff = registry.register(
  "Handoff",
  z
    .object({
      id: z.uuid(),
      url: z.string().describe("Open this in the system browser."),
      poll_token: z.string().describe("Send it to `auth.handoff_claim`; keep it secret."),
      expires_at: z.iso.datetime(),
    })
    .describe(
      "A sign-in for another app to finish in the system browser. The poll token is shown only here.",
    ) satisfies z.ZodType<flows.Handoff>,
);

const KcGroupShape = z.object({
  id: z.uuid(),
  name: z.string(),
  path: z.string().describe("Full path such as `/teams/platform`."),
  parent_id: z.uuid().nullish(),
}) satisfies z.ZodType<Documented<kc.KcGroup>>;
const KcGroup = registry.register("KcGroup", KcGroupShape);
const ItemsKcGroup = registry.register(
  "Items_KcGroup",
  items(KcGroupShape) satisfies z.ZodType<Documented<http.Items<kc.KcGroup>>>,
);

const KeyViewShape = z
  .object({
    id: z.uuid(),
    name: z.string(),
    scopes: z.array(z.string()),
    created_at: z.iso.datetime(),
    last_used_at: z.iso.datetime().nullish(),
    follows_owner: z
      .boolean()
      .describe("Made without scopes of its own: it holds what its owner holds at each use, modules added later included."),
    cannot_reach: z
      .array(z.string())
      .describe(
        "Names of the enabled modules added after the key was made that its owner can use and the key cannot reach. " +
          "Make a new key to use them.",
      ),
    current: z.boolean().describe("The key that makes this request; false for every key when a session asks."),
  })
  .describe("An API key as listed to its owner, without the token.") satisfies z.ZodType<Documented<store.KeyView>>;
registry.register("KeyView", KeyViewShape);
const ItemsKeyView = registry.register(
  "Items_KeyView",
  items(KeyViewShape) satisfies z.ZodType<Documented<http.Items<store.KeyView>>>,
);

const Me = registry.register(
  "Me",
  z
    .object({
      id: z.uuid(),
      email: z.string(),
      name: z.string(),
      roles: z.array(z.string()),
      permissions: z.array(z.string()),
      photo_url: z.string().nullish(),
    })
    .describe("The signed-in person, as `GET /api/me` returns it.") satisfies z.ZodType<Documented<auth.Me>>,
);

const LoginAnswer = registry.register(
  "LoginAnswer",
  z
    .object({ session: z.string(), user: Me })
    .describe(
      "A new session: the token is also set as the `omz_session` cookie.",
    ) satisfies z.ZodType<Documented<flows.LoginAnswer>>,
);

const PasskeyShape = z
  .object({
    id: z.string(),
    label: z.string(),
    created_at: z.iso.datetime().nullish(),
    last_used_at: z.iso
      .datetime()
      .nullish()
      .describe("Always null: Keycloak does not record when a passkey was last used."),
  })
  .describe("A passkey as its owner sees it.") satisfies z.ZodType<Documented<credentials.Passkey>>;
const Passkey = registry.register("Passkey", PasskeyShape);
const ItemsPasskey = registry.register(
  "Items_Passkey",
  items(PasskeyShape) satisfies z.ZodType<Documented<http.Items<credentials.Passkey>>>,
);

const Pending = registry.register(
  "Pending",
  z
    // `status: &'static str` in Rust: a plain string in the document.
    .object({ status: z.literal("pending").describe("Always `pending`.").meta({ type: "string" }) })
    .describe("The browser has not finished signing in yet.") satisfies z.ZodType<flows.Pending>,
);

const PermissionViewShape = z.object({
  id: z.string().describe("`<module>:<level>`, such as `people:write`."),
  module: z.string(),
  level: z.string(),
  description: z.string().optional().describe("What a module's own permission allows; empty for the levels."),
}) satisfies z.ZodType<access.PermissionView>;
registry.register("PermissionView", PermissionViewShape);
const ItemsPermissionView = registry.register(
  "Items_PermissionView",
  items(PermissionViewShape) satisfies z.ZodType<Documented<http.Items<access.PermissionView>>>,
);

const Providers = registry.register(
  "Providers",
  z.object({
    password: z.boolean(),
    google: z.boolean(),
    passkey: z.boolean().describe("Whether passkeys work here: only on a server with a domain."),
  }) satisfies z.ZodType<http.Providers>,
);

const RegisterUrl = registry.register(
  "RegisterUrl",
  z.object({ url: z.string() }).describe("Where to send the browser to add a passkey.") satisfies z.ZodType<flows.RegisterUrl>,
);

const ResetAnswer = registry.register(
  "ResetAnswer",
  z
    .object({ temporary: z.boolean(), password: z.string().nullish() })
    .describe(
      "The password the server made up, shown only here; null when the caller chose it.",
    ) satisfies z.ZodType<Documented<security.ResetAnswer>>,
);

const RoleKind = registry.register(
  "RoleKind",
  z.enum(["builtin", "permission", "custom"]) satisfies z.ZodType<access.RoleKind>,
);

const RoleViewShape = z.object({
  name: z.string(),
  description: z.string(),
  kind: RoleKind,
  permissions: z.array(z.string()).describe("Every permission the role grants, implied levels included."),
}) satisfies z.ZodType<access.RoleView>;
const RoleView = registry.register("RoleView", RoleViewShape);
const ItemsRoleView = registry.register(
  "Items_RoleView",
  items(RoleViewShape) satisfies z.ZodType<Documented<http.Items<access.RoleView>>>,
);

const Security = registry.register(
  "Security",
  z
    .object({
      password: z.boolean().describe("Whether the account has a password."),
      password_temporary: z
        .boolean()
        .describe("Whether the password is temporary and must be changed at the next sign-in."),
      passkeys: z.array(Passkey),
      passkeys_available: z
        .boolean()
        .describe("Whether this server offers passkeys; browsers allow them only on a domain name."),
      linked: z.array(z.string()).describe("Identity providers the account is linked to, such as `google`."),
      unavailable_reason: z.string().nullish().describe("Why passkeys are not available: `no_domain`, or null."),
    })
    .describe("How a person signs in, as they or an admin see it.") satisfies z.ZodType<Documented<security.Security>>,
);

const UserRoles = registry.register(
  "UserRoles",
  z.object({
    roles: z.array(z.string()).describe("Roles granted to the user directly."),
    permissions: z.array(z.string()).describe("Every permission those roles grant."),
  }) satisfies z.ZodType<access.UserRoles>,
);

const UserViewShape = z.object({
  id: z.uuid(),
  email: z.string(),
  name: z.string(),
  enabled: z.boolean(),
}) satisfies z.ZodType<access.UserView>;
registry.register("UserView", UserViewShape);
const ItemsUserView = registry.register(
  "Items_UserView",
  items(UserViewShape) satisfies z.ZodType<Documented<http.Items<access.UserView>>>,
);

// ---- operations ----

/** A JSON body or answer of `schema`. */
function json(schema: z.ZodType) {
  return { "application/json": { schema } };
}

/** A required JSON request body. */
function body(schema: z.ZodType) {
  return { content: json(schema), required: true };
}

/** The path parameter `id`: a `Uuid`, described as `description`. */
function uuidId(description: string) {
  return z.object({ id: z.uuid().describe(description) });
}

// auth

registry.registerPath({
  method: "get",
  path: "/api/auth/callback",
  tags: ["auth"],
  summary: "Finish a browser sign-in or passkey registration (Keycloak redirects here)",
  operationId: "auth.callback",
  request: { query: http.CallbackQuerySchema },
  responses: {
    "303": { description: "Signed in, redirect to the app" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/auth/google/start",
  tags: ["auth"],
  summary: "Start signing in with Google (browser redirect)",
  operationId: "auth.google_start",
  request: { query: flows.ReturnQuerySchema },
  responses: {
    "303": { description: "Redirect to Google through Keycloak" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/auth/handoff",
  tags: ["auth"],
  summary: "Start a sign-in that the system browser finishes for this app",
  description:
    "For desktop, mobile and command-line apps. Open `url` in the system browser, then call auth.handoff_claim " +
    "with `poll_token` every two seconds until it answers with a session. It expires after ten minutes.",
  operationId: "auth.handoff_create",
  request: { body: body(CreateHandoff) },
  responses: {
    "201": { description: "", content: json(Handoff) },
    "409": { description: "passkeys_unavailable or google_unavailable" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/auth/handoff/{id}/claim",
  tags: ["auth"],
  summary: "Collect the session of a handoff sign-in",
  description:
    "202 while the browser has not finished, 200 with the session once (as auth.login answers), 410 once the " +
    "handoff expired.",
  operationId: "auth.handoff_claim",
  request: { params: uuidId("Handoff id"), body: body(ClaimHandoff) },
  responses: {
    "200": { description: "", content: json(LoginAnswer) },
    "202": { description: "", content: json(Pending) },
    "404": { description: "No handoff with this id and poll token" },
    "410": { description: "handoff_expired" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/auth/handoff/{id}/open",
  tags: ["auth"],
  summary: "Open a handoff sign-in in the browser (browser redirect)",
  operationId: "auth.handoff_open",
  request: { params: uuidId("Handoff id") },
  responses: {
    "303": { description: "Redirect to Keycloak" },
    "410": { description: "The handoff expired or was used; a page says to start again" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/auth/login",
  tags: ["auth"],
  summary: "Sign in with email and password",
  description:
    "With a temporary password, as after an admin reset, the answer is 403 `password_change_required`: send the " +
    "same request again with `new_password` to choose a new one and sign in.",
  operationId: "auth.login",
  request: { body: body(Login) },
  responses: {
    "200": { description: "", content: json(LoginAnswer) },
    "401": { description: "Wrong email or password" },
    "403": { description: "password_change_required or account_not_ready" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/auth/logout",
  tags: ["auth"],
  summary: "End the current session",
  operationId: "auth.logout",
  responses: {
    "204": { description: "Signed out" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/auth/passkey/start",
  tags: ["auth"],
  summary: "Start signing in with a passkey (browser redirect)",
  description:
    "Redirects into Keycloak's sign-in page, where the browser offers the passkeys saved for this server. It " +
    "finishes through auth.callback and lands on `return`. Without a domain the browser lands on " +
    "`/?login_error=passkeys_unavailable`.",
  operationId: "auth.passkey_start",
  request: { query: flows.ReturnQuerySchema },
  responses: {
    "303": { description: "Redirect to Keycloak" },
    "400": { description: "return is not an app path" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/auth/providers",
  tags: ["auth"],
  summary: "Which sign-in methods are available",
  operationId: "auth.providers",
  responses: {
    "200": { description: "", content: json(Providers) },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/me",
  tags: ["auth"],
  summary: "The signed-in user with roles and permissions",
  operationId: "auth.me",
  responses: {
    "200": { description: "", content: json(Me) },
    "401": { description: "Not signed in" },
  },
});

// keys

registry.registerPath({
  method: "get",
  path: "/api/keys",
  tags: ["keys"],
  summary: "List your API keys",
  operationId: "keys.list",
  responses: {
    "200": { description: "", content: json(ItemsKeyView) },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/keys",
  tags: ["keys"],
  summary: "Create a personal API key",
  operationId: "keys.create",
  request: { body: body(CreateKey) },
  responses: {
    "201": { description: "", content: json(CreatedKey) },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/keys/{id}",
  tags: ["keys"],
  summary: "Revoke an API key",
  operationId: "keys.delete",
  request: { params: uuidId("Key id") },
  responses: {
    "204": { description: "Revoked" },
    "404": { description: "No such key" },
  },
});

// me

const passkeyId = z.object({ id: z.string().describe("Passkey id from me.passkeys_list") });

registry.registerPath({
  method: "get",
  path: "/api/me/passkeys",
  tags: ["me"],
  summary: "List your passkeys",
  operationId: "me.passkeys_list",
  request: { query: security.PageQuerySchema },
  responses: {
    "200": { description: "", content: json(ItemsPasskey) },
    "401": { description: "Not signed in" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/me/passkeys/register",
  tags: ["me"],
  summary: "Get the browser URL that adds a passkey to your account",
  description:
    "Open the URL in a browser: Keycloak asks you to sign in if needed, then your device creates the passkey. " +
    "Desktop and mobile apps open it in the system browser.",
  operationId: "me.passkey_register",
  request: { body: body(RegisterPasskey) },
  responses: {
    "200": { description: "", content: json(RegisterUrl) },
    "409": { description: "passkeys_unavailable: the server has no domain" },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/me/passkeys/{id}",
  tags: ["me"],
  summary: "Delete one of your passkeys",
  description:
    "Refused with 409 `last_credential` when it is your only way to sign in: add another passkey or set a " +
    "password first.",
  operationId: "me.passkey_delete",
  request: { params: passkeyId },
  responses: {
    "204": { description: "Deleted" },
    "404": { description: "No such passkey" },
    "409": { description: "last_credential" },
  },
});

registry.registerPath({
  method: "patch",
  path: "/api/me/passkeys/{id}",
  tags: ["me"],
  summary: "Rename one of your passkeys",
  operationId: "me.passkey_rename",
  request: { params: passkeyId, body: body(Rename) },
  responses: {
    "200": { description: "", content: json(Passkey) },
    "404": { description: "No such passkey" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/me/password",
  tags: ["me"],
  summary: "Change your password, or set one on a passkey-only account",
  description:
    "With a password already set, `current` must be right (403 `wrong_password` otherwise). Setting a first " +
    "password needs a signed-in session, not an API key (403 `session_required`). Keycloak's password policy " +
    "may refuse the new one (400 `rejected`).",
  operationId: "me.password_set",
  "x-omz-destructive": true,
  request: { body: body(NewPassword) },
  responses: {
    "204": { description: "Saved" },
    "403": { description: "wrong_password or session_required" },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/me/password",
  tags: ["me"],
  summary: "Stop using a password: sign in with passkeys only from now on",
  description: "Needs at least one passkey (409 `passkey_required`). Password sign-in then fails for this account.",
  operationId: "me.password_remove",
  responses: {
    "204": { description: "Removed" },
    "404": { description: "The account has no password" },
    "409": { description: "passkey_required" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/me/security",
  tags: ["me"],
  summary: "How you sign in: password, passkeys, Google, and whether this server offers passkeys",
  operationId: "me.security",
  responses: {
    "200": { description: "", content: json(Security) },
    "401": { description: "Not signed in" },
  },
});

// access

const groupId = uuidId("Group id");
const personId = uuidId("Person id");
const userId = uuidId("User id");
const roleName = z.object({ name: z.string().describe("Role name") });

registry.registerPath({
  method: "get",
  path: "/api/v1/access/groups",
  tags: ["access"],
  summary: "List groups (teams and departments) by path; anyone who can read People may, to pick them",
  operationId: "access.groups_list",
  responses: {
    "200": { description: "", content: json(ItemsKcGroup) },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/access/groups",
  tags: ["access"],
  summary: "Create a group, at the top or under a parent",
  operationId: "access.groups_create",
  request: { body: body(NewGroup) },
  responses: {
    "201": { description: "", content: json(KcGroup) },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/access/groups/{id}",
  tags: ["access"],
  summary: "Delete a group and its subgroups",
  operationId: "access.groups_delete",
  request: { params: groupId },
  responses: {
    "204": { description: "Deleted" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/access/groups/{id}/members",
  tags: ["access"],
  summary: "List the direct members of a group",
  operationId: "access.group_members",
  request: { params: groupId },
  responses: {
    "200": { description: "", content: json(ItemsUserView) },
  },
});

const groupMember = z.object({ id: z.uuid().describe("Group id"), user_id: z.uuid().describe("User id") });

registry.registerPath({
  method: "put",
  path: "/api/v1/access/groups/{id}/members/{user_id}",
  tags: ["access"],
  summary: "Add a user to a group",
  operationId: "access.group_member_add",
  request: { params: groupMember },
  responses: {
    "204": { description: "Added" },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/access/groups/{id}/members/{user_id}",
  tags: ["access"],
  summary: "Remove a user from a group",
  operationId: "access.group_member_remove",
  request: { params: groupMember },
  responses: {
    "204": { description: "Removed" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/access/groups/{id}/roles",
  tags: ["access"],
  summary: "Roles a group grants its members, with their permissions",
  operationId: "access.group_roles_get",
  request: { params: groupId },
  responses: {
    "200": { description: "", content: json(GroupRoles) },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/access/groups/{id}/roles",
  tags: ["access"],
  summary: "Replace the roles a group grants its members",
  operationId: "access.group_roles_set",
  request: { params: groupId, body: body(SetRoles) },
  responses: {
    "200": { description: "", content: json(GroupRoles) },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/access/permissions",
  tags: ["access"],
  summary: "List every module permission",
  operationId: "access.permissions",
  responses: {
    "200": { description: "", content: json(ItemsPermissionView) },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/access/roles",
  tags: ["access"],
  summary: "List roles with the permissions they grant",
  operationId: "access.roles_list",
  responses: {
    "200": { description: "", content: json(ItemsRoleView) },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/access/roles",
  tags: ["access"],
  summary: "Create a custom role from permissions",
  operationId: "access.roles_create",
  request: { body: body(NewRole) },
  responses: {
    "201": { description: "", content: json(RoleView) },
    "409": { description: "The role exists" },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/access/roles/{name}",
  tags: ["access"],
  summary: "Change the permissions and description of a custom role",
  operationId: "access.role_update",
  request: { params: roleName, body: body(RolePatch) },
  responses: {
    "200": { description: "", content: json(RoleView) },
    "409": { description: "Not a custom role" },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/access/roles/{name}",
  tags: ["access"],
  summary: "Delete a custom role",
  operationId: "access.roles_delete",
  request: { params: roleName },
  responses: {
    "204": { description: "Deleted" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/access/users",
  tags: ["access"],
  summary: "List users for pickers",
  operationId: "access.users",
  request: { query: access.UserQuerySchema },
  responses: {
    "200": { description: "", content: json(ItemsUserView) },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/access/users/{id}/passkeys",
  tags: ["access"],
  summary: "Remove all of a person's passkeys, as when a device was lost",
  description:
    "Refused with 409 `last_credential` when the person would have no way to sign in: reset their password first.",
  operationId: "access.user_passkeys_clear",
  request: { params: personId },
  responses: {
    "200": { description: "", content: json(Cleared) },
    "404": { description: "No such person" },
    "409": { description: "last_credential" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/access/users/{id}/password",
  tags: ["access"],
  summary: "Reset a person's password, for someone locked out",
  description:
    "Replaces the password, by default with a temporary one the server makes up and shows once. With a " +
    "temporary password, the person signs in with it and chooses a new one. Their passkeys stay.",
  operationId: "access.user_password_reset",
  "x-omz-destructive": true,
  request: { params: personId, body: body(ResetPassword) },
  responses: {
    "200": { description: "", content: json(ResetAnswer) },
    "404": { description: "No such person" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/access/users/{id}/roles",
  tags: ["access"],
  summary: "A user's roles and effective permissions",
  operationId: "access.user_roles",
  request: { params: userId },
  responses: {
    "200": { description: "", content: json(UserRoles) },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/access/users/{id}/roles",
  tags: ["access"],
  summary: "Replace a user's roles",
  operationId: "access.user_roles_set",
  request: { params: userId, body: body(SetRoles) },
  responses: {
    "200": { description: "", content: json(UserRoles) },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/access/users/{id}/security",
  tags: ["access"],
  summary: "How a person signs in: password, passkeys and Google",
  operationId: "access.user_security",
  request: { params: personId },
  responses: {
    "200": { description: "", content: json(Security) },
    "404": { description: "No such person" },
  },
});

const GoogleLock = registry.register(
  "GoogleLock",
  z
    .object({
      enabled: z.boolean(),
      domains: z.array(z.string()),
      google_configured: z.boolean(),
      has_domain: z.boolean(),
      tested_email: z.string().nullable(),
      tested_at: z.string().nullable(),
    })
    .describe("The Google-only sign-in lock.") satisfies z.ZodType<lockApi.GoogleLock>,
);

registry.registerPath({
  method: "get",
  path: "/api/v1/access/google-lock",
  tags: ["access"],
  summary: "Whether only Google sign-in with allowed domains is on",
  operationId: "access.google_lock_get",
  responses: {
    "200": { description: "", content: json(GoogleLock) },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/access/google-lock",
  tags: ["access"],
  summary: "Turn the Google-only sign-in lock on or off",
  operationId: "access.google_lock_set",
  request: { body: body(GoogleLockSet) },
  responses: {
    "200": { description: "", content: json(GoogleLock) },
    "409": { description: "Google sign-in is not set up, or no test sign-in with an allowed address" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/access/google-lock/test",
  tags: ["access"],
  summary: "Test Google sign-in before turning the lock on (browser redirect)",
  operationId: "access.google_lock_test",
  request: { query: lockApi.GoogleLockTestQuerySchema },
  responses: {
    "302": { description: "Redirect to Google through Keycloak" },
  },
});

/** The module's fragment, as the Rust module's `(spec.openapi)()` wrote it. */
export function openapi(): OpenApi {
  return moduleOpenApi(registry, {
    title: "omz-identity",
    description: "Omegastar Zero Access module",
    tags: [
      { name: "auth", description: "Sign-in and sessions" },
      { name: "me", description: "Your own passkeys and password" },
      { name: "keys", description: "Personal API keys" },
      { name: "access", description: "Roles, permissions and groups" },
    ],
  });
}
