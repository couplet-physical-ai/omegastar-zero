/**
 * What every Drive handler needs. It holds the engine as a `Backend` (refused when Drive is not installed, off
 * or busy) and the caller as a person. It also holds the mapping between OMZ people and groups and the engine's users
 * and groups.
 */

import type { Context } from "hono";
import { z } from "zod";

import { type Actor, type AppState, logger, OmzError, type OmzEnv, actorOf, settings } from "../../core/index.ts";
import { asPerson, type Backend, type EnginePrincipal, SYSTEM, type Who } from "./backend.ts";
import { type DrivePrincipal, errors, PERSONAL, SETTINGS_SETTING } from "./model.ts";

const log = logger("omz_drive::context");

/** How the module finds its engine; `engine.ts` installs the real one at start, tests install a fake. */
export type Connector = (state: AppState, signal?: AbortSignal) => Promise<Backend>;

let connector: Connector | null = null;

export function setConnector(next: Connector | null): void {
  connector = next;
}

/** The engine, or the contract's error when Drive cannot answer. */
export async function backendOf(state: AppState, signal?: AbortSignal): Promise<Backend> {
  if (connector === null) throw errors.notInstalled();
  return await connector(state, signal);
}

/** The caller as an engine identity; 401 for callers that are no person (setup token, anonymous). */
export function callerOf(actor: Actor): { person: string; who: Who } {
  const person = actor.person();
  if (person === undefined) throw OmzError.unauthorized();
  return { person, who: asPerson(person) };
}

export interface Call {
  state: AppState;
  actor: Actor;
  person: string;
  who: Who;
  backend: Backend;
  signal: AbortSignal;
}

/** The actor checked for `permission`, the caller as a person and the engine. */
export async function call(c: Context<OmzEnv>, state: AppState, permission: string): Promise<Call> {
  const actor = actorOf(c);
  actor.require(permission);
  const { person, who } = callerOf(actor);
  const signal = c.req.raw.signal;
  const backend = await backendOf(state, signal);
  return { state, actor, person, who, backend, signal };
}

/** A drive id from a request: `personal` (or nothing) is the caller's personal drive. */
export async function driveIdOf(x: Call, given: string | null | undefined): Promise<string> {
  if (given !== undefined && given !== null && given !== PERSONAL) return given;
  const identity = await rememberIdentity(x.state, x.backend, x.person);
  if (identity.personal_drive_id === null) throw errors.notFound("drive");
  return identity.personal_drive_id;
}

const REMEMBERED = Symbol("drive.remembered");

// The engine ids last written to `omz.drive_people` per person, so a read that finds the same ids writes nothing.
function remembered(state: AppState): Map<string, string> {
  return state.extension(REMEMBERED, () => new Map<string, string>());
}

/** Forgets which engine ids were written (Drive's data was removed: the next read writes them again). */
export function forgetRemembered(state: AppState): void {
  remembered(state).clear();
}

/** The engine's ids for a person, kept in `omz.drive_people` (written when they change). */
export async function rememberIdentity(state: AppState, backend: Backend, person: string, who: Who = asPerson(person)) {
  const identity = await backend.identity(who);
  const written = remembered(state);
  const ids = `${identity.engine_user_id}\n${identity.personal_drive_id ?? ""}`;
  if (written.get(person) === ids) {
    return identity;
  }
  const rows = await state
    .db()
    .sql.unsafe<{ first: boolean }[]>(
      "INSERT INTO omz.drive_people (person_id, engine_user_id, personal_drive_id, synced_at) VALUES ($1, $2, $3, now()) " +
        "ON CONFLICT (person_id) DO UPDATE SET engine_user_id = EXCLUDED.engine_user_id, " +
        "personal_drive_id = EXCLUDED.personal_drive_id, synced_at = now() RETURNING (xmax = 0) AS first",
      [person, identity.engine_user_id, identity.personal_drive_id],
    );
  if (rows[0]?.first === true && identity.personal_drive_id !== null && who.kind === "person" && who.leaver !== true) {
    await defaultQuota(state, backend, identity.personal_drive_id);
  }
  written.set(person, ids);
  return identity;
}

