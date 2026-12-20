//! A person whose Keycloak user was made but whose profile could not be saved leaves no Keycloak user behind,
//! so adding the same email again works.
//! Every database test returns early when `OMZ_TEST_DATABASE_URL` is unset.

import { describe, expect, test } from "bun:test";

import { Config, Secret } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { spec } from "./index.ts";
import { createPerson } from "./service.ts";
import * as store from "./store.ts";

const MADE = "00000000-0000-7000-8000-000000000b01";

/// A Keycloak that makes every new user with id `MADE` and records the requests it gets.
function keycloak(): { url: string; requests: string[]; stop: () => void } {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const path = new URL(request.url).pathname;
      requests.push(`${request.method} ${path}`);
      if (path === "/kc/realms/master/protocol/openid-connect/token") {
        return Response.json({ access_token: "t", expires_in: 3600 });
      }
      if (request.method === "POST" && path === "/kc/admin/realms/omz/users") {
        return new Response(null, { status: 201, headers: { location: `${request.url}/${MADE}` } });
      }
      if (request.method === "DELETE" && path === `/kc/admin/realms/omz/users/${MADE}`) {
        return new Response(null, { status: 204 });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/kc`, requests, stop: () => void server.stop(true) };
}

describe("a person half made", () => {
  test("a profile that cannot be saved removes the Keycloak user just made, and the error stands", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const db = await temp.connect();
    const kc = keycloak();
    try {
      const config = Config.default();
      config.keycloak = { url: kc.url, adminUser: "admin", adminPassword: new Secret("pw") };
      const state = testState([spec()], { config });
      await state.attachDb(db);
      // A profile row with the id Keycloak gives the new user already exists, so saving the new one fails.
      await db.sql.begin(async (tx) => {
        await store.insert(tx, {
          id: MADE,
          email: "earlier@example.org",
          name: "Earlier",
          title: undefined,
          departmentId: undefined,
          managerId: undefined,
          joined: true,
        });
      });
      let failed: unknown;
      try {
        await createPerson(state, { email: "new@example.org", name: "New Person", roles: [], team_ids: [] } as never);
      } catch (error) {
        failed = error;
      }
      expect(failed).toBeDefined();
      expect(kc.requests).toContain("POST /kc/admin/realms/omz/users");
      expect(kc.requests).toContain(`DELETE /kc/admin/realms/omz/users/${MADE}`);
    } finally {
      kc.stop();
      await db.close();
      await temp.drop();
    }
  });
});
