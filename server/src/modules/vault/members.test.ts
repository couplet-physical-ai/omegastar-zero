import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { Actor, type AppState, Config, NIL_UUID, OmzError, type OmzEnv, onError, Secret } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { VaultUser } from "./admin.ts";
import { spec } from "./index.ts";
import { Handover, handover } from "./members.ts";

function user(id: string, status: number, role: number | undefined): VaultUser {
  const orgs = role === undefined ? [] : [{ id: "org", name: "Shared", type: role }];
  return VaultUser.parse(
    new TextEncoder().encode(JSON.stringify({ id, email: `${id}@example.com`, _status: status, organizations: orgs })),
  );
}

function code(run: () => Handover): string {
  try {
    run();
  } catch (error) {
    if (error instanceof OmzError) return error.body().error.code;
    throw error;
  }
  throw new Error("expected an error");
}

type Value = Record<string, unknown> & { id: string; organizations: { type: number }[] };

function vaultUser(id: string, status: number, role: number | undefined): Value {
  const orgs = role === undefined ? [] : [{ id: "org", name: "Shared", type: role }];
  return { id, email: `${id}@example.com`, name: id, _status: status, organizations: orgs };
}

describe("tests", () => {
  test("shared_keeps_an_admin_and_an_owner", () => {
    const owner = user("o", 0, 0);
    const admin = user("a", 0, 1);
    const member = user("m", 0, 2);
    const outsider = user("x", 0, undefined);
    const all = [owner, admin, member, outsider];
    expect(handover(all, member)).toEqual(Handover.Nothing);
    expect(handover(all, outsider)).toEqual(Handover.Nothing);
    expect(handover(all, admin)).toEqual(Handover.Nothing);
    expect(handover(all, owner)).toEqual(Handover.Owner("a"));
    const twoOwners = [owner, user("p", 0, 0)];
    expect(handover(twoOwners, owner)).toEqual(Handover.Nothing);
    const alone = [owner, member];
    expect(code(() => handover(alone, owner))).toBe("last_shared_admin");
    const disabledAdmin = [admin, user("d", 2, 1), member];
    expect(code(() => handover(disabledAdmin, admin))).toBe("last_shared_admin");
  });

  describe("pg", () => {

    const VAULT_SCHEMA =
      "CREATE SCHEMA vault; " +
      "CREATE TABLE vault.users (uuid text PRIMARY KEY, email text NOT NULL, updated_at timestamp NOT NULL DEFAULT '2000-01-01'); " +
      "CREATE TABLE vault.organizations (uuid text PRIMARY KEY, name text NOT NULL); " +
      "CREATE TABLE vault.collections (uuid text PRIMARY KEY, org_uuid text NOT NULL, name text NOT NULL); " +
      "CREATE TABLE vault.users_organizations (uuid text PRIMARY KEY, user_uuid text NOT NULL, org_uuid text NOT NULL, atype integer NOT NULL, status integer NOT NULL); " +
      "CREATE TABLE vault.users_collections (user_uuid text NOT NULL, collection_uuid text NOT NULL); " +
      "CREATE TABLE vault.groups_users (groups_uuid text NOT NULL, users_organizations_uuid text NOT NULL); " +
      "INSERT INTO vault.organizations VALUES ('org', 'Shared'), ('other', 'Other'); " +
      "INSERT INTO vault.collections VALUES ('c1', 'org', 'All'), ('c2', 'other', 'Theirs'); " +
      "INSERT INTO vault.users (uuid, email) VALUES ('o', 'o@example.com'), ('a', 'a@example.com'), ('m', 'm@example.com'), ('w', 'w@example.com'); " +
      "INSERT INTO vault.users_organizations VALUES ('mo', 'o', 'org', 0, 2), ('ma', 'a', 'org', 1, 2), ('mm', 'm', 'org', 2, 2), " +
      "('mw', 'w', 'org', 2, 1), ('mm2', 'm', 'other', 2, 2); " +
      "INSERT INTO vault.users_collections VALUES ('m', 'c1'), ('m', 'c2'), ('a', 'c1'); " +
      "INSERT INTO vault.groups_users VALUES ('g', 'mm'), ('g', 'ma');";


    class Fixture {
      constructor(
        readonly state: AppState,
        readonly routes: Hono<OmzEnv>,
        readonly users: Value[],
        readonly vault: ReturnType<typeof Bun.serve>,
        readonly db: TempDb,
      ) {}

      async call(path: string, roles: string[]): Promise<[number, Record<string, any>]> {
        const app = new Hono<OmzEnv>();
        app.onError(onError);
        app.use("*", async (c, next) => {
          c.set("actor", Actor.user({ id: NIL_UUID, email: "boss@example.com", roles }));
          await next();
        });
        app.route("/", this.routes);
        const response = await app.request(path, { method: "DELETE" });
        const text = await response.text();
        let body: Record<string, any> = {};
        try {
          body = JSON.parse(text);
        } catch {
          body = {};
        }
        return [response.status, body];
      }

      async rows(sql: string): Promise<string[]> {
        const rows = (await this.state.db().sql.unsafe(sql)) as unknown as Record<string, string>[];
        return rows.map((row) => Object.values(row)[0] as string);
      }

      audit(): Promise<string[]> {
        return this.rows("SELECT action || ' ' || target FROM omz.audit_log ORDER BY id");
      }

      roles(): [string, number | undefined][] {
        return this.users.map((u) => [u.id, u.organizations[0]?.type]);
      }

      async drop(): Promise<void> {
        await this.state.db().close();
        await this.vault.stop(true);
        await this.db.drop();
      }
    }

    async function fixture(): Promise<Fixture | null> {
      const db = await TempDb.create();
      if (db === null) return null;
      const users: Value[] = [
        vaultUser("o", 0, 0),
        vaultUser("a", 0, 1),
        vaultUser("m", 0, 2),
        vaultUser("w", 0, undefined),
        vaultUser("x", 0, undefined),
      ];
      const vault = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        routes: {
          "/vault/admin": {
            POST: () => new Response("ok", { headers: { "set-cookie": "VW_ADMIN=s1; Path=/vault/admin" } }),
          },
          "/vault/admin/users": { GET: () => Response.json(users) },
          "/vault/admin/users/org_type": {
            POST: async (request) => {
              const body = (await request.json()) as Record<string, string>;
              const role = Number.parseInt(body["user_type"] ?? "", 10);
              for (const u of users) {
                const org = u.organizations[0];
                if (u.id === body["user_uuid"] && org !== undefined) org.type = role;
              }
              return new Response(null, { status: 200 });
            },
          },
          "/vault/admin/users/:id/delete": {
            POST: (request) => {
              const index = users.findIndex((u) => u.id === request.params.id);
              if (index !== -1) users.splice(index, 1);
              return new Response(null, { status: 200 });
            },
          },
        },
        fetch: () => new Response(null, { status: 404 }),
      });
      const config = Config.default();
      config.vault = { url: `http://127.0.0.1:${vault.port}/vault`, adminPassword: new Secret("token") };
      const state = testState([spec()], { config });
      await state.attachDb(await db.connect());
      await state.db().sql.unsafe(VAULT_SCHEMA).simple();
      return new Fixture(state, spec().routes(state), users, vault, db);
    }

    const ADMIN = ["passwords:admin"];

    test("a_member_leaves_shared_and_keeps_the_rest", async () => {
      const fx = await fixture();
      if (fx === null) return;
      const path = "/api/v1/passwords/members/m/shared";
      let [status, body] = await fx.call(path, ["passwords:write"]);
      expect(status).toBe(403);
      [status, body] = await fx.call(path, ADMIN);
      expect(status, JSON.stringify(body)).toBe(200);
      expect(await fx.rows("SELECT uuid FROM vault.users_organizations ORDER BY uuid")).toEqual([
        "ma",
        "mm2",
        "mo",
        "mw",
      ]);
      expect(
        await fx.rows("SELECT user_uuid || ' ' || collection_uuid FROM vault.users_collections ORDER BY 1"),
      ).toEqual(["a c1", "m c2"]);
      expect(await fx.rows("SELECT users_organizations_uuid FROM vault.groups_users")).toEqual(["ma"]);
      expect(await fx.rows("SELECT uuid FROM vault.users WHERE updated_at > '2001-01-01'")).toEqual(["m"]);
      [status, body] = await fx.call(path, ADMIN);
      expect([status, body["error"]?.["code"]]).toEqual([409, "not_in_shared"]);
      [status] = await fx.call("/api/v1/passwords/members/w/shared", ADMIN);
      expect(status, "someone still waiting is let go too").toBe(200);
      [status] = await fx.call("/api/v1/passwords/members/nobody/shared", ADMIN);
      expect(status).toBe(404);
      expect(await fx.audit()).toEqual([
        "passwords.shared_remove passwords:m@example.com",
        "passwords.shared_remove passwords:w@example.com",
      ]);
      await fx.drop();
    }, 60_000);

    test("shared_never_loses_its_last_admin", async () => {
      const fx = await fixture();
      if (fx === null) return;
      let [status, body] = await fx.call("/api/v1/passwords/members/m/shared-admin", ADMIN);
      expect([status, body["error"]?.["code"]]).toEqual([409, "not_shared_admin"]);
      [status, body] = await fx.call("/api/v1/passwords/members/o/shared-admin", ADMIN);
      expect(status, JSON.stringify(body)).toBe(200);
      expect(fx.roles().slice(0, 3), "the other admin owns Shared before the owner steps down").toEqual([
        ["o", 2],
        ["a", 0],
        ["m", 2],
      ]);
      const admins = (body["items"] as Record<string, unknown>[]).filter((m) => m["shared_admin"] === true);
      expect(admins.length).toBe(1);
      for (const path of [
        "/api/v1/passwords/members/a/shared-admin",
        "/api/v1/passwords/members/a/shared",
        "/api/v1/passwords/members/a",
      ]) {
        [status, body] = await fx.call(path, ADMIN);
        expect([status, body["error"]?.["code"]], path).toEqual([409, "last_shared_admin"]);
      }
      expect(await fx.audit()).toEqual(["passwords.shared_admin_remove passwords:o@example.com"]);
      await fx.drop();
    }, 60_000);

    test("an_unenrolled_account_is_gone", async () => {
      const fx = await fixture();
      if (fx === null) return;
      let [status, body] = await fx.call("/api/v1/passwords/members/x", ["passwords:write"]);
      expect(status).toBe(403);
      [status, body] = await fx.call("/api/v1/passwords/members/x", ADMIN);
      expect(status, JSON.stringify(body)).toBe(200);
      const left = (body["items"] as Record<string, unknown>[]).map((m) => m["id"]);
      expect(left).toEqual(["a", "m", "o", "w"]);
      [status] = await fx.call("/api/v1/passwords/members/o", ADMIN);
      expect(status, "the owner goes once another admin owns Shared").toBe(200);
      expect(fx.roles()[0]).toEqual(["a", 0]);
      [status] = await fx.call("/api/v1/passwords/members/x", ADMIN);
      expect(status).toBe(404);
      expect(await fx.audit()).toEqual([
        "passwords.unenroll passwords:x@example.com",
        "passwords.unenroll passwords:o@example.com",
      ]);
      await fx.drop();
    }, 60_000);
  });
});
