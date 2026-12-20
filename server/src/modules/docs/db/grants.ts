/**
 * Access list rows: grant keys in their stored form ([`normalize`]), refusing new grants that name no
 * one, replacing a list's grants and reading them back with current labels.
 */
import { type AppState, type Executor, one, query } from "../../../core/index.ts";

import type { Caller } from "../caller.ts";
import { Level } from "../level.ts";
import { personalPrivate, principalForm } from "../error.ts";
import * as principals from "../principals.ts";
import { type Person, personKey, UnitKind } from "../principals.ts";
import type { GrantIn } from "./schemas.ts";

// `GrantIn` lives in the leaf `schemas.ts`, so cyclic importers can use the schema while they load.
export { GrantIn, GrantInSchema } from "./schemas.ts";

/** A stored grant with its current label (`DocsGrant`), keys in this order. */
export interface Grant {
  principal: string;
  /** everyone | person | department | team | group | role */
  kind: string;
  /** What the key names after its kind: an id, or a role name (null for everyone). */
  value: string | null;
  /** The current name. */
  label: string;
  level: Level;
  /** The person a person grant names; null when People does not list them. */
  person: Person | null;
  /** Active people it covers now, where known: everyone and departments. */
  member_count: number | null;
  /** True for a department, team or group that is gone: it confers nothing. Absent otherwise. */
  gone?: boolean;
}

async function rowsOf<T>(conn: Executor, sql: string, params: unknown[]): Promise<T[]> {
  return (await query(() => conn.unsafe(sql, params as never))) as unknown as T[];
}

/**
 * Grants in their stored form, each principal once at its highest level, or one 422 `docs_principal_form` naming
 * every principal in no accepted form.
 */
export function normalizeAll(grants: readonly GrantIn[]): [string, Level][] {
  const out: [string, Level][] = [];
  const bad: string[] = [];
  for (const grant of grants) {
    const key = principals.normalize(grant.principal);
    if (key === null || key === undefined) {
      bad.push(grant.principal);
      continue;
    }
    const existing = out.find(([principal]) => principal === key);
    if (existing !== undefined) {
      existing[1] = Level.max(existing[1], grant.level);
    } else {
      out.push([key, grant.level]);
    }
  }
  if (bad.length > 0) throw principalForm(bad);
  return out;
}

/** A new team space's access list: everyone view, the creator admin, the creator's department edit. */
export function spaceDefaults(caller: Caller): [string, Level][] {
  const out: [string, Level][] = [
    [principals.EVERYONE, Level.View],
    [personKey(caller.personId()), Level.Admin],
  ];
  const department = caller.principals().keys.find((key) => {
    const unit = principals.unitOf(key);
    return unit !== null && unit !== undefined && unit[0] === UnitKind.Department;
  });
  if (department !== undefined) out.push([department, Level.Edit]);
  return out;
}

/**
 * Refuses grants new to `acl` that name no one. For a new list, every grant is new.
 * A grant already there may stay, such as a removed department or a person who left.
 */
export async function checkNew(
  conn: Executor,
  state: AppState,
  acl: string | null,
  grants: readonly (readonly [string, Level])[],
): Promise<void> {
  const keys = grants.map(([key]) => key);
  const rows = await rowsOf<{ k: string }>(
    conn,
    "SELECT k FROM unnest($2::text[]) k " +
      "WHERE NOT EXISTS (SELECT 1 FROM omz.docs_acl_grants g WHERE g.acl_id = $1 AND g.principal = k)",
    [acl, keys],
  );
  await principals.validate(
    conn,
    state,
    rows.map((row) => row.k),
  );
}

/** Refuses `grants` for a list of space `space` when it is a personal space and they name anyone but its owner. */
export async function checkPrivate(
  conn: Executor,
  space: string,
  grants: readonly (readonly [string, Level])[],
): Promise<void> {
  const rows = await rowsOf<{ owner_id: string | null }>(
    conn,
    "SELECT owner_id FROM omz.docs_spaces WHERE id = $1 AND kind = 'personal'",
    [space],
  );
  const owner = rows[0]?.owner_id;
  if (owner === undefined || owner === null) return;
  const mine = personKey(owner);
  if (!grants.every(([principal]) => principal === mine)) throw personalPrivate();
}

