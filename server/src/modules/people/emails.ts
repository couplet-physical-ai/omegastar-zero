//! A person's emails. The primary one is `omz.people.email`; the others live in `omz.people_emails`
//! and in the Keycloak attribute `secondary_emails`, which lets them sign in too.
import { type Actor, type AppState, audit, type Executor, OmzError, type Sql, sqlState, type Tx } from "../../core/index.ts";
import { forgetUser, Keycloak, SECONDARY_EMAILS, type UserPatch } from "../identity/index.ts";
import type { Person } from "./model.ts";
import * as store from "./store.ts";
import { normalizeEmail } from "./validation.ts";

/// Runs a statement, mapping a database failure to `OmzError.db`; `onError` may map it first.
async function run<T = Record<string, unknown>>(
  conn: Executor,
  text: string,
  params: unknown[],
  onError?: (error: unknown) => OmzError | undefined,
): Promise<{ rows: T[]; count: number }> {
  try {
    const result = await conn.unsafe(text, params as never[]);
    return { rows: result as unknown as T[], count: result.count };
  } catch (error) {
    throw onError?.(error) ?? OmzError.from(error);
  }
}

/// `pool.begin()` … `tx.commit()`: a failure to begin or commit is `OmzError.db`; a throw rolls back.
async function transaction(pool: Sql, body: (tx: Tx) => Promise<void>): Promise<void> {
  try {
    await pool.begin(async (tx) => {
      await body(tx);
    });
  } catch (error) {
    throw OmzError.from(error);
  }
}

/// Every person's secondary emails among `ids`, oldest first.
export async function secondary(
  pool: Executor,
  ids: readonly string[],
): Promise<Map<string, string[]>> {
  const { rows } = await run<{ person_id: string; email: string }>(
    pool,
    "SELECT person_id, email FROM omz.people_emails " +
      "WHERE person_id = ANY($1) ORDER BY created_at, email",
    [[...ids]],
  );
  const found = new Map<string, string[]>();
  for (const { person_id: id, email } of rows) {
    const list = found.get(id);
    if (list === undefined) found.set(id, [email]);
    else list.push(email);
  }
  return found;
}

async function secondaryOf(conn: Executor, id: string): Promise<string[]> {
  const { rows } = await run<{ email: string }>(
    conn,
    "SELECT email FROM omz.people_emails WHERE person_id = $1 ORDER BY created_at, email",
    [id],
  );
  return rows.map((row) => row.email);
}

/// The person `email` belongs to, as primary or secondary email. `email` is lowercased.
export async function owner(conn: Executor, email: string): Promise<string | undefined> {
  const { rows } = await run<{ id: string }>(
    conn,
    "SELECT id FROM omz.people WHERE lower(email) = $1 " +
      "UNION ALL SELECT person_id FROM omz.people_emails WHERE email = $1 LIMIT 1",
    [email],
  );
  return rows[0]?.id;
}

export function taken(email: string): OmzError {
  return OmzError.conflict("email_taken", `${email} already belongs to a person`);
}

/// Fails with 409 `email_taken` when `email` is already anyone's, here or in Keycloak.
export async function ensureFree(state: AppState, conn: Executor, email: string): Promise<void> {
  if ((await owner(conn, email)) !== undefined) {
    throw taken(email);
  }
  const kc = await Keycloak.new(state);
  if ((await kc.userByEmail(email)) !== undefined || (await kc.userByAlias(email)) !== undefined) {
    throw taken(email);
  }
}

/// Keycloak's copy: the primary email when it changes, and the secondary ones that sign in.
export async function syncKeycloak(
  state: AppState,
  id: string,
  primary: string | undefined,
  secondaryEmails: readonly string[],
): Promise<void> {
  const patch: UserPatch = {
    email: primary,
    attributes: { [SECONDARY_EMAILS]: [...secondaryEmails] },
  } as UserPatch;
  const kc = await Keycloak.new(state);
  let failure: unknown;
  let failed = false;
  try {
    await kc.updateUser(id, patch);
  } catch (error) {
    failure = error;
    failed = true;
  }
  forgetUser(id);
  if (!failed) return;
  if (primary !== undefined && failure instanceof OmzError && failure.kind === "conflict") {
    throw taken(primary);
  }
  throw failure;
}

