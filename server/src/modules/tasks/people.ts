// The engine stores people as users.
// Each active OMZ person gets an engine user with the same name and email.
// Sync creates the user each tick or on the person's first call. Each user belongs to the workspace.
// Departed people are deactivated, but the engine keeps their tasks and comments.

import { type AppState, logger, OmzError, RowNotFound, type Sql } from "../../core/index.ts";
import type { Bridge } from "./bridge.ts";
import { Call, engineError } from "./kaneo.ts";
import { Directory, text } from "./model.ts";

const log = logger("omz_tasks::people");

/** The postgres.js handle `state.db().sql` answers. */
type Pool = Sql;

/** A person as People lists them. */
export interface Person {
  id: string;
  email: string;
  name: string;
  active: boolean;
}

/** A person's engine user as last synced. */
export interface Known {
  person_id: string;
  user_id: string;
  email: string;
  name: string;
  active: boolean;
}

/** What one people sync changed in the engine. */
export interface Synced {
  created: number;
  updated: number;
  deactivated: number;
  reactivated: number;
  /** People the engine refused; the next sync tries them again. */
  failed: number;
}

/** A sync that changed nothing yet, `Synced::default()`. */
export function syncedDefault(): Synced {
  return { created: 0, updated: 0, deactivated: 0, reactivated: 0, failed: 0 };
}

/** What `sync` does for one person. */
export type Step =
  | { kind: "Create" }
  | { kind: "Update"; reactivate: boolean }
  | { kind: "Deactivate" }
  | { kind: "Reactivate" };

/** The steps that bring `known` in line with `person`: none when they already match. */
export function steps(person: Person | null, known: Known | null): Step[] {
  if (person !== null && known === null) {
    return person.active ? [{ kind: "Create" }] : [];
  }
  if (person !== null && known !== null) {
    const out: Step[] = [];
    const renamed = person.email !== known.email || person.name !== known.name;
    if (person.active && renamed) {
      out.push({ kind: "Update", reactivate: !known.active });
    } else if (person.active && !known.active) {
      out.push({ kind: "Reactivate" });
    }
    if (!person.active && known.active) {
      out.push({ kind: "Deactivate" });
    }
    return out;
  }
  if (person === null && known !== null && known.active) {
    return [{ kind: "Deactivate" }];
  }
  return [];
}

/** Brings the engine's users in line with People. */
export async function sync(state: AppState, bridge: Bridge): Promise<Synced> {
  const pool = state.db().sql;
  const listedPeople = (await pool.unsafe("SELECT id, email, name, active FROM omz.people")) as unknown as Person[];
  const knownBy = new Map<string, Known>();
  for (const row of await knownRows(pool)) {
    knownBy.set(row.person_id, row);
  }
  const listed = new Set(listedPeople.map((person) => person.id));
  const synced = syncedDefault();
  const work: [Person | null, Known | null][] = [
    ...listedPeople.map((person): [Person | null, Known | null] => [person, knownBy.get(person.id) ?? null]),
    ...[...knownBy.values()]
      .filter((row) => !listed.has(row.person_id))
      .map((row): [Person | null, Known | null] => [null, row]),
  ];
  for (const [person, known] of work) {
    for (const step of steps(person, known)) {
      try {
        await apply(state, bridge, step, person, known);
        count(synced, step);
      } catch (error) {
        log.debug("the task engine did not take a people change", { error: display(error) });
        synced.failed += 1;
      }
    }
  }
  return synced;
}

export function count(synced: Synced, step: Step): void {
  switch (step.kind) {
    case "Create":
      synced.created += 1;
      break;
    case "Update":
      synced.updated += 1;
      break;
    case "Deactivate":
      synced.deactivated += 1;
      break;
    case "Reactivate":
      synced.reactivated += 1;
      break;
  }
}