/** A new access list holding `grants`; returns its id. */
export async function newAcl(
  conn: Executor,
  grants: readonly (readonly [string, Level])[],
  by: string | null,
): Promise<string> {
  const rows = await rowsOf<{ id: string }>(conn, "INSERT INTO omz.docs_acls DEFAULT VALUES RETURNING id", []);
  const { id } = one(rows);
  await replace(conn, id, grants, by);
  return id;
}

/** Makes `acl` hold exactly `grants`: grants that stay are updated in place, so only new ones are inserted. */
export async function replace(
  conn: Executor,
  acl: string,
  grants: readonly (readonly [string, Level])[],
  by: string | null,
): Promise<void> {
  const keys = grants.map(([key]) => key);
  const levels = grants.map(([, level]) => Level.rank(level));
  await rowsOf(conn, "DELETE FROM omz.docs_acl_grants WHERE acl_id = $1 AND principal <> ALL($2)", [acl, keys]);
  await rowsOf(
    conn,
    "UPDATE omz.docs_acl_grants g SET level = u.l, granted_by = $4 " +
      "FROM unnest($2::text[], $3::int2[]) AS u(p, l) " +
      "WHERE g.acl_id = $1 AND g.principal = u.p AND g.level <> u.l",
    [acl, keys, levels, by],
  );
  await rowsOf(
    conn,
    "INSERT INTO omz.docs_acl_grants (acl_id, principal, level, label, granted_by) " +
      "SELECT $1, u.p, u.l, coalesce(omz.docs_principal_label(u.p), ''), $4 " +
      "FROM unnest($2::text[], $3::int2[]) AS u(p, l) " +
      "WHERE NOT EXISTS (SELECT 1 FROM omz.docs_acl_grants g WHERE g.acl_id = $1 AND g.principal = u.p)",
    [acl, keys, levels, by],
  );
}

interface GrantRow {
  principal: string;
  level: number;
  label: string | null;
  stored_label: string;
  person: Record<string, unknown> | null;
  member_count: number | null;
  gone: boolean;
}

// `Json<Person>`: serde reads the stored JSON into the struct and writes it back in field order.
function personFrom(json: Record<string, unknown>): Person {
  const avatar = json["avatar_url"];
  return {
    id: String(json["id"]).toLowerCase(),
    email: String(json["email"]),
    name: String(json["name"]),
    avatar_url: typeof avatar === "string" ? avatar : null,
  };
}

/**
 * The grants of `acl`, highest level first, then by principal.
 * Team and group names come from the identity provider.
 * One it does not list is `gone`, labelled as it was when granted.
 */
export async function list(conn: Executor, state: AppState, acl: string): Promise<Grant[]> {
  const rows = await rowsOf<GrantRow>(
    conn,
    "SELECT g.principal, g.level, omz.docs_principal_label(g.principal) AS label, g.label AS stored_label, " +
      "CASE WHEN g.principal LIKE 'person:%' THEN omz.docs_person_json(omz.docs_principal_id(g.principal)) " +
      "END AS person, " +
      "omz.docs_principal_members(g.principal) AS member_count, " +
      "omz.docs_principal_gone(g.principal) AS gone " +
      "FROM omz.docs_acl_grants g WHERE g.acl_id = $1 ORDER BY g.level DESC, g.principal",
    [acl],
  );
  const dir = await principals.directory(state);
  return rows.map((row) => {
    const of = principals.unitOf(row.principal);
    let label: string;
    let gone: boolean;
    if (of !== null && of !== undefined && of[0] !== UnitKind.Department) {
      const [kind, id] = of;
      const unit = dir.unit(id);
      if (unit !== null && unit !== undefined && unit.kind === kind) {
        label = unit.name;
        gone = false;
      } else {
        label = row.stored_label;
        gone = true;
      }
    } else {
      label = row.label ?? row.stored_label;
      gone = row.gone;
    }
    const colon = row.principal.indexOf(":");
    const kind = colon === -1 ? row.principal : row.principal.slice(0, colon);
    const value = colon === -1 ? null : row.principal.slice(colon + 1);
    const grant: Grant = {
      principal: row.principal,
      kind,
      value,
      label,
      level: Level.fromRank(row.level) ?? Level.View,
      person: row.person === null ? null : personFrom(row.person),
      member_count: row.member_count === null ? null : Number(row.member_count),
    };
    if (gone) grant.gone = true;
    return grant;
  });
}
