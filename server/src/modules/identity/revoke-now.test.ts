// Runs against a real Keycloak when `OMZ_TEST_KEYCLOAK_URL`, `OMZ_TEST_KEYCLOAK_ADMIN_USER`,
// `OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD` and `OMZ_TEST_DATABASE_URL` are set.
// Each test makes a realm of its own, named after the process, and deletes it at the end.
//
// Access decides on what the server keeps of each person for up to a minute (their roles, their groups).
// A change made through the server reaches the person's very next request, though their entry is warm.
// A change made in Keycloak's own admin reaches them within a minute, as in v0.2.5.

import { expect, test } from "bun:test";

import { type AppState, Config, OmzError, Secret, settings } from "../../core/index.ts";
import { forgetUsers } from "./auth.ts";
import { bootstrap, membership, spec } from "./index.ts";
import { Enabled, Keycloak, PasswordKind, REALM_SETTING } from "./kc.ts";
import { createApiKey, FOLLOWS_OWNER } from "./store.ts";
import { app, at, call, people, stateWith, TempDb, type Value } from "./testing.ts";

const PASSWORD = "Revoke-now-1";
/// A route only `access:read` opens; a member does not hold it.
const PROBE = "/api/v1/access/roles";
/// How long v0.2.5 kept a person's roles and account state: a change in Keycloak showed within this.
const MINUTE_MS = 60_000;

type Headers = [string, string][];

function config(): Config | undefined {
  const url = process.env["OMZ_TEST_KEYCLOAK_URL"];
  const user = process.env["OMZ_TEST_KEYCLOAK_ADMIN_USER"];
  const password = process.env["OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD"];
  if (url === undefined || user === undefined || password === undefined) return undefined;
  const made = Config.default();
  made.keycloak = { url, adminUser: user, adminPassword: new Secret(password) };
  return made;
}

async function dropRealm(state: AppState, realm: string): Promise<void> {
  const kc = await Keycloak.master(state, realm);
  try {
    await kc.send(kc.request("DELETE", kc.url([])), "realm");
  } catch (error) {
    if (error instanceof OmzError && error.kind === "not_found") return;
    throw error;
  }
}

async function person(kc: Keycloak, email: string): Promise<string> {
  return kc.createUser({
    email,
    firstName: "Test",
    lastName: email.split("@")[0] ?? "Person",
    password: new Secret(PASSWORD),
    temporaryPassword: PasswordKind.Permanent,
    enabled: Enabled.Yes,
    attributes: {},
  });
}

interface World {
  state: AppState;
  kc: Keycloak;
  routes: ReturnType<typeof app>;
  admin: Headers;
}

/// A realm with the server's roles, an admin signed in and a custom role `auditor` that grants `access:read`.
async function withRealm(name: string, run: (world: World) => Promise<void>): Promise<void> {
  const cfg = config();
  if (cfg === undefined) {
    process.stderr.write("skipped: OMZ_TEST_KEYCLOAK_URL and admin credentials are not set\n");
    return;
  }
  await using db = await TempDb.create();
  if (db === null) return;
  const realm = `dev-revoke-${name}-${process.pid}`;
  const state = await stateWith(cfg, db, [spec(), people()]);
  state.setMembership(membership());
  await settings.set(state.db().sql, REALM_SETTING, realm);
  await dropRealm(state, realm);
  try {
    await bootstrap(state);
    const kc = await Keycloak.master(state, realm);
    const routes = app(state);
    const grace = await person(kc, "grace@example.com");
    await kc.grantRoles(grace, ["admin"]);
    const admin: Headers = [["authorization", await signIn(routes, "grace@example.com")]];
    const role = { name: "auditor", description: "Reads access", permissions: ["access:read"] };
    const [made] = await call(routes, "POST", "/api/v1/access/roles", admin, role);
    expect(made).toBe(201);
    await run({ state, kc, routes, admin });
  } finally {
    forgetUsers();
    await dropRealm(state, realm);
    await state.db().close();
  }
}

async function signIn(routes: World["routes"], email: string): Promise<string> {
  const [status, , answer] = await call(routes, "POST", "/api/auth/login", [], { email, password: PASSWORD });
  expect(status).toBe(200);
  return `Bearer ${at(answer, "session") as string}`;
}

/// A person signed in, with a key that follows them and a key scoped to `access:read`.
async function signedIn(world: World, email: string): Promise<{ id: string; ways: Record<string, Headers> }> {
  const id = await person(world.kc, email);
  const follows = await createApiKey(world.state, id, "follows", [FOLLOWS_OWNER]);
  const scoped = await createApiKey(world.state, id, "scoped", ["access:read"]);
  return {
    id,
    ways: {
      session: [["authorization", await signIn(world.routes, email)]],
      "key that follows the owner": [["authorization", `Bearer ${follows.token}`]],
      "key scoped to access:read": [["authorization", `Bearer ${scoped.token}`]],
    },
  };
}

/// The status each way of signing in gets from the probe, by name.
async function probe(world: World, ways: Record<string, Headers>): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [name, headers] of Object.entries(ways)) {
    const [status] = await call(world.routes, "GET", PROBE, headers);
    out[name] = status;
  }
  return out;
}

function all(ways: Record<string, Headers>, status: number): Record<string, number> {
  return Object.fromEntries(Object.keys(ways).map((name) => [name, status]));
}

