// The module runs against a real PostgreSQL database (`OMZ_TEST_DATABASE_URL`).
// Keycloak is replaced by the user cache or a local fake.

import { expect, test } from "bun:test";
import { Hono } from "hono";

import {
  Actor,
  type AppState,
  Config,
  type ModuleSpec,
  newId,
  OmzError,
  type OmzEnv,
  Secret,
  setState,
  settings,
  uuidFromU128,
  uuidSimple,
} from "../../core/index.ts";
import { spec as bareSpec } from "../../core/testing.ts";
import { forgetUser } from "./auth.ts";
import { GOOGLE_SETTING, PASSKEY_SETTING } from "./bootstrap.ts";
import {
  authenticator,
  createApiKey,
  createSession,
  membership,
  PUBLIC_URL_SETTING,
  revokeKeys,
  setPublicUrl,
  spec,
} from "./index.ts";
import { Enabled } from "./kc.ts";
import { rememberRoleGrants } from "./key-roles.ts";
import {
  app,
  at,
  call,
  header,
  queryValue,
  rejection,
  remember,
  serve,
  state as stateFor,
  stateWith,
  TempDb,
  type Value,
  withoutAnnouncedModules,
} from "./testing.ts";

withoutAnnouncedModules();

/// Whether `error` is the `OmzError` variant `kind` (with `code`, when given).
function isError(error: unknown, kind: string, code?: string): boolean {
  return error instanceof OmzError && error.kind === kind && (code === undefined || error.code === code);
}

/// A module spec `id` shown as `name`, with no routes or migrations.
const named = (id: string, name: string, enabled = true): ModuleSpec => ({ ...bareSpec(id, enabled), name });

async function close(state: AppState, db: TempDb): Promise<void> {
  await state.db().close();
  await db.drop();
}

test("sessions_resolve_until_they_expire_or_their_user_is_disabled", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(Config.default(), db);
  const auth = authenticator();
  const user = newId();
  remember(user, ["member", "people:read"], Enabled.Yes);
  const token = await createSession(st, user);
  expect(token.startsWith("omz_s_")).toBe(true);
  const expected = Actor.user({
    id: user,
    email: `${uuidSimple(user)}@example.com`,
    roles: ["member", "people:read"],
  });
  const cookie = header("cookie", `a=b; omz_session=${token}`);
  const bearer = header("authorization", `Bearer ${token}`);
  expect((await auth(st, cookie)).data).toEqual(expected.data);
  expect((await auth(st, bearer)).data).toEqual(expected.data);

  const staleCookie = header("cookie", "omz_session=omz_s_unknown");
  const staleBearer = header("authorization", "Bearer omz_s_unknown");
  expect((await auth(st, staleCookie)).data).toEqual(Actor.anonymous().data);
  expect(isError(await rejection(auth(st, staleBearer)), "unauthorized")).toBe(true);

  const sql = st.db().sql;
  const rows = await sql.unsafe(
    "SELECT extract(epoch FROM expires_at - now())::float8 FROM omz.access_sessions",
  );
  const expires = Number(Object.values(rows[0] as Record<string, unknown>)[0]);
  expect(expires >= 29.9 * 86400.0 && expires <= 30.0 * 86400.0).toBe(true);
  await sql.unsafe("UPDATE omz.access_sessions SET expires_at = now() - interval '1 second'");
  expect((await auth(st, cookie)).data).toEqual(Actor.anonymous().data);

  const disabled = newId();
  remember(disabled, ["admin"], Enabled.No);
  const other = await createSession(st, disabled);
  const otherBearer = header("authorization", `Bearer ${other}`);
  expect(isError(await rejection(auth(st, otherBearer)), "unauthorized")).toBe(true);
  await close(st, db);
});

test("me_and_logout_work_with_the_session_cookie", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(Config.default(), db);
  const routes = app(st);
  const user = newId();
  remember(user, ["member", "people:read"], Enabled.Yes);
  const token = await createSession(st, user);
  const cookie = `omz_session=${token}`;
  let [status, , me] = await call(routes, "GET", "/api/me", [["cookie", cookie]]);
  expect(status).toBe(200);
  expect(me).toEqual({
    id: user,
    email: `${uuidSimple(user)}@example.com`,
    name: "Ada Lovelace",
    roles: ["member", "people:read"],
    permissions: ["people:read"],
    photo_url: `/api/v1/people/${user}/photo`,
  });
  const [logout, headers] = await call(routes, "POST", "/api/auth/logout", [["cookie", cookie]]);
  expect(logout).toBe(204);
  expect((headers.get("set-cookie") ?? "").startsWith("omz_session=; Path=/; Max-Age=0")).toBe(true);
  let body: Value;
  [status, , body] = await call(routes, "GET", "/api/me", [["cookie", cookie]]);
  expect(status).toBe(401);
  expect(at(body, "error", "code")).toBe("unauthorized");
  [status] = await call(routes, "POST", "/api/auth/logout", []);
  expect(status).toBe(204);
  void me;
  await close(st, db);
});

