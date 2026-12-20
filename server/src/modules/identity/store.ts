//! Sessions, API keys, browser login-state round trips and sign-in handoffs in PostgreSQL.
//! SQL text and bind order remain unchanged. Tokens never reach the database.
//! Only their SHA-256 hashes (`bytea`) are stored, so rows written by the Rust server keep working.

import { type AppState, newId, OmzError, one, optional, query, type Sql } from "../../core/index.ts";
import { hash, KEY_PREFIX, randomToken, SESSION_PREFIX } from "./token.ts";

/// A freshly created API key. The token is shown once and only its hash is stored.
export interface NewKey {
  id: string;
  token: string;
}

/// An API key as listed to its owner, without the token (serde field order).
export interface KeyView {
  id: string;
  name: string;
  scopes: string[];
  /// chrono text, as `DateTime<Utc>` serialized.
  created_at: string;
  last_used_at: string | null;
  /// Whether the key was made without scopes of its own, so it holds what its owner holds at each use.
  follows_owner: boolean;
  /// Names of the enabled modules added after the key was made that its owner can use and the key cannot reach.
  cannot_reach: string[];
  /// Whether this key makes the request that lists it.
  current: boolean;
}

/// A stored key as [`listKeys`] reads it: [`KeyView`] without `cannot_reach` and `current`.
/// `later` holds the modules whose `omz.modules` row was written after the key was made.
export interface ListedKey extends Omit<KeyView, "cannot_reach" | "current"> {
  later: string[];
}

export interface KeyRow {
  id: string;
  owner: string;
  scopes: string[];
  /// The modules that came after the key was made, as [`listKeys`] counts them.
  later: string[];
}

/// Starts a 30-day session for the Keycloak user `user` and returns its `omz_s_…` token.
export async function createSession(state: AppState, user: string): Promise<string> {
  const token = randomToken(SESSION_PREFIX);
  const params = [newId(), hash(token), user];
  const sql = state.db().sql;
  await query(() =>
    sql.unsafe(
      "INSERT INTO omz.access_sessions (id, token_hash, user_id, expires_at) " +
        "VALUES ($1, $2, $3, now() + interval '30 days')",
      params,
    ),
  );
  return token;
}

/// Creates a personal API key of `owner` limited to `scopes` and returns its `omz_k_…` token.
/// Callers check that the owner holds the scopes.
/// Stored among a key's scopes when it was made without scopes of its own.
/// Such a key holds whatever its owner holds at each use, so a permission added later reaches it.
/// The key also keeps the owner's permissions of the day it was made, so a server that does not know the marker
/// (a rollback) reads it as before. No permission or role can have this name.
export const FOLLOWS_OWNER = "~owner";

/// Marks a key made on v0.3.0 whose Member or Guest scope stands for the permissions that role grants.
/// A key without it holds a role's name only, as every key did on v0.2.5, so an update never widens an existing key.
/// A server that does not know the marker (a rollback) reads it as a name that opens nothing, as [`FOLLOWS_OWNER`].
export const ROLE_GRANTS = "~grants";

/// The scopes a person sees: without [`FOLLOWS_OWNER`] and [`ROLE_GRANTS`].
export function shownScopes(scopes: readonly string[]): string[] {
  return scopes.filter((scope) => scope !== FOLLOWS_OWNER && scope !== ROLE_GRANTS);
}

export async function createApiKey(state: AppState, owner: string, name: string, scopes: string[]): Promise<NewKey> {
  const id = newId();
  const token = randomToken(KEY_PREFIX);
  const params = [id, hash(token), owner, name, [...scopes]];
  const sql = state.db().sql;
  await query(() =>
    sql.unsafe(
      "INSERT INTO omz.access_api_keys (id, token_hash, owner, name, scopes) VALUES ($1, $2, $3, $4, $5)",
      params,
    ),
  );
  return { id, token };
}

export async function sessionUser(sql: Sql, token: string): Promise<string | undefined> {
  const rows = await query(() =>
    sql.unsafe("SELECT user_id FROM omz.access_sessions WHERE token_hash = $1 AND expires_at > now()", [hash(token)]),
  );
  return optional(rows)?.["user_id"] as string | undefined;
}

export async function deleteSession(sql: Sql, token: string): Promise<void> {
  await query(() => sql.unsafe("DELETE FROM omz.access_sessions WHERE token_hash = $1", [hash(token)]));
}

