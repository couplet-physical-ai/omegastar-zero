import { expect, test } from "bun:test";
import { Hono } from "hono";

import {
  Actor,
  Config,
  emptyOpenApi,
  type ModuleSpec,
  newId,
  OmzError,
  type OmzEnv,
  Secret,
  uuidSimple,
} from "../../core/index.ts";
import { testState } from "../../core/testing.ts";
import {
  actorRoles,
  authenticator,
  catalog,
  catalogOf,
  forgetUser,
  forgetUsers,
  me,
  membership,
  permissions,
  rememberGroups,
  USER_MAX_AGE_MS,
  USERS,
} from "./auth.ts";
import { spec } from "./index.ts";
import { Enabled } from "./kc.ts";
import { announce, withdraw } from "./modules.ts";
import { createApiKey, createSession } from "./store.ts";
import { people, remember, stateWith, TempDb, withoutAnnouncedModules } from "./testing.ts";

withoutAnnouncedModules();

function peopleSpec(): ModuleSpec {
  return {
    id: "people",
    name: "People",
    defaultEnabled: true,
    migrations: null,
    routes: () => new Hono<OmzEnv>(),
    openapi: emptyOpenApi,
  };
}

test("bearer_tokens_of_other_systems_are_anonymous", async () => {
  const state = testState([], { authenticator: authenticator() });
  for (const value of [
    "Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.sig",
    "Bearer vault-or-keycloak-token",
    "Basic eDp5",
  ]) {
    const headers = new Headers({ authorization: value });
    const actor = await authenticator()(state, headers);
    expect({ value, actor: actor.data }).toEqual({ value, actor: Actor.anonymous().data });
  }
});

function strings(items: string[]): string[] {
  return [...items];
}

test("realm_roles_map_to_actor_roles", () => {
  const realm = strings([
    "people:read",
    "member",
    "default-roles-omz",
    "offline_access",
    "uma_authorization",
    "member",
    "auditor",
  ]);
  expect(actorRoles(realm)).toEqual(strings(["auditor", "member", "people:read"]));
});

test("added_modules_extend_the_catalog_once", () => {
  const state = testState([peopleSpec()], { authenticator: authenticator() });
  announce({
    id: "people",
    permissions: { "people:export": "Export" },
    defaults: {},
  });
  const all = catalog(state);
  withdraw("people");
  expect(all).toEqual(strings(["people:read", "people:write", "people:admin", "people:export"]));
  expect(catalog(state)).toEqual(strings(["people:read", "people:write", "people:admin"]));
});

// This case is not in the Rust suite.
// Announced modules follow built-in modules in id order, as in the Rust `BTreeMap`.
// Each module contributes its levels, then its own permissions in key order.
// Permissions already in the catalog are not repeated.
test("added_modules_join_in_id_order_after_the_built_in_ones", () => {
  const chat: ModuleSpec = { ...peopleSpec(), id: "chat", name: "Chat" };
  const state = testState([peopleSpec(), chat], { authenticator: authenticator() });
  announce({ id: "zeta", permissions: { "zeta:b": "B", "zeta:a": "A", "zeta:10": "Ten" }, defaults: {} });
  announce({ id: "alpha", permissions: {}, defaults: {} });
  announce({ id: "people", permissions: { "people:export": "Export" }, defaults: {} });
  const all = catalog(state);
  for (const id of ["zeta", "alpha", "people"]) withdraw(id);
  expect(all).toEqual([
    "people:read",
    "people:write",
    "people:admin",
    "chat:read",
    "chat:write",
    "chat:admin",
    "alpha:read",
    "alpha:write",
    "alpha:admin",
    "people:export",
    "zeta:read",
    "zeta:write",
    "zeta:admin",
    "zeta:10",
    "zeta:a",
    "zeta:b",
  ]);
  expect(catalog(state)).toEqual(catalogOf(["people", "chat"]));
});

test("catalog_has_three_levels_per_module", () => {
  expect(catalogOf(["people", "chat"])).toEqual(
    strings(["people:read", "people:write", "people:admin", "chat:read", "chat:write", "chat:admin"]),
  );
});

test("admins_hold_the_whole_catalog_and_others_their_roles", () => {
  const all = catalogOf(["people", "chat"]);
  expect(permissions(strings(["admin"]), all)).toEqual(all);
  expect(permissions(strings(["member", "chat:write", "chat:read", "x:read"]), all)).toEqual(
    strings(["chat:read", "chat:write"]),
  );
  expect(permissions([], all)).toEqual([]);
});