test("api_keys_are_created_with_held_scopes_and_listed_without_tokens", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(Config.default(), db);
  const routes = app(st);
  const owner = newId();
  remember(owner, ["member", "people:read", "people:write"], Enabled.Yes);
  const session = `Bearer ${await createSession(st, owner)}`;
  const auth: [string, string][] = [["authorization", session]];

  const cases: [Value, number, string, Value][] = [
    [{ name: "x", scopes: ["admin"] }, 403, "forbidden", null],
    [
      { name: "x", scopes: ["chat:nope"] },
      400,
      "invalid_scopes",
      { scopes: "chat:nope is not a scope" },
    ],
    [{ name: " ", scopes: ["member"] }, 400, "invalid_name", { name: "Use 1 to 100 characters" }],
    [{ name: "x".repeat(101) }, 400, "invalid_name", { name: "Use 1 to 100 characters" }],
  ];
  for (const [body, status, code, fields] of cases) {
    const [got, , answer] = await call(routes, "POST", "/api/keys", auth, body);
    expect([got, at(answer, "error", "code")]).toEqual([status, code]);
    expect(at(answer, "error", "fields")).toEqual(fields);
  }
  const [status, , created] = await call(routes, "POST", "/api/keys", auth, {
    name: " cli ",
    scopes: ["people:read", "people:write"],
  });
  expect(status).toBe(201);
  expect(created["name"]).toBe("cli");
  expect(created["scopes"]).toEqual(["people:read", "people:write"]);
  const key = created["token"] as string;
  expect(key.startsWith("omz_k_")).toBe(true);
  const [, , all] = await call(routes, "POST", "/api/keys", auth, { name: "all" });
  expect(all["scopes"]).toEqual(["member", "people:read", "people:write"]);

  const [listedStatus, , listed] = await call(routes, "GET", "/api/keys", auth);
  expect(listedStatus).toBe(200);
  const items = listed["items"] as Value[];
  expect(items.length).toBe(2);
  expect(items[0]["id"]).toEqual(created["id"]);
  expect(items[0]["last_used_at"]).toBeNull();
  expect(Object.hasOwn(items[0], "token")).toBe(false);
  await close(st, db);
});

test("api_keys_use_scopes_their_owner_still_holds", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(Config.default(), db);
  const routes = app(st);
  const owner = newId();
  remember(owner, ["member", "people:read", "people:write"], Enabled.Yes);
  const session = `Bearer ${await createSession(st, owner)}`;
  const auth: [string, string][] = [["authorization", session]];
  const [, , created] = await call(routes, "POST", "/api/keys", auth, {
    name: "cli",
    scopes: ["people:read", "people:write"],
  });
  const key = created["token"] as string;

  const bearer = `Bearer ${key}`;
  const [status, , me] = await call(routes, "GET", "/api/me", [["authorization", bearer]]);
  expect(status).toBe(200);
  expect(me["roles"]).toEqual(["people:read", "people:write"]);
  expect(me["permissions"]).toEqual(["people:read", "people:write"]);
  const [, , listed] = await call(routes, "GET", "/api/keys", auth);
  expect(typeof at(listed, "items", 0, "last_used_at")).toBe("string");

  remember(owner, ["member", "people:read"], Enabled.Yes);
  const actor = await authenticator()(st, header("authorization", bearer));
  const keyId = created["id"] as string;
  expect(actor.data).toEqual(Actor.apiKey({ key_id: keyId, owner, scopes: ["people:read"] }).data);
  remember(owner, ["member", "people:read"], Enabled.No);
  expect(isError(await rejection(authenticator()(st, header("authorization", bearer))), "unauthorized")).toBe(
    true,
  );
  remember(owner, ["member", "people:read"], Enabled.Yes);

  const path = `/api/keys/${keyId}`;
  let [deleted] = await call(routes, "DELETE", path, auth);
  expect(deleted).toBe(204);
  [deleted] = await call(routes, "DELETE", path, auth);
  expect(deleted).toBe(404);
  expect(isError(await rejection(authenticator()(st, header("authorization", bearer))), "unauthorized")).toBe(
    true,
  );
  await close(st, db);
});

