//! A change People makes in Keycloak shows on the next request: it drops the cached user and their groups.

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { Actor, Config, newId, type OmzEnv, Secret } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { disablePerson } from "../drive/sso.ts";
import { liveUser, userInfo } from "../identity/auth.ts";
import { forgetUsers, membership } from "../identity/index.ts";
import { spec } from "./index.ts";
import * as store from "./store.ts";

interface FakeUser {
  firstName: string;
  lastName: string;
  enabled: boolean;
  groups: Set<string>;
}

interface FakeGroup {
  id: string;
  name: string;
  path: string;
  parent: string | null;
}

/// A Keycloak with `/teams/eng`, `/departments/research` and `/departments/sales` whose users join and leave
/// groups, change their names and get disabled.
function keycloak(users: Map<string, FakeUser>, refuseJoining?: string) {
  const [teams, departments] = [newId(), newId()];
  const all: FakeGroup[] = [
    { id: teams, name: "teams", path: "/teams", parent: null },
    { id: departments, name: "departments", path: "/departments", parent: null },
    { id: newId(), name: "eng", path: "/teams/eng", parent: teams },
    { id: newId(), name: "research", path: "/departments/research", parent: departments },
    { id: newId(), name: "sales", path: "/departments/sales", parent: departments },
  ];
  const rep = (group: FakeGroup) => ({
    id: group.id,
    name: group.name,
    path: group.path,
    subGroupCount: all.filter((child) => child.parent === group.id).length,
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/realms/master/protocol/openid-connect/token") {
        return Response.json({ access_token: "admin-token", expires_in: 300 });
      }
      const parts = path.replace("/admin/realms/omz/", "").split("/");
      const [kind, id, sub, member] = parts;
      if (kind === "groups") {
        if (id === undefined) return Response.json(all.filter((g) => g.parent === null).map(rep));
        if (sub === "children") return Response.json(all.filter((g) => g.parent === id).map(rep));
        if (request.method === "DELETE") {
          all.splice(0, all.length, ...all.filter((g) => g.id !== id && g.parent !== id));
          for (const user of users.values()) user.groups.delete(id);
          return new Response(null, { status: 204 });
        }
      }
      const user = users.get(id ?? "");
      if (kind !== "users" || user === undefined) return Response.json({ error: "not found" }, { status: 404 });
      if (sub === undefined && request.method === "DELETE") {
        users.delete(id ?? "");
        return new Response(null, { status: 204 });
      }
      if (sub === undefined && request.method === "PUT") {
        Object.assign(user, (await request.json()) as Partial<FakeUser>);
        return new Response(null, { status: 204 });
      }
      if (sub === undefined) {
        const { firstName, lastName, enabled } = user;
        return Response.json({ id, email: `${id}@example.com`, firstName, lastName, enabled });
      }
      if (sub === "role-mappings") return Response.json([{ id: newId(), name: "member" }]);
      if (sub === "groups" && member === undefined) {
        return Response.json(all.filter((g) => user.groups.has(g.id)).map(rep));
      }
      const refused = refuseJoining === undefined ? undefined : all.find((g) => g.path === refuseJoining)?.id;
      if (request.method === "PUT" && member === refused) return Response.json({ error: "unavailable" }, { status: 503 });
      if (request.method === "PUT") user.groups.add(member ?? "");
      else user.groups.delete(member ?? "");
      return new Response(null, { status: 204 });
    },
  });
  const group = (path: string): string => (all.find((g) => g.path === path) as FakeGroup).id;
  return { url: `http://127.0.0.1:${server.port}`, group, stop: () => server.stop(true) };
}