async function apply(
  state: AppState,
  bridge: Bridge,
  step: Step,
  person: Person | null,
  known: Known | null,
): Promise<void> {
  const pool = state.db().sql;
  if (step.kind === "Create" && person !== null) {
    await create(state, bridge, person);
    return;
  }
  if (step.kind === "Update" && person !== null && known !== null) {
    await bridge.admin(
      state,
      Call.patch(["admin", "users", known.user_id], { name: person.name, email: person.email }).what(
        "engine user",
      ),
    );
    if (step.reactivate) {
      await setActive(state, bridge, known.user_id, "Reactivate");
    }
    await remember(pool, person, known.user_id);
    return;
  }
  if (step.kind === "Reactivate" && person !== null && known !== null) {
    await setActive(state, bridge, known.user_id, "Reactivate");
    await remember(pool, person, known.user_id);
    return;
  }
  if (step.kind === "Deactivate" && known !== null) {
    await setActive(state, bridge, known.user_id, "Deactivate");
    await pool.unsafe("UPDATE omz.tasks_people SET active = false, synced_at = now() WHERE person_id = $1", [
      known.person_id,
    ]);
  }
}

type Activation = "Reactivate" | "Deactivate";

async function setActive(state: AppState, bridge: Bridge, user: string, to: Activation): Promise<void> {
  const verb = to === "Reactivate" ? "reactivate" : "deactivate";
  await bridge.admin(state, Call.post(["admin", "users", user, verb], {}).what("engine user"));
}

function isConflict(error: unknown): boolean {
  return error instanceof OmzError && error.kind === "conflict";
}

/** Makes the person's engine user, or finds the one with their email, and adds it to the workspace. */
async function create(state: AppState, bridge: Bridge, person: Person): Promise<string> {
  let user: string;
  try {
    const made = await bridge.admin(
      state,
      Call.post(["admin", "users"], { name: person.name, email: person.email, role: "user" }).what("engine user"),
    );
    user = text(field(made, "user"), "id");
  } catch (error) {
    if (!isConflict(error)) throw error;
    user = await find(state, bridge, person.email);
  }
  if (user === "") {
    throw engineError(`the task engine made no user for ${person.email}`);
  }
  try {
    await bridge.admin(
      state,
      Call.post(["admin", "workspaces", bridge.workspace, "members"], { userId: user, role: "member" }).what(
        "workspace",
      ),
    );
  } catch (error) {
    if (!isConflict(error)) throw error;
  }
  await remember(state.db().sql, person, user);
  return user;
}

/** The engine user with `email`, which the engine matches without regard to case. */
async function find(state: AppState, bridge: Bridge, email: string): Promise<string> {
  const found = await bridge.admin(
    state,
    Call.get(["admin", "users"]).query("search", email).query("limit", "20").what("engine user"),
  );
  const users = field(found, "users");
  const list = Array.isArray(users) ? users : [];
  const match = list.find((user) => asciiLower(text(user, "email")) === asciiLower(email));
  if (match === undefined) {
    throw OmzError.notFound("engine user");
  }
  return text(match, "id");
}

/**
 * Records that `person` uses engine user `user`.
 * The engine keeps one user per email.
 * A person deleted and invited again keeps the email but gets a new id, and with it the old person's engine user.
 * So the old row lets go of that user first; otherwise the user_id key refuses the new row.
 */
export async function remember(pool: Pool, person: Person, user: string): Promise<void> {
  await pool.begin(async (tx) => {
    await tx.unsafe("DELETE FROM omz.tasks_people WHERE user_id = $1 AND person_id <> $2", [user, person.id]);
    await tx.unsafe(
      "INSERT INTO omz.tasks_people (person_id, user_id, email, name, active) " +
        "VALUES ($1, $2, $3, $4, true) " +
        "ON CONFLICT (person_id) DO UPDATE SET user_id = excluded.user_id, email = excluded.email, " +
        "name = excluded.name, active = true, synced_at = now()",
      [person.id, user, person.email, person.name],
    );
  });
}

async function knownRows(pool: Pool): Promise<Known[]> {
  return (await pool.unsafe(
    "SELECT person_id, user_id, email, name, active FROM omz.tasks_people",
  )) as unknown as Known[];
}

/**
 * The engine user of `person`, made now when the sync has not made it yet.
 * A person People does not list is made from their account's email.
 */
