/**
 * Personal spaces give each person one `~name` space on their first `docs.me_get`.
 * Only that person can see it. Since `shared` is false, list and access checks hide it from everyone else, including
 * server admins.
 */
import { type AppState, OmzError } from "../../core/index.ts";
import { keys as keyRules } from "../../lib/docmodel/index.ts";
import { type Caller, Level } from "./caller.ts";
import { audit, begin } from "./db/index.ts";
import { busy } from "./moves/lock.ts";
import { personKey } from "./principals.ts";
import * as spaces from "./spaces.ts";
import type { NewSpace, Space } from "./spaces.ts";

/**
 * The caller's personal space; true when made now, with the caller as its only admin.
 * Idempotent: a racing maker's space is answered, and one left deleted comes back.
 */
export async function ensure(state: AppState, c: Caller): Promise<[boolean, Space]> {
  const person = c.personId();
  const existing = await own(state, c, person);
  if (existing !== null) {
    return [false, await spaces.fetch(state, c, existing)];
  }
  let made: { ok: true; id: string } | { ok: false; error: unknown };
  try {
    made = { ok: true, id: await make(state, c, person) };
  } catch (error) {
    made = { ok: false, error };
  }
  const again = await own(state, c, person);
  if (made.ok) {
    return [true, await spaces.fetch(state, c, made.id)];
  }
  if (again !== null) {
    return [false, await spaces.fetch(state, c, again)];
  }
  throw made.error;
}

async function own(state: AppState, c: Caller, person: string): Promise<string | null> {
  const rows = (await state
    .db()
    .sql.unsafe(
      "SELECT id, deleted_at IS NOT NULL FROM omz.docs_spaces WHERE owner_id = $1 AND kind = 'personal'",
      [person],
    )
    .values()) as unknown as [string, boolean][];
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  const [id, deleted] = row;
  if (deleted) {
    return await untrash(state, c, id);
  }
  return id;
}

async function untrash(state: AppState, c: Caller, id: string): Promise<string> {
  await begin(state, async (tx) => {
    const done = await tx.unsafe(
      "UPDATE omz.docs_spaces SET deleted_at = NULL, deleted_by = NULL, tree_rev = tree_rev + 1 " +
        "WHERE id = $1 AND deleted_at IS NOT NULL",
      [id],
    );
    if (done.count > 0) {
      await audit(tx, c, "docs.space_restored", `space:${id}`, {});
    }
  });
  return id;
}

async function make(state: AppState, c: Caller, person: string): Promise<string> {
  const key = await freeKey(state, c.principals().email);
  const grants: [string, Level][] = [[personKey(person), Level.Admin]];
  const given = c.principals().name;
  const name = given.trim() !== "" ? given : key;
  const b: NewSpace = {
    id: null,
    key: null,
    name,
    description: "",
    icon: null,
    kind: null,
    grants: null,
  };
  try {
    return await spaces.createSpace(state, c, b, [key, "personal", person], grants);
  } catch (e) {
    throw busy(e);
  }
}

/** `~` and the address's local part, lower case, keeping letters, digits, `.`, `-` and `_` (at most 56). */
export function baseKey(email: string): string {
  const local = (email.split("@")[0] ?? "").toLowerCase();
  const clean = Array.from(local)
    .filter((ch) => /^[A-Za-z0-9]$/.test(ch) || ".-_".includes(ch))
    .slice(0, 56)
    .join("");
  return `~${clean.replace(/^[.\-_]+/, "")}`;
}

/** The candidates for a personal key: the base, then the base with 1 to 99. */
export function candidates(email: string): string[] {
  const base = baseKey(email);
  const out: string[] = [];
  for (let n = 0; n < 100; n += 1) {
    out.push(n === 0 ? base : `${base}${n}`);
  }
  return out;
}

async function freeKey(state: AppState, email: string): Promise<string> {
  const sql = state.db().sql;
  for (const k of candidates(email).filter((candidate) => keyRules.isPersonalKey(new TextEncoder().encode(candidate)))) {
    const rows = (await sql.unsafe("SELECT EXISTS (SELECT 1 FROM omz.docs_spaces WHERE key = $1)", [
      k,
    ])) as unknown as { exists: boolean }[];
    if (rows[0]?.exists !== true) {
      return k;
    }
  }
  throw OmzError.badRequest("docs_space_key_invalid", "could not derive a personal space key from your email");
}
