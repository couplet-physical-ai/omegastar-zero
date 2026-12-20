// Teams and departments are Keycloak groups under `/teams` and `/departments`.
// Their descriptions and leads are mirrored in the database.
import { type AppState, compareUtf8, logger, OmzError, type PersonRef, type Tx } from "../../core/index.ts";
import { forgetUser, forgetUsers, type KcGroup, Keycloak, usersGroups } from "../identity/index.ts";
import type { GroupSummary, Person } from "./model.ts";
import * as store from "./store.ts";
import type { GroupTable } from "./store.ts";

const log = logger("omz_people::groups");

/// What `syncTeamIds` does with a person whose identity user is gone.
/// One read fails with the 404. A list keeps them with no team ids, marked `missing`, and logs a warning.
export type MissingUser = "fail" | "keep";

/// `provisioning_status` of a listed person whose identity user is gone: they cannot sign in.
export const MISSING = "missing";

export async function groups(state: AppState, table: GroupTable): Promise<GroupSummary[]> {
  const wanted = category(table);
  const kc = await Keycloak.new(state);
  const found = (await kc.listGroups()).filter((candidate) => inCategory(candidate, wanted));
  // One query reads the stored metadata of every group.
  const stored = await store.groupsMetadata(state.db().sql, table, found.map((group) => group.id));
  const result = found.map((group) => {
    const [description, leadId] = stored.get(group.id) ?? [undefined, undefined];
    return summary(group.id, group.name, description, leadId);
  });
  const keyed = result.map((group) => ({ group, key: group.name.toLowerCase() }));
  keyed.sort((a, b) => compareUtf8(a.key, b.key));
  return keyed.map(({ group }) => group);
}

/// Runs `body` in a transaction, mapping a failure to begin or commit to `OmzError.db`.
async function transaction(state: AppState, body: (tx: Tx) => Promise<void>) {
  const pool = state.db().sql;
  try {
    await pool.begin(async (tx) => {
      await body(tx);
    });
  } catch (error) {
    throw OmzError.from(error);
  }
}

/// `GroupSummary` in its JSON key order.
function summary(
  id: string,
  name: string,
  description: string | undefined,
  leadId: string | undefined,
): GroupSummary {
  return { id, name, description: description ?? null, lead_id: leadId ?? null } as GroupSummary;
}

export async function create(
  state: AppState,
  table: GroupTable,
  name: string,
  description: string | undefined,
  leadId: string | undefined,
): Promise<GroupSummary> {
  await validateLead(state, leadId);
  const kc = await Keycloak.new(state);
  const parent = await namespaceRoot(kc, table);
  const id = await kc.createGroup(name, parent);
  await transaction(state, (tx) =>
    store.upsertGroup(tx, table, { id, name, description, leadId }),
  );
  return summary(id, name, description, leadId);
}

export async function update(
  state: AppState,
  table: GroupTable,
  id: string,
  description: string | undefined,
  leadId: string | undefined,
): Promise<GroupSummary> {
  const group = await findGroup(state, table, id);
  await validateLead(state, leadId);
  await transaction(state, async (tx) => {
    await store.ensureGroup(tx, table, id, group.name);
    await store.updateGroupMetadata(tx, table, id, description, leadId);
  });
  return summary(id, group.name, description, leadId);
}

/// Deletes a team or department; `delete` in Rust (a reserved word here).
export async function deleteGroup(state: AppState, table: GroupTable, id: string): Promise<void> {
  const kc = await Keycloak.new(state);
  const group = await groupById(kc, table, id);
  try {
    await kc.deleteGroup(group.id);
  } finally {
    // Its members lose its path and the roles it gave them.
    forgetUsers();
  }
  await transaction(state, (tx) => store.deleteGroupMirror(tx, table, id));
}

export { deleteGroup as delete };

export async function addTeamMember(state: AppState, teamId: string, personId: string): Promise<void> {
  const kc = await Keycloak.new(state);
  await groupById(kc, "Team", teamId);
  const person = await personRef(state, personId);
  try {
    await kc.addMember(teamId, person.id);
  } finally {
    forgetUser(person.id);
  }
}

export async function removeTeamMember(
  state: AppState,
  teamId: string,
  personId: string,
): Promise<void> {
  const kc = await Keycloak.new(state);
  await groupById(kc, "Team", teamId);
  await personRef(state, personId);
  try {
    await kc.removeMember(teamId, personId);
  } finally {
    forgetUser(personId);
  }
}

export async function teamMembers(state: AppState, teamId: string): Promise<Person[]> {
  const kc = await Keycloak.new(state);
  await groupById(kc, "Team", teamId);
  const members = await kc.groupMembers(teamId);
  if (members.length === 0) return [];
  // One query reads every member's profile; members without one are left out.
  const rows = await store.findMany(state.db().sql, members.map((member) => member.id));
  const result: Person[] = [];
  for (const member of members) {
    const row = rows.get(member.id);
    if (row === undefined) continue;
    const person = store.personFromRow(row);
    if (person.active) result.push(person);
  }
  return result;
}

export async function validateTeamIds(state: AppState, ids: readonly string[]): Promise<void> {
  const kc = await Keycloak.new(state);
  if (ids.length === 0) return;
  // One listing checks every id.
  let all: KcGroup[];
  try {
    all = await kc.listGroups();
  } catch (error) {
    throw unknown(error, "unknown_team", "team_ids", "This team does not exist");
  }
  if (ids.some((id) => groupIn(all, "Team", id) === undefined)) {
    throw OmzError.field("unknown_team", "team_ids", "This team does not exist");
  }
}