test("a_key_made_without_scopes_follows_its_owner_and_one_with_scopes_does_not", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(Config.default(), db);
  const routes = app(st);
  const owner = newId();
  remember(owner, ["member", "people:read"], Enabled.Yes);
  const auth: [string, string][] = [["authorization", `Bearer ${await createSession(st, owner)}`]];
  const [, , following] = await call(routes, "POST", "/api/keys", auth, { name: "agent" });
  expect(following["scopes"]).toEqual(["member", "people:read"]);
  const [, , fixed] = await call(routes, "POST", "/api/keys", auth, { name: "cli", scopes: ["people:read"] });
  const actorOf = async (token: Value): Promise<Actor> =>
    authenticator()(st, header("authorization", `Bearer ${token as string}`));

  // A module installed later grants the owner a new permission: the key made without scopes gets it.
  remember(owner, ["member", "people:read", "crm:read"], Enabled.Yes);
  expect((await actorOf(following["token"])).can("crm:read")).toBe(true);
  expect((await actorOf(fixed["token"])).can("crm:read")).toBe(false);
  expect((await actorOf(fixed["token"])).can("people:read")).toBe(true);

  // The owner loses a permission: both keys lose it.
  remember(owner, ["member", "crm:read"], Enabled.Yes);
  expect((await actorOf(following["token"])).can("people:read")).toBe(false);
  expect((await actorOf(fixed["token"])).can("people:read")).toBe(false);
  expect((await actorOf(following["token"])).can("crm:read")).toBe(true);

  // The marker never shows.
  const [, , listed] = await call(routes, "GET", "/api/keys", auth);
  expect((listed["items"] as Value[]).map((item) => item["scopes"])).toEqual([
    ["member", "people:read"],
    ["people:read"],
  ]);
  await close(st, db);
});

test("listed_keys_say_whether_they_follow_their_owner_which_later_modules_they_cannot_reach_and_which_asks", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const modules = [named("people", "People"), named("drive", "Drive"), named("expenses", "Expenses"), named("crm", "CRM")];
  const st = await stateWith(Config.default(), db, [spec(), ...modules, named("audit", "Audit", false)]);
  const routes = app(st);
  const sql = st.db().sql;
  const [owner, admin] = [newId(), newId()];
  remember(owner, ["member", "people:read", "drive:read", "expenses:write", "crm:read", "audit:read"], Enabled.Yes);
  remember(admin, ["admin"], Enabled.Yes);
  const auth: [string, string][] = [["authorization", `Bearer ${await createSession(st, owner)}`]];
  const adminAuth: [string, string][] = [["authorization", `Bearer ${await createSession(st, admin)}`]];
  // Keys as v0.2.5 made them: the owner's roles of the day, `member` among them.
  const stuck = await createApiKey(st, owner, "laptop", ["member", "people:read"]);
  await createApiKey(st, owner, "drive", ["member", "drive:read"]);
  await call(routes, "POST", "/api/keys", auth, { name: "agent" });
  // A key made on v0.3.0 with the Member scope reaches what the role grants: here People and Drive.
  rememberRoleGrants("member", ["people:read", "drive:read"]);
  await call(routes, "POST", "/api/keys", auth, { name: "member key", scopes: ["member"] });
  await createApiKey(st, admin, "root", ["admin"]);
  await createApiKey(st, admin, "ci", ["people:read"]);
  // Access and People were there before the keys; Drive, Expenses, CRM and Audit came with an upgrade after them.
  await sql.unsafe("UPDATE omz.access_api_keys SET created_at = now() - interval '1 day'");
  await sql.unsafe("UPDATE omz.modules SET updated_at = now() - interval '2 days' WHERE id IN ('access', 'people')");
  const listed = async (who: [string, string][]): Promise<Value[]> =>
    ((await call(routes, "GET", "/api/keys", who))[2]["items"] as Value[]).map((key) => [
      key["name"],
      key["follows_owner"],
      key["cannot_reach"],
      key["current"],
    ]);

  // Not Audit (off), not People (there before the keys), not a module the key holds a permission of.
  expect(await listed(auth)).toEqual([
    ["laptop", false, ["CRM", "Drive", "Expenses"], false],
    ["drive", false, ["CRM", "Expenses"], false],
    ["agent", true, [], false],
    ["member key", false, ["CRM", "Expenses"], false],
  ]);
  // A key with `admin` reaches every module; behind an admin owner every later module counts.
  expect(await listed(adminAuth)).toEqual([
    ["root", false, [], false],
    ["ci", false, ["CRM", "Drive", "Expenses"], false],
  ]);
  // Listed through one of the owner's own keys: what the owner holds decides, and that key is the current one.
  expect(await listed([["authorization", `Bearer ${stuck.token}`]])).toEqual([
    ["laptop", false, ["CRM", "Drive", "Expenses"], true],
    ["drive", false, ["CRM", "Expenses"], false],
    ["agent", true, [], false],
    ["member key", false, ["CRM", "Expenses"], false],
  ]);

  // A module switched on now counts too.
  await setState(st, "audit", "enabled");
  expect((await listed(auth))[0]).toEqual(["laptop", false, ["Audit", "CRM", "Drive", "Expenses"], false]);
  await close(st, db);
});

