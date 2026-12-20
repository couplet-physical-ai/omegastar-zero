// Passkeys, passwords, and recovery against a real Keycloak use the same variables as `live.test.ts`.
// Passkey credentials are imported instead of registered.
// The browser ceremony is covered by `tests/e2e/passkey`.
// The test recreates `dev-passkeys` and deletes the realm at the end.

import { expect, test } from "bun:test";
import type { Hono } from "hono";

import { type AppState, Config, newId, OmzError, type OmzEnv, Secret, settings } from "../../core/index.ts";
import { GOOGLE_SETTING, PASSKEY_SETTING } from "./bootstrap.ts";
import { bootstrap, configureGoogle, createSession, reconfigure, setPublicUrl } from "./index.ts";
import { Keycloak, REALM_SETTING } from "./kc.ts";
import { app, at, call, state as stateFor, TempDb, type Value } from "./testing.ts";

const PUBLIC = "https://work.example.com";
const PASSWORD = "correct horse battery staple";

type App = Hono<OmzEnv>;

function realm(): string {
  return process.env["OMZ_TEST_KEYCLOAK_REALM_PER_PROCESS"] !== undefined
    ? `dev-passkeys-${process.pid}`
    : "dev-passkeys";
}

function config(): Config | undefined {
  const url = process.env["OMZ_TEST_KEYCLOAK_URL"];
  const user = process.env["OMZ_TEST_KEYCLOAK_ADMIN_USER"];
  const password = process.env["OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD"];
  if (url === undefined || user === undefined || password === undefined) return undefined;
  const made = Config.default();
  made.keycloak = { url, adminUser: user, adminPassword: new Secret(password) };
  return made;
}

async function dropRealm(state: AppState): Promise<void> {
  const kc = await Keycloak.master(state, realm());
  try {
    await kc.send(kc.request("DELETE", kc.url([])), "realm");
  } catch (error) {
    if (error instanceof OmzError && error.kind === "not_found") return;
    throw new Error(`cannot delete realm ${realm()}: ${String(error)}`, { cause: error });
  }
}

test("passkeys_passwords_and_recovery_against_keycloak", async () => {
  const cfg = config();
  if (cfg === undefined) {
    process.stderr.write("skipped: OMZ_TEST_KEYCLOAK_URL and admin credentials are not set\n");
    return;
  }
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(cfg, db);
  await settings.set(st.db().sql, REALM_SETTING, realm());
  await dropRealm(st);
  await bootstrap(st);
  await setPublicUrl(st, PUBLIC);
  let kc = await Keycloak.new(st);
  const routes = app(st);

  const admin = await adminOf(kc, routes);
  await policyFollowsThePublicUrl(st, routes);
  kc = await Keycloak.new(st);
  const ada = await importUser(kc, "ada@example.com", PASSWORD, ["Laptop", "Phone"]);
  let session = await signedIn(routes, "ada@example.com", PASSWORD);
  const passkeys = await listAndRename(routes, session);
  await passkeyOnly(routes, session, passkeys);
  await firstPassword(st, routes, ada);
  await adminReset(kc, routes, admin, ada);
  session = await signedIn(routes, "ada@example.com", "chosen by ada");
  await adminChosenPassword(routes, admin, ada, session);
  await clearPasskeys(kc, routes, admin, ada);
  await notReady(kc, routes, admin);
  await browserFlows(routes, session);
  await audited(st);
  await linkedAndLeftAlone(st, kc, routes, admin);

  await dropRealm(st);
  await st.db().close();
  await db.drop();
}, 600_000);

/// The realm, read with a fresh token: a new frontend URL voids the old ones.
async function realmRep(state: AppState): Promise<Value> {
  const kc = await Keycloak.new(state);
  return kc.getJson<Value>(kc.url([]), "realm");
}

