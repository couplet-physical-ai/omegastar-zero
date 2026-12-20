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
}

export interface KeyRow {
  id: string;
  owner: string;
  scopes: string[];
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
      "WITH key AS (SELECT id, owner, scopes FROM omz.access_api_keys WHERE token_hash = $1), " +
        "touched AS (UPDATE omz.access_api_keys SET last_used_at = now() " +
        "WHERE id IN (SELECT id FROM key) " +
        "AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')) " +
        "SELECT id, owner, scopes FROM key",
      [hash(token)],
    ),
  );
  const row = optional(rows);
  if (row === undefined) return undefined;
  return { id: row["id"] as string, owner: row["owner"] as string, scopes: row["scopes"] as string[] };
}

export async function listKeys(sql: Sql, owner: string): Promise<KeyView[]> {
  const rows = await query(() =>
    sql.unsafe(
      "SELECT id, name, scopes, created_at, last_used_at FROM omz.access_api_keys WHERE owner = $1 ORDER BY id",
      [owner],
    ),
  );
  return rows.map((row) => ({
    id: row["id"] as string,
    name: row["name"] as string,
    scopes: row["scopes"] as string[],
    created_at: row["created_at"] as string,
    last_used_at: (row["last_used_at"] as string | null) ?? null,
  }));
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
  const rows = await query(() =>
    sql.unsafe(
      "DELETE FROM omz.access_login_states WHERE state = $1 " +
        "RETURNING verifier, redirect_uri, return_to, person, handoff, expires_at > now() AS fresh",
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
  return { verifier: row["verifier"] as string, redirectUri: row["redirect_uri"] as string, flow };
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