// These integration cases are not Rust inline tests.
// They cover the authenticator, user cache, and membership lookup with a real database and a stand-in Keycloak.
// Stale cookies are anonymous, and stale bearer tokens are refused.
// API keys retain only the scopes their owner holds.
// Missing or disabled users cannot sign in.
// A failed lookup rejects the request.

interface FakeUser {
  email: string;
  firstName?: string;
  lastName?: string;
  enabled?: boolean;
  attributes?: Record<string, string[]>;
  roles: string[];
  groups: string[];
}

/// A Keycloak that knows `users` and counts the admin API calls it answers.
function fakeKeycloak(users: Map<string, FakeUser>) {
  const hits: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/realms/master/protocol/openid-connect/token") {
        return Response.json({ access_token: "admin-token", expires_in: 300 });
      }
      hits.push(url.pathname);
      const found = /^\/admin\/realms\/omz\/users\/([^/]+)(\/.*)?$/.exec(url.pathname);
      const id = found?.[1] ?? "";
      const user = users.get(id);
      if (found === null || user === undefined) return Response.json({ error: "User not found" }, { status: 404 });
      switch (found[2]) {
        case undefined: {
          const rep: Record<string, unknown> = { id, username: user.email, email: user.email };
          if (user.firstName !== undefined) rep["firstName"] = user.firstName;
          if (user.lastName !== undefined) rep["lastName"] = user.lastName;
          if (user.enabled !== undefined) rep["enabled"] = user.enabled;
          if (user.attributes !== undefined) rep["attributes"] = user.attributes;
          return Response.json(rep);
        }
        case "/role-mappings/realm/composite":
          return Response.json(user.roles.map((name) => ({ id: newId(), name, composite: false })));
        case "/groups":
          return Response.json(
            user.groups.map((path) => ({ id: newId(), name: path.split("/").pop(), path, subGroupCount: 0 })),
          );
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    hits,
    stop: () => server.stop(true),
  };
}

function withKeycloak(url: string): Config {
  const config = Config.default();
  config.keycloak = { url, adminUser: "admin", adminPassword: new Secret("admin") };
  return config;
}

async function failure(promise: Promise<unknown>): Promise<OmzError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof OmzError) return error;
    throw error;
  }
  throw new Error("expected an error");
}

const cookie = (token: string) => new Headers({ cookie: `a=b; omz_session=${token}` });
const bearer = (token: string) => new Headers({ authorization: `Bearer ${token}` });

test("sessions_resolve_from_the_cookie_or_bearer_and_stale_bearers_are_refused", async () => {
  const db = await TempDb.create();
  if (db === null) return;
  await using held = db;
  const state = await stateWith(Config.default(), held, [spec(), people()]);
  const auth = authenticator();
  const user = newId();
  remember(user, ["member", "people:read"], Enabled.Yes);
  const token = await createSession(state, user);
  const expected = Actor.user({ id: user, email: `${uuidSimple(user)}@example.com`, roles: ["member", "people:read"] });
  expect((await auth(state, cookie(token))).data).toEqual(expected.data);
  expect((await auth(state, bearer(token))).data).toEqual(expected.data);
  // Bearer tokens of other systems leave the cookie in charge; a setup token does not.
  const both = new Headers({ authorization: "Bearer eyJhbGciOi", cookie: `omz_session=${token}` });
  expect((await auth(state, both)).data).toEqual(expected.data);
  const setup = new Headers({ authorization: "Setup x", cookie: `omz_session=${token}` });
  expect((await failure(auth(state, setup))).kind).toBe("unauthorized");

  expect((await auth(state, cookie("omz_s_unknown"))).data).toEqual({ kind: "anonymous" });
  expect((await failure(auth(state, bearer("omz_s_unknown")))).kind).toBe("unauthorized");

  await state.db().sql.unsafe("UPDATE omz.access_sessions SET expires_at = now() - interval '1 second'");
  expect((await auth(state, cookie(token))).data).toEqual({ kind: "anonymous" });
  expect((await failure(auth(state, bearer(token)))).kind).toBe("unauthorized");

  const disabled = newId();
  remember(disabled, ["admin"], Enabled.No);
  const off = await createSession(state, disabled);
  expect((await auth(state, cookie(off))).data).toEqual({ kind: "anonymous" });
  expect((await failure(auth(state, bearer(off)))).kind).toBe("unauthorized");

  // A user that cannot be looked up fails the request; it never turns into an anonymous caller.
  const unknown = await createSession(state, newId());
  for (const headers of [cookie(unknown), bearer(unknown)]) {
    const error = await failure(auth(state, headers));
    expect([error.status(), error.body().error.code]).toEqual([503, "keycloak_not_configured"]);
  }
  forgetUser(user);
  forgetUser(disabled);
  await state.db().close();
});

