// Invite links: `https://<server>/join/<token>` signs a new person in once and makes them choose a password.
//
// Only the SHA-256 of the token is stored. The link's one-time password is derived from the token, so
// nothing stores it and Keycloak never holds it: an expired, used or revoked link signs nobody in.
import {
  Actor,
  type AppState,
  audit,
  type Executor,
  newId,
  nowNanos,
  nowTimestamp,
  OmzError,
  type Secret,
  type Sql,
  timestampFromNanos,
  timestampMicros,
  toDbPrecision,
  type Tx,
} from "../../core/index.ts";
import {
  checkNewPassword,
  forgetUser,
  invitePassword,
  Keycloak,
  publicOrigin,
  randomToken,
  sameSecret,
  signIn,
  tokenHash,
  type UserPatch,
} from "../identity/index.ts";
import * as emails from "./emails.ts";
import type {
  AcceptInvite,
  InviteOptions,
  InviteState,
  InviteStatus,
  InviteView,
  IssuedInvite,
  Person,
} from "./model.ts";
import * as store from "./store.ts";
import { normalizeEmail } from "./validation.ts";

export const DEFAULT_DAYS = 7;
export const MAX_DAYS = 30;

const NANOS_PER_DAY = 86_400_000_000_000n;

/// The latest waiting invite of a person, as `fill` reads it.
interface WaitingRow {
  person_id: string;
  id: string;
  email_editable: boolean;
  created_at: string;
  expires_at: string;
}

/// One `omz.people_invites` row without its token hash. Timestamps are chrono text.
export interface InviteRow {
  id: string;
  person_id: string;
  email_editable: boolean;
  created_by: string | null;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
}

/// Runs one statement, mapping a database failure to `OmzError.db` as `?` on a `sqlx::Error` does.
async function run<T = Record<string, unknown>>(
  conn: Executor,
  text: string,
  params: unknown[],
): Promise<{ rows: T[]; count: number }> {
  try {
    const result = await conn.unsafe(text, params as never[]);
    return { rows: result as unknown as T[], count: result.count };
  } catch (error) {
    throw OmzError.from(error);
  }
}

/// Runs `work` in one transaction (`pool.begin()` … `tx.commit()`); a throw rolls it back.
async function transaction<T>(sql: Sql, work: (tx: Tx) => Promise<T>): Promise<T> {
  try {
    return (await sql.begin((tx) => work(tx as unknown as Tx))) as T;
  } catch (error) {
    throw OmzError.from(error);
  }
}

/// `a > b` for two chrono or PostgreSQL timestamps, to the microsecond.
function after(a: string, b: string): boolean {
  return timestampMicros(a) > timestampMicros(b);
}

/// Days a new link works, checked.
export function days(options: InviteOptions): number {
  const value = options.expires_in_days ?? DEFAULT_DAYS;
  if (Number.isInteger(value) && value >= 1 && value <= MAX_DAYS) {
    return value;
  }
  throw OmzError.badRequest("invalid_expiry", `an invite link works for 1 to ${MAX_DAYS} days`);
}

/// The link of `token` on the server at `origin`.
export function link(origin: string, token: string): string {
  return `${trimEndSlashes(origin)}/join/${token}`;
}

/// The host part of `origin`, as the invite page names the server.
export function host(origin: string): string {
  const at = origin.indexOf("://");
  const rest = at === -1 ? origin : origin.slice(at + 3);
  return trimEndSlashes(rest);
}

/// `str::trim_end_matches('/')`.
function trimEndSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0x2f) end -= 1;
  return text.slice(0, end);
}

/// Makes a new invite link for a person who has not joined; any earlier link stops working.
export async function issue(
  state: AppState,
  actor: Actor,
  headers: Headers,
  personId: string,
  options: InviteOptions,
): Promise<IssuedInvite> {
  const validDays = days(options);
  const pool = state.db().sql;
  const person = await store.findPerson(pool, personId);
  if (!person.active) {
    throw OmzError.conflict("person_inactive", `${person.name} is deactivated`);
  }
  if (person.joined_at !== null && person.joined_at !== undefined) {
    throw OmzError.conflict("already_joined", `${person.name} has already joined`);
  }
  const origin = await publicOrigin(state, headers);
  const token = randomToken("");
  const id = newId();
  const emailEditable = options.email_editable ?? false;
  // `Utc::now() + Duration::days(..)`: nanoseconds in the answer and the audit data; sqlx stores whole microseconds.
  const expiresAt = timestampFromNanos(nowNanos() + BigInt(validDays) * NANOS_PER_DAY);
  await transaction(pool, async (tx) => {
    const replaced = await revokeOpen(tx, personId);
    await run(
      tx,
      "INSERT INTO omz.people_invites (id, person_id, token_hash, email_editable, created_by, expires_at) " +
        "VALUES ($1, $2, $3, $4, $5, $6)",
      [id, personId, tokenHash(token), emailEditable, actor.person() ?? null, toDbPrecision(expiresAt)],
    );
    await audit.record(tx, actor, "people.invite_create", `person:${personId}`, {
      email_editable: emailEditable,
      expires_at: expiresAt,
      invite_id: id,
      replaced,
    });
  });
  return {
    id,
    url: link(origin, token),
    email_editable: emailEditable,
    expires_at: expiresAt,
  };
}