/// The permissions the key behind `token` holds on its next request.
async function keyHolds(st: AppState, token: string, permissions: readonly string[]): Promise<string[]> {
  const actor = await authenticator()(st, header("authorization", `Bearer ${token}`));
  return permissions.filter((permission) => actor.can(permission));
}

const DOCS_AND_MORE = ["people:read", "docs:read", "docs:write", "drive:read", "crm:read", "expenses:read"];

test("a_member_key_made_on_v0_3_0_keeps_a_module_turned_off_and_on_or_whose_row_is_rewritten", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const modules = [named("people", "People"), named("docs", "Docs"), named("drive", "Drive")];
  const st = await stateWith(Config.default(), db, [spec(), ...modules]);
  const routes = app(st);
  const sql = st.db().sql;
  const owner = newId();
  remember(owner, ["member", "people:read", "docs:read", "docs:write", "drive:read"], Enabled.Yes);
  rememberRoleGrants("member", ["people:read", "docs:read", "docs:write", "drive:read"]);
  const auth: [string, string][] = [["authorization", `Bearer ${await createSession(st, owner)}`]];
  const [, , made] = await call(routes, "POST", "/api/keys", auth, { name: "member key", scopes: ["member"] });
  const token = made["token"] as string;
  const all = ["people:read", "docs:read", "docs:write", "drive:read"];
  expect(await keyHolds(st, token, DOCS_AND_MORE)).toEqual(all);

  // Docs turned off and on after the key was made.
  await sql.unsafe("UPDATE omz.access_api_keys SET created_at = now() - interval '1 hour'");
  await setState(st, "docs", "disabled");
  await setState(st, "docs", "enabled");
  expect(await keyHolds(st, token, DOCS_AND_MORE)).toEqual(all);
  // Every module row rewritten, as a rollback to v0.2.5 and the update back do.
  await sql.unsafe("UPDATE omz.modules SET updated_at = now() + interval '1 minute'");
  expect(await keyHolds(st, token, DOCS_AND_MORE)).toEqual(all);
  // Nor does the list say it cannot reach Docs.
  const [, , listed] = await call(routes, "GET", "/api/keys", auth);
  expect((listed["items"] as Value[]).map((item) => item["cannot_reach"])).toEqual([[]]);
  await close(st, db);
});

test("a_module_toggle_changes_no_key_made_on_v0_2_5_and_no_key_that_follows_its_owner", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const modules = [named("people", "People"), named("docs", "Docs"), named("drive", "Drive"), named("crm", "CRM")];
  const st = await stateWith(Config.default(), db, [spec(), ...modules, named("expenses", "Expenses")]);
  const routes = app(st);
  const sql = st.db().sql;
  const owner = newId();
  const held = ["member", "people:read", "docs:read", "docs:write", "drive:read", "crm:read", "expenses:read"];
  remember(owner, held, Enabled.Yes);
  rememberRoleGrants("member", held.slice(1));
  const auth: [string, string][] = [["authorization", `Bearer ${await createSession(st, owner)}`]];
  // Keys as v0.2.5 made them: one scope-less (the owner's roles of the day), one scoped to the Member role.
  const laptop = await createApiKey(st, owner, "laptop", ["member", "people:read", "docs:read", "docs:write"]);
  const role = await createApiKey(st, owner, "role", ["member"]);
  // A key made on v0.3.0 by Connect an agent or omzero login: it follows its owner.
  const [, , agent] = await call(routes, "POST", "/api/keys", auth, { name: "agent" });
  const before = {
    laptop: await keyHolds(st, laptop.token, DOCS_AND_MORE),
    role: await keyHolds(st, role.token, DOCS_AND_MORE),
    agent: await keyHolds(st, agent["token"] as string, DOCS_AND_MORE),
  };
  // As on v0.2.5: the stored set its owner still holds, so no Drive, CRM or Expenses; a role's name opens nothing.
  expect(before).toEqual({ laptop: ["people:read", "docs:read", "docs:write"], role: [], agent: DOCS_AND_MORE });

  await sql.unsafe("UPDATE omz.access_api_keys SET created_at = now() - interval '1 hour'");
  await setState(st, "docs", "disabled");
  await setState(st, "docs", "enabled");
  await sql.unsafe("UPDATE omz.modules SET updated_at = now() + interval '1 minute'");
  expect({
    laptop: await keyHolds(st, laptop.token, DOCS_AND_MORE),
    role: await keyHolds(st, role.token, DOCS_AND_MORE),
    agent: await keyHolds(st, agent["token"] as string, DOCS_AND_MORE),
  }).toEqual(before);
  await close(st, db);
});