test("api_keys_act_with_the_scopes_their_owner_still_holds", async () => {
  const db = await TempDb.create();
  if (db === null) return;
  await using held = db;
  const state = await stateWith(Config.default(), held, [spec(), people()]);
  const auth = authenticator();
  const [owner, admin, disabled] = [newId(), newId(), newId()];
  remember(owner, ["member", "people:read"], Enabled.Yes);
  remember(admin, ["admin"], Enabled.Yes);
  remember(disabled, ["admin"], Enabled.No);
  const scopes = ["people:read", "people:write", "chat:read"];
  const key = await createApiKey(state, owner, "ci", scopes);
  expect((await auth(state, bearer(key.token))).data).toEqual({
    kind: "api_key",
    key_id: key.id,
    owner,
    scopes: ["people:read"],
  });
  const strong = await createApiKey(state, admin, "all", scopes);
  expect((await auth(state, bearer(strong.token))).data).toEqual(
    Actor.apiKey({ key_id: strong.id, owner: admin, scopes }).data,
  );
  // The key wins over a session cookie sent along.
  const session = await createSession(state, admin);
  const both = new Headers({ authorization: `Bearer ${key.token}`, cookie: `omz_session=${session}` });
  expect((await auth(state, both)).kind()).toBe("api_key");

  const off = await createApiKey(state, disabled, "off", scopes);
  expect((await failure(auth(state, bearer(off.token)))).kind).toBe("unauthorized");
  expect((await failure(auth(state, bearer("omz_k_unknown")))).kind).toBe("unauthorized");
  const [used] = await state
    .db()
    .sql.unsafe("SELECT last_used_at IS NOT NULL AS used FROM omz.access_api_keys WHERE id = $1", [key.id]);
  expect(used?.["used"]).toBe(true);
  forgetUsers();
  await state.db().close();
});

test("without_a_database_sessions_count_as_absent_and_keys_as_not_ready", async () => {
  const state = testState([spec()], { authenticator: authenticator() });
  const auth = authenticator();
  expect((await auth(state, cookie("omz_s_x"))).data).toEqual({ kind: "anonymous" });
  expect((await failure(auth(state, bearer("omz_s_x")))).kind).toBe("unauthorized");
  const error = await failure(auth(state, bearer("omz_k_x")));
  expect([error.kind, error.status()]).toEqual(["not_ready", 503]);
  expect((await auth(state, new Headers())).data).toEqual({ kind: "anonymous" });
});

