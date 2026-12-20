import { describe, expect, test } from "bun:test";

import { Actor, Config, newId } from "../../core/index.ts";
import { roleMessage, rolesGranted } from "./notices.ts";
import { state, TempDb } from "./testing.ts";

describe("notices", () => {
  test("role_messages_list_every_role", () => {
    const cases: [string[], string][] = [
      [[], "Ada changed your roles."],
      [["editor"], "Ada gave you the editor role."],
      [["editor", "viewer"], "Ada gave you the editor and viewer roles."],
      [["a", "b", "c"], "Ada gave you the a, b and c roles."],
    ];
    for (const [roles, expected] of cases) {
      expect(roleMessage("Ada", roles)).toBe(expected);
    }
  });

  test("people_hear_about_roles_others_gave_them", async () => {
    const db = await TempDb.create();
    if (db === null) return;
    const st = await state(Config.default(), db);
    const [ada, mara] = [newId(), newId()];
    const admin = Actor.user({ id: ada, email: "ada@example.com", roles: ["admin"] });
    const sql = st.db().sql;
    await sql.unsafe("CREATE TABLE omz.people (id uuid PRIMARY KEY, email text NOT NULL, name text NOT NULL)");
    await sql.unsafe("INSERT INTO omz.people VALUES ($1, 'ada@example.com', 'Ada')", [ada]);
    await rolesGranted(st, admin, mara, ["default-roles-omz"]);
    await rolesGranted(st, admin, ada, ["editor"]);
    await rolesGranted(st, admin, mara, ["editor", "default-roles-omz"]);
    await rolesGranted(st, Actor.setup(), mara, ["viewer"]);
    const rows = await sql.unsafe("SELECT person_id, kind, body, url, data FROM omz.notify_inbox ORDER BY id");
    const url = `/people/${mara}`;
    expect(rows.map((r: Record<string, unknown>) => [r["person_id"], r["kind"], r["body"], r["url"], r["data"]])).toEqual([
      [mara, "access.role", "Ada gave you the editor role.", url, { roles: ["editor"] }],
      [mara, "access.role", "An admin gave you the viewer role.", url, { roles: ["viewer"] }],
    ]);
    const actors = await sql.unsafe("SELECT actor_id FROM omz.notify_inbox ORDER BY id");
    expect(actors.map((r: Record<string, unknown>) => r["actor_id"])).toEqual([ada, null]);
    await st.db().close();
    await db.drop();
  });
});