export async function ensure(state: AppState, bridge: Bridge, person: string): Promise<string> {
  const pool = state.db().sql;
  const users = (await pool.unsafe(
    "SELECT user_id FROM omz.tasks_people WHERE person_id = $1 AND active",
    [person],
  )) as unknown as { user_id: string }[];
  const user = users[0];
  if (user !== undefined) {
    return user.user_id;
  }
  const rows = (await pool.unsafe("SELECT id, email, name, active FROM omz.people WHERE id = $1", [
    person,
  ])) as unknown as Person[];
  const row = rows[0];
  let listed: Person;
  if (row !== undefined) {
    if (!row.active) throw inactive();
    listed = row;
  } else {
    const membership = await state.membership(person);
    if (membership.email === "") {
      throw inactive();
    }
    listed = { id: person, name: membership.email, email: membership.email, active: true };
  }
  const was = (await knownRows(pool)).find((known) => known.person_id === person);
  if (was !== undefined) {
    await setActive(state, bridge, was.user_id, "Reactivate");
    await remember(pool, listed, was.user_id);
    return was.user_id;
  }
  return create(state, bridge, listed);
}

/** The engine user and admin flag of `person`'s active account, in one read; `null` while they have none. */
export async function activeAccount(pool: Pool, person: string): Promise<{ user_id: string; admin: boolean } | null> {
  const rows = (await pool.unsafe("SELECT user_id, admin FROM omz.tasks_people WHERE person_id = $1 AND active", [
    person,
  ])) as unknown as { user_id: string; admin: boolean }[];
  return rows[0] ?? null;
}

export function isInactive(error: unknown): boolean {
  return error instanceof OmzError && error.kind === "domain" && error.code === "tasks_person_inactive";
}

export function inactive(): OmzError {
  return OmzError.domain(
    403,
    "tasks_person_inactive",
    "this person is not active, so they have no tasks account",
    "An admin reactivates them in People.",
  );
}

/** A person's role in the engine workspace. `Admin` is for people with `tasks:admin`. */
export const Role = { Member: "member", Admin: "admin" } as const;
export type Role = (typeof Role)[keyof typeof Role];

/**
 * Makes the person a workspace admin in the engine while they have `tasks:admin`.
 * They become a member again when they lose it.
 * So the engine allows what OMZ allows, and records them as the actor.
 */
export async function alignRole(
  state: AppState,
  bridge: Bridge,
  person: string,
  user: string,
  role: Role,
  known?: { admin: boolean },
): Promise<void> {
  const admin = role === Role.Admin;
  const pool = state.db().sql;
  // `known` is the person's row as the caller just read it, which spares a second read.
  const was =
    known ??
    ((await pool.unsafe("SELECT admin FROM omz.tasks_people WHERE person_id = $1", [person])) as unknown as {
      admin: boolean;
    }[])[0];
  if (was !== undefined && was.admin === admin) {
    return;
  }
  await bridge.admin(
    state,
    Call.put(["admin", "workspaces", bridge.workspace, "members", user, "role"], {
      role: admin ? "admin" : "member",
    }).what("workspace member"),
  );
  await pool.unsafe("UPDATE omz.tasks_people SET admin = $2 WHERE person_id = $1", [person, admin]);
}

/** Notes that the person's key is in the secrets. */
export async function keyReady(state: AppState, person: string): Promise<void> {
  await state.db().sql.unsafe("UPDATE omz.tasks_people SET key_ready = true WHERE person_id = $1", [person]);
}

/** Who is who, for answers and mention rewrites. */
export async function directory(state: AppState): Promise<Directory> {
  const rows = (await state
    .db()
    .sql.unsafe("SELECT person_id, user_id FROM omz.tasks_people")) as unknown as {
    person_id: string;
    user_id: string;
  }[];
  return new Directory(rows.map((row): [string, string] => [row.person_id, row.user_id]));
}

/** How many people have an engine user, and how many of them a key. */
export async function counts(state: AppState): Promise<[number, number]> {
  const rows = (await state
    .db()
    .sql.unsafe(
      "SELECT count(*) FILTER (WHERE active), count(*) FILTER (WHERE active AND key_ready) " +
        "FROM omz.tasks_people",
    )
    .values()) as unknown as [string | number | bigint, string | number | bigint][];
  const row = rows[0];
  if (row === undefined) {
    throw OmzError.db(new RowNotFound());
  }
  return [Number(row[0]), Number(row[1])];
}

/** `Value::get` with a string key: the field of an object, `null` for anything else. */
function field(value: unknown, name: string): unknown {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return (value as Record<string, unknown>)[name] ?? null;
  }
  return null;
}

/** `to_ascii_lowercase`, which leaves other letters as they are. */
function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function display(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