async function policyFollowsThePublicUrl(state: AppState, routes: App): Promise<void> {
  const rep = await realmRep(state);
  const kc = await Keycloak.new(state);
  const policy = (field: string): Value => at(rep, `webAuthnPolicyPasswordless${field}`);
  expect([policy("RpId"), policy("PasskeysEnabled"), policy("Mediation"), policy("ResidentKey")]).toEqual([
    "work.example.com",
    true,
    "conditional",
    "required",
  ]);
  const clients = await kc.getJson<Value[]>(kc.url(["clients"]), "client");
  const ours = clients.find((c) => at(c, "clientId") === "omz-server");
  expect(at(ours, "webOrigins")).toEqual([PUBLIC, "+"]);
  await offWithoutADomain(state, routes);
  await setPublicUrl(state, PUBLIC);
  await reconfigure(state);
  await reconfigure(state);
  expect(at(await realmRep(state), "webAuthnPolicyPasswordlessRpId")).toBe("work.example.com");
  const [, , providers] = await call(routes, "GET", "/api/auth/providers", []);
  expect(at(providers, "passkey")).toBe(true);
}

async function offWithoutADomain(state: AppState, routes: App): Promise<void> {
  await setPublicUrl(state, "https://203.0.113.7:7443");
  const rep = await realmRep(state);
  expect(at(rep, "webAuthnPolicyPasswordlessPasskeysEnabled")).toBe(false);
  // `Option<Option<String>>` flattened: a stored null reads as none.
  const stored = await settings.get<string | null>(state.db().sql, PASSKEY_SETTING);
  expect(stored ?? undefined).toBeUndefined();
  const [, , providers] = await call(routes, "GET", "/api/auth/providers", []);
  expect(at(providers, "passkey")).toBe(false);
  const session = await signedIn(routes, "grace@example.com", PASSWORD);
  const me = await security(routes, session);
  expect([at(me, "passkeys_available"), at(me, "unavailable_reason")]).toEqual([false, "no_domain"]);
}

/// Creates a user with an optional password and imported passkeys named `passkeys`.
async function importUser(
  kc: Keycloak,
  email: string,
  password: string | undefined,
  passkeys: readonly string[],
): Promise<string> {
  const credentials: Value[] = passkeys.map((label, n) => {
    // `json!` objects serialize with sorted keys.
    const data = {
      aaguid: "00000000-0000-0000-0000-000000000000",
      attestationStatementFormat: "none",
      counter: 0,
      credentialId: `AAE${n}`,
      credentialPublicKey: "pQECAyYgASFYIA",
    };
    return {
      credentialData: JSON.stringify(data),
      secretData: "{}",
      type: "webauthn-passwordless",
      userLabel: label,
    };
  });
  if (password !== undefined) {
    credentials.push({ temporary: false, type: "password", value: password });
  }
  const body = {
    ifResourceExists: "FAIL",
    users: [
      {
        credentials,
        email,
        emailVerified: true,
        enabled: true,
        firstName: "Test",
        lastName: "Person",
        realmRoles: [`default-roles-${realm()}`],
        username: email,
      },
    ],
  };
  const response = await kc.send(kc.request("POST", kc.url(["partialImport"])).json(body), "user");
  const answer = (await response.json()) as Value;
  return at(answer, "results", 0, "id") as string;
}

async function login(routes: App, body: Value): Promise<[number, Value]> {
  const [status, , answer] = await call(routes, "POST", "/api/auth/login", [], body);
  return [status, answer];
}

async function signedIn(routes: App, email: string, password: string): Promise<string> {
  const [status, answer] = await login(routes, { email, password });
  expect([status, answer]).toEqual([200, answer]);
  return `Bearer ${at(answer, "session") as string}`;
}

async function security(routes: App, auth: string): Promise<Value> {
  const [status, , body] = await call(routes, "GET", "/api/me/security", [["authorization", auth]]);
  expect([status, body]).toEqual([200, body]);
  return body;
}