/// The key behind `token`, marking it used at most once a minute.
export async function useKey(sql: Sql, token: string): Promise<KeyRow | undefined> {
  const rows = await query(() =>
    sql.unsafe(
      "WITH key AS (SELECT id, owner, scopes, created_at FROM omz.access_api_keys WHERE token_hash = $1), " +
        "touched AS (UPDATE omz.access_api_keys SET last_used_at = now() " +
        "WHERE id IN (SELECT id FROM key) " +
        "AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')) " +
        "SELECT id, owner, scopes, " +
        "ARRAY(SELECT m.id FROM omz.modules m WHERE m.updated_at > key.created_at ORDER BY m.id) AS later FROM key",
      [hash(token)],
    ),
  );
  const row = optional(rows);
  if (row === undefined) return undefined;
  return {
    id: row["id"] as string,
    owner: row["owner"] as string,
    scopes: row["scopes"] as string[],
    later: row["later"] as string[],
  };
}

export async function listKeys(sql: Sql, owner: string): Promise<ListedKey[]> {
  const rows = await query(() =>
    sql.unsafe(
      "SELECT k.id, k.name, k.scopes, k.created_at, k.last_used_at, " +
        "ARRAY(SELECT m.id FROM omz.modules m WHERE m.updated_at > k.created_at ORDER BY m.id) AS later " +
        "FROM omz.access_api_keys k WHERE k.owner = $1 ORDER BY k.id",
      [owner],
    ),
  );
  return rows.map((row) => {
    const scopes = row["scopes"] as string[];
    return {
      id: row["id"] as string,
      name: row["name"] as string,
      scopes: shownScopes(scopes),
      created_at: row["created_at"] as string,
      last_used_at: (row["last_used_at"] as string | null) ?? null,
      follows_owner: scopes.includes(FOLLOWS_OWNER),
      later: row["later"] as string[],
    };
  });
}

export async function keyOwner(sql: Sql, id: string): Promise<string> {
  const rows = await query(() => sql.unsafe("SELECT owner FROM omz.access_api_keys WHERE id = $1", [id]));
  const row = optional(rows);
  if (row === undefined) throw OmzError.notFound("api key");
  return row["owner"] as string;
}

export async function deleteKey(sql: Sql, id: string): Promise<void> {
  await query(() => sql.unsafe("DELETE FROM omz.access_api_keys WHERE id = $1", [id]));
}

/// Revokes every API key of `owner`, as when a service module goes away, and returns how many there were.
export async function revokeKeys(state: AppState, owner: string): Promise<number> {
  const sql = state.db().sql;
  const done = await query(() => sql.unsafe("DELETE FROM omz.access_api_keys WHERE owner = $1", [owner]));
  return done.count;
}

/// The scopes API key `id` was made with, or `undefined` when there is no such key (revoked or never made).
export async function keyScopes(state: AppState, id: string): Promise<string[] | undefined> {
  const sql = state.db().sql;
  const rows = await query(() => sql.unsafe("SELECT scopes FROM omz.access_api_keys WHERE id = $1", [id]));
  const scopes = optional(rows)?.["scopes"];
  return Array.isArray(scopes) ? scopes.map(String) : undefined;
}

/// What a browser round trip through Keycloak is for.
export type Flow =
  /// Sign in and land on `returnTo`, the app's home by default.
  | { kind: "Login"; returnTo?: string }
  /// Register a passkey for `person`, then land on `returnTo` or a page saying it is done.
  | { kind: "Register"; person: string; returnTo?: string }
  /// Sign in for an app waiting on handoff `id`.
  | { kind: "Handoff"; id: string };

/// A browser round trip in progress: the PKCE verifier, the redirect URI it used and what it is for.
export interface LoginState {
  verifier: string;
  redirectUri: string;
  flow: Flow;
}

/// A round trip taken back, with when it began (epoch milliseconds).
export interface TakenLogin {
  login: LoginState;
  startedMs: number | undefined;
}

/// Remembers a browser round trip under `state` for ten minutes.
export async function saveLoginState(sql: Sql, state: string, login: LoginState): Promise<void> {
  await query(() => sql.unsafe("DELETE FROM omz.access_login_states WHERE expires_at < now()"));
  const flow = login.flow;
  let returnTo: string | undefined;
  let person: string | undefined;
  let handoff: string | undefined;
  switch (flow.kind) {
    case "Login":
      returnTo = flow.returnTo;
      break;
    case "Register":
      returnTo = flow.returnTo;
      person = flow.person;
      break;
    case "Handoff":
      handoff = flow.id;
      break;
  }
  const params = [state, login.verifier, login.redirectUri, returnTo ?? null, person ?? null, handoff ?? null];
  await query(() =>
    sql.unsafe(
      "INSERT INTO omz.access_login_states " +
        "(state, verifier, redirect_uri, return_to, person, handoff, expires_at) " +
        "VALUES ($1, $2, $3, $4, $5, $6, now() + interval '10 minutes')",
      params,
    ),
  );
}

/// The round trip saved under `state` while unexpired, usable once.
export async function takeLoginState(sql: Sql, state: string): Promise<LoginState | undefined> {
  return (await takeLogin(sql, state))?.login;
}