test("a_member_key_never_holds_more_than_the_role_grants_and_its_owner_holds", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateWith(Config.default(), db, [spec(), named("people", "People"), named("docs", "Docs")]);
  const routes = app(st);
  const owner = newId();
  // The owner also holds people:write and docs:admin through other roles; the member role grants neither.
  remember(owner, ["member", "people:read", "people:write", "docs:read", "docs:write", "docs:admin"], Enabled.Yes);
  rememberRoleGrants("member", ["people:read", "docs:read", "docs:write"]);
  const auth: [string, string][] = [["authorization", `Bearer ${await createSession(st, owner)}`]];
  const [, , made] = await call(routes, "POST", "/api/keys", auth, { name: "member key", scopes: ["member"] });
  const token = made["token"] as string;
  const asked = ["people:read", "people:write", "docs:read", "docs:write", "docs:admin", "access:read"];
  // Only what the role grants; the owner's other permissions stay out.
  expect(await keyHolds(st, token, asked)).toEqual(["people:read", "docs:read", "docs:write"]);
  // The role loses docs:read and docs:write: the key's next request is refused them.
  rememberRoleGrants("member", ["people:read"]);
  expect(await keyHolds(st, token, asked)).toEqual(["people:read"]);
  await close(st, db);
});

test("revoking_an_owner_s_keys_stops_them_all", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(Config.default(), db);
  const routes = app(st);
  const [owner, other] = [newId(), newId()];
  remember(owner, ["member"], Enabled.Yes);
  remember(other, ["member"], Enabled.Yes);
  const scopes = ["member"];
  const first = await createApiKey(st, owner, "a", scopes);
  const second = await createApiKey(st, owner, "b", scopes);
  const kept = await createApiKey(st, other, "c", scopes);
  expect(await revokeKeys(st, owner)).toBe(2);
  expect(await revokeKeys(st, owner)).toBe(0);
  for (const [token, status] of [
    [first.token, 401],
    [second.token, 401],
    [kept.token, 200],
  ] as const) {
    const bearer = `Bearer ${token}`;
    const [got] = await call(routes, "GET", "/api/me", [["authorization", bearer]]);
    expect(got).toBe(status);
  }
  await close(st, db);
});

test("only_owners_and_admins_revoke_keys", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(Config.default(), db);
  const routes = app(st);
  const owner = newId();
  remember(owner, ["member"], Enabled.Yes);
  const key = await createApiKey(st, owner, "ci", ["member"]);
  const admin = newId();
  remember(admin, ["admin"], Enabled.Yes);
  const session = `Bearer ${await createSession(st, admin)}`;
  const path = `/api/keys/${key.id}`;
  const other = newId();
  remember(other, ["member"], Enabled.Yes);
  const stranger = `Bearer ${await createSession(st, other)}`;
  let [status] = await call(routes, "DELETE", path, [["authorization", stranger]]);
  expect(status).toBe(404);
  const [, , theirs] = await call(routes, "GET", "/api/keys", [["authorization", stranger]]);
  expect(theirs["items"]).toEqual([]);
  [status] = await call(routes, "DELETE", path, [["authorization", session]]);
  expect(status).toBe(204);
  for (const [method, uri] of [
    ["GET", "/api/keys"],
    ["GET", "/api/me"],
  ] as const) {
    const [got] = await call(routes, method, uri, []);
    expect([uri, got]).toEqual([uri, 401]);
  }
  [status] = await call(routes, "POST", "/api/keys", [], { name: "x" });
  expect(status).toBe(401);
  await close(st, db);
});

test("the_setup_token_works_only_in_setup_mode", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const config = Config.default();
  config.setupToken = new Secret("tok");
  const st = await stateFor(config, db);
  const auth = authenticator();
  const setup = header("authorization", "Setup tok");
  expect((await auth(st, setup)).data).toEqual(Actor.setup().data);
  expect(isError(await rejection(auth(st, header("authorization", "Setup no"))), "unauthorized")).toBe(true);
  expect((await auth(st, new Headers())).data).toEqual(Actor.anonymous().data);
  st.setMode("ready");
  expect(isError(await rejection(auth(st, setup)), "unauthorized")).toBe(true);
  await close(st, db);
});

