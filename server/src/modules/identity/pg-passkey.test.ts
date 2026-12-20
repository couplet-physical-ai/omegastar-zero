// Passkey sign-in, registration, and handoffs run against a real PostgreSQL database.
// Keycloak is not required; set `OMZ_TEST_DATABASE_URL` to enable the tests.

import { expect, test } from "bun:test";

import { type AppState, Config, newId, settings, uuidSimple } from "../../core/index.ts";
import { GOOGLE_SETTING, PASSKEY_SETTING } from "./bootstrap.ts";
import { finish, type Outcome } from "./flows.ts";
import { createSession } from "./index.ts";
import { Enabled } from "./kc.ts";
import {
  claimHandoff,
  createHandoff,
  finishHandoff,
  type Flow,
  type LoginState,
  saveLoginState,
  takeLoginState,
} from "./store.ts";
import { app, at, call, queryValue, remember, state as stateFor, TempDb, text, type Value } from "./testing.ts";

function domain(): Config {
  const config = Config.default();
  config.domain = "work.example.com";
  return config;
}

async function passkeysOn(state: AppState): Promise<void> {
  await settings.set(state.db().sql, PASSKEY_SETTING, "work.example.com");
}

async function member(state: AppState): Promise<[string, string]> {
  const person = newId();
  remember(person, ["member"], Enabled.Yes);
  const session = await createSession(state, person);
  return [person, `Bearer ${session}`];
}

function claimWith(token: string): Value {
  return { poll_token: token };
}

function signedIn(user: string, action: string | undefined): Outcome {
  return { kind: "SignedIn", user, action };
}

async function close(state: AppState, db: TempDb): Promise<void> {
  await state.db().close();
  await db.drop();
}

test("without_a_domain_passkeys_are_off_and_say_why", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(domain(), db);
  const routes = app(st);
  const [, , providers] = await call(routes, "GET", "/api/auth/providers", []);
  expect(providers["passkey"]).toBe(false);
  let [status, headers] = await call(routes, "GET", "/api/auth/passkey/start", []);
  expect([status, headers.get("location")]).toEqual([303, "/?login_error=passkeys_unavailable"]);
  const [, session] = await member(st);
  const auth: [string, string][] = [["authorization", session]];
  let body: Value;
  [status, , body] = await call(routes, "POST", "/api/me/passkeys/register", auth, {});
  expect([status, at(body, "error", "code")]).toEqual([409, "passkeys_unavailable"]);
  for (const [method, code] of [
    ["passkey", "passkeys_unavailable"],
    ["google", "google_unavailable"],
  ] as const) {
    [status, , body] = await call(routes, "POST", "/api/auth/handoff", [], { method });
    expect([status, at(body, "error", "code")]).toEqual([409, code]);
  }
  await close(st, db);
});

test("passkey_sign_in_starts_in_keycloak_and_returns_where_asked", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(domain(), db);
  await passkeysOn(st);
  const routes = app(st);
  const [, , providers] = await call(routes, "GET", "/api/auth/providers", []);
  expect(providers["passkey"]).toBe(true);
  for (const bad of ["//evil.example.com", "https%3A%2F%2Fevil.example.com"]) {
    const uri = `/api/auth/passkey/start?return=${bad}`;
    const [status, , body] = await call(routes, "GET", uri, []);
    expect([bad, status, at(body, "error", "code")]).toEqual([bad, 400, "invalid_return"]);
  }
  const uri = "/api/auth/passkey/start?return=%2Fdocs%3Fx%3D1";
  let [status, headers] = await call(routes, "GET", uri, []);
  expect(status).toBe(303);
  const location = headers.get("location") as string;
  expect(location.startsWith("https://work.example.com/kc/realms/omz/protocol/openid-connect/auth?")).toBe(true);
  expect(queryValue(location, "kc_idp_hint")).toBeUndefined();
  expect(queryValue(location, "prompt")).toBe("login");
  expect(queryValue(location, "code_challenge_method")).toBe("S256");
  let loginState = queryValue(location, "state") as string;
  const saved = (await takeLoginState(st.db().sql, loginState)) as LoginState;
  expect(saved.flow).toEqual({ kind: "Login", returnTo: "/docs?x=1" });

  [, headers] = await call(routes, "GET", "/api/auth/passkey/start", []);
  loginState = queryValue(headers.get("location") as string, "state") as string;
  const cancelled = `/api/auth/callback?error=access_denied&state=${loginState}`;
  [status, headers] = await call(routes, "GET", cancelled, []);
  expect([status, headers.get("location")]).toEqual([303, "/?login_error=access_denied"]);
  await close(st, db);
});