/// Lists Ada's two passkeys a page at a time, renames one and returns both ids.
async function listAndRename(routes: App, session: string): Promise<string[]> {
  const auth: [string, string][] = [["authorization", session]];
  const me = await security(routes, session);
  expect([at(me, "password"), at(me, "password_temporary"), at(me, "passkeys_available")]).toEqual([
    true,
    false,
    true,
  ]);
  expect((at(me, "passkeys") as Value[]).length).toBe(2);
  const [, , first] = await call(routes, "GET", "/api/me/passkeys?limit=1", auth);
  expect((at(first, "items") as Value[]).length).toBe(1);
  const cursor = at(first, "next_cursor") as string;
  const [, , second] = await call(routes, "GET", `/api/me/passkeys?limit=1&cursor=${cursor}`, auth);
  expect(at(second, "next_cursor")).toBeNull();
  const ids = [first, second].map((page) => at(page, "items", 0, "id") as string);
  const firstId = ids[0] as string;
  const path = `/api/me/passkeys/${firstId}`;
  let [status, , renamed] = await call(routes, "PATCH", path, auth, { label: " Work laptop " });
  expect([status, at(renamed, "label")]).toEqual([200, "Work laptop"]);
  const [, , all] = await call(routes, "GET", "/api/me/passkeys", auth);
  expect(
    (at(all, "items") as Value[]).some((p) => at(p, "id") === firstId && at(p, "label") === "Work laptop"),
  ).toBe(true);
  [status] = await call(routes, "PATCH", "/api/me/passkeys/nope", auth, { label: "x" });
  expect(status).toBe(404);
  return ids;
}

/// Drops Ada's password, then one passkey; the last one stays.
async function passkeyOnly(routes: App, session: string, passkeys: string[]): Promise<void> {
  const auth: [string, string][] = [["authorization", session]];
  let [status] = await call(routes, "DELETE", "/api/me/password", auth);
  expect(status).toBe(204);
  let answer: Value;
  [status, answer] = await login(routes, { email: "ada@example.com", password: PASSWORD });
  expect([status, at(answer, "error", "code")]).toEqual([401, "invalid_credentials"]);
  expect(at(await security(routes, session), "password")).toBe(false);
  [status] = await call(routes, "DELETE", "/api/me/password", auth);
  expect(status).toBe(404);
  expect(passkeys.length).toBe(2);
  const [first, last] = passkeys as [string, string];
  [status] = await call(routes, "DELETE", `/api/me/passkeys/${first}`, auth);
  expect(status).toBe(204);
  let body: Value;
  [status, , body] = await call(routes, "DELETE", `/api/me/passkeys/${last}`, auth);
  expect([status, at(body, "error", "code")]).toEqual([409, "last_credential"]);
}

/// A `me.password_set` body.
function set(current: string | null, next: string): Value {
  return { current, new: next };
}

/// A passkey-only account sets a first password from a session, never with an API key;
/// a password change needs the current one.
async function firstPassword(state: AppState, routes: App, ada: string): Promise<void> {
  const session = `Bearer ${await createSession(state, ada)}`;
  let [status, , key] = await call(routes, "POST", "/api/keys", [["authorization", session]], {
    name: "cli",
    scopes: ["people:read"],
  });
  expect([status, key]).toEqual([201, key]);
  const bearer = `Bearer ${at(key, "token") as string}`;
  let body: Value;
  [status, , body] = await call(routes, "POST", "/api/me/password", [["authorization", bearer]], set(null, PASSWORD));
  expect([status, at(body, "error", "code")]).toEqual([403, "session_required"]);
  [status] = await call(routes, "POST", "/api/me/password", [["authorization", session]], set(null, PASSWORD));
  expect(status).toBe(204);
  await signedIn(routes, "ada@example.com", PASSWORD);
  [status, , body] = await call(
    routes,
    "POST",
    "/api/me/password",
    [["authorization", bearer]],
    set("wrong", "a new long password"),
  );
  expect([status, at(body, "error", "code")]).toEqual([403, "wrong_password"]);
  [status] = await call(
    routes,
    "POST",
    "/api/me/password",
    [["authorization", bearer]],
    set(PASSWORD, "a new long password"),
  );
  expect(status).toBe(204);
  await signedIn(routes, "ada@example.com", "a new long password");
}

/// Rust's `admin`: Grace, an admin, signed in.
async function adminOf(kc: Keycloak, routes: App): Promise<string> {
  const grace = await importUser(kc, "grace@example.com", PASSWORD, []);
  await kc.grantRoles(grace, ["admin"]);
  return signedIn(routes, "grace@example.com", PASSWORD);
}

