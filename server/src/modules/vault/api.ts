//! Helper endpoints the Passwords app uses next to the Bitwarden API.

import { type Context, Hono } from "hono";

import {
  type Actor,
  actorOf,
  type AppState,
  compareUtf8,
  OmzError,
  type OmzEnv,
} from "../../core/index.ts";
import { Account, ORG_ADMIN, VaultAdmin, type VaultUser, sharedOrgId } from "./admin.ts";
import { sharedAdminRemove, sharedRemove, unenroll } from "./members.ts";

/// The caller's vault account and the `Shared` organization.
export interface Status {
  /// The email the vault account uses.
  email: string;
  account: Account;
  /// Id of the `Shared` organization; null until an admin creates it.
  shared_org_id: string | null;
  /// Whether the caller is a confirmed member of `Shared`.
  in_shared: boolean;
  /// Whether the caller may create `Shared` and confirm its members.
  can_admin: boolean;
  /// Whether the caller is an owner or admin of `Shared` in the vault, and so can confirm members now.
  shared_admin: boolean;
}

/// A vault account, as admins see it when they confirm members of `Shared`.
export interface Member {
  /// Vaultwarden's user id.
  id: string;
  email: string;
  name: string;
  account: Account;
  in_shared: boolean;
  /// Whether they are an owner or admin of `Shared`, and so let people in.
  shared_admin: boolean;
}

export interface Members {
  shared_org_id: string | null;
  items: Member[];
  next_cursor: string | null;
}

/// The routes of this file (Rust `api::routes()`), bound to `state`.
export function routes(state: AppState): Hono<OmzEnv> {
  return new Hono<OmzEnv>()
    .get("/api/v1/passwords/status", status(state))
    .post("/api/v1/passwords/enroll", enroll(state))
    .get("/api/v1/passwords/members", members(state))
    .delete("/api/v1/passwords/members/:id", unenroll(state))
    .delete("/api/v1/passwords/members/:id/shared", sharedRemove(state))
    .delete("/api/v1/passwords/members/:id/shared-admin", sharedAdminRemove(state))
    .post("/api/v1/passwords/shared-admin", sharedAdmin(state));
}

/// The email of the signed-in person, who must hold `permission`; API keys and the rest get `user_session_required`.
export function userEmail(actor: Actor, permission: string): string {
  actor.require(permission);
  if (actor.data.kind === "user") return actor.data.email;
  throw OmzError.domain(
    400,
    "user_session_required",
    "a vault belongs to a signed-in person",
    "Call this with a session, not an API key.",
  );
}

/// `passwords.status`: show your vault account state and the Shared vault.
export function status(state: AppState) {
  return async (c: Context<OmzEnv>): Promise<Response> => {
    const actor = actorOf(c);
    const email = userEmail(actor, "passwords:read");
    return c.json(await accountStatus(VaultAdmin.new(state), actor, email), 200);
  };
}

async function accountStatus(admin: VaultAdmin, actor: Actor, email: string): Promise<Status> {
  const users = await admin.users();
  const shared = sharedOrgId(users);
  const own = users.find((user) => user.is(email));
  return {
    email,
    account: own === undefined ? Account.None : own.account(),
    shared_org_id: shared ?? null,
    in_shared: own?.sharedOrg() !== undefined,
    can_admin: actor.can("passwords:admin"),
    shared_admin: own?.sharedOrg()?.manages() ?? false,
  };
}

/// `passwords.enroll`: create your vault account invite so you can choose a master password.
export function enroll(state: AppState) {
  return async (c: Context<OmzEnv>): Promise<Response> => {
    const actor = actorOf(c);
    const email = userEmail(actor, "passwords:write");
    const admin = VaultAdmin.new(state);
    await admin.ensureAccount(email);
    return c.json(await accountStatus(admin, actor, email), 200);
  };
}

/// `passwords.shared_admin`: make yourself an admin of the Shared vault (passwords admins already in Shared).
export function sharedAdmin(state: AppState) {
  return async (c: Context<OmzEnv>): Promise<Response> => c.json(await becomeSharedAdmin(state, actorOf(c)), 200);
}

async function becomeSharedAdmin(state: AppState, actor: Actor): Promise<Status> {
  const email = userEmail(actor, "passwords:admin");
  const admin = VaultAdmin.new(state);
  const users = await admin.users();
  const user = users.find((candidate) => candidate.is(email));
  const org = user?.sharedOrg();
  if (user === undefined || org === undefined) {
    throw OmzError.domain(
      409,
      "not_in_shared",
      "you are not in the Shared vault yet",
      "An admin of Shared lets you in from Passwords; then try again.",
    );
  }
  if (!org.manages()) await admin.setOrgRole(user.id, org.id, ORG_ADMIN);
  return accountStatus(admin, actor, email);
}

/// `passwords.members`: list vault accounts and whether each one is in the Shared vault.
export function members(state: AppState) {
  return async (c: Context<OmzEnv>): Promise<Response> => {
    actorOf(c).require("passwords:admin");
    const users = await VaultAdmin.new(state).users();
    return c.json(membersOf(users), 200);
  };
}

/// Every vault account by email, as `passwords.members` lists them.
export function membersOf(users: readonly VaultUser[]): Members {
  const items: Member[] = users.map((user) => ({
    id: user.id,
    email: user.email,
    name: user.name,
    account: user.account(),
    in_shared: user.sharedOrg() !== undefined,
    shared_admin: user.sharedOrg()?.manages() ?? false,
  }));
  items.sort((a, b) => compareUtf8(a.email, b.email));
  return { shared_org_id: sharedOrgId(users) ?? null, items, next_cursor: null };
}