describe("people changes", () => {
  test("team_department_name_and_deactivation_changes_show_on_the_next_request", async () => {
    const db = await TempDb.create();
    if (db === null) return;
    const lin = newId();
    const kc = keycloak(new Map([[lin, { firstName: "Lin", lastName: "First", enabled: true, groups: new Set() }]]));
    const config = Config.default();
    config.keycloak = { url: kc.url, adminUser: "admin", adminPassword: new Secret("pw") };
    const state = testState([spec()], { config });
    state.setMembership(membership());
    const router = new Hono<OmzEnv>();
    router.use("*", async (c, next) => {
      c.set("actor", Actor.user({ id: newId(), email: "admin@example.com", roles: ["admin"] }));
      await next();
    });
    router.route("/", spec().routes(state));
    const send = async (method: string, path: string, body?: unknown): Promise<number> => {
      const init: RequestInit = { method };
      if (body !== undefined) init.body = JSON.stringify(body);
      if (body !== undefined) init.headers = { "content-type": "application/json" };
      return (await router.request(`/api/v1/people${path}`, init)).status;
    };
    const paths = async (): Promise<string[]> => (await state.membership(lin)).groups.toSorted();
    try {
      await state.attachDb(await db.connect());
      await state.db().sql.begin(async (tx) => {
        await store.insert(tx, { id: lin, email: `${lin}@example.com`, name: "Lin First", joined: true });
      });
      const eng = kc.group("/teams/eng");
      expect(await paths()).toEqual([]);
      expect(await send("PUT", `/teams/${eng}/members/${lin}`)).toBe(204);
      expect(await paths()).toEqual(["/teams/eng"]);
      expect(await send("DELETE", `/teams/${eng}/members/${lin}`)).toBe(204);
      expect(await paths()).toEqual([]);

      expect(await send("PATCH", `/${lin}`, { department_id: kc.group("/departments/research") })).toBe(200);
      expect(await paths()).toEqual(["/departments/research"]);
      expect(await send("PATCH", `/${lin}`, { department_id: kc.group("/departments/sales") })).toBe(200);
      expect(await paths()).toEqual(["/departments/sales"]);

      expect(await send("PUT", `/teams/${eng}/members/${lin}`)).toBe(204);
      expect(await paths()).toEqual(["/departments/sales", "/teams/eng"]);
      expect(await send("DELETE", `/teams/${eng}`)).toBe(204);
      expect(await paths()).toEqual(["/departments/sales"]);

      expect((await userInfo(state, lin)).name).toBe("Lin First");
      expect(await send("PATCH", `/${lin}`, { name: "Lin Second" })).toBe(200);
      expect((await userInfo(state, lin)).name).toBe("Lin Second");
      expect((await userInfo(state, lin)).enabled).toBe(true);
      expect(await send("POST", `/${lin}/deactivate`)).toBe(204);
      expect((await userInfo(state, lin)).enabled).toBe(false);
    } finally {
      await kc.stop();
      forgetUsers();
      await state.db().close();
      await db.drop();
    }
  });

  test("leaving a department counts though joining the next one failed, and a person switched off or deleted is refused at once", async () => {
    const db = await TempDb.create();
    if (db === null) return;
    const [lin, kim] = [newId(), newId()];
    const kc = keycloak(
      new Map([
        [lin, { firstName: "Lin", lastName: "First", enabled: true, groups: new Set() }],
        [kim, { firstName: "Kim", lastName: "Second", enabled: true, groups: new Set() }],
      ]),
      "/departments/sales",
    );
    const config = Config.default();
    config.keycloak = { url: kc.url, adminUser: "admin", adminPassword: new Secret("pw") };
    const state = testState([spec()], { config });
    state.setMembership(membership());
    const router = new Hono<OmzEnv>();
    router.use("*", async (c, next) => {
      c.set("actor", Actor.user({ id: newId(), email: "admin@example.com", roles: ["admin"] }));
      await next();
    });
    router.route("/", spec().routes(state));
    const send = async (method: string, path: string, body?: unknown): Promise<number> => {
      const init: RequestInit = { method };
      if (body !== undefined) init.body = JSON.stringify(body);
      if (body !== undefined) init.headers = { "content-type": "application/json" };
      return (await router.request(`/api/v1/people${path}`, init)).status;
    };
    try {
      await state.attachDb(await db.connect());
      await state.db().sql.begin(async (tx) => {
        await store.insert(tx, { id: lin, email: `${lin}@example.com`, name: "Lin First", joined: true });
        await store.insert(tx, { id: kim, email: `${kim}@example.com`, name: "Kim Second", joined: true });
      });
      expect(await send("PATCH", `/${lin}`, { department_id: kc.group("/departments/research") })).toBe(200);
      expect((await state.membership(lin)).groups).toEqual(["/departments/research"]);
      // Keycloak takes Lin out of research, then refuses to put her in sales: the change fails, and she has left.
      expect(await send("PATCH", `/${lin}`, { department_id: kc.group("/departments/sales") })).not.toBe(200);
      expect((await state.membership(lin)).groups).toEqual([]);

      // Drive's hand-over switches the account off before it moves the files: from then on Lin is refused.
      expect(await liveUser(state, lin)).toBeDefined();
      await disablePerson(state, lin);
      expect(await liveUser(state, lin)).toBeUndefined();

      // Kim is deleted: the next request finds no account.
      expect(await liveUser(state, kim)).toBeDefined();
      expect(await send("DELETE", `/${kim}`)).toBe(204);
      expect(await liveUser(state, kim)).toBeUndefined();
    } finally {
      await kc.stop();
      forgetUsers();
      await state.db().close();
      await db.drop();
    }
  });
});
