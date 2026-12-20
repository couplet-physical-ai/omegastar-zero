//! Taking people out of Passwords: their vault account, their place in `Shared` and their admin role there.
//!
//! Vaultwarden's admin API deletes accounts and changes a member's role.
//! It cannot take a member out of an organization; only an organization admin's own client can.
//! So `passwords.shared_remove` works in the vault's tables (schema `vault` of the server's database).
//! It does what Vaultwarden's own removal does: the member's collection and group rows go, then the membership.
//! The account's revision date moves so its apps sync.

import type { Context } from "hono";

import { type Actor, actorOf, type AppState, audit, OmzError, type OmzEnv, pathParam, type Tx } from "../../core/index.ts";
import { Account, SHARED_ORG, VaultAdmin, type VaultUser } from "./admin.ts";
import { type Members, membersOf } from "./api.ts";

/// Vaultwarden's membership type for an organization owner.
const ORG_OWNER = 0;
/// Vaultwarden's membership type for a plain member.
const ORG_USER = 2;
const ADMIN = "passwords:admin";

/// What keeps `Shared` managed once `user` stops managing it.
export type Handover =
  /// `user` does not manage Shared, or someone else owns it too.
  | { kind: "Nothing" }
  /// `user` is the only owner: this other admin becomes an owner first, since Vaultwarden keeps one.
  | { kind: "Owner"; heir: string };
export const Handover = {
  Nothing: { kind: "Nothing" } as Handover,
  Owner: (heir: string): Handover => ({ kind: "Owner", heir }),
} as const;

/// Refuses to take away the last admin of Shared, and names who must become its owner first.
export function handover(users: readonly VaultUser[], user: VaultUser): Handover {
  const org = user.sharedOrg();
  if (org === undefined || !org.manages()) return Handover.Nothing;
  const others = users
    .filter((other) => other.id !== user.id && other.account() === Account.Registered)
    .flatMap((other) => {
      const managed = other.sharedOrg();
      return managed !== undefined && managed.manages() ? [{ other, org: managed }] : [];
    });
  const heir = others[0];
  if (heir === undefined) {
    throw OmzError.domain(
      409,
      "last_shared_admin",
      `${user.email} is the last admin of the Shared vault`,
      "Make someone else an admin of Shared first: a person with passwords:admin who is in Shared becomes one when they open Passwords.",
    );
  }
  const ownedByOthers = others.some(({ org: o }) => o.role === ORG_OWNER);
  if (org.role === ORG_OWNER && !ownedByOthers) return Handover.Owner(heir.other.id);
  return Handover.Nothing;
}

/// The account with Vaultwarden id `id`.
function account(users: readonly VaultUser[], id: string): VaultUser {
  const user = users.find((candidate) => candidate.id === id);
  if (user === undefined) throw OmzError.notFound("vault account");
  return user;
}

async function handOver(admin: VaultAdmin, user: VaultUser, next: Handover): Promise<void> {
  const org = user.sharedOrg();
  if (next.kind === "Owner" && org !== undefined) {
    await admin.setOrgRole(next.heir, org.id, ORG_OWNER);
  }
}

async function note(tx: Tx, actor: Actor, action: string, user: VaultUser): Promise<void> {
  await audit.record(tx, actor, action, `passwords:${user.email.toLowerCase()}`, { vault_user: user.id });
}

/// `sqlx` `pool.begin()` … `tx.commit()`: commits when `run` returns, rolls back when it throws.
async function transaction<T>(state: AppState, run: (tx: Tx) => Promise<T>): Promise<T> {
  const sql = state.db().pool();
  try {
    return (await sql.begin((tx) => run(tx as unknown as Tx))) as T;
  } catch (error) {
    throw OmzError.from(error);
  }
}

/// `passwords.unenroll`: delete a person's vault account and every item in their personal vault (admin).
export function unenroll(state: AppState) {
  return async (c: Context<OmzEnv>): Promise<Response> =>
    c.json(await unenrollAccount(state, actorOf(c), pathParam(c, "id")), 200);
}