test("providers_report_google_once_configured", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(Config.default(), db);
  const routes = app(st);
  let [status, , body] = await call(routes, "GET", "/api/auth/providers", []);
  expect([status, body]).toEqual([200, { password: true, google: false, passkey: false }]);
  await settings.set(st.db().sql, GOOGLE_SETTING, true);
  [, , body] = await call(routes, "GET", "/api/auth/providers", []);
  expect(body).toEqual({ password: true, google: true, passkey: false });
  await settings.set(st.db().sql, PASSKEY_SETTING, "work.example.com");
  [, , body] = await call(routes, "GET", "/api/auth/providers", []);
  expect(body["passkey"]).toBe(true);
  void status;
  await close(st, db);
});

test("google_sign_in_keeps_a_one_time_pkce_state", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(Config.default(), db);
  const routes = app(st);
  let [status, headers] = await call(routes, "GET", "/api/auth/google/start", [["host", "198.51.100.1:7443"]]);
  expect(status).toBe(303);
  let location = headers.get("location") as string;
  expect(location.startsWith("https://198.51.100.1:7443/kc/realms/omz/protocol/openid-connect/auth?")).toBe(true);
  expect(queryValue(location, "redirect_uri")).toBe("https://198.51.100.1:7443/api/auth/callback");
  expect(queryValue(location, "kc_idp_hint")).toBe("google");

  await settings.set(st.db().sql, PUBLIC_URL_SETTING, "https://work.example.com");
  [, headers] = await call(routes, "GET", "/api/auth/google/start", []);
  location = headers.get("location") as string;
  expect(queryValue(location, "redirect_uri")).toBe("https://work.example.com/api/auth/callback");
  let loginState = queryValue(location, "state") as string;
  let callback = `/api/auth/callback?code=c&state=${loginState}`;
  let body: Value;
  [status, , body] = await call(routes, "GET", callback, []);
  // The state is valid, but no client secret is stored yet.
  expect([status, at(body, "error", "code")]).toEqual([503, "not_ready"]);
  [status, , body] = await call(routes, "GET", callback, []);
  expect([status, at(body, "error", "code")]).toEqual([400, "invalid_login_state"]);

  [, headers] = await call(routes, "GET", "/api/auth/google/start", []);
  loginState = queryValue(headers.get("location") as string, "state") as string;
  await st.db().sql.unsafe("UPDATE omz.access_login_states SET expires_at = now() - interval '1 second'");
  callback = `/api/auth/callback?code=c&state=${loginState}`;
  [status] = await call(routes, "GET", callback, []);
  expect(status).toBe(400);

  [status, headers] = await call(routes, "GET", "/api/auth/callback?error=access_denied", []);
  expect(status).toBe(303);
  expect(headers.get("location")).toBe("/?login_error=access_denied");
  await close(st, db);
});

test("google_start_needs_some_public_address", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  await using other = await TempDb.create();
  if (other === null) throw new Error("a second database");
  const domain = Config.default();
  domain.domain = "work.example.com";
  const withDomain = await stateFor(domain, other);
  const st = await stateFor(Config.default(), db);
  const [status, , body] = await call(app(st), "GET", "/api/auth/google/start", []);
  expect([status, at(body, "error", "code")]).toEqual([400, "no_public_url"]);
  const [, response] = await call(app(withDomain), "GET", "/api/auth/google/start", []);
  expect((response.get("location") as string).startsWith("https://work.example.com/kc/realms/omz/")).toBe(true);
  await close(withDomain, other);
  await close(st, db);
});

function adminWrites(user: string): [string, string, Value | undefined][] {
  return [
    ["POST", "/api/v1/access/roles", { name: "x", permissions: [] }],
    ["DELETE", "/api/v1/access/roles/x", undefined],
    ["PUT", "/api/v1/access/roles/x", { permissions: [] }],
    ["PUT", `/api/v1/access/groups/${user}/roles`, { roles: [] }],
    ["PUT", `/api/v1/access/users/${user}/roles`, { roles: [] }],
    ["POST", "/api/v1/access/groups", { name: "x" }],
    ["DELETE", `/api/v1/access/groups/${user}`, undefined],
    ["PUT", `/api/v1/access/groups/${user}/members/${user}`, undefined],
    ["DELETE", `/api/v1/access/groups/${user}/members/${user}`, undefined],
    ["POST", `/api/v1/access/users/${user}/password`, { temporary: true }],
    ["DELETE", `/api/v1/access/users/${user}/passkeys`, undefined],
  ];
}