test("users_come_from_keycloak_once_a_minute_and_missing_ones_sign_nobody_in", async () => {
  const db = await TempDb.create();
  if (db === null) return;
  await using held = db;
  const [ada, ghost, off, plain] = [newId(), newId(), newId(), newId()];
  const keycloak = fakeKeycloak(
    new Map<string, FakeUser>([
      [
        ada,
        {
          email: "ada@example.com",
          firstName: "Ada",
          lastName: "Lovelace",
          enabled: true,
          attributes: { photo_version: ["3"] },
          roles: ["people:read", "default-roles-omz", "member", "offline_access", "uma_authorization", "member"],
          groups: ["/teams/platform", "/all"],
        },
      ],
      [off, { email: "off@example.com", firstName: "Off", roles: ["admin"], groups: [] }],
      [
        plain,
        { email: "plain@example.com", firstName: " ", lastName: "", enabled: true, roles: ["admin"], groups: [] },
      ],
    ]),
  );
  try {
    const state = await stateWith(withKeycloak(keycloak.url), held, [spec(), people()]);
    state.setMembership(membership());
    const auth = authenticator();
    const token = await createSession(state, ada);
    const expected = Actor.user({ id: ada, email: "ada@example.com", roles: ["member", "people:read"] }).data;
    expect((await auth(state, cookie(token))).data).toEqual(expected);
    // The user and their roles are asked for at once, so they may arrive in either order.
    expect(keycloak.hits.toSorted()).toEqual([
      `/admin/realms/omz/users/${ada}`,
      `/admin/realms/omz/users/${ada}/role-mappings/realm/composite`,
    ]);
    expect((await auth(state, bearer(token))).data).toEqual(expected);
    expect(keycloak.hits.length).toBe(2);

    const actor = await auth(state, cookie(token));
    const answer = await me(state, actor);
    expect(Object.keys(answer)).toEqual(["id", "email", "name", "roles", "permissions", "photo_url"]);
    expect(answer).toEqual({
      id: ada,
      email: "ada@example.com",
      name: "Ada Lovelace",
      roles: ["member", "people:read"],
      permissions: ["people:read"],
      photo_url: `/api/v1/people/${ada}/photo`,
    });

    expect(await state.membership(ada)).toEqual({ email: "ada@example.com", groups: ["/teams/platform", "/all"] });
    expect(await state.membership(ada)).toEqual({ email: "ada@example.com", groups: ["/teams/platform", "/all"] });
    expect(keycloak.hits.filter((hit) => hit.endsWith("/groups"))).toEqual([`/admin/realms/omz/users/${ada}/groups`]);
    expect(keycloak.hits.length).toBe(3);

    // Forgetting the user (any spelling of the id) asks Keycloak again, for the user and the groups.
    forgetUser(ada.toUpperCase());
    await auth(state, cookie(token));
    await state.membership(ada);
    expect(keycloak.hits.length).toBe(6);
    forgetUser(`URN:UUID:${ada}`);
    await state.membership(`{${ada.toUpperCase()}}`);
    expect(keycloak.hits.slice(6).toSorted()).toEqual([
      `/admin/realms/omz/users/${ada}`,
      `/admin/realms/omz/users/${ada}/groups`,
      `/admin/realms/omz/users/${ada}/role-mappings/realm/composite`,
    ]);
    expect((await auth(state, cookie(token))).data).toEqual(expected);
    expect(keycloak.hits.length).toBe(9);

    // Missing and disabled users sign nobody in: a cookie is ignored, a bearer token or key refused.
    for (const person of [ghost, off]) {
      const session = await createSession(state, person);
      expect((await auth(state, cookie(session))).data).toEqual({ kind: "anonymous" });
      expect((await failure(auth(state, bearer(session)))).kind).toBe("unauthorized");
      const key = await createApiKey(state, person, "k", ["people:read"]);
      expect((await failure(auth(state, bearer(key.token)))).kind).toBe("unauthorized");
    }
    // A missing user is asked about again (the user and their roles); a disabled one is cached like any other.
    const before = keycloak.hits.length;
    await auth(state, cookie(await createSession(state, ghost)));
    await auth(state, cookie(await createSession(state, off)));
    expect(keycloak.hits.length).toBe(before + 2);
    const lookup = await failure(me(state, Actor.user({ id: ghost, email: "g@example.com", roles: [] })));
    expect([lookup.kind, lookup.status(), lookup.message]).toEqual(["not_found", 404, "user not found"]);

    // Without names the email is the name; without a photo there is no photo URL.
    const plainKey = await createApiKey(state, plain, "k", ["people:read", "access:admin"]);
    const keyActor = await auth(state, bearer(plainKey.token));
    expect(await me(state, keyActor)).toEqual({
      id: plain,
      email: "plain@example.com",
      name: "plain@example.com",
      roles: ["people:read", "access:admin"],
      permissions: ["access:admin", "people:read"],
      photo_url: null,
    });

    // With Keycloak gone, a session whose user is not cached fails the request.
    forgetUsers();
    keycloak.stop();
    for (const headers of [cookie(token), bearer(token)]) {
      expect((await failure(auth(state, headers))).kind).toBe("upstream");
    }
    await state.db().close();
  } finally {
    keycloak.stop();
    forgetUsers();
  }
});

/// A Keycloak that knows user `id`. Its admin answers wait until `together` admin requests are open at once,
/// `release()` is called or two seconds pass. `most()` is the most it had open at once, `asked()` how many it got.
function gatheringKeycloak(id: string, together: number) {
  let open = 0;
  let most = 0;
  let asked = 0;
  const { promise: gathered, resolve: release } = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/realms/master/protocol/openid-connect/token") {
        return Response.json({ access_token: "admin-token", expires_in: 300 });
      }
      open += 1;
      asked += 1;
      most = Math.max(most, open);
      if (open >= together) release();
      await Promise.race([gathered, Bun.sleep(2000)]);
      open -= 1;
      const user = `/admin/realms/omz/users/${id}`;
      if (path === user) return Response.json({ id, email: "ada@example.com", enabled: true });
      if (path === `${user}/role-mappings/realm/composite`) return Response.json([{ id: newId(), name: "member" }]);
      if (path === `${user}/groups`) return Response.json([{ id: newId(), name: "platform", path: "/teams/platform" }]);
      return new Response(null, { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    most: () => most,
    asked: () => asked,
    release,
    stop: () => server.stop(true),
  };
}