async function unenrollAccount(state: AppState, actor: Actor, id: string): Promise<Members> {
  actor.require(ADMIN);
  const admin = VaultAdmin.new(state);
  const users = await admin.users();
  const user = account(users, id);
  await handOver(admin, user, handover(users, user));
  await admin.deleteUser(user.id);
  await transaction(state, (tx) => note(tx, actor, "passwords.unenroll", user));
  return membersOf(await admin.users());
}

/// `passwords.shared_remove`: take a person out of the Shared vault, invited or confirmed (admin).
export function sharedRemove(state: AppState) {
  return async (c: Context<OmzEnv>): Promise<Response> =>
    c.json(await removeFromShared(state, actorOf(c), pathParam(c, "id")), 200);
}

async function removeFromShared(state: AppState, actor: Actor, id: string): Promise<Members> {
  actor.require(ADMIN);
  const admin = VaultAdmin.new(state);
  const users = await admin.users();
  const user = account(users, id);
  const next = handover(users, user);
  await transaction(state, async (tx) => {
    if (!(await leaveShared(tx, user.id))) throw notInShared(user);
    await note(tx, actor, "passwords.shared_remove", user);
    await handOver(admin, user, next);
  });
  return membersOf(await admin.users());
}

/// `passwords.shared_admin_remove`: make an admin of the Shared vault a plain member again (admin).
export function sharedAdminRemove(state: AppState) {
  return async (c: Context<OmzEnv>): Promise<Response> =>
    c.json(await removeSharedAdmin(state, actorOf(c), pathParam(c, "id")), 200);
}

async function removeSharedAdmin(state: AppState, actor: Actor, id: string): Promise<Members> {
  actor.require(ADMIN);
  const admin = VaultAdmin.new(state);
  const users = await admin.users();
  const user = account(users, id);
  const org = user.sharedOrg();
  if (org === undefined || !org.manages()) {
    throw OmzError.domain(
      409,
      "not_shared_admin",
      `${user.email} is not an admin of the Shared vault`,
      "passwords.members shows who manages Shared.",
    );
  }
  await handOver(admin, user, handover(users, user));
  await admin.setOrgRole(user.id, org.id, ORG_USER);
  await transaction(state, (tx) => note(tx, actor, "passwords.shared_admin_remove", user));
  return membersOf(await admin.users());
}

function notInShared(user: VaultUser): OmzError {
  return OmzError.domain(
    409,
    "not_in_shared",
    `${user.email} is not in the Shared vault`,
    "passwords.members shows who is in Shared.",
  );
}

/// Removes `user`'s membership of `Shared`, as Vaultwarden does; false when there was none.
async function leaveShared(tx: Tx, user: string): Promise<boolean> {
  const memberships = (await tx.unsafe(
    "SELECT m.uuid, m.org_uuid FROM vault.users_organizations m JOIN vault.organizations o ON o.uuid = m.org_uuid WHERE m.user_uuid = $1 AND o.name = $2",
    [user, SHARED_ORG],
  )) as unknown as { uuid: string; org_uuid: string }[];
  for (const { uuid: membership, org_uuid: org } of memberships) {
    await tx.unsafe(
      "DELETE FROM vault.users_collections WHERE user_uuid = $1 AND collection_uuid IN (SELECT uuid FROM vault.collections WHERE org_uuid = $2)",
      [user, org],
    );
    await tx.unsafe("DELETE FROM vault.groups_users WHERE users_organizations_uuid = $1", [membership]);
    await tx.unsafe("DELETE FROM vault.users_organizations WHERE uuid = $1", [membership]);
  }
  if (memberships.length === 0) return false;
  await tx.unsafe("UPDATE vault.users SET updated_at = now() AT TIME ZONE 'UTC' WHERE uuid = $1", [user]);
  return true;
}