test("registering_a_passkey_uses_the_keycloak_action_for_the_signed_in_person", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(domain(), db);
  await passkeysOn(st);
  const routes = app(st);
  let [status] = await call(routes, "POST", "/api/me/passkeys/register", [], {});
  expect(status).toBe(401);
  const [person, session] = await member(st);
  const auth: [string, string][] = [["authorization", session]];
  let body: Value;
  [status, , body] = await call(routes, "POST", "/api/me/passkeys/register", auth, {
    return: "/settings/security",
  });
  expect([status, body]).toEqual([200, body]);
  expect(status).toBe(200);
  const url = body["url"] as string;
  expect(queryValue(url, "kc_action")).toBe("webauthn-register-passwordless");
  expect(queryValue(url, "login_hint")).toBe(`${uuidSimple(person)}@example.com`);
  const loginState = queryValue(url, "state") as string;
  const saved = (await takeLoginState(st.db().sql, loginState)) as LoginState;
  expect(saved.flow).toEqual({ kind: "Register", person, returnTo: "/settings/security" });
  await close(st, db);
});

test("login_states_keep_their_flow_once", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(Config.default(), db);
  const sql = st.db().sql;
  const flows: Flow[] = [
    { kind: "Login" },
    { kind: "Login", returnTo: "/a" },
    { kind: "Register", person: newId() },
    { kind: "Handoff", id: newId() },
  ];
  for (const [n, flow] of flows.entries()) {
    const login: LoginState = {
      verifier: `v${n}`,
      redirectUri: "https://work.example.com/api/auth/callback",
      flow,
    };
    const key = `s${n}`;
    await saveLoginState(sql, key, login);
    expect(await takeLoginState(sql, key)).toEqual(login);
    expect(await takeLoginState(sql, key)).toBeUndefined();
  }
  await close(st, db);
});

test("each_flow_finishes_its_own_way", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(domain(), db);
  const person = newId();

  const login: Flow = { kind: "Login", returnTo: "/docs" };
  const response = await finish(st, login, signedIn(person, undefined));
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe("/docs");
  expect((response.headers.get("set-cookie") ?? "").startsWith("omz_session=omz_s_")).toBe(true);
  const home = await finish(st, { kind: "Login" }, signedIn(person, undefined));
  expect(home.headers.get("location")).toBe("/");

  await close(st, db);
});

test("registrations_land_on_the_app_or_a_page", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(domain(), db);
  const person = newId();
  const register = (returnTo: string | undefined): Flow =>
    returnTo === undefined ? { kind: "Register", person } : { kind: "Register", person, returnTo };
  const back = await finish(st, register("/s"), signedIn(person, "success"));
  expect(back.headers.get("location")).toBe("/s?passkey=added");
  expect(back.headers.get("set-cookie")).toBeNull();
  const other = await finish(st, register("/s"), signedIn(newId(), "success"));
  expect(other.headers.get("location")).toBe("/s?passkey=wrong_account");
  const [status, page] = await text(await finish(st, register(undefined), signedIn(person, "success")));
  expect(status).toBe(200);
  expect(page).toContain("Passkey added");
  const [, failed] = await text(await finish(st, register(undefined), { kind: "Failed", error: "x" }));
  expect(failed).toContain("not added");

  await close(st, db);
});

test("a_handoff_finishes_once_in_the_browser_and_is_claimed_once", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(domain(), db);
  const person = newId();
  const sql = st.db().sql;
  const handoff = await createHandoff(sql, "passkey");
  let [status, page] = await text(await finish(st, { kind: "Handoff", id: handoff.id }, { kind: "Failed", error: "x" }));
  expect(status).toBe(200);
  expect(page).toContain("did not finish");
  [status, page] = await text(await finish(st, { kind: "Handoff", id: handoff.id }, signedIn(person, undefined)));
  expect(status).toBe(200);
  expect(page).toContain("You are signed in");
  [status] = await text(await finish(st, { kind: "Handoff", id: handoff.id }, signedIn(person, undefined)));
  expect(status).toBe(410);
  expect(await claimHandoff(sql, handoff.id, handoff.pollToken)).toEqual({ kind: "Done", person });
  expect(await claimHandoff(sql, handoff.id, handoff.pollToken)).toEqual({ kind: "Unknown" });
  await close(st, db);
});

test("google_handoffs_go_straight_to_google", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(domain(), db);
  await settings.set(st.db().sql, GOOGLE_SETTING, true);
  const routes = app(st);
  const [status, , google] = await call(routes, "POST", "/api/auth/handoff", [], { method: "google" });
  expect(status).toBe(201);
  const open = (google["url"] as string).replace("https://work.example.com", "");
  const [, headers] = await call(routes, "GET", open, []);
  expect(queryValue(headers.get("location") as string, "kc_idp_hint")).toBe("google");

  await close(st, db);
});