/// What `promise` holds once the pending callbacks have run, or `waiting` while it waits on Keycloak.
function atOnce<T>(promise: Promise<T>): Promise<T | "waiting"> {
  return Promise.race([promise, Bun.sleep(0).then(() => "waiting" as const)]);
}

/// What `read` gives once it equals `want`, read again every 10 ms for up to two seconds.
async function eventually<T>(read: () => Promise<T>, want: T): Promise<T> {
  for (let tries = 0; tries < 200; tries += 1) {
    const got = await read();
    if (Bun.deepEquals(got, want)) return got;
    await Bun.sleep(10);
  }
  return read();
}

test("a_user_their_roles_and_their_groups_are_asked_for_at_once", async () => {
  const db = await TempDb.create();
  if (db === null) return;
  await using held = db;
  const ada = newId();
  const keycloak = gatheringKeycloak(ada, 3);
  try {
    const state = await stateWith(withKeycloak(keycloak.url), held, [spec(), people()]);
    state.setMembership(membership());
    expect(await state.membership(ada)).toEqual({ email: "ada@example.com", groups: ["/teams/platform"] });
    expect(keycloak.most()).toBe(3);
    await state.db().close();
  } finally {
    await keycloak.stop();
    forgetUsers();
  }
});

test("a_user_past_their_minute_is_served_at_once_while_keycloak_is_asked_again", async () => {
  const db = await TempDb.create();
  if (db === null) return;
  await using held = db;
  const ada = newId();
  const keycloak = gatheringKeycloak(ada, Number.POSITIVE_INFINITY);
  try {
    const state = await stateWith(withKeycloak(keycloak.url), held, [spec(), people()]);
    state.setMembership(membership());
    const old = { email: "old@example.com", name: "Ada", enabled: true, roles: ["member"], photo: false };
    USERS.put(ada, old, 1);
    rememberGroups(ada, [{ id: newId(), name: "old", path: "/teams/old", parent_id: null }], 1);
    await Bun.sleep(5);
    // Keycloak holds its answers, yet every request gets the expired user and groups at once.
    for (let i = 0; i < 3; i += 1) {
      expect(await atOnce(state.membership(ada))).toEqual({ email: "old@example.com", groups: ["/teams/old"] });
    }
    keycloak.release();
    const fresh = { email: "ada@example.com", groups: ["/teams/platform"] };
    expect(await eventually(() => state.membership(ada), fresh)).toEqual(fresh);
    // One refresh each for the user, their roles and their groups.
    expect(keycloak.asked()).toBe(3);
    await state.db().close();
  } finally {
    await keycloak.stop();
    forgetUsers();
  }
});

test("me_answers_for_people_and_keys_only", async () => {
  const state = testState([spec(), people()], { authenticator: authenticator() });
  for (const actor of [Actor.anonymous(), Actor.setup(), Actor.localRoot()]) {
    expect((await failure(me(state, actor))).kind).toBe("unauthorized");
  }
  const owner = newId();
  remember(owner, ["member"], Enabled.Yes);
  const answer = await me(state, Actor.apiKey({ key_id: newId(), owner, scopes: ["people:write", "x:read"] }));
  expect(answer).toEqual({
    id: owner,
    email: `${uuidSimple(owner)}@example.com`,
    name: "Ada Lovelace",
    roles: ["people:write", "x:read"],
    permissions: ["people:write"],
    photo_url: `/api/v1/people/${owner}/photo`,
  });
  forgetUser(owner);
  const error = await failure(me(state, Actor.apiKey({ key_id: newId(), owner, scopes: [] })));
  expect([error.kind, error.status()]).toEqual(["not_ready", 503]);
});

test("a role or account change made straight in Keycloak shows within a minute, as in v0.2.5", () => {
  expect(USER_MAX_AGE_MS).toBeLessThanOrEqual(60_000);
});
