//! Team and department listings, team members and team checks ask once for what they used to ask for one by one.

import { describe, expect, spyOn, test } from "bun:test";

import { Config, type Db, newId, OmzError, Secret } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { Keycloak } from "../identity/index.ts";
import { groups, teamMembers, validateTeamIds } from "./groups.ts";
import { spec } from "./index.ts";
import * as store from "./store.ts";

const [TEAMS, ENG, DESIGN] = [newId(), newId(), newId()];
const [ADA, BEA, CAL] = [newId(), newId(), newId()];

/// A group as Keycloak lists it.
function group(id: string, name: string, path: string, subGroupCount: number) {
  return { id, name, path, subGroupCount };
}

/// A member as Keycloak lists them.
function member(id: string) {
  return { id, email: `${id}@example.com`, enabled: true };
}

/// A Keycloak with the teams `eng` and `design`. `eng` has Ada, Bea and Cal as members.
function keycloak() {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/realms/master/protocol/openid-connect/token") {
        return Response.json({ access_token: "admin-token", expires_in: 300 });
      }
      if (path === "/admin/realms/omz/groups") return Response.json([group(TEAMS, "teams", "/teams", 2)]);
      if (path === `/admin/realms/omz/groups/${TEAMS}/children`) {
        return Response.json([group(ENG, "eng", "/teams/eng", 0), group(DESIGN, "Design", "/teams/design", 0)]);
      }
      if (path === `/admin/realms/omz/groups/${ENG}/members`) return Response.json([ADA, BEA, CAL].map(member));
      return new Response(null, { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

/// `db`, with the text of every statement its pool sends with `unsafe` added to `sent`.
function counted(db: Db, sent: string[]): Db {
  const pool = new Proxy(db.sql, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property);
      if (property !== "unsafe") return value;
      return (text: string, ...rest: unknown[]) => {
        sent.push(text);
        return (value as (text: string, ...rest: unknown[]) => unknown)(text, ...rest);
      };
    },
  });
  Object.defineProperty(db, "sql", { value: pool });
  return db;
}

/// How many statements in `sent` since `from` contain `text`.
function count(sent: string[], from: number, text: string): number {
  return sent.slice(from).filter((statement) => statement.includes(text)).length;
}

describe("batched lookups", () => {
  test("listings_members_and_team_checks_ask_once", async () => {
    const db = await TempDb.create();
    if (db === null) return;
    const kc = keycloak();
    const config = Config.default();
    config.keycloak = { url: kc.url, adminUser: "admin", adminPassword: new Secret("pw") };
    const state = testState([spec()], { config });
    const sent: string[] = [];
    try {
      await state.attachDb(counted(await db.connect(), sent));
      await state.db().sql.begin(async (tx) => {
        await store.insert(tx, { id: ADA, email: "ada@example.com", name: "Ada", joined: true });
        await store.insert(tx, { id: BEA, email: "bea@example.com", name: "Bea", joined: true });
        await store.upsertGroup(tx, "Team", { id: ENG, name: "eng", description: "Builds it", leadId: ADA });
      });
      await state.db().sql.unsafe("UPDATE omz.people SET active = false WHERE id = $1", [BEA]);

      let from = sent.length;
      expect(await groups(state, "Team")).toEqual([
        { id: DESIGN, name: "Design", description: null, lead_id: null },
        { id: ENG, name: "eng", description: "Builds it", lead_id: ADA },
      ]);
      expect(count(sent, from, "omz.people_teams")).toBe(1);

      // Bea is inactive and Cal has no profile: only Ada is a member to show.
      from = sent.length;
      expect((await teamMembers(state, ENG)).map((person) => person.id)).toEqual([ADA]);
      expect(count(sent, from, "FROM omz.people WHERE id")).toBe(1);

      const listings = spyOn(Keycloak.prototype, "listGroups");
      try {
        await validateTeamIds(state, [ENG, DESIGN]);
        const error = await validateTeamIds(state, [DESIGN, newId(), ENG]).catch((thrown: unknown) => thrown);
        expect(error).toBeInstanceOf(OmzError);
        expect([(error as OmzError).code, (error as OmzError).fields]).toEqual([
          "unknown_team",
          { team_ids: "This team does not exist" },
        ]);
        expect(listings).toHaveBeenCalledTimes(2);
      } finally {
        listings.mockRestore();
      }
    } finally {
      await kc.stop();
      await state.db().close();
      await db.drop();
    }
  });
});