async function ok(world: World, method: string, uri: string, body?: Value): Promise<Value> {
  const [status, , answer] = await call(world.routes, method, uri, world.admin, body);
  expect([method, uri, status < 300]).toEqual([method, uri, true]);
  return answer;
}

test("a role or a group taken away through the server refuses the person's next request, entry warm", async () => {
  await withRealm("server", async (world) => {
    const ada = await signedIn(world, "ada@example.com");
    const roles = `/api/v1/access/users/${ada.id}/roles`;
    const allowed = all(ada.ways, 200);
    const refused = all(ada.ways, 403);

    // A role given to the person, then taken back.
    await ok(world, "PUT", roles, { roles: ["member", "auditor"] });
    expect(await probe(world, ada.ways)).toEqual(allowed);
    await ok(world, "PUT", roles, { roles: ["member"] });
    expect(await probe(world, ada.ways)).toEqual(refused);

    // The role loses the permission.
    await ok(world, "PUT", roles, { roles: ["member", "auditor"] });
    expect(await probe(world, ada.ways)).toEqual(allowed);
    await ok(world, "PUT", "/api/v1/access/roles/auditor", { permissions: [] });
    expect(await probe(world, ada.ways)).toEqual(refused);
    await ok(world, "PUT", "/api/v1/access/roles/auditor", { permissions: ["access:read"] });
    expect(await probe(world, ada.ways)).toEqual(allowed);

    // The role is deleted.
    await ok(world, "DELETE", "/api/v1/access/roles/auditor");
    expect(await probe(world, ada.ways)).toEqual(refused);
    await ok(world, "POST", "/api/v1/access/roles", { name: "auditor", permissions: ["access:read"] });
    await ok(world, "PUT", roles, { roles: ["member"] });

    // A group that gives the role: the person leaves it, the group loses the role, the group is deleted.
    const group = at(await ok(world, "POST", "/api/v1/access/groups", { name: "auditors" }), "id") as string;
    await ok(world, "PUT", `/api/v1/access/groups/${group}/roles`, { roles: ["auditor"] });
    const member = `/api/v1/access/groups/${group}/members/${ada.id}`;
    const paths = async (): Promise<string[]> => (await world.state.membership(ada.id)).groups;
    await ok(world, "PUT", member);
    expect(await probe(world, ada.ways)).toEqual(allowed);
    expect(await paths()).toEqual(["/auditors"]);
    await ok(world, "DELETE", member);
    expect(await probe(world, ada.ways)).toEqual(refused);
    expect(await paths()).toEqual([]);

    await ok(world, "PUT", member);
    expect(await probe(world, ada.ways)).toEqual(allowed);
    await ok(world, "PUT", `/api/v1/access/groups/${group}/roles`, { roles: [] });
    expect(await probe(world, ada.ways)).toEqual(refused);

    await ok(world, "PUT", `/api/v1/access/groups/${group}/roles`, { roles: ["auditor"] });
    expect(await probe(world, ada.ways)).toEqual(allowed);
    expect(await paths()).toEqual(["/auditors"]);
    await ok(world, "DELETE", `/api/v1/access/groups/${group}`);
    expect(await probe(world, ada.ways)).toEqual(refused);
    expect(await paths()).toEqual([]);
  });
}, 300_000);

test("a change made in Keycloak's own admin reaches the person within a minute, as in v0.2.5", async () => {
  await withRealm("direct", async (world) => {
    const ada = await signedIn(world, "ada@example.com");
    const bob = await signedIn(world, "bob@example.com");
    for (const one of [ada, bob]) await ok(world, "PUT", `/api/v1/access/users/${one.id}/roles`, { roles: ["member", "auditor"] });
    expect(await probe(world, ada.ways)).toEqual(all(ada.ways, 200));
    expect(await probe(world, bob.ways)).toEqual(all(bob.ways, 200));

    // Straight in Keycloak: Ada loses the role, Bob's account is switched off. The server does not hear of it.
    const started = performance.now();
    await world.kc.revokeRoles(ada.id, ["auditor"]);
    await world.kc.setEnabled(bob.id, Enabled.No);
    // Their entries are warm, so the server still answers from them at first.
    expect((await probe(world, ada.ways))["session"]).toBe(200);

    // Ada keeps asking: she is refused as soon as a refresh has read Keycloak again.
    const seen: Record<string, number> = {};
    while (performance.now() - started < MINUTE_MS + 5_000) {
      const now = Math.round(performance.now() - started);
      for (const [name, status] of Object.entries(await probe(world, ada.ways))) if (status === 403) seen[name] ??= now;
      if (Object.keys(seen).length === Object.keys(ada.ways).length) break;
      await Bun.sleep(1_000);
    }
    process.stderr.write(`Ada refused after (ms): ${JSON.stringify(seen)}\n`);
    expect(Object.keys(seen).toSorted()).toEqual(Object.keys(ada.ways).toSorted());
    for (const after of Object.values(seen)) expect(after).toBeLessThanOrEqual(MINUTE_MS);
    // Bob asks nothing meanwhile: his first request after a minute is refused, never served from the old entry.
    await Bun.sleep(Math.max(0, started + MINUTE_MS + 1_000 - performance.now()));
    expect(await probe(world, bob.ways)).toEqual(all(bob.ways, 401));
  });
}, 300_000);