/// [`takeLoginState`], with when the round trip began: the lock removes a user Keycloak made since then.
export async function takeLogin(sql: Sql, state: string): Promise<TakenLogin | undefined> {
  const rows = await query(() =>
    sql.unsafe(
      "DELETE FROM omz.access_login_states WHERE state = $1 " +
        "RETURNING verifier, redirect_uri, return_to, person, handoff, expires_at > now() AS fresh, " +
        "(extract(epoch FROM expires_at - interval '10 minutes') * 1000)::float8 AS started_ms",
      [state],
    ),
  );
  const row = optional(rows);
  if (row === undefined) return undefined;
  const returnTo = (row["return_to"] as string | null) ?? undefined;
  const person = (row["person"] as string | null) ?? undefined;
  const handoff = (row["handoff"] as string | null) ?? undefined;
  const withReturn = returnTo === undefined ? {} : { returnTo };
  let flow: Flow;
  if (handoff !== undefined) flow = { kind: "Handoff", id: handoff };
  else if (person !== undefined) flow = { kind: "Register", person, ...withReturn };
  else flow = { kind: "Login", ...withReturn };
  if (row["fresh"] !== true) return undefined;
  const started = Number(row["started_ms"]);
  const login: LoginState = { verifier: row["verifier"] as string, redirectUri: row["redirect_uri"] as string, flow };
  return { login, startedMs: Number.isFinite(started) ? started : undefined };
}

/// A sign-in another app waits for, as returned once to its creator.
export interface NewHandoff {
  id: string;
  pollToken: string;
  /// chrono text, as `DateTime<Utc>` serialized.
  expiresAt: string;
}

/// Where a handoff stands for the app polling it.
export type Claim = { kind: "Unknown" } | { kind: "Expired" } | { kind: "Pending" } | { kind: "Done"; person: string };

/// Starts a ten-minute handoff signed in with `method`. Handoffs expired for a day are forgotten.
export async function createHandoff(sql: Sql, method: string): Promise<NewHandoff> {
  await query(() => sql.unsafe("DELETE FROM omz.access_handoffs WHERE expires_at < now() - interval '1 day'"));
  const id = newId();
  const pollToken = randomToken("");
  const params = [id, hash(pollToken), method];
  const rows = await query(() =>
    sql.unsafe(
      "INSERT INTO omz.access_handoffs (id, poll_hash, method, expires_at) " +
        "VALUES ($1, $2, $3, now() + interval '10 minutes') RETURNING expires_at",
      params,
    ),
  );
  return { id, pollToken, expiresAt: one(rows)["expires_at"] as string };
}

/// The sign-in method of a handoff nobody has finished yet, while it is unexpired.
export async function openHandoff(sql: Sql, id: string): Promise<string | undefined> {
  const rows = await query(() =>
    sql.unsafe(
      "SELECT method FROM omz.access_handoffs WHERE id = $1 AND person IS NULL AND expires_at > now()",
      [id],
    ),
  );
  return optional(rows)?.["method"] as string | undefined;
}

/// Records that `person` signed in for the handoff; false when it expired or someone already did.
export async function finishHandoff(sql: Sql, id: string, person: string): Promise<boolean> {
  const done = await query(() =>
    sql.unsafe(
      "UPDATE omz.access_handoffs SET person = $2 WHERE id = $1 AND person IS NULL AND expires_at > now()",
      [id, person],
    ),
  );
  return done.count === 1;
}

/// Ends a handoff nobody finished, as a failed or refused sign-in does: the app polling it hears at once that it
/// expired, instead of waiting out its ten minutes.
export async function endHandoff(sql: Sql, id: string): Promise<void> {
  await query(() =>
    sql.unsafe("UPDATE omz.access_handoffs SET expires_at = now() WHERE id = $1 AND person IS NULL AND expires_at > now()", [id]),
  );
}

/// Checks the handoff for the app holding `pollToken`; a finished handoff answers once, then is gone.
export async function claimHandoff(sql: Sql, id: string, pollToken: string): Promise<Claim> {
  const pollHash = hash(pollToken);
  const done = await query(() =>
    sql.unsafe(
      "DELETE FROM omz.access_handoffs " +
        "WHERE id = $1 AND poll_hash = $2 AND person IS NOT NULL AND expires_at > now() " +
        "RETURNING person",
      [id, pollHash],
    ),
  );
  const person = optional(done)?.["person"] as string | undefined;
  if (person !== undefined) return { kind: "Done", person };
  const rows = await query(() =>
    sql.unsafe("SELECT expires_at > now() FROM omz.access_handoffs WHERE id = $1 AND poll_hash = $2", [id, pollHash]),
  );
  const row = optional(rows);
  if (row === undefined) return { kind: "Unknown" };
  return Object.values(row)[0] === true ? { kind: "Pending" } : { kind: "Expired" };
}