test("access_api_checks_permissions_before_keycloak", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(Config.default(), db);
  const routes = app(st);
  const member = newId();
  remember(member, ["member", "access:read"], Enabled.Yes);
  const session = `Bearer ${await createSession(st, member)}`;
  const auth: [string, string][] = [["authorization", session]];
  const [status, , body] = await call(routes, "GET", "/api/v1/access/permissions", auth);
  expect(status).toBe(200);
  expect(at(body, "items", 0)).toEqual({ id: "access:read", module: "access", level: "read" });
  expect((body["items"] as Value[]).length).toBe(9);
  const user = newId();
  for (const [method, uri, payload] of adminWrites(user)) {
    const [got, , answer] = await call(routes, method, uri, auth, payload);
    expect([uri, got]).toEqual([uri, 403]);
    expect(at(answer, "error", "message")).toBe("missing permission access:admin");
  }
  const reads = [
    "/api/v1/access/permissions",
    "/api/v1/access/roles",
    "/api/v1/access/users",
    `/api/v1/access/users/${user}/roles`,
    `/api/v1/access/users/${user}/security`,
    "/api/v1/access/groups",
    `/api/v1/access/groups/${user}/members`,
    `/api/v1/access/groups/${user}/roles`,
  ];
  for (const uri of reads) {
    const [got] = await call(routes, "GET", uri, []);
    expect([uri, got]).toEqual([uri, 401]);
  }
  await close(st, db);
});

test("people_readers_may_list_groups_but_nothing_else_in_access", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(Config.default(), db);
  const routes = app(st);
  for (const [roles, groups] of [
    [["member", "people:read"], true],
    [["member"], false],
  ] as const) {
    const person = newId();
    remember(person, roles, Enabled.Yes);
    const session = `Bearer ${await createSession(st, person)}`;
    const auth: [string, string][] = [["authorization", session]];
    let [status, , body] = await call(routes, "GET", "/api/v1/access/groups", auth);
    expect([roles, body, status === 403]).toEqual([roles, body, !groups]);
    [status, , body] = await call(routes, "GET", "/api/v1/access/users", auth);
    expect([roles, status]).toEqual([roles, 403]);
    expect(at(body, "error", "message")).toBe("missing permission access:read");
  }
  await close(st, db);
});

test("public_urls_are_http_and_stored_without_a_trailing_slash", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(Config.default(), db);
  const sql = st.db().sql;
  for (const bad of ["ftp://work.example.com", "work.example.com"]) {
    expect([bad, isError(await rejection(setPublicUrl(st, bad)), "bad_request", "invalid_url")]).toEqual([
      bad,
      true,
    ]);
  }
  for (const [url, stored] of [
    ["http://work.example.com/", "http://work.example.com"],
    ["https://work.example.com:7443", "https://work.example.com:7443"],
  ] as const) {
    await setPublicUrl(st, url);
    const got = await settings.get<string>(sql, PUBLIC_URL_SETTING);
    expect(got).toBe(stored);
  }
  await close(st, db);
});

/// Method, path, body, the code and the field `error.fields` names.
type AdminCase = [string, string, Value | undefined, string, string | undefined];

function invalidAdminRequests(user: string): AdminCase[] {
  return [
    [
      "PUT",
      `/api/v1/access/users/${user}/roles`,
      { roles: ["member", "offline_access"] },
      "invalid_role",
      "roles",
    ],
    ["POST", "/api/v1/access/roles", { name: "Admin!", permissions: [] }, "invalid_role_name", "name"],
    [
      "POST",
      "/api/v1/access/roles",
      { name: "ok", permissions: ["x:read"] },
      "unknown_permission",
      "permissions",
    ],
    ["DELETE", "/api/v1/access/roles/admin", undefined, "builtin_role", undefined],
    ["PUT", "/api/v1/access/roles/auditor", { permissions: ["x:read"] }, "unknown_permission", "permissions"],
    ["PUT", `/api/v1/access/groups/${user}/roles`, { roles: ["uma_authorization"] }, "invalid_role", "roles"],
    ["DELETE", "/api/v1/access/roles/people:read", undefined, "builtin_role", undefined],
    ["POST", "/api/v1/access/groups", { name: "a/b" }, "invalid_group_name", "name"],
    ["POST", "/api/v1/access/groups", { name: " " }, "invalid_group_name", "name"],
  ];
}

test("admin_requests_are_validated_before_keycloak", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(Config.default(), db);
  const routes = app(st);
  const admin = newId();
  remember(admin, ["admin"], Enabled.Yes);
  const session = `Bearer ${await createSession(st, admin)}`;
  const auth: [string, string][] = [["authorization", session]];
  const user = newId();
  for (const [method, uri, body, code, field] of invalidAdminRequests(user)) {
    const [status, , answer] = await call(routes, method, uri, auth, body);
    expect([uri, status, at(answer, "error", "code")]).toEqual([uri, 400, code]);
    const fields = at(answer, "error", "fields");
    const names = fields !== null && typeof fields === "object" ? Object.keys(fields) : undefined;
    expect([uri, names]).toEqual([uri, field === undefined ? undefined : [field]]);
  }
  const name = "k".repeat(100);
  const [status, , created] = await call(routes, "POST", "/api/keys", auth, { name });
  expect(status).toBe(201);
  expect(created["scopes"]).toEqual(["admin"]);
  await close(st, db);
});

