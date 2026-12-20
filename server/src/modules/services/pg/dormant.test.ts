//! PostgreSQL tests of a v0.2.5 service module under the id of a built-in module new in v0.3.0.
//! Those ids are drive, expenses, crm and audit. The old module keeps the id and the built-in module stays dormant.
//! The server then answers byte for byte as one without that built-in module.
//! Once the old module is removed, plainly or with a purge, the built-in module wakes without a restart.
//! Nothing granted for the old module opens anything of it.
//! Each test makes its own database and returns early when `OMZ_TEST_DATABASE_URL` is unset.

import { describe, expect, test } from "bun:test";

import { Actor, AppState, Db, type ModuleSpec } from "../../../core/index.ts";
import { router, attach } from "../../../server/router.ts";
import { startBuiltIn } from "../../../server/serve.ts";
import { spec as auditSpec } from "../../audit/index.ts";
import { spec as crmSpec } from "../../crm/index.ts";
import { spec as driveSpec } from "../../drive/index.ts";
import { spec as expensesSpec } from "../../expenses/index.ts";
import { bootstrapModule, me, registerModule, rememberGroups, userGroups, withdraw } from "../../identity/index.ts";
import { catalog } from "../../identity/auth.ts";
import { spec as platformSpec } from "../../platform/index.ts";
import { spec as servicesSpec } from "../index.ts";
import { moduleAccess, notifySend } from "../install.ts";
import { NEW_BUILT_INS } from "../manifest.ts";
import * as store from "../store.ts";
import { ADA, ADMIN_USER, authenticate, call, harness, listen, manifest, running } from "./harness.ts";
import { servicesRealm } from "./realm.ts";

const ADMIN = Actor.user({ id: ADA, email: "ada@example.com", roles: ["admin"] });
/** A person granted `<id>:read` of the old module directly. */
const BOB = "0b0b0b0b-0000-4000-8000-000000000b0b";
/** The status the old module answers with, which no built-in module answers. */
const OLD = 203;

const SPECS: Record<string, () => ModuleSpec> = {
  drive: driveSpec,
  expenses: expensesSpec,
  crm: crmSpec,
  audit: auditSpec,
};

/** Requests on each built-in module's own paths, with methods it serves and methods it does not. */
const REQUESTS: Record<string, [string, string][]> = {
  drive: [
    ["GET", "/api/v1/drive/admin/status"],
    ["POST", "/api/v1/drive/admin/install"],
    ["DELETE", "/api/v1/drive/admin/status"],
    ["HEAD", "/api/v1/drive/items?q=1"],
  ],
  expenses: [
    ["GET", "/api/v1/expenses"],
    ["POST", "/api/v1/expenses/read"],
    ["DELETE", "/api/v1/expenses/policy?x=1"],
    ["HEAD", "/api/v1/expenses/export"],
  ],
  crm: [
    ["GET", "/api/v1/crm/status"],
    ["POST", "/api/v1/crm/admin/install"],
    ["PUT", "/api/v1/crm/status"],
    ["HEAD", "/api/v1/crm/companies"],
  ],
  audit: [
    ["GET", "/api/v1/audit?limit=1"],
    ["POST", "/api/v1/audit"],
    ["HEAD", "/api/v1/audit"],
  ],
};

/** The old module: it answers every path with the method and path it got, and serves its API document. */
function oldModule(id: string): number {
  const doc = {
    info: { title: "svc", version: "1" },
    openapi: "3.0.3",
    paths: { [`/api/v1/${id}/echo`]: { get: { operationId: `${id}.echo`, responses: { "200": { description: "ok" } } } } },
  };
  return listen({
    async fetch(got) {
      const url = new URL(got.url);
      if (url.pathname === "/healthz") return new Response("ok");
      if (url.pathname === "/openapi.json") return Response.json(doc);
      const body = `${got.method} ${url.pathname}${url.search} ${await got.text()}`;
      return new Response(body, { status: OLD, headers: { "content-type": "text/plain", "x-old": id } });
    },
  });
}

