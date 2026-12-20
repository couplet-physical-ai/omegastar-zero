import { describe, expect, test } from "bun:test";

import { Actor, type AppState, Config, newId, Secret } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { spec as notifySpec } from "../notify/index.ts";
import { spec } from "./index.ts";
import { after, before, Notice } from "./notices.ts";

type Value = Record<string, unknown>;

function account(email: string, sharedRole: number | undefined): Value {
  const orgs = sharedRole === undefined ? [] : [{ id: "org", name: "Shared", type: sharedRole }];
  return { id: email, email, name: email, _status: 0, organizations: orgs };
}

function user(id: string, email: string): Actor {
  return Actor.user({ id, email, roles: ["passwords:write"] });
}

describe("tests", () => {
  test("only_finished_registrations_and_confirms_are_noticed", () => {
    const cases: [string, string, Notice][] = [
      ["POST", "/vault/identity/accounts/register/finish", Notice.Registered],
      ["POST", "/vault/api/accounts/register", Notice.Registered],
      ["POST", "/vault/identity/accounts/register/send-verification-email", Notice.Quiet],
      ["POST", "/vault/api/organizations/o1/users/m1/confirm", Notice.Confirmed],
      ["POST", "/vault/api/organizations/o1/users/confirm", Notice.Confirmed],
      ["GET", "/vault/api/organizations/o1/users/m1/confirm", Notice.Quiet],
      ["GET", "/vault/api/accounts/register", Notice.Quiet],
      ["POST", "/vault/api/organizations/o1/users/invite", Notice.Quiet],
      ["POST", "/vault/api/ciphers/confirm", Notice.Quiet],
    ];
    for (const [method, path, expected] of cases) {
      expect(Notice.of(method, path), `${method} ${path}`).toBe(expected);
    }
  });


  class Fixture {
    constructor(
      readonly state: AppState,
      readonly users: Value[],
      readonly vault: ReturnType<typeof Bun.serve>,
      readonly db: TempDb,
    ) {}

    async person(email: string, name: string): Promise<string> {
      const id = newId();
      await this.state
        .db()
        .sql.unsafe("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)", [id, email, name]);
      return id;
    }

    /// Who caused each notification so far, and its `data`.
    async sources(): Promise<[string | null, unknown][]> {
      const rows = (await this.state
        .db()
        .sql.unsafe("SELECT actor_id, data FROM omz.notify_inbox ORDER BY id")) as unknown as {
        actor_id: string | null;
        data: unknown;
      }[];
      return rows.map((row) => [row.actor_id, row.data]);
    }

    async inbox(): Promise<[string, string, string, string][]> {
      const rows = (await this.state
        .db()
        .sql.unsafe("SELECT person_id, kind, title, body FROM omz.notify_inbox ORDER BY id")) as unknown as {
        person_id: string;
        kind: string;
        title: string;
        body: string;
      }[];
      return rows.map((row) => [row.person_id, row.kind, row.title, row.body]);
    }

    async drop(): Promise<void> {
      await this.state.db().close();
      await this.vault.stop(true);
      await this.db.drop();
    }
  }

  async function fixture(users: Value[]): Promise<Fixture | null> {
    const db = await TempDb.create();
    if (db === null) return null;
    const vault = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: {
        "/vault/admin": {
          POST: () => new Response("ok", { headers: { "set-cookie": "VW_ADMIN=s1; Path=/vault/admin" } }),
        },
        "/vault/admin/users": { GET: () => Response.json(users) },
      },
      fetch: () => new Response(null, { status: 404 }),
    });
    const config = Config.default();
    config.vault = { url: `http://127.0.0.1:${vault.port}/vault`, adminPassword: new Secret("token") };
    const state = testState([spec(), notifySpec()], { config });
    await state.attachDb(await db.connect());
    await state
      .db()
      .sql.unsafe("CREATE TABLE omz.people (id uuid PRIMARY KEY, email text NOT NULL, name text NOT NULL)");
    return new Fixture(state, users, vault, db);
  }


  test("managers_of_shared_hear_who_is_waiting", async () => {
    const accounts = [
      account("ada@example.com", 0),
      account("carl@example.com", 2),
      account("ola@example.com", 1),
      account("Mara@example.com", undefined),
    ];
    const fx = await fixture(accounts);
    if (fx === null) return;
    const ada = await fx.person("ada@example.com", "Ada");
    await fx.person("carl@example.com", "Carl");
    const mara = await fx.person("mara@example.com", "Mara Okafor");
    await after(fx.state, user(mara, "mara@example.com"), Notice.Registered, []);
    const waiting = ["passwords.waiting", "Mara Okafor is waiting for Shared access"] as const;
    const rows = (await fx.inbox()).map((r) => [r[0], r[1], r[2]]);
    expect(rows).toEqual([[ada, waiting[0], waiting[1]]]);
    await after(fx.state, user(ada, "ada@example.com"), Notice.Registered, []);
    await after(fx.state, user(ada, "ada@example.com"), Notice.Quiet, []);
    await after(fx.state, Actor.setup(), Notice.Registered, []);
    expect((await fx.inbox()).length).toBe(1);
    const email = { email: "mara@example.com" };
    expect(await fx.sources()).toEqual([[mara, email]]);
    await fx.drop();
  }, 60_000);

  test("people_let_into_shared_hear_they_can_open_it", async () => {
    const fx = await fixture([account("ada@example.com", 0), account("mara@example.com", undefined)]);
    if (fx === null) return;
    const ada = await fx.person("ada@example.com", "Ada");
    const mara = await fx.person("mara@example.com", "Mara Okafor");
    expect(await before(fx.state, Notice.Quiet)).toEqual([]);
    const earlier = await before(fx.state, Notice.Confirmed);
    expect(earlier).toEqual(["ada@example.com"]);
    fx.users[1] = account("MARA@example.com", 2);
    fx.users.push(account("ghost@example.com", 2));
    await after(fx.state, user(ada, "ada@example.com"), Notice.Confirmed, earlier);
    const shared = [mara, "passwords.shared", "You have Shared access", "Ada let you into the Shared vault."];
    expect(await fx.inbox()).toEqual([shared as [string, string, string, string]]);
    expect(await fx.sources()).toEqual([[ada, {}]]);
    await fx.drop();
  }, 60_000);
});
