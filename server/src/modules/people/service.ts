// Creates, deactivates and deletes a person, their identity account and bundled service accounts (chat, vault).
import {
  ADMIN,
  type Actor,
  type AppState,
  audit,
  type Executor,
  logger,
  OmzError,
  one,
  type PersonRef,
  type Sql,
  type Tx,
} from "../../core/index.ts";
import * as chat from "../chat/index.ts";
import * as drive from "../drive/handover.ts";
import {
  Enabled,
  forgetUser,
  Keycloak,
  type NewUser,
  PasswordKind as KeycloakPasswordKind,
} from "../identity/index.ts";
import * as vault from "../vault/index.ts";
import * as emails from "./emails.ts";
import * as groups from "./groups.ts";
import { type NewPerson, Person } from "./model.ts";
import * as store from "./store.ts";
import { validateNewPerson } from "./validation.ts";

/// `tracing` target of the Rust module, `omz_people::service`.
const log = logger("omz_people::service");

/// The `Result<()>` of a bundled service call, kept instead of thrown so that one failure does not stop the other.
export type Outcome = { ok: true } | { ok: false; error: unknown };

/// Runs `call` and keeps how it ended.
async function settle(call: () => Promise<void>): Promise<Outcome> {
  try {
    await call();
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

/// `Some(_)` of a Rust `Option`, for values that may arrive as `undefined` or `null`.
function isSome<T>(value: T | null | undefined): value is T {
  return value !== undefined && value !== null;
}

/// Uuid equality: ids are compared as values, whatever their letter case.
function sameId(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/// Runs `work` in one transaction (`pool.begin()` … `tx.commit()`); a throw rolls it back.
async function transaction<T>(sql: Sql, work: (tx: Tx) => Promise<T>): Promise<T> {
  try {
    return (await sql.begin((tx) => work(tx as unknown as Tx))) as T;
  } catch (error) {
    throw OmzError.from(error);
  }
}

/// Runs one statement, mapping a database failure to `OmzError.db` as `?` on a `sqlx::Error` does.
async function run(conn: Executor, text: string, params: unknown[]): Promise<Record<string, unknown>[]> {
  try {
    return (await conn.unsafe(text, params as never[])) as unknown as Record<string, unknown>[];
  } catch (error) {
    throw OmzError.from(error);
  }
}

/// Creates the account, directory profile, and bundled service accounts.
export async function createPerson(state: AppState, newPerson: NewPerson): Promise<PersonRef> {
  const person = validateNewPerson({ ...newPerson });
  const departmentId = await validateMemberships(state, person);
  if ((await emails.owner(state.db().sql, person.email)) !== undefined) {
    throw emails.taken(person.email);
  }
  const keycloak = await Keycloak.new(state);
  const id = await keycloak.createUser(identityUser(person));
  try {
    await setUpIdentityUser(keycloak, id, person, departmentId);
    await persistProfile(state, id, person, departmentId);
  } catch (error) {
    // A person half made leaves no Keycloak user behind, so the same email can be added again.
    await keycloak.deleteUser(id).catch((undo: unknown) => {
      log.warn("could not remove the Keycloak user of a person not saved", { person_id: id, error: String(undo) });
    });
    throw error;
  }
  const role = chatRole(person.roles);
  const created: PersonRef = { id, email: person.email, name: person.name };
  const [chatResult, vaultResult] = await provisionServices(state, created, role);
  if (provisioningFailed(id, chatResult, vaultResult)) {
    await transaction(state.db().sql, (tx) => store.provisioningStatus(tx, id, "provisioning"));
  }
  return created;
}

async function validateMemberships(state: AppState, person: NewPerson): Promise<string | undefined> {
  let departmentId: string | undefined;
  if (isSome(person.department_id)) {
    departmentId = await groups.knownDepartment(state, person.department_id);
  } else if (isSome(person.department)) {
    departmentId = await groups.departmentId(state, person.department);
  } else {
    departmentId = undefined;
  }
  if (isSome(person.manager_id)) {
    await groups.activeManager(state, person.manager_id);
  }
  await groups.validateTeamIds(state, person.team_ids);
  return departmentId;
}

/// The Keycloak user of a new person.
function identityUser(person: NewPerson): NewUser {
  const [firstName, lastName] = splitName(person.name);
  const attributes: Record<string, string[]> = {};
  if (isSome(person.title)) {
    attributes["title"] = [person.title];
  }
  return {
    email: person.email,
    firstName,
    lastName,
    password: person.password ?? undefined,
    temporaryPassword:
      person.password_kind === "temporary" ? KeycloakPasswordKind.Temporary : KeycloakPasswordKind.Permanent,
    enabled: Enabled.Yes,
    attributes,
  };
}

/// Gives the new Keycloak user `id` the person's roles, department and teams.
async function setUpIdentityUser(
  keycloak: Keycloak,
  id: string,
  person: NewPerson,
  departmentId: string | undefined,
): Promise<void> {
  if (person.roles.length > 0) {
    await keycloak.grantRoles(id, person.roles);
  }
  if (departmentId !== undefined) {
    await keycloak.addMember(departmentId, id);
  }
  for (const teamId of person.team_ids) {
    await keycloak.addMember(teamId, id);
  }
}

async function persistProfile(
  state: AppState,
  id: string,
  person: NewPerson,
  departmentId: string | undefined,
): Promise<void> {
  await transaction(state.db().sql, (tx) =>
    store.insert(tx, {
      id,
      email: person.email,
      name: person.name,
      title: person.title ?? undefined,
      departmentId,
      managerId: person.manager_id ?? undefined,
      joined: isSome(person.password),
    }),
  );
}

/// Provisions chat, then the vault; each result is kept, neither stops the other.
export async function provisionServices(
  state: AppState,
  person: PersonRef,
  role: chat.ChatRole,
): Promise<[Outcome, Outcome]> {
  const chatResult = await settle(() => chat.provision(state, person, role));
  const vaultResult = await settle(() => vault.provision(state, person));
  return [chatResult, vaultResult];
}

/// Logs each failed service and says whether any failed.
export function provisioningFailed(personId: string, chatResult: Outcome, vaultResult: Outcome): boolean {
  const chatFailed = logProvisioningResult(personId, "chat", chatResult);
  const vaultFailed = logProvisioningResult(personId, "vault", vaultResult);
  return chatFailed || vaultFailed;
}

function logProvisioningResult(personId: string, service: string, result: Outcome): boolean {
  if (result.ok) return false;
  log.warn("service account provisioning failed", { person_id: personId, service, error: result.error });
  return true;
}

/// Disables the identity account and its bundled service accounts.
export async function deactivatePerson(state: AppState, id: string): Promise<void> {
  const person = await store.findPerson(state.db().sql, id);
  try {
    await (await Keycloak.new(state)).setEnabled(id, Enabled.No);
  } finally {
    forgetUser(id);
  }
  await deactivateProfile(state, id);
  const [chatResult, vaultResult] = await deactivateServices(state, Person.reference(person));
  logDeactivationResult(id, "chat", chatResult);
  logDeactivationResult(id, "vault", vaultResult);
}

async function deactivateProfile(state: AppState, id: string): Promise<void> {
  await transaction(state.db().sql, (tx) => store.deactivate(tx, id));
}

/// Deactivates the chat account, then the vault account; each result is kept, neither stops the other.
export async function deactivateServices(state: AppState, person: PersonRef): Promise<[Outcome, Outcome]> {
  const chatResult = await settle(() => chat.deactivate(state, person));
  const vaultResult = await settle(() => vault.deactivate(state, person));
  return [chatResult, vaultResult];
}

/// Logs a failed deactivation and says whether it failed.
export function logDeactivationResult(personId: string, service: string, result: Outcome): boolean {
  if (result.ok) return false;
  log.warn("service account deactivation failed", { person_id: personId, service, error: result.error });
  return true;
}

/// Rows of other modules that belong to a person and go with them: sessions, devices, inboxes, settings.
/// A table is skipped when its module is not part of this server.
export const PERSONAL_ROWS: readonly (readonly [string, string])[] = [
  ["omz.access_sessions", "user_id"],
  ["omz.access_api_keys", "owner"],
  ["omz.notify_devices", "person_id"],
  ["omz.notify_inbox", "person_id"],
  ["omz.notify_preferences", "person_id"],
  ["omz.platform_layout_overlays", "person_id"],
  ["omz.ui_sidebars", "owner"],
];

/// Deletes a person for good: their identity account and their bundled service accounts,
/// their profile with its emails, invites, photo and memberships,
/// and what other modules keep for them alone.
/// What they wrote stays; its author becomes empty and shows as a deleted user.
/// Refused for the caller and for the last active admin.
export async function deletePerson(state: AppState, actor: Actor, id: string, receiver?: string): Promise<void> {
  const person = await store.findPerson(state.db().sql, id);
  const caller = actor.person();
  if (caller !== undefined && sameId(caller, id)) {
    throw OmzError.conflict("self", "You cannot delete yourself; ask another admin");
  }
  const keycloak = await Keycloak.new(state);
  if (person.active && (await isAdmin(keycloak, id)) && !(await anotherAdmin(state, keycloak, id))) {
    throw OmzError.conflict(
      "last_admin",
      `${person.name} is the last active admin; make someone else an admin first`,
    );
  }
  const heir = await filesReceiver(state, id, receiver, caller);
  const leaver = { id: person.id, name: person.name, email: person.email };
  // A named receiver may stop the delete (400, 409, 502). Without one the delete answers as it always did: the files
  // go to the caller when Drive can, else they wait for an admin as a pending hand-over.
  if (receiver !== undefined) {
    if (heir !== null) await drive.handOver(state, actor, leaver, heir);
  } else {
    await drive.handOverOrKeep(state, actor, leaver, heir);
  }
  try {
    await keycloak.deleteUser(id);
  } catch (error) {
    if (!(error instanceof OmzError && error.kind === "not_found")) throw error;
  } finally {
    // Their sessions and keys are refused from here on, while the services and rows below are still going.
    forgetUser(id);
  }
  const ref = Person.reference(person);
  logDeletionResult(id, "chat", await settle(() => chat.deactivate(state, ref)));
  logDeletionResult(id, "vault", await settle(() => vault.delete(state, ref)));
  await transaction(state.db().sql, async (tx) => {
    await removePersonalRows(tx, id);
    await store.delete(tx, id);
    await audit.record(tx, actor, "people.delete", `person:${id}`, null);
  });
  forgetUser(id);
}

function invalidReceiver(): OmzError {
  return OmzError.field("drive_receiver_invalid", "receiver", "Pick an active person other than the one being deleted.");
}

/// Who receives a deleted person's Drive files: `given`, an active person other than them, else the caller
/// when they are one, else nobody.
async function filesReceiver(
  state: AppState,
  leaver: string,
  given: string | undefined,
  caller: string | undefined,
): Promise<{ id: string; name: string } | null> {
  const wanted = given ?? caller;
  if (wanted === undefined) return null;
  let found: Person | null;
  try {
    found = await store.findPerson(state.db().sql, wanted);
  } catch (error) {
    if (!(error instanceof OmzError && error.kind === "not_found")) throw error;
    found = null;
  }
  if (found !== null && found.active && !sameId(found.id, leaver)) return { id: found.id, name: found.name };
  if (given !== undefined) throw invalidReceiver();
  return null;
}

async function isAdmin(keycloak: Keycloak, id: string): Promise<boolean> {
  let roles: string[];
  try {
    roles = await keycloak.effectiveRoles(id);
  } catch (error) {
    if (error instanceof OmzError && error.kind === "not_found") return false;
    throw error;
  }
  return roles.some((role) => role === ADMIN);
}

/// Whether an active person other than `id` is an admin: a direct holder first, then anyone through a group.
async function anotherAdmin(state: AppState, keycloak: Keycloak, id: string): Promise<boolean> {
  const rows = await run(state.db().sql, "SELECT id FROM omz.people WHERE active AND id <> $1 ORDER BY id", [id]);
  const active = rows.map((row) => row["id"] as string);
  const direct = await keycloak.roleUsers(ADMIN);
  if (
    direct.some(
      (user) => user.enabled && !sameId(user.id, id) && active.some((other) => sameId(other, user.id)),
    )
  ) {
    return true;
  }
  for (const other of active) {
    if (await isAdmin(keycloak, other)) return true;
  }
  return false;
}

async function removePersonalRows(conn: Executor, id: string): Promise<void> {
  for (const [table, column] of PERSONAL_ROWS) {
    const row = one(await run(conn, "SELECT to_regclass($1) IS NOT NULL", [table]));
    const present = Object.values(row)[0] === true;
    if (present) {
      await run(conn, `DELETE FROM ${table} WHERE ${column} = $1`, [id]);
    }
  }
}

function logDeletionResult(personId: string, service: string, result: Outcome): boolean {
  if (result.ok) return false;
  log.warn("service account removal failed", { person_id: personId, service, error: result.error });
  return true;
}

/// First name and last name: the text before the first space, and the trimmed rest.
export function splitName(name: string): [string, string] {
  const space = name.indexOf(" ");
  if (space === -1) return [name, ""];
  return [name.slice(0, space), name.slice(space + 1).trim()];
}

/// The chat role of the highest realm role the person holds.
export function chatRole(roles: readonly string[]): chat.ChatRole {
  if (roles.some((role) => role === "owner")) return chat.ChatRole.Owner;
  if (roles.some((role) => role === "admin")) return chat.ChatRole.Admin;
  if (roles.some((role) => role === "guest")) return chat.ChatRole.Guest;
  return chat.ChatRole.Member;
}