/** An answer as bytes, with its headers but the date and the request id, which change on every request. */
async function snapshot(response: Response): Promise<unknown> {
  const headers = [...response.headers].filter(([name]) => name !== "date" && name !== "x-request-id");
  return { status: response.status, headers, body: [...new Uint8Array(await response.arrayBuffer())] };
}

/** A request of Ada as an admin, with a JSON body unless it is a GET or HEAD. */
function request(
  app: { request: (uri: string, init: RequestInit) => Response | Promise<Response> },
  method: string,
  uri: string,
): Response | Promise<Response> {
  const body = method === "GET" || method === "HEAD" ? undefined : "{}";
  const headers = { authorization: ADMIN_USER, "content-type": "application/json" };
  return app.request(uri, { method, headers, body });
}

/** What the realm holds of `id`: its roles, what `admin` and `member` hold of it, and what Bob holds. */
function heldOf(realm: ReturnType<typeof servicesRealm>, id: string): unknown {
  const own = (name: string): boolean => name.startsWith(`${id}:`);
  return {
    roles: realm.roles().filter(own),
    admin: realm.composites("admin").filter(own),
    member: realm.composites("member").filter(own),
    bob: realm.granted(BOB).filter(own),
  };
}

/** A server as `omzero serve` builds it on the database at `url`: the router of a state attached as at boot. */
async function server(h: { state: AppState }, url: string, specs: ModuleSpec[]) {
  const state = new AppState(h.state.config(), [servicesSpec(), platformSpec(), ...specs], authenticate);
  await attach(state, await Db.connect(url));
  return { state, app: router(state) };
}

async function storedState(state: AppState, id: string): Promise<unknown> {
  const rows = await state.db().pool().unsafe("SELECT enabled FROM omz.modules WHERE id = $1", [id]);
  return rows.map((row) => row["enabled"]);
}