/// An admin resets Ada's password to a temporary one, which Ada replaces at sign-in.
async function adminReset(kc: Keycloak, routes: App, admin: string, ada: string): Promise<void> {
  const auth: [string, string][] = [["authorization", admin]];
  const path = `/api/v1/access/users/${ada}/password`;
  const [status, , reset] = await call(routes, "POST", path, auth, {});
  expect([status, reset]).toEqual([200, reset]);
  expect(at(reset, "temporary")).toBe(true);
  const temporary = at(reset, "password") as string;
  const [, , seen] = await call(routes, "GET", `/api/v1/access/users/${ada}/security`, auth);
  expect([at(seen, "password"), at(seen, "password_temporary")]).toEqual([true, true]);
  expect((at(seen, "passkeys") as Value[]).length).toBe(1);
  await temporarySignIn(kc, routes, ada, temporary);
}

/// Ada signs in with the temporary password by choosing a new one, email in any case.
async function temporarySignIn(kc: Keycloak, routes: App, ada: string, temporary: string): Promise<void> {
  const email = "Ada@Example.com";
  let [status, answer] = await login(routes, { email, password: temporary });
  expect([status, at(answer, "error", "code")]).toEqual([403, "password_change_required"]);
  [status, answer] = await login(routes, { email, password: "wrong", new_password: "x" });
  expect([status, answer]).toEqual([401, answer]);
  [status, answer] = await login(routes, { email, password: temporary, new_password: "chosen by ada" });
  expect([status, answer]).toEqual([200, answer]);
  expect(at(answer, "user", "id")).toBe(ada);
  const session = await signedIn(routes, "ada@example.com", "chosen by ada");
  expect(at(await security(routes, session), "password_temporary")).toBe(false);
  expect(await kc.requiredActions(ada)).toEqual([]);
}

/// An admin sets a password they chose; only admins reset passwords.
async function adminChosenPassword(routes: App, admin: string, ada: string, session: string): Promise<void> {
  const auth: [string, string][] = [["authorization", admin]];
  const path = `/api/v1/access/users/${ada}/password`;
  let [status, , reset] = await call(routes, "POST", path, auth, { password: "set by an admin", temporary: false });
  expect([status, reset]).toEqual([200, { password: null, temporary: false }]);
  await signedIn(routes, "ada@example.com", "set by an admin");
  [status] = await call(routes, "POST", `/api/v1/access/users/${newId()}/password`, auth, {});
  expect(status).toBe(404);
  const adaSession: [string, string][] = [["authorization", session]];
  [status] = await call(routes, "POST", path, adaSession, {});
  expect(status).toBe(403);
}

/// Clearing passkeys keeps a way in: refused for a passkey-only account.
async function clearPasskeys(kc: Keycloak, routes: App, admin: string, ada: string): Promise<void> {
  const auth: [string, string][] = [["authorization", admin]];
  const path = `/api/v1/access/users/${ada}/passkeys`;
  let [status, , cleared] = await call(routes, "DELETE", path, auth);
  expect([status, cleared]).toEqual([200, { removed: 1 }]);
  [, , cleared] = await call(routes, "DELETE", path, auth);
  expect(cleared).toEqual({ removed: 0 });
  const bob = await importUser(kc, "bob@example.com", undefined, ["Key"]);
  let body: Value;
  [status, , body] = await call(routes, "DELETE", `/api/v1/access/users/${bob}/passkeys`, auth);
  expect([status, at(body, "error", "code")]).toEqual([409, "last_credential"]);
  expect((await kc.credentials(bob)).length).toBe(1);
}

/// A temporary password with another pending step cannot be finished over the API.
async function notReady(kc: Keycloak, routes: App, admin: string): Promise<void> {
  const carol = await importUser(kc, "carol@example.com", PASSWORD, []);
  await kc.editUser(carol, (rep) => {
    rep["requiredActions"] = ["VERIFY_EMAIL"];
  });
  const [status, answer] = await login(routes, {
    email: "carol@example.com",
    password: PASSWORD,
    new_password: "x",
  });
  expect([status, at(answer, "error", "code")]).toEqual([403, "account_not_ready"]);
  const [seenStatus, , body] = await call(routes, "GET", `/api/v1/access/users/${carol}/security`, [
    ["authorization", admin],
  ]);
  expect([seenStatus, at(body, "passkeys")]).toEqual([200, []]);
}

