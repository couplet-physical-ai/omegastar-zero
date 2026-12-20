//! Access: sign-in, sessions, API keys and role-based access control backed by Keycloak.

import { type Context, Hono } from "hono";

import { type AppState, Migrator, type ModuleSpec, type OmzEnv } from "../../core/index.ts";
import * as access from "./access.ts";
import * as flows from "./flows.ts";
import * as http from "./http.ts";
import * as lockApi from "./lock-api.ts";
import m3000 from "./migrations/3000_access.sql" with { type: "text" };
import m3001 from "./migrations/3001_passkeys.sql" with { type: "text" };
import { openapi } from "./openapi.ts";
import { proxy } from "./proxy.ts";
import * as security from "./security.ts";

export {
  type Me,
  authenticator,
  forgetUser,
  forgetUsers,
  me,
  membership,
  rememberGroups,
  userGroups,
  usersGroups,
} from "./auth.ts";
export {
  type GoogleSso,
  PUBLIC_URL_SETTING,
  bootstrap,
  bootstrapModule,
  configureGoogle,
  reconfigure,
  setPublicUrl,
} from "./bootstrap.ts";
export { checkNewPassword } from "./credentials.ts";
export { type LoginAnswer, publicOrigin, signIn } from "./flows.ts";
export { DEFAULT_ROLES, type ModuleAccess, announce, registerModule, unregisterModule, withdraw } from "./modules.ts";
export { type KeyView, type NewKey, createApiKey, createSession, keyScopes, revokeKeys } from "./store.ts";
export {
  SESSION_COOKIE,
  hash as tokenHash,
  invitePassword,
  randomToken,
  sameSecret,
  sessionCookie,
} from "./token.ts";
/// `pub mod kc`: other modules use `omz_identity::kc::Keycloak`, here both as `kc.Keycloak` and flat.
export * as kc from "./kc.ts";
export {
  CLIENT_ID,
  Enabled,
  type KcGroup,
  type KcOptions,
  type KcUser,
  Keycloak,
  type NewUser,
  PasswordKind,
  REALM,
  REALM_SETTING,
  SECONDARY_EMAILS,
  SECRET_SETTING,
  type UserPatch,
} from "./kc.ts";

/// Migrations of this module, versions 3000 to 3999.
const MIGRATOR: Migrator = Migrator.fromFiles({
  "3000_access.sql": m3000,
  "3001_passkeys.sql": m3001,
});

export function spec(): ModuleSpec {
  return {
    id: "access",
    name: "Access",
    defaultEnabled: true,
    migrations: MIGRATOR,
    routes,
    openapi,
  };
}

type Handler = (c: Context<OmzEnv>) => Promise<Response>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/// One axum `MethodRouter`: its handlers by method in the order they were added. Core's router answers the 405
/// (empty body, `allow` listing these methods in this order, `GET` adding `HEAD`) for any other method.
function route(app: Hono<OmzEnv>, path: string, methods: [Method, Handler][]): void {
  for (const [method, handler] of methods) app.on(method, path, handler);
}

function routes(state: AppState): Hono<OmzEnv> {
  const ACCESS = "/api/v1/access";
  const app = new Hono<OmzEnv>();
  route(app, "/api/auth/login", [["POST", http.login(state)]]);
  route(app, "/api/auth/logout", [["POST", http.logout(state)]]);
  route(app, "/api/auth/providers", [["GET", http.providers(state)]]);
  route(app, "/api/auth/google/start", [["GET", http.googleStart(state)]]);
  route(app, "/api/auth/callback", [["GET", http.callback(state)]]);
  route(app, "/api/auth/passkey/start", [["GET", flows.passkeyStart(state)]]);
  route(app, "/api/auth/handoff", [["POST", flows.handoffCreate(state)]]);
  route(app, "/api/auth/handoff/:id/open", [["GET", flows.handoffOpen(state)]]);
  route(app, "/api/auth/handoff/:id/claim", [["POST", flows.handoffClaim(state)]]);
  route(app, "/api/me", [["GET", http.getMe(state)]]);
  route(app, "/api/me/security", [["GET", security.getSecurity(state)]]);
  route(app, "/api/me/passkeys", [["GET", security.listPasskeys(state)]]);
  route(app, "/api/me/passkeys/register", [["POST", flows.passkeyRegister(state)]]);
  route(app, "/api/me/passkeys/:id", [
    ["PATCH", security.renamePasskey(state)],
    ["DELETE", security.deletePasskey(state)],
  ]);
  route(app, "/api/me/password", [
    ["POST", security.setPassword(state)],
    ["DELETE", security.removePassword(state)],
  ]);
  route(app, "/api/keys", [
    ["GET", http.keys(state)],
    ["POST", http.createKey(state)],
  ]);
  route(app, "/api/keys/:id", [["DELETE", http.deleteKey(state)]]);

  const nested = new Hono<OmzEnv>();
  route(nested, "/permissions", [["GET", access.listPermissions(state)]]);
  route(nested, "/google-lock", [
    ["GET", lockApi.lockGet(state)],
    ["PUT", lockApi.lockSet(state)],
  ]);
  route(nested, "/google-lock/test", [["GET", lockApi.lockTest(state)]]);
  route(nested, "/roles", [
    ["GET", access.listRoles(state)],
    ["POST", access.createRole(state)],
  ]);
  route(nested, "/roles/:name", [
    ["DELETE", access.deleteRole(state)],
    ["PUT", access.updateRole(state)],
  ]);
  route(nested, "/users", [["GET", access.listUsers(state)]]);
  route(nested, "/users/:id/security", [["GET", security.userSecurity(state)]]);
  route(nested, "/users/:id/password", [["POST", security.resetPassword(state)]]);
  route(nested, "/users/:id/passkeys", [["DELETE", security.clearPasskeys(state)]]);
  route(nested, "/users/:id/roles", [
    ["GET", access.userRoles(state)],
    ["PUT", access.setUserRoles(state)],
  ]);
  route(nested, "/groups", [
    ["GET", access.listGroups(state)],
    ["POST", access.createGroup(state)],
  ]);
  route(nested, "/groups/:id", [["DELETE", access.deleteGroup(state)]]);
  route(nested, "/groups/:id/members", [["GET", access.groupMembers(state)]]);
  route(nested, "/groups/:id/roles", [
    ["GET", access.groupRoles(state)],
    ["PUT", access.setGroupRoles(state)],
  ]);
  route(nested, "/groups/:id/members/:user_id", [
    ["PUT", access.addMember(state)],
    ["DELETE", access.removeMember(state)],
  ]);
  app.route(ACCESS, nested);

  const kc = proxy(state);
  app.all("/kc", kc);
  // axum's `/kc/{*rest}` needs at least one character after `/kc/`; core's composed router already refuses `/kc/`.
  app.all("/kc/*", kc);
  return app;
}