test("handoffs_wait_for_the_browser_then_expire", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(domain(), db);
  await passkeysOn(st);
  const routes = app(st);
  let [status, , body] = await call(routes, "POST", "/api/auth/handoff", [], { method: "email" });
  expect([status, body]).toEqual([422, body]);
  let handoff: Value;
  [status, , handoff] = await call(routes, "POST", "/api/auth/handoff", [], { method: "passkey" });
  expect(status).toBe(201);
  const id = handoff["id"] as string;
  const pollToken = handoff["poll_token"] as string;
  expect(handoff["url"]).toBe(`https://work.example.com/api/auth/handoff/${id}/open`);
  expect(typeof handoff["expires_at"]).toBe("string");
  let headers: Headers;
  [status, headers] = await call(routes, "GET", `/api/auth/handoff/${id}/open`, []);
  expect(status).toBe(303);
  const location = headers.get("location") as string;
  expect(queryValue(location, "kc_idp_hint")).toBeUndefined();
  const loginState = queryValue(location, "state") as string;
  const sql = st.db().sql;
  const saved = (await takeLoginState(sql, loginState)) as LoginState;
  expect(saved.flow).toEqual({ kind: "Handoff", id });

  const claim = `/api/auth/handoff/${id}/claim`;
  [status, , body] = await call(routes, "POST", claim, [], claimWith("wrong"));
  expect([status, body]).toEqual([404, body]);
  [status, , body] = await call(routes, "POST", claim, [], claimWith(pollToken));
  expect([status, body]).toEqual([202, { status: "pending" }]);
  const rows = await sql.unsafe("SELECT poll_hash FROM omz.access_handoffs WHERE id = $1", [id]);
  const stored = Buffer.from((rows[0] as Record<string, Uint8Array>)["poll_hash"] as Uint8Array);
  expect(stored.equals(Buffer.from(pollToken, "utf8"))).toBe(false);

  await close(st, db);
});

test("expired_handoffs_are_gone", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(domain(), db);
  await passkeysOn(st);
  const routes = app(st);
  const sql = st.db().sql;
  const handoff = await createHandoff(sql, "passkey");
  const id = handoff.id;
  const pollToken = handoff.pollToken;
  const claim = `/api/auth/handoff/${id}/claim`;
  await sql.unsafe("UPDATE omz.access_handoffs SET expires_at = now() - interval '1 second'");
  let [status, , body] = await call(routes, "POST", claim, [], { poll_token: pollToken });
  expect([status, at(body, "error", "code")]).toEqual([410, "handoff_expired"]);
  [status, , body] = await call(routes, "GET", `/api/auth/handoff/${id}/open`, []);
  expect(status).toBe(410);
  expect(typeof body === "string" ? body : "").toContain("expired");
  expect(await finishHandoff(sql, id, newId())).toBe(false);
  await close(st, db);
});

test("your_security_endpoints_need_you", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(Config.default(), db);
  const routes = app(st);
  const id = newId();
  const calls: [string, string, Value | undefined][] = [
    ["GET", "/api/me/security", undefined],
    ["GET", "/api/me/passkeys", undefined],
    ["PATCH", `/api/me/passkeys/${id}`, { label: "x" }],
    ["DELETE", `/api/me/passkeys/${id}`, undefined],
    ["POST", "/api/me/password", { new: "x" }],
    ["DELETE", "/api/me/password", undefined],
    ["POST", "/api/me/passkeys/register", {}],
  ];
  for (const [method, uri, body] of calls) {
    const [status] = await call(routes, method, uri, [], body);
    expect([uri, status]).toEqual([uri, 401]);
  }
  const [, session] = await member(st);
  const auth: [string, string][] = [["authorization", session]];
  const invalid: [string, string, Value, string, Value][] = [
    ["PATCH", `/api/me/passkeys/${id}`, { label: "  " }, "invalid_label", { label: "Use 1 to 100 characters" }],
    ["POST", "/api/me/password", { new: " " }, "invalid_password", { new: "A new password is required" }],
    ["POST", "/api/me/passkeys/register", { return: "https://evil.example.com" }, "invalid_return", null],
    ["POST", `/api/v1/access/users/${id}/password`, { password: "" }, "forbidden", null],
  ];
  for (const [method, uri, body, code, fields] of invalid) {
    const [status, , answer] = await call(routes, method, uri, auth, body);
    expect([uri, status, at(answer, "error", "code")]).toEqual([uri, status, code]);
    expect([uri, at(answer, "error", "fields")]).toEqual([uri, fields]);
  }
  await close(st, db);
});