/// Checks that `id`, sent as `manager_id`, is an active person.
export async function activeManager(state: AppState, id: string): Promise<void> {
  let manager: Person;
  try {
    manager = await store.findPerson(state.db().sql, id);
  } catch (error) {
    throw unknown(error, "unknown_manager", "manager_id", "This person does not exist");
  }
  if (!manager.active) {
    throw OmzError.field("inactive_manager", "manager_id", "Choose an active person as manager");
  }
}

/// Turns a missing record named by a body field into a validation failure on that field.
function unknown(error: unknown, code: string, field: string, message: string): unknown {
  if (error instanceof OmzError && error.kind === "not_found") {
    return OmzError.field(code, field, message);
  }
  return error;
}

export async function memberIds(state: AppState, table: GroupTable, id: string): Promise<string[]> {
  const kc = await Keycloak.new(state);
  await groupById(kc, table, id);
  return (await kc.groupMembers(id)).map((member) => member.id);
}

export async function departmentId(state: AppState, name: string): Promise<string> {
  const kc = await Keycloak.new(state);
  const group = (await kc.listGroups()).find(
    (candidate) => eqIgnoreAsciiCase(candidate.name, name) && inCategory(candidate, "departments"),
  );
  if (group === undefined) {
    throw OmzError.field("unknown_department", "department", "This department does not exist");
  }
  await transaction(state, (tx) => store.ensureGroup(tx, "Department", group.id, group.name));
  return group.id;
}

/// Checks that `id` is a department, for a person created with `department_id`.
export async function knownDepartment(state: AppState, id: string): Promise<string> {
  const kc = await Keycloak.new(state);
  let group: KcGroup;
  try {
    group = await groupById(kc, "Department", id);
  } catch (error) {
    throw unknown(error, "unknown_department", "department_id", "This department does not exist");
  }
  await transaction(state, (tx) => store.ensureGroup(tx, "Department", group.id, group.name));
  return group.id;
}

export async function changeDepartment(
  state: AppState,
  personId: string,
  oldDepartment: string | undefined,
  newDepartment: string | undefined,
): Promise<void> {
  if (sameId(oldDepartment, newDepartment)) {
    return;
  }
  const kc = await Keycloak.new(state);
  try {
    if (oldDepartment !== undefined) {
      await groupById(kc, "Department", oldDepartment);
      await kc.removeMember(oldDepartment, personId);
    }
    if (newDepartment !== undefined) {
      const id = newDepartment;
      const group = await groupById(kc, "Department", id);
      await transaction(state, (tx) => store.ensureGroup(tx, "Department", id, group.name));
      await kc.addMember(id, personId);
    }
  } finally {
    // Also when joining the new department failed after leaving the old one.
    forgetUser(personId);
  }
}

export async function syncTeamIds(state: AppState, people: Person[], missing: MissingUser = "fail"): Promise<void> {
  // Every person of the page is asked for at once, from the groups cache every module shares.
  // A failure is the first one in page order, as when they were asked one after another.
  const answers = await usersGroups(state, people.map((person) => person.id));
  for (const [i, person] of people.entries()) {
    const answer = answers[i] as PromiseSettledResult<KcGroup[]>;
    if (answer.status === "rejected") {
      if (missing === "keep" && userGone(answer.reason)) {
        log.warn("identity user not found; person listed without teams", { person_id: person.id });
        // The answer says so; the stored row stays as it is.
        person.provisioning_status = MISSING;
        continue;
      }
      throw answer.reason;
    }
    person.team_ids = answer.value.filter((group) => inCategory(group, "teams")).map((group) => group.id);
  }
}

/// The 404 Keycloak answers for a user deleted in its own admin.
function userGone(error: unknown): boolean {
  return error instanceof OmzError && error.kind === "not_found" && error.what === "user";
}

async function personRef(state: AppState, id: string): Promise<PersonRef> {
  const person = await store.findPerson(state.db().sql, id);
  return { id: person.id, email: person.email, name: person.name };
}

async function validateLead(state: AppState, leadId: string | undefined): Promise<void> {
  if (leadId !== undefined) {
    try {
      await store.findPerson(state.db().sql, leadId);
    } catch (error) {
      throw unknown(error, "unknown_lead", "lead_id", "This person does not exist");
    }
  }
}

async function namespaceRoot(kc: Keycloak, table: GroupTable): Promise<string> {
  const name = category(table);
  const group = (await kc.listGroups()).find((candidate) => candidate.path === `/${name}`);
  if (group !== undefined) {
    return group.id;
  }
  return kc.createGroup(name, undefined);
}

async function findGroup(state: AppState, table: GroupTable, id: string): Promise<KcGroup> {
  const kc = await Keycloak.new(state);
  return groupById(kc, table, id);
}

async function groupById(kc: Keycloak, table: GroupTable, id: string): Promise<KcGroup> {
  const group = groupIn(await kc.listGroups(), table, id);
  if (group === undefined) throw OmzError.notFound("group");
  return group;
}

/// The group `id` of `table` in the listing `all`.
function groupIn(all: readonly KcGroup[], table: GroupTable, id: string): KcGroup | undefined {
  return all.find((candidate) => sameId(candidate.id, id) && inCategory(candidate, category(table)));
}

function category(table: GroupTable): string {
  switch (table) {
    case "Team":
      return "teams";
    case "Department":
      return "departments";
  }
}

function inCategory(group: KcGroup, name: string): boolean {
  const prefix = `/${name}/`;
  return group.path.startsWith(prefix) && group.path.length > prefix.length;
}

/// `Uuid` equality: ids compare by value, whatever their letter case.
function sameId(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.toLowerCase() === b.toLowerCase();
}

/// ASCII letters lowercased, other characters as they are.
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/// `str::eq_ignore_ascii_case`.
function eqIgnoreAsciiCase(a: string, b: string): boolean {
  return a.length === b.length && asciiLower(a) === asciiLower(b);
}