async function revokeOpen(conn: Executor, personId: string): Promise<number> {
  const { count } = await run(
    conn,
    "UPDATE omz.people_invites SET revoked_at = now() " +
      "WHERE person_id = $1 AND used_at IS NULL AND revoked_at IS NULL",
    [personId],
  );
  return count;
}

/// Withdraws the person's waiting invite link.
export async function revoke(state: AppState, actor: Actor, personId: string): Promise<void> {
  await transaction(state.db().sql, async (tx) => {
    if ((await revokeOpen(tx, personId)) === 0) {
      throw OmzError.notFound("invite");
    }
    await audit.record(tx, actor, "people.invite_revoke", `person:${personId}`, null);
  });
}

function gone(code: string, message: string, hint: string): OmzError {
  return OmzError.domain(410, code, message, hint);
}

const ASK_AGAIN = "Ask the person who invited you for a new link.";

/// Returns while the invite link works; else throws why it does not: used, replaced or withdrawn, or expired.
export function check(row: InviteRow, person: Person, now: string): void {
  if (row.used_at !== null && row.used_at !== undefined) {
    throw gone(
      "invite_used",
      "this invite link was already used",
      "Sign in with your email and the password you chose.",
    );
  } else if ((row.revoked_at !== null && row.revoked_at !== undefined) || !person.active) {
    throw gone("invite_revoked", "this invite link was replaced or withdrawn", ASK_AGAIN);
  } else if (!after(row.expires_at, now)) {
    throw gone("invite_expired", "this invite link expired", ASK_AGAIN);
  }
}

/// The invite of `token` and its person, while the link works.
async function findOpen(pool: Sql, token: Secret): Promise<[InviteRow, Person]> {
  const { rows } = await run<InviteRow>(
    pool,
    "SELECT id, person_id, email_editable, created_by, expires_at, used_at, revoked_at " +
      "FROM omz.people_invites WHERE token_hash = $1",
    [tokenHash(token.expose())],
  );
  const row = rows[0];
  if (row === undefined) throw OmzError.notFound("invite");
  const person = await store.findPerson(pool, row.person_id);
  check(row, person, nowTimestamp());
  return [row, person];
}

/// What the invite page shows for `token`.
export async function open(state: AppState, headers: Headers, token: Secret): Promise<InviteView> {
  const pool = state.db().sql;
  const [row, person] = await findOpen(pool, token);
  let invitedBy: string | null = null;
  if (row.created_by !== null && row.created_by !== undefined) {
    try {
      invitedBy = (await store.findPerson(pool, row.created_by)).name;
    } catch {
      invitedBy = null;
    }
  }
  const origin = await publicOrigin(state, headers);
  return {
    name: person.name,
    email: person.email,
    email_editable: row.email_editable,
    expires_at: row.expires_at,
    server: host(origin),
    invited_by: invitedBy,
    password: invitePassword(token.expose()),
  };
}

/// `u8::to_ascii_lowercase`.
function asciiLower(byte: number): number {
  return byte >= 0x41 && byte <= 0x5a ? byte + 0x20 : byte;
}

/// `str::eq_ignore_ascii_case`: the same bytes, ASCII letters compared without case.
function eqIgnoreAsciiCase(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (asciiLower(left[i] as number) !== asciiLower(right[i] as number)) return false;
  }
  return true;
}

/// The email the person keeps: theirs (`undefined`), or the one they typed when the invite allows it.
export function chosenEmail(row: InviteRow, person: Person, typed: string | null | undefined): string | undefined {
  if (typed === undefined || typed === null) {
    return undefined;
  }
  const email = normalizeEmail(typed);
  if (eqIgnoreAsciiCase(email, person.email)) {
    return undefined;
  }
  if (!row.email_editable) {
    throw OmzError.badRequest("email_locked", "this invite does not let you change the email");
  }
  return email;
}

