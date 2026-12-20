// These database integration cases are not Rust inline tests; `store.rs` has none.
// They check the store against a real database and verify its query guarantees.
// Rows written by v0.2.5 store SHA-256 hashes of exact token text in `bytea`.
// PostgreSQL computes every expiry.
// API keys can be marked used at most once per minute.

import { describe, expect, test } from "bun:test";

import { Config, newId, OmzError, uuidVersion } from "../../core/index.ts";
import { spec } from "./index.ts";
import {
  claimHandoff,
  createApiKey,
  createHandoff,
  createSession,
  deleteKey,
  deleteSession,
  finishHandoff,
  FOLLOWS_OWNER,
  keyOwner,
  listKeys,
  type LoginState,
  openHandoff,
  revokeKeys,
  saveLoginState,
  sessionUser,
  takeLoginState,
  keyScopes,
  useKey,
} from "./store.ts";
import { stateWith, TempDb } from "./testing.ts";
import { hash } from "./token.ts";

const CHRONO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

async function rejection(promise: Promise<unknown>): Promise<OmzError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof OmzError) return error;
    throw error;
  }
  throw new Error("expected an error");
}

describe("store", () => {
  test("sessions_store_the_token_sha256_and_expire_in_thirty_days", async () => {
    const db = await TempDb.create();
    if (db === null) return;
    await using held = db;
    const state = await stateWith(Config.default(), held, [spec()]);
    const sql = state.db().sql;
    const user = newId();
    const token = await createSession(state, user);
    expect(token).toMatch(/^omz_s_[A-Za-z0-9_-]{43}$/);

    const [row] = await sql.unsafe(
      "SELECT encode(token_hash, 'hex') AS hex, token_hash = sha256(convert_to($1, 'UTF8')) AS same, user_id, " +
        "extract(epoch FROM expires_at - now())::float8 AS left, id " +
        "FROM omz.access_sessions",
      [token],
    );
    expect(row?.["hex"]).toBe(hash(token).toString("hex"));
    expect(row?.["same"]).toBe(true);
    expect(row?.["user_id"]).toBe(user);
    expect(uuidVersion(row?.["id"] as string)).toBe(7);
    const left = row?.["left"] as number;
    expect(left > 29.9 * 86400 && left <= 30 * 86400).toBe(true);
    expect(await sessionUser(sql, token)).toBe(user);
    expect(await sessionUser(sql, "omz_s_unknown")).toBeUndefined();

    // A session the Rust server wrote: only the SHA-256 of the token text is stored.
    const legacy = newId();
    await sql.unsafe(
      "INSERT INTO omz.access_sessions (id, token_hash, user_id, expires_at) " +
        "VALUES ($1, sha256(convert_to('omz_s_legacy', 'UTF8')), $2, now() + interval '1 day')",
      [newId(), legacy],
    );
    expect(await sessionUser(sql, "omz_s_legacy")).toBe(legacy);

    await sql.unsafe("UPDATE omz.access_sessions SET expires_at = now() - interval '1 second' WHERE user_id = $1", [
      user,
    ]);
    expect(await sessionUser(sql, token)).toBeUndefined();

    await deleteSession(sql, "omz_s_legacy");
    expect(await sessionUser(sql, "omz_s_legacy")).toBeUndefined();
    const [count] = await sql.unsafe("SELECT count(*)::int AS n FROM omz.access_sessions");
    expect(count?.["n"]).toBe(1);
    await state.db().close();
  });

  test("api_keys_keep_their_scopes_and_are_marked_used_at_most_once_a_minute", async () => {
    const db = await TempDb.create();
    if (db === null) return;
    await using held = db;
    const state = await stateWith(Config.default(), held, [spec()]);
    const sql = state.db().sql;
    const [owner, other] = [newId(), newId()];
    const odd = ["people:read", "a,b", '"q"', "NULL", "back\\slash", "{x}", " spaced ", "é"];
    const first = await createApiKey(state, owner, "ci", odd);
    const second = await createApiKey(state, owner, "empty", []);
    const kept = await createApiKey(state, other, "c", ["people:read"]);
    expect(first.token).toMatch(/^omz_k_[A-Za-z0-9_-]{43}$/);
    expect(uuidVersion(first.id)).toBe(7);

    const [stored] = await sql.unsafe(
      "SELECT token_hash = sha256(convert_to($1, 'UTF8')) AS same, last_used_at FROM omz.access_api_keys WHERE id = $2",
      [first.token, first.id],
    );
    expect(stored).toEqual({ same: true, last_used_at: null } as never);

    expect(await useKey(sql, first.token)).toEqual({ id: first.id, owner, scopes: odd, later: [] });
    // Another module reads a key's scopes by its id, as services does for a module's own key.
    expect(await keyScopes(state, kept.id)).toEqual(["people:read"]);
    expect(await keyScopes(state, second.id)).toEqual([]);
    expect(await keyScopes(state, newId())).toBeUndefined();
    expect(await useKey(sql, second.token)).toEqual({ id: second.id, owner, scopes: [], later: [] });
    expect(await useKey(sql, "omz_k_unknown")).toBeUndefined();

    const lastUsed = async (id: string) =>
      (await sql.unsafe("SELECT last_used_at FROM omz.access_api_keys WHERE id = $1", [id]))[0]?.["last_used_at"];
    const marked = await lastUsed(first.id);
    expect(marked).toMatch(CHRONO);
    await useKey(sql, first.token);
    expect(await lastUsed(first.id)).toBe(marked);
    await sql.unsafe("UPDATE omz.access_api_keys SET last_used_at = now() - interval '61 seconds' WHERE id = $1", [
      first.id,
    ]);
    const old = await lastUsed(first.id);
    await useKey(sql, first.token);
    const [fresh] = await sql.unsafe(
      "SELECT last_used_at > now() - interval '5 seconds' AS recent FROM omz.access_api_keys WHERE id = $1",
      [first.id],
    );
    expect(fresh?.["recent"]).toBe(true);
    expect(await lastUsed(first.id)).not.toBe(old);

    // A key the Rust server wrote.
    const legacy = newId();
    await sql.unsafe(
      "INSERT INTO omz.access_api_keys (id, token_hash, owner, name, scopes) " +
        "VALUES ($1, sha256(convert_to('omz_k_legacy', 'UTF8')), $2, 'old', ARRAY['chat:read'])",
      [legacy, other],
    );
    expect(await useKey(sql, "omz_k_legacy")).toEqual({ id: legacy, owner: other, scopes: ["chat:read"], later: [] });

    const listed = await listKeys(sql, owner);
    const fields = ["id", "name", "scopes", "created_at", "last_used_at", "follows_owner", "later"];
    expect(listed.map((key) => Object.keys(key))).toEqual([fields, fields]);
    expect(listed.map((key) => [key.id, key.name, key.scopes, key.follows_owner, key.later])).toEqual([
      [first.id, "ci", odd, false, []],
      [second.id, "empty", [], false, []],
    ]);
    expect(listed[0]?.created_at).toMatch(CHRONO);
    expect(listed[1]?.last_used_at).toMatch(CHRONO);
    const unused = await createApiKey(state, owner, "unused", []);
    expect((await listKeys(sql, owner)).find((key) => key.id === unused.id)?.last_used_at).toBeNull();
    expect(await listKeys(sql, newId())).toEqual([]);

    // A key made without scopes of its own follows its owner, and the marker never shows.
    // A module whose row is written after the key is among the key's `later` modules.
    const agent = newId();
    await createApiKey(state, agent, "agent", ["people:read", FOLLOWS_OWNER]);
    await sql.unsafe("UPDATE omz.modules SET updated_at = now() + interval '1 hour' WHERE id = $1", [spec().id]);
    expect((await listKeys(sql, agent)).map((key) => [key.scopes, key.follows_owner, key.later])).toEqual([
      [["people:read"], true, [spec().id]],
    ]);

    expect(await keyOwner(sql, kept.id)).toBe(other);
    const missing = await rejection(keyOwner(sql, newId()));
    expect([missing.kind, missing.status(), missing.body()]).toEqual([
      "not_found",
      404,
      { error: { code: "not_found", message: "api key not found", hint: missing.body().error.hint } },
    ]);

    await deleteKey(sql, second.id);
    expect(await useKey(sql, second.token)).toBeUndefined();
    await deleteKey(sql, second.id);
    expect(await revokeKeys(state, owner)).toBe(2);
    expect(await revokeKeys(state, owner)).toBe(0);
    expect(await useKey(sql, kept.token)).toEqual({ id: kept.id, owner: other, scopes: ["people:read"], later: [spec().id] });
    await state.db().close();
  });

  test("login_states_are_taken_once_while_fresh", async () => {
    const db = await TempDb.create();
    if (db === null) return;
    await using held = db;
    const state = await stateWith(Config.default(), held, [spec()]);
    const sql = state.db().sql;
    const [person, handoff] = [newId(), newId()];
    const states: [string, LoginState][] = [
      ["s1", { verifier: "v1", redirectUri: "https://a.example.com/cb", flow: { kind: "Login" } }],
      ["s2", { verifier: "v2", redirectUri: "r2", flow: { kind: "Login", returnTo: "/chat" } }],
      ["s3", { verifier: "v3", redirectUri: "r3", flow: { kind: "Register", person } }],
      ["s4", { verifier: "v4", redirectUri: "r4", flow: { kind: "Register", person, returnTo: "/me" } }],
      ["s5", { verifier: "v5", redirectUri: "r5", flow: { kind: "Handoff", id: handoff } }],
    ];
    for (const [key, login] of states) await saveLoginState(sql, key, login);
    const [lifetime] = await sql.unsafe(
      "SELECT bool_and(expires_at - now() BETWEEN interval '9 minutes 50 seconds' AND interval '10 minutes') AS ok " +
        "FROM omz.access_login_states",
    );
    expect(lifetime?.["ok"]).toBe(true);
    const [columns] = await sql.unsafe(
      "SELECT return_to, person, handoff FROM omz.access_login_states WHERE state = 's5'",
    );
    expect(columns).toEqual({ return_to: null, person: null, handoff } as never);
    for (const [key, login] of states) {
      expect(await takeLoginState(sql, key)).toEqual(login);
      expect(await takeLoginState(sql, key)).toBeUndefined();
    }

    // An expired state is gone, and saving a new state forgets the expired ones.
    await saveLoginState(sql, "late", states[0]![1]);
    await sql.unsafe("UPDATE omz.access_login_states SET expires_at = now() - interval '1 second'");
    expect(await takeLoginState(sql, "late")).toBeUndefined();
    await saveLoginState(sql, "stale", states[0]![1]);
    await sql.unsafe("UPDATE omz.access_login_states SET expires_at = now() - interval '1 second'");
    await saveLoginState(sql, "new", states[1]![1]);
    const left = await sql.unsafe("SELECT state FROM omz.access_login_states ORDER BY state");
    expect(left.map((row) => row["state"])).toEqual(["new"]);

    // A row the Rust server wrote before migration 3001 reads as a plain sign-in.
    await sql.unsafe(
      "INSERT INTO omz.access_login_states (state, verifier, redirect_uri, expires_at) " +
        "VALUES ('old', 'vo', 'ro', now() + interval '1 minute')",
    );
    expect(await takeLoginState(sql, "old")).toEqual({ verifier: "vo", redirectUri: "ro", flow: { kind: "Login" } });
    await state.db().close();
  });

  test("handoffs_answer_their_poller_once", async () => {
    const db = await TempDb.create();
    if (db === null) return;
    await using held = db;
    const state = await stateWith(Config.default(), held, [spec()]);
    const sql = state.db().sql;
    const person = newId();

    const handoff = await createHandoff(sql, "password");
    expect(uuidVersion(handoff.id)).toBe(7);
    expect(handoff.pollToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(handoff.expiresAt).toMatch(CHRONO);
    const [row] = await sql.unsafe(
      "SELECT poll_hash = sha256(convert_to($1, 'UTF8')) AS same, " +
        "expires_at - now() BETWEEN interval '9 minutes 50 seconds' AND interval '10 minutes' AS ten, " +
        "expires_at = $2::timestamptz AS returned FROM omz.access_handoffs WHERE id = $3",
      [handoff.pollToken, handoff.expiresAt, handoff.id],
    );
    expect(row).toEqual({ same: true, ten: true, returned: true } as never);

    expect(await openHandoff(sql, handoff.id)).toBe("password");
    expect(await openHandoff(sql, newId())).toBeUndefined();
    expect(await claimHandoff(sql, handoff.id, "wrong")).toEqual({ kind: "Unknown" });
    expect(await claimHandoff(sql, newId(), handoff.pollToken)).toEqual({ kind: "Unknown" });
    expect(await claimHandoff(sql, handoff.id, handoff.pollToken)).toEqual({ kind: "Pending" });
    expect(await finishHandoff(sql, handoff.id, person)).toBe(true);
    expect(await finishHandoff(sql, handoff.id, newId())).toBe(false);
    expect(await openHandoff(sql, handoff.id)).toBeUndefined();
    expect(await claimHandoff(sql, handoff.id, "wrong")).toEqual({ kind: "Unknown" });
    expect(await claimHandoff(sql, handoff.id, handoff.pollToken)).toEqual({ kind: "Done", person });
    expect(await claimHandoff(sql, handoff.id, handoff.pollToken)).toEqual({ kind: "Unknown" });

    const expire = (id: string, ago: string) =>
      sql`UPDATE omz.access_handoffs SET expires_at = now() - ${ago}::interval WHERE id = ${id}`;
    const late = await createHandoff(sql, "passkey");
    await expire(late.id, "1 second");
    expect(await openHandoff(sql, late.id)).toBeUndefined();
    expect(await finishHandoff(sql, late.id, person)).toBe(false);
    expect(await claimHandoff(sql, late.id, late.pollToken)).toEqual({ kind: "Expired" });

    // A finished handoff that expired before its app polled is not handed over.
    const slow = await createHandoff(sql, "password");
    expect(await finishHandoff(sql, slow.id, person)).toBe(true);
    await expire(slow.id, "1 second");
    expect(await claimHandoff(sql, slow.id, slow.pollToken)).toEqual({ kind: "Expired" });

    // Starting a handoff forgets those expired for more than a day.
    await expire(late.id, "25 hours");
    await expire(slow.id, "23 hours");
    const next = await createHandoff(sql, "password");
    const ids = await sql.unsafe("SELECT id FROM omz.access_handoffs ORDER BY id");
    expect(ids.map((r) => r["id"])).toEqual([slow.id, next.id]);
    await state.db().close();
  });
});
