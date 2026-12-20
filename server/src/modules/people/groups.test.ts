import { describe, expect, spyOn, test } from "bun:test";

import { Config, OmzError, Secret } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { forgetUser, forgetUsers, Keycloak } from "../identity/index.ts";
import { syncTeamIds } from "./groups.ts";
import type { Person } from "./model.ts";

const TEAMS_ROOT = "00000000-0000-7000-8000-000000000001";

/// Person `n`'s id, and the ids of their team and department.
const id = (n: number) => `00000000-0000-7000-8000-0000000001${String(n).padStart(2, "0")}`;
const team = (n: number) => `00000000-0000-7000-8000-0000000002${String(n).padStart(2, "0")}`;
const dept = (n: number) => `00000000-0000-7000-8000-0000000003${String(n).padStart(2, "0")}`;
const number = (userId: string) => Number(userId.slice(-2));

/// A Keycloak that answers each person's groups after `delayMs`, or the status `failing` gives that person.
function keycloak(delayMs: number, failing: Record<string, number>): { url: string; asked: string[]; most: () => number; stop: () => void } {
  const asked: string[] = [];
  let open = 0;
  let most = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/kc/realms/master/protocol/openid-connect/token") {
        return Response.json({ access_token: "t", expires_in: 3600 });
      }
      const found = /^\/kc\/admin\/realms\/omz\/users\/([^/]+)\/groups$/.exec(path);
      if (found === null) return new Response(null, { status: 404 });
      const who = found[1] as string;
      asked.push(who);
      open += 1;
      most = Math.max(most, open);
      await Bun.sleep(delayMs);
      open -= 1;
      const code = failing[who];
      if (code !== undefined) return Response.json({ error: `fails for ${who}` }, { status: code });
      const n = number(who);
      return Response.json([
        { id: team(n), name: "Team", parentId: TEAMS_ROOT, path: `/teams/t${n}` },
        { id: dept(n), name: "Dept", parentId: TEAMS_ROOT.replace(/1$/, "2"), path: `/departments/d${n}` },
      ]);
    },
  });
  return { url: `http://127.0.0.1:${server.port}/kc`, asked, most: () => most, stop: () => void server.stop(true) };
}

function person(n: number): Person {
  return { id: id(n), team_ids: [] } as unknown as Person;
}

describe("team ids", () => {
  test("a_page_asks_keycloak_for_everyone_at_once_and_keeps_each_persons_teams", async () => {
    const db = await TempDb.create();
    if (db === null) return;
    const kc = keycloak(50, { [id(2)]: 500, [id(4)]: 404 });
    const config = Config.default();
    config.keycloak = { url: kc.url, adminUser: "admin", adminPassword: new Secret("pw") };
    const state = testState([], { config });
    try {
      await state.attachDb(await db.connect());
      const page = [1, 3, 5].map(person);
      await syncTeamIds(state, page);
      expect(page.map((p) => [p.id, p.team_ids])).toEqual([
        [id(1), [team(1)]],
        [id(3), [team(3)]],
        [id(5), [team(5)]],
      ]);
      expect(kc.most()).toBe(3);

      // Two people fail: the error is the first one in page order, as when they were asked one by one.
      const failing = [1, 4, 2].map(person);
      const error = await syncTeamIds(state, failing).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(OmzError);
      expect((error as OmzError).kind).toBe("not_found");
    } finally {
      kc.stop();
      forgetUsers();
      await state.db().close();
      await db.drop();
    }
  });

  test("a_page_shares_one_admin_client_and_the_groups_cache", async () => {
    const db = await TempDb.create();
    if (db === null) return;
    const kc = keycloak(10, {});
    const config = Config.default();
    config.keycloak = { url: kc.url, adminUser: "admin", adminPassword: new Secret("pw") };
    const state = testState([], { config });
    const clients = spyOn(Keycloak, "new");
    try {
      await state.attachDb(await db.connect());
      const page = [11, 13, 15].map(person);
      await syncTeamIds(state, page);
      expect(clients).toHaveBeenCalledTimes(1);
      expect(kc.asked.toSorted()).toEqual([id(11), id(13), id(15)]);
      // The next page comes from the cache, with the same teams.
      const again = [11, 13, 15].map(person);
      await syncTeamIds(state, again);
      expect(again.map((p) => p.team_ids)).toEqual(page.map((p) => p.team_ids));
      expect(kc.asked.length).toBe(3);
      // A change made through the app drops one person's groups.
      forgetUser(id(13));
      await syncTeamIds(state, [11, 13].map(person));
      expect(kc.asked.slice(3)).toEqual([id(13)]);
    } finally {
      clients.mockRestore();
      kc.stop();
      forgetUsers();
      await state.db().close();
      await db.drop();
    }
  });
});