function uniqueViolation(email: string): (error: unknown) => OmzError | undefined {
  return (error) => (sqlState(error) === "23505" ? taken(email) : undefined);
}

/// Adds `raw` to the person's secondary emails.
export async function add(state: AppState, actor: Actor, id: string, raw: string): Promise<void> {
  const email = normalizeEmail(raw);
  const pool = state.db().sql;
  await store.findPerson(pool, id);
  await transaction(pool, async (tx) => {
    await ensureFree(state, tx, email);
    await run(
      tx,
      "INSERT INTO omz.people_emails (email, person_id) VALUES ($1, $2)",
      [email, id],
      uniqueViolation(email),
    );
    const others = await secondaryOf(tx, id);
    await syncKeycloak(state, id, undefined, others);
    await audit.record(tx, actor, "people.email_add", `person:${id}`, { email });
  });
}

/// Removes one of the person's secondary emails; the primary one cannot go.
export async function remove(state: AppState, actor: Actor, id: string, raw: string): Promise<void> {
  const email = raw.trim().toLowerCase();
  const pool = state.db().sql;
  const person = await store.findPerson(pool, id);
  if (eqIgnoreAsciiCase(person.email, email)) {
    throw primaryStays();
  }
  await transaction(pool, async (tx) => {
    const removed = await run(
      tx,
      "DELETE FROM omz.people_emails WHERE person_id = $1 AND email = $2",
      [id, email],
    );
    if (removed.count === 0) {
      throw OmzError.notFound("email");
    }
    const others = await secondaryOf(tx, id);
    await syncKeycloak(state, id, undefined, others);
    await audit.record(tx, actor, "people.email_remove", `person:${id}`, { email });
  });
}

function primaryStays(): OmzError {
  return OmzError.conflict(
    "primary_email",
    "the primary email cannot be removed; make another email primary first",
  );
}

/// Makes one of the person's secondary emails the primary one; the old primary becomes secondary.
export async function makePrimary(
  state: AppState,
  actor: Actor,
  id: string,
  raw: string,
): Promise<void> {
  const email = raw.trim().toLowerCase();
  const pool = state.db().sql;
  const person = await store.findPerson(pool, id);
  if (eqIgnoreAsciiCase(person.email, email)) {
    return;
  }
  const old = person.email.toLowerCase();
  await transaction(pool, async (tx) => {
    const moved = await run(
      tx,
      "DELETE FROM omz.people_emails WHERE person_id = $1 AND email = $2",
      [id, email],
    );
    if (moved.count === 0) {
      throw OmzError.notFound("email");
    }
    await run(
      tx,
      "INSERT INTO omz.people_emails (email, person_id) VALUES ($1, $2)",
      [old, id],
      uniqueViolation(old),
    );
    await setPrimaryRow(tx, id, email);
    const others = await secondaryOf(tx, id);
    await syncKeycloak(state, id, email, others);
    await recordPrimaryChange(tx, actor, id, old, email);
  });
}

/// The audit entry of a new primary email; services that follow people get it as `person.updated`.
export async function recordPrimaryChange(
  conn: Executor,
  actor: Actor,
  id: string,
  from: string,
  to: string,
): Promise<void> {
  await audit.record(conn, actor, "people.email_primary", `person:${id}`, {
    fields: ["email"],
    from,
    to,
  });
}

export async function setPrimaryRow(conn: Executor, id: string, email: string): Promise<void> {
  await run(
    conn,
    "UPDATE omz.people SET email = $2, updated_at = now() WHERE id = $1",
    [id, email],
    uniqueViolation(email),
  );
}

/// Fills `secondary_emails` of each person.
export async function fill(pool: Executor, people: Person[]): Promise<void> {
  const ids = people.map((person) => person.id);
  const found = await secondary(pool, ids);
  for (const person of people) {
    person.secondary_emails = found.get(person.id) ?? [];
    found.delete(person.id);
  }
}

/// `str::eq_ignore_ascii_case`: equal once ASCII letters are lowercased; other characters must match exactly.
function eqIgnoreAsciiCase(a: string, b: string): boolean {
  return a.length === b.length && asciiLower(a) === asciiLower(b);
}

/// ASCII letters lowercased, other characters as they are.
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}