async function dormantThenRemoved(id: string, purge: boolean): Promise<void> {
  const realm = servicesRealm();
  const h = await harness({ keycloak: realm.url });
  if (h === null) return;
  await using temp = h.temp;
  realm.grant(ADA, []);
  // The module as v0.2.5 installed it: its row, roles, the member default of its manifest, and Bob's grant.
  const made = manifest(id);
  await running(h.state, made, oldModule(id));
  await registerModule(h.state, notifySend());
  await registerModule(h.state, moduleAccess(made));
  temp.onDrop(() => withdraw(id));
  realm.grant(BOB, [`${id}:read`]);
  const before = heldOf(realm, id);
  expect(before).toEqual({
    roles: [`${id}:admin`, `${id}:greet`, `${id}:read`, `${id}:write`],
    admin: [`${id}:admin`],
    member: [`${id}:read`],
    bob: [`${id}:read`],
  });
  const legacy = await server(h, temp.url, []);
  const dormant = await server(h, temp.url, [SPECS[id]!()]);
  const { state, app } = dormant;
  expect(state.isDormant(id)).toBe(true);
  let started = 0;
  startBuiltIn(state, id, () => {
    started += 1;
  });
  // Dormant: the server answers as a v0.2.5 one without the built-in module, byte for byte.
  for (const uri of ["/api/modules", "/api/openapi.json"]) {
    expect(await snapshot(await request(app, "GET", uri))).toEqual(await snapshot(await request(legacy.app, "GET", uri)));
  }
  for (const [method, uri] of [...REQUESTS[id]!, ["GET", `/api/v1/${id}/echo`] as [string, string]]) {
    const answer = await request(app, method, uri);
    expect([method, uri, answer.status, answer.headers.get("x-old")]).toEqual([method, uri, OLD, id]);
    expect(await snapshot(answer)).toEqual(await snapshot(await request(legacy.app, method, uri)));
  }
  const [, , listed] = await call(app, "GET", "/api/modules", ADMIN_USER);
  expect(listed.items.filter((item: { id: string }) => item.id === id)).toEqual([
    { id, name: "Svc", enabled: true, kind: "service" },
  ]);
  const [, , doc] = await call(app, "GET", "/api/openapi.json", ADMIN_USER);
  const own = Object.keys(SPECS[id]!().openapi().paths ?? {});
  expect(own.length).toBeGreaterThan(0);
  expect(own.filter((path) => Object.hasOwn(doc.paths, path))).toEqual([]);
  expect(catalog(state)).toEqual(catalog(legacy.state));
  expect((await me(state, ADMIN)).permissions).toEqual((await me(legacy.state, ADMIN)).permissions);
  expect(heldOf(realm, id)).toEqual(before);
  expect(await storedState(state, id)).toEqual([]);
  expect(started).toBe(0);
  // PATCH /api/modules/<id> switches the old module.
  await store.setStatus(state.db().pool(), id, "failed", "");
  expect(await call(app, "PATCH", `/api/modules/${id}`, ADMIN_USER, { enabled: false })).toMatchObject([
    200,
    {},
    { id, name: "Svc", enabled: false, kind: "service" },
  ]);
  expect((await store.find(state.db().pool(), id))?.enabled).toBe(false);
  expect(await call(app, "PATCH", `/api/modules/${id}`, ADMIN_USER, { enabled: true })).toMatchObject([
    200,
    {},
    { id, enabled: true, kind: "service" },
  ]);
  // Removed, the old module's roles go with every grant, and the built-in module wakes in the running server.
  const [removed] = await call(app, "DELETE", `/api/v1/services/${id}${purge ? "?purge=true" : ""}`, ADMIN_USER);
  expect(removed).toBe(204);
  expect(state.isDormant(id)).toBe(false);
  expect(started).toBe(1);
  const [, , after] = await call(app, "GET", "/api/modules", ADMIN_USER);
  expect(after.items.filter((item: { id: string }) => item.id === id)).toEqual([
    { id, name: SPECS[id]!().name, enabled: true, kind: "built_in" },
  ]);
  expect(await storedState(state, id)).toEqual([true]);
  const [method, uri] = REQUESTS[id]![0]!;
  const answer = await request(app, method, uri);
  expect([answer.status === OLD, answer.headers.get("x-old")]).toEqual([false, null]);
  const [, , woke] = await call(app, "GET", "/api/openapi.json", ADMIN_USER);
  expect(own.filter((path) => !Object.hasOwn(woke.paths, path))).toEqual([]);
  expect(Object.hasOwn(woke.paths, `/api/v1/${id}/echo`)).toBe(false);
  const levels = [`${id}:read`, `${id}:write`, `${id}:admin`];
  expect(levels.filter((permission) => !catalog(state).includes(permission))).toEqual([]);
  expect(catalog(state).includes(`${id}:greet`)).toBe(false);
  // The built-in module's roles are new: Bob holds nothing of it, and member holds what bootstrap plans for it.
  const member = id === "audit" ? [] : [`${id}:read`, `${id}:write`];
  expect(heldOf(realm, id)).toEqual({
    roles: [`${id}:admin`, `${id}:read`, `${id}:write`],
    admin: [`${id}:admin`],
    member,
    bob: [],
  });
  // A person read between the old module's unregister and the new grants keeps no cached entry without them.
  const stale = { id: "stale", name: "stale", path: "/stale", parent_id: null };
  rememberGroups(BOB, [stale], 600_000);
  expect(await userGroups(state, BOB)).toEqual([stale]);
  await bootstrapModule(state, id);
  expect(await userGroups(state, BOB)).not.toEqual([stale]);
  await temp.drop();
}

describe("a v0.2.5 service module under a new built-in module's id (PostgreSQL)", () => {
  test("the_ids_are_the_built_in_modules_new_since_v0_2_5", () => {
    expect([...NEW_BUILT_INS].toSorted()).toEqual(Object.keys(SPECS).toSorted());
  });

  for (const id of Object.keys(SPECS)) {
    test(`${id}_stays_dormant_then_wakes_after_a_removal`, async () => {
      await dormantThenRemoved(id, false);
    });

    test(`${id}_stays_dormant_then_wakes_after_a_purge`, async () => {
      await dormantThenRemoved(id, true);
    });
  }
});
