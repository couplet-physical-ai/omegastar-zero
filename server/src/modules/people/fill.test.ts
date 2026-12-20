//! A profile's teams, secondary emails and waiting invite are filled at once.

import { describe, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";

import { Actor, Config, newId, type OmzEnv, Secret } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { forgetUsers } from "../identity/index.ts";
import * as emails from "./emails.ts";
import { spec } from "./index.ts";
import * as invites from "./invites.ts";
import * as store from "./store.ts";

/// A Keycloak that puts everyone in `/teams/eng`. It holds each groups answer until `release()` or two seconds;
/// `arrived` settles when the first groups request comes in.
function heldKeycloak(team: string) {
  const { promise: arrived, resolve: arrive } = Promise.withResolvers<void>();
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/realms/master/protocol/openid-connect/token") {
        return Response.json({ access_token: "admin-token", expires_in: 300 });
      }
      if (!path.endsWith("/groups")) return new Response(null, { status: 404 });
      arrive();
      await Promise.race([released, Bun.sleep(2000)]);
      return Response.json([{ id: team, name: "eng", path: "/teams/eng" }]);
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, arrived, release, stop: () => server.stop(true) };
}

describe("profile fills", () => {
  test("emails_and_the_invite_are_read_while_keycloak_answers_the_teams", async () => {
    const db = await TempDb.create();
    if (db === null) return;
    const [lin, team] = [newId(), newId()];
    const kc = heldKeycloak(team);
    const config = Config.default();
    config.keycloak = { url: kc.url, adminUser: "admin", adminPassword: new Secret("pw") };
    const state = testState([spec()], { config });
    const router = new Hono<OmzEnv>();
    router.use("*", async (c, next) => {
      c.set("actor", Actor.user({ id: newId(), email: "admin@example.com", roles: ["admin"] }));
      await next();
    });
    router.route("/", spec().routes(state));
    const emailFills = spyOn(emails, "fill");
    const inviteFills = spyOn(invites, "fill");
    try {
      await state.attachDb(await db.connect());
      await state.db().sql.begin(async (tx) => {
        await store.insert(tx, { id: lin, email: "lin@example.com", name: "Lin", joined: false });
      });
      const second = "INSERT INTO omz.people_emails (email, person_id) VALUES ('lin.two@example.com', $1)";
      await state.db().sql.unsafe(second, [lin]);
      const answer = router.request(`/api/v1/people/${lin}`);
      await kc.arrived;
      // Keycloak still holds the teams, and the other two fills have started.
      expect([emailFills.mock.calls.length, inviteFills.mock.calls.length]).toEqual([1, 1]);
      kc.release();
      const response = await answer;
      expect(response.status).toBe(200);
      const person = (await response.json()) as Record<string, unknown>;
      expect([person["team_ids"], person["secondary_emails"], person["invite"]]).toEqual([
        [team],
        ["lin.two@example.com"],
        null,
      ]);
    } finally {
      emailFills.mockRestore();
      inviteFills.mockRestore();
      await kc.stop();
      forgetUsers();
      await state.db().close();
      await db.drop();
    }
  });
});