/// A Google link shows up as a way in; removing a password leaves other pending steps alone.
async function linkedAndLeftAlone(state: AppState, kc: Keycloak, routes: App, admin: string): Promise<void> {
  const dave = await importUser(kc, "dave@example.com", PASSWORD, ["Key"]);
  await configureGoogle(state, { client_id: "dave.example", client_secret: new Secret("dummy-secret") });
  const link = kc.url(["users", dave, "federated-identity", "google"]);
  // `json!` objects serialize with sorted keys.
  const identity = { identityProvider: "google", userId: "g-dave", userName: "dave@example.com" };
  await kc.send(kc.request("POST", link).json(identity), "user");
  const path = `/api/v1/access/users/${dave}/security`;
  const [, , body] = await call(routes, "GET", path, [["authorization", admin]]);
  expect(at(body, "linked")).toEqual(["google"]);

  await kc.editUser(dave, (rep) => {
    rep["requiredActions"] = ["UPDATE_PASSWORD", "VERIFY_EMAIL"];
  });
  await kc.removePassword(dave);
  expect(await kc.requiredActions(dave)).toEqual(["VERIFY_EMAIL"]);
  await googleLinkIsAWayIn(state, routes, admin, dave);
}

/// With only a passkey and a Google link left, the link counts while Google sign-in is on.
async function googleLinkIsAWayIn(state: AppState, routes: App, admin: string, dave: string): Promise<void> {
  const clear = `/api/v1/access/users/${dave}/passkeys`;
  const sql = state.db().sql;
  await settings.set(sql, GOOGLE_SETTING, false);
  let [status, , body] = await call(routes, "DELETE", clear, [["authorization", admin]]);
  // A link counts only while Google sign-in is on.
  expect(status).toBe(409);
  await settings.set(sql, GOOGLE_SETTING, true);
  [status, , body] = await call(routes, "DELETE", clear, [["authorization", admin]]);
  expect([status, body]).toEqual([200, { removed: 1 }]);
}

/// Keycloak's own page for a URL the server sends the browser to.
async function keycloakPage(url: string): Promise<[number, string]> {
  const base = process.env["OMZ_TEST_KEYCLOAK_URL"] as string;
  const local = url.replace(`${PUBLIC}/kc`, base.replace(/\/+$/, ""));
  const response = await fetch(local);
  return [response.status, await response.text()];
}

/// Keycloak accepts the sign-in and registration requests the server builds.
async function browserFlows(routes: App, session: string): Promise<void> {
  const [status, headers] = await call(routes, "GET", "/api/auth/passkey/start", []);
  expect(status).toBe(303);
  let [pageStatus, page] = await keycloakPage(headers.get("location") as string);
  expect([pageStatus, page]).toEqual([200, page]);
  // Passkey sign-in is offered.
  expect(page).toContain('id="webauth"');
  const [registerStatus, , register] = await call(
    routes,
    "POST",
    "/api/me/passkeys/register",
    [["authorization", session]],
    { return: "/settings" },
  );
  expect([registerStatus, register]).toEqual([200, register]);
  [pageStatus, page] = await keycloakPage(at(register, "url") as string);
  expect([pageStatus, page]).toEqual([200, page]);
}

async function audited(state: AppState): Promise<void> {
  const rows = await state.db().sql.unsafe("SELECT action FROM omz.audit_log ORDER BY at, id");
  const actions = rows.map((r) => (r as Record<string, string>)["action"]);
  expect(actions).toEqual([
    "access.passkey.rename",
    "access.password.remove",
    "access.passkey.delete",
    "access.password.set",
    "access.password.change",
    "access.password.reset",
    "access.password.change",
    "access.password.reset",
    "access.passkeys.clear",
    "access.passkeys.clear",
  ]);
}