test("built_in_roles_cannot_be_redefined", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await stateFor(Config.default(), db);
  const routes = app(st);
  const admin = newId();
  remember(admin, ["admin"], Enabled.Yes);
  const session = `Bearer ${await createSession(st, admin)}`;
  for (const name of ["admin", "member", "people:read", "default-roles-omz"]) {
    const [status, , answer] = await call(
      routes,
      "PUT",
      `/api/v1/access/roles/${name}`,
      [["authorization", session]],
      { permissions: ["people:read"] },
    );
    expect([name, status, at(answer, "error", "code")]).toEqual([name, 409, "builtin_role"]);
  }
  await close(st, db);
});

test("membership_is_the_email_and_group_paths_cached_until_forgotten", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  let asked = 0;
  const keycloak = new Hono<OmzEnv>();
  keycloak.post("/kc/realms/master/protocol/openid-connect/token", (c) =>
    c.json({ access_token: "t", expires_in: 300 }),
  );
  keycloak.get("/kc/admin/realms/omz/users/:id/groups", (c) => {
    asked += 1;
    return c.json([
      { id: uuidFromU128(1n), name: "platform", path: "/teams/platform" },
      { id: uuidFromU128(2n), name: "Engineering", path: "/departments/Engineering" },
    ]);
  });
  const config = Config.default();
  config.keycloak = {
    url: `${serve(keycloak)}/kc`,
    adminUser: "admin",
    adminPassword: new Secret("pw"),
  };
  const st = await stateFor(config, db);
  st.setMembership(membership());
  const person = newId();
  remember(person, ["member"], Enabled.Yes);

  const found = await st.membership(person);
  expect(found.email).toBe(`${uuidSimple(person)}@example.com`);
  expect(found.groups).toEqual(["/teams/platform", "/departments/Engineering"]);
  expect(await st.membership(person)).toEqual(found);
  // The second answer is cached.
  expect(asked).toBe(1);

  forgetUser(person);
  remember(person, ["member"], Enabled.Yes);
  await st.membership(person);
  // A forgotten user is asked again.
  expect(asked).toBe(2);
  await close(st, db);
});

test("deleting_a_role_or_a_group_forgets_every_cached_user", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const asked: string[] = [];
  const keycloak = new Hono<OmzEnv>();
  keycloak.post("/kc/realms/master/protocol/openid-connect/token", (c) =>
    c.json({ access_token: "t", expires_in: 300 }),
  );
  keycloak.get("/kc/admin/realms/omz/users/*", (c) => {
    asked.push(c.req.path);
    if (c.req.path.endsWith("/groups")) return c.json([{ id: newId(), name: "ops", path: "/teams/ops" }]);
    if (c.req.path.endsWith("/composite")) return c.json([{ id: newId(), name: "member" }]);
    return c.json({ id: c.req.path.split("/")[6], email: "pat@example.com", enabled: true });
  });
  keycloak.delete("/kc/admin/realms/omz/roles/:name", (c) => c.body(null, 204));
  keycloak.delete("/kc/admin/realms/omz/groups/:id", (c) => c.body(null, 204));
  const config = Config.default();
  config.keycloak = { url: `${serve(keycloak)}/kc`, adminUser: "admin", adminPassword: new Secret("pw") };
  const st = await stateFor(config, db);
  st.setMembership(membership());
  const routes = app(st);
  const [admin, person] = [newId(), newId()];
  const auth: [string, string][] = [["authorization", `Bearer ${await createSession(st, admin)}`]];
  for (const uri of ["/api/v1/access/roles/auditor", `/api/v1/access/groups/${newId()}`]) {
    remember(admin, ["admin"], Enabled.Yes);
    await st.membership(person);
    const before = asked.length;
    const [status] = await call(routes, "DELETE", uri, auth);
    expect([uri, status]).toEqual([uri, 204]);
    // The person may have lost roles and a group with it: both are asked for again.
    await st.membership(person);
    expect([uri, asked.slice(before).toSorted()]).toEqual([
      uri,
      [
        `/kc/admin/realms/omz/users/${person}`,
        `/kc/admin/realms/omz/users/${person}/groups`,
        `/kc/admin/realms/omz/users/${person}/role-mappings/realm/composite`,
      ],
    ]);
  }
  forgetUser(admin);
  forgetUser(person);
  await close(st, db);
});
