//! A person whose identity user was deleted in Keycloak's own admin.
//! The lists still answer, without that person's teams and with one warning.
//! Reading that one person answers 404.
//! Every database test returns early when `OMZ_TEST_DATABASE_URL` is unset.

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";

import { Actor, Config, type Db, newId, type OmzEnv, Secret } from "../../core/index.ts";
import { reloadLevel } from "../../core/log.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { spec } from "./index.ts";
import * as store from "./store.ts";

const KEPT = "00000000-0000-7000-8000-000000000a01";
const GONE = "00000000-0000-7000-8000-000000000a02";
const TEAM = "00000000-0000-7000-8000-000000000a03";
const TEAMS_ROOT = "00000000-0000-7000-8000-000000000a04";

const saved = process.env["RUST_LOG"];

afterEach(() => {
  if (saved === undefined) delete process.env["RUST_LOG"];
  else process.env["RUST_LOG"] = saved;
  reloadLevel();
});

/// A Keycloak that knows the groups of `KEPT` and answers 404 for every other user.
function keycloak(): { url: string; stop: () => void } {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/kc/realms/master/protocol/openid-connect/token") {
        return Response.json({ access_token: "t", expires_in: 3600 });
      }
      const found = /^\/kc\/admin\/realms\/omz\/users\/([^/]+)\/groups$/.exec(path);
      if (found?.[1] === KEPT) {
        return Response.json([{ id: TEAM, name: "Engineering", parentId: TEAMS_ROOT, path: "/teams/engineering" }]);
      }
      return Response.json({ error: "User not found" }, { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/kc`, stop: () => void server.stop(true) };
}

async function insertPerson(db: Db, id: string, name: string, managerId: string | undefined): Promise<void> {
  await db.sql.begin(async (tx) => {
    await store.insert(tx, {
      id,
      email: `${name.toLowerCase()}@example.org`,
      name,
      title: undefined,
      departmentId: undefined,
      managerId,
      joined: true,
    });
  });
}

/// Answers `path` for an admin, with the status, the JSON body and the warnings logged meanwhile.
async function get(router: Hono<OmzEnv>, path: string): Promise<[number, unknown, string[]]> {
  const app = new Hono<OmzEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", Actor.user({ id: newId(), email: "admin@example.org", roles: ["admin"] }));
    await next();
  });
  app.route("/", router);
  const lines: string[] = [];
  const spy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  });
  let response: Response;
  try {
    response = await app.request(path);
  } finally {
    spy.mockRestore();
  }
  const warnings = lines.filter((line) => line.includes("WARN"));
  return [response.status, await response.json(), warnings];
}

type Item = { id: string; team_ids: string[]; provisioning_status?: string };
type Node = { person: Item; reports: Node[] };

/// The people of a page, or of an org chart in tree order.
function people(path: string, body: unknown): Item[] {
  if (!path.endsWith("/org-chart")) return (body as { items: Item[] }).items;
  const flat = (nodes: Node[]): Item[] => nodes.flatMap((node) => [node.person, ...flat(node.reports)]);
  return flat((body as { items: Node[] }).items);
}

describe("missing identity user", () => {
  test("lists_keep_a_person_whose_keycloak_user_is_gone_and_warn_once", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const db = await temp.connect();
    const kc = keycloak();
    process.env["RUST_LOG"] = "info";
    reloadLevel();
    try {
      const config = Config.default();
      config.keycloak = { url: kc.url, adminUser: "admin", adminPassword: new Secret("pw") };
      const state = testState([spec()], { config });
      await state.attachDb(db);
      const router = spec().routes(state);
      await insertPerson(db, KEPT, "Kept", undefined);
      await insertPerson(db, GONE, "Gone", KEPT);

      for (const path of ["/api/v1/people", "/api/v1/people/org-chart", `/api/v1/people/${KEPT}/reports`]) {
        const [code, body, warnings] = await get(router, path);
        expect(code, `${path} ${JSON.stringify(body)}`).toBe(200);
        const items = people(path, body);
        const kept = items.find((item) => item.id === KEPT);
        const gone = items.find((item) => item.id === GONE);
        if (path.endsWith("/reports")) expect(kept).toBeUndefined();
        else expect(kept?.team_ids).toEqual([TEAM]);
        expect(gone?.team_ids, path).toEqual([]);
        // The person shows as missing in the answer; the others keep their own status.
        expect(gone?.provisioning_status, path).toBe("missing");
        if (kept !== undefined) expect(kept.provisioning_status, path).toBe("ready");
        expect(warnings.length, path).toBe(1);
        expect(warnings[0]).toContain(`person_id=${GONE}`);
      }

      const [one, kept] = await get(router, `/api/v1/people/${KEPT}`);
      expect(one).toBe(200);
      expect((kept as Item).team_ids).toEqual([TEAM]);
      const [code, body] = await get(router, `/api/v1/people/${GONE}`);
      expect(code, JSON.stringify(body)).toBe(404);
      expect((body as { error: { code: string } }).error.code).toBe("not_found");
    } finally {
      kc.stop();
      await db.close();
      await temp.drop();
    }
  });
});