/// Signs the person in with the link, after they chose their own password; the link is used up.
export async function accept(state: AppState, request: AcceptInvite): Promise<Response> {
  const pool = state.db().sql;
  const [row, person] = await findOpen(pool, request.token);
  const expected = invitePassword(request.token.expose());
  if (!sameSecret(expected, request.password.expose())) {
    throw OmzError.unauthorized();
  }
  const newEmail = chosenEmail(row, person, request.email);
  if (newEmail !== undefined) {
    await emails.ensureFree(state, pool, newEmail);
  }
  const newPassword = request.new_password;
  if (newPassword === undefined || newPassword === null) {
    throw OmzError.domain(
      403,
      "password_change_required",
      "choose your own password to finish",
      "Send the request again with new_password.",
    );
  }
  checkNewPassword("new_password", newPassword.expose());
  await claim(pool, row.id);
  try {
    await setUpAccount(state, person, newEmail, newPassword);
  } catch (error) {
    await unclaim(pool, row.id);
    throw error;
  }
  await recordJoin(pool, person, row, newEmail);
  return signIn(state, person.id);
}

/// Marks the link used, once: a second accept of the same link gets 410.
async function claim(pool: Sql, id: string): Promise<void> {
  const { count } = await run(
    pool,
    "UPDATE omz.people_invites SET used_at = now() " +
      "WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()",
    [id],
  );
  if (count === 0) {
    throw gone(
      "invite_used",
      "this invite link was already used",
      "Sign in with your email and the password you chose.",
    );
  }
}

async function unclaim(pool: Sql, id: string): Promise<void> {
  await run(pool, "UPDATE omz.people_invites SET used_at = NULL WHERE id = $1", [id]);
}

/// Keycloak's side: the new email when there is one, then the person's own password.
async function setUpAccount(
  state: AppState,
  person: Person,
  newEmail: string | undefined,
  password: Secret,
): Promise<void> {
  const kc = await Keycloak.new(state);
  if (newEmail !== undefined) {
    const patch: UserPatch = { email: newEmail };
    try {
      await kc.updateUser(person.id, patch);
    } catch (error) {
      if (error instanceof OmzError && error.kind === "conflict") {
        throw emails.taken(newEmail);
      }
      throw error;
    }
  }
  await kc.setPassword(person.id, password);
  forgetUser(person.id);
}

async function recordJoin(
  pool: Sql,
  person: Person,
  row: InviteRow,
  newEmail: string | undefined,
): Promise<void> {
  await transaction(pool, async (tx) => {
    const actor = Actor.user({ id: person.id, email: newEmail ?? person.email, roles: [] });
    if (newEmail !== undefined) {
      await emails.setPrimaryRow(tx, person.id, newEmail);
      await emails.recordPrimaryChange(tx, actor, person.id, person.email, newEmail);
    }
    await run(tx, "UPDATE omz.people SET joined_at = now(), updated_at = now() WHERE id = $1", [person.id]);
    await audit.record(tx, actor, "people.invite_accept", `person:${person.id}`, {
      email_changed: newEmail !== undefined,
      invite_id: row.id,
    });
  });
}

/// The waiting invite of each person who has not joined.
export async function fill(pool: Executor, people: Person[]): Promise<void> {
  const ids = people
    .filter((person) => person.joined_at === null || person.joined_at === undefined)
    .map((person) => person.id);
  if (ids.length === 0) {
    return;
  }
  const { rows } = await run<WaitingRow>(
    pool,
    "SELECT DISTINCT ON (person_id) person_id, id, email_editable, created_at, expires_at " +
      "FROM omz.people_invites WHERE person_id = ANY($1) AND used_at IS NULL AND revoked_at IS NULL " +
      "ORDER BY person_id, created_at DESC",
    [ids],
  );
  const now = nowTimestamp();
  const found = new Map<string, InviteStatus>();
  for (const row of rows) {
    const state: InviteState = after(row.expires_at, now) ? "open" : "expired";
    found.set(row.person_id, {
      id: row.id,
      state,
      email_editable: row.email_editable,
      created_at: row.created_at,
      expires_at: row.expires_at,
    });
  }
  for (const person of people) {
    const invite = found.get(person.id);
    found.delete(person.id);
    person.invite = invite ?? null;
  }
}