/**
 * Gives a personal drive Drive's default quota the first time OMZ sees it. The engine is not told the default
 * itself, so changing it never restarts the engine.
 */
async function defaultQuota(state: AppState, backend: Backend, driveId: string): Promise<void> {
  const kept = await settings.get(state.db().sql, SETTINGS_SETTING, z.object({ default_quota: z.number().int().min(0).nullish() }).loose());
  const quota = kept?.default_quota ?? null;
  if (quota === null) return;
  await backend.updateDrive(SYSTEM, driveId, { quota }).catch((error: unknown) => log.warn("the default quota was not set", { drive: driveId, error: String(error) }));
}

/** The drive id an item id belongs to: the engine's item ids are `<drive id>!<node>`. */
export function driveOfItem(itemId: string): string {
  const bang = itemId.indexOf("!");
  return bang < 0 ? itemId : itemId.slice(0, bang);
}

interface PersonRow {
  id: string;
  name: string;
  email: string;
  active: boolean;
}

async function personRow(state: AppState, person: string): Promise<PersonRow | null> {
  const rows = await state
    .db()
    .sql.unsafe<PersonRow[]>("SELECT id::text AS id, name, email, active FROM omz.people WHERE id = $1", [person]);
  return rows[0] ?? null;
}

/** The engine user of an OMZ person, made on first use; 422 `invalid_reference` for someone who is not active. */
export async function personPrincipal(x: Call, person: string): Promise<EnginePrincipal> {
  const row = await personRow(x.state, person);
  if (row === null || !row.active) {
    throw OmzError.field("invalid_reference", "person_id", "No active person has this id.");
  }
  const identity = await rememberIdentity(x.state, x.backend, row.id);
  return { kind: "person", engine_id: identity.engine_user_id, name: row.name, username: row.id, email: row.email };
}

/** The engine group of a People team or department, by its name. */
export async function groupPrincipal(x: Call, group: string): Promise<EnginePrincipal> {
  const rows = await x.state
    .db()
    .sql.unsafe<{ name: string }[]>(
      "SELECT name FROM omz.people_teams WHERE id::text = $1 UNION ALL SELECT name FROM omz.people_departments WHERE id::text = $1",
      [group],
    );
  const name = rows[0]?.name;
  if (name === undefined) throw OmzError.field("invalid_reference", "group_id", "No team or department has this id.");
  const found = await x.backend.group(x.who, name);
  if (found === null) {
    throw OmzError.domain(
      409,
      "drive_group_unknown",
      `${name} has no Drive members yet`,
      "Drive learns a group when one of its members first opens Drive. Share with the people instead.",
    );
  }
  return found;
}

/** An engine principal as the API names it: OMZ person ids and People group ids where they are known. */
export async function principalView(state: AppState, target: EnginePrincipal): Promise<DrivePrincipal> {
  const sql = state.db().sql;
  if (target.kind === "group") {
    const rows = await sql.unsafe<{ id: string }[]>(
      "SELECT id::text AS id FROM omz.people_teams WHERE lower(name) = lower($1) " +
        "UNION ALL SELECT id::text AS id FROM omz.people_departments WHERE lower(name) = lower($1) LIMIT 1",
      [target.name],
    );
    return { kind: "group", id: rows[0]?.id ?? target.engine_id, name: target.name, email: null };
  }
  let person = target.username;
  if (person === null) {
    const rows = await sql.unsafe<{ id: string }[]>(
      "SELECT person_id::text AS id FROM omz.drive_people WHERE engine_user_id = $1",
      [target.engine_id],
    );
    person = rows[0]?.id ?? null;
  }
  if (person !== null) {
    const row = await personRow(state, person);
    if (row !== null) return { kind: "person", id: row.id, name: row.name, email: row.email };
  }
  return { kind: "person", id: person ?? target.engine_id, name: target.name, email: target.email };
}

/** A person's display name, for notices and comments. */
export async function nameOf(state: AppState, person: string): Promise<string> {
  return (await personRow(state, person))?.name ?? "Someone";
}
