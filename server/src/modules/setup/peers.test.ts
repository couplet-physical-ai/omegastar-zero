import { describe, expect, mock, test } from "bun:test";

import { Config, f64, newId, OmzError, Secret, SETUP_COMPLETE, settings } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";

// peers.ts calls into the identity, people, vault, chat and notify modules; `moved` needs none of them, so
// they are stubbed while those modules are ported elsewhere.
for (const [path, exports] of [
  ["../chat/index.ts", { bootstrap: () => Promise.resolve() }],
  ["../vault/index.ts", { bootstrap: () => Promise.resolve() }],
  ["../people/index.ts", { createPerson: () => Promise.resolve({ id: "" }) }],
  ["../notify/index.ts", { bouncer: { zulipEnv: () => Promise.resolve([]) } }],
  [
    "../identity/index.ts",
    {
      bootstrap: () => Promise.resolve(),
      configureGoogle: () => Promise.resolve(),
      createApiKey: () => Promise.resolve({ id: "", token: "" }),
      createSession: () => Promise.resolve(""),
      PUBLIC_URL_SETTING: "access.public_url",
      reconfigure: () => Promise.resolve(),
      setPublicUrl: () => Promise.resolve(),
    },
  ],
] as const) {
  if (!(await Bun.file(new URL(path, import.meta.url)).exists())) {
    void mock.module(path, () => exports);
  }
}

const { createAdmin, followPublicUrl, moved } = await import("./peers.ts");
const identity = await import("../identity/index.ts");
const people = await import("../people/index.ts");

/// A Keycloak stand-in on 127.0.0.1 for creating people: the admin token, users with unique emails, realm
/// roles and their grants, and password resets. It keeps each user's password and roles.
function fakeKeycloak() {
  const users = new Map<string, { email: string; password: string; roles: string[] }>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const path = new URL(request.url).pathname.split("/").slice(2);
      if (`${request.method} ${path.join("/")}` === "POST realms/master/protocol/openid-connect/token") {
        return Response.json({ access_token: "token", expires_in: 3600 });
      }
      // `admin/realms/omz/users/<id>/…` and `admin/realms/omz/roles/<name>`.
      const route = `${request.method} ${path.map((part, index) => (index === 4 ? "{id}" : part)).join("/")}`;
      const user = users.get(path[4] ?? "");
      if (route === "POST admin/realms/omz/users") {
        const body = (await request.json()) as { email: string; credentials?: { value: string }[] };
        if ([...users.values()].some((other) => other.email === body.email)) {
          return Response.json({ errorMessage: "User exists with same email" }, { status: 409 });
        }
        const id = newId();
        users.set(id, { email: body.email, password: body.credentials?.[0]?.value ?? "", roles: [] });
        return new Response(null, { status: 201, headers: { location: `${request.url}/${id}` } });
      }
      if (route === "GET admin/realms/omz/roles/{id}") return Response.json({ id: `${path[4]}-id`, name: path[4] });
      if (route === "POST admin/realms/omz/users/{id}/role-mappings/realm" && user !== undefined) {
        const granted = (await request.json()) as { name: string }[];
        user.roles = [...new Set([...user.roles, ...granted.map((role) => role.name)])];
        return new Response(null, { status: 204 });
      }
      if (route === "PUT admin/realms/omz/users/{id}/reset-password" && user !== undefined) {
        user.password = ((await request.json()) as { value: string }).value;
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/kc`, users, stop: () => void server.stop(true) };
}

describe("peers", () => {
  test("the public url moved only when it differs", () => {
    const url = "https://203.0.113.7:7443";
    expect(moved(url, url)).toBe(false);
    expect(moved("https://203.0.113.7:7443/", url)).toBe(false);
    expect(moved("https://198.51.100.9:7443", url)).toBe(true);
    expect(moved(undefined, url)).toBe(true);
  });

  // The stored public URL is read with `settings::get::<String>` (`serde_json::from_value`).
  // A stored number, including `1.0`, is refused with a `json` error (500 `internal_error`).
  // No value is changed.
  test("a stored public url that is not a string is refused", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const app = testState([]);
    try {
      await app.attachDb(await temp.connect());
      const url = "https://203.0.113.7:7443";
      await settings.set(app.db().sql, "access.public_url", f64(1));
      const refused = await followPublicUrl(app, url).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(OmzError);
      expect((refused as OmzError).kind).toBe("json");
      expect((refused as OmzError).status()).toBe(500);
      expect((refused as OmzError).body().error.code).toBe("internal_error");
      expect((refused as OmzError).cause).toBeInstanceOf(Error);
      expect(await settings.get(app.db().sql, "access.public_url")).toEqual(f64(1));
      // The same URL, trailing slash aside, changes nothing.
      await settings.set(app.db().sql, "access.public_url", `${url}/`);
      await followPublicUrl(app, url);
      expect(await settings.get(app.db().sql, "access.public_url")).toBe(`${url}/`);
    } finally {
      await app.dbIfAttached()?.close(0);
      await temp.drop();
    }
  }, 30_000);

  // An earlier try at the admin step created the person, then failed on the session, the key or completion.
  test("the first admin can be created again with the same email until setup completes", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const keycloak = fakeKeycloak();
    const config = Config.default();
    config.keycloak = { url: keycloak.url, adminUser: "admin", adminPassword: new Secret("kcpw") };
    config.zulip.url = `${keycloak.url}/zulip`;
    config.vault.url = `${keycloak.url}/vault`;
    const app = testState([identity.spec(), people.spec()], { config });
    try {
      await app.attachDb(await temp.connect());
      const sql = app.db().sql;
      const first = await createAdmin(app, "Ada Example", "ada@example.com", "first-password");
      const again = await createAdmin(app, "Ada Example", "ada@example.com", "second-password");
      expect(again.apiKey).not.toBe(first.apiKey);
      expect(again.session).not.toBe(first.session);
      const found = await sql.unsafe<{ id: string }[]>("SELECT id::text AS id FROM omz.people WHERE email = $1", [
        "ada@example.com",
      ]);
      expect(found.length).toBe(1);
      const id = found[0]?.id ?? "";
      expect([...keycloak.users.keys()]).toEqual([id]);
      expect(keycloak.users.get(id)?.password).toBe("second-password");
      expect(keycloak.users.get(id)?.roles).toEqual(["admin"]);
      const keys = await sql.unsafe<{ owner: string }[]>("SELECT owner::text AS owner FROM omz.access_api_keys");
      expect(keys.map((key) => key.owner)).toEqual([id, id]);

      // Once setup is complete the email is taken.
      await settings.set(sql, SETUP_COMPLETE, true);
      const refused = await createAdmin(app, "Ada Example", "ada@example.com", "third-password").then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(OmzError);
      expect([(refused as OmzError).status(), (refused as OmzError).body().error.code]).toEqual([409, "email_taken"]);
      expect(keycloak.users.get(id)?.password).toBe("second-password");
    } finally {
      keycloak.stop();
      await app.dbIfAttached()?.close(0);
      await temp.drop();
    }
  }, 30_000);
});
