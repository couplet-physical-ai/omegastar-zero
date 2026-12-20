//! The generated config APIs and the People photo upload as tools, against PostgreSQL
//! (crates/omz-mcp/tests/pg.rs). Skips when `OMZ_TEST_DATABASE_URL` is unset, and while the platform or people
//! module is not ported yet.

import { describe, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";

import { Hono, type MiddlewareHandler } from "hono";

import {
  Actor,
  AppState,
  type Authenticator,
  Config,
  emptyOpenApi,
  newId,
  onError,
  type OmzEnv,
  openapi as oas,
  Secret,
  setState,
} from "../../core/index.ts";
import { TempDb } from "../../core/testing.ts";

const PLATFORM = new URL("../platform/index.ts", import.meta.url);
const PEOPLE = new URL("../people/index.ts", import.meta.url);

if (!existsSync(PLATFORM)) {
  mock.module("../platform/index.ts", () => ({
    dynamicOpenapi: () => Promise.reject(new Error("the platform module is not built")),
  }));
}
if (!existsSync(new URL("../services/index.ts", import.meta.url))) {
  mock.module("../services/index.ts", () => ({ openapi: () => Promise.resolve(emptyOpenApi()) }));
}

const mcp = await import("./index.ts");

// oxlint-disable-next-line typescript/no-explicit-any
type Json = any;

const admin: Authenticator = () =>
  Promise.resolve(Actor.user({ id: newId(), email: "admin@example.com", roles: ["admin"] }));

function authenticate(state: AppState): MiddlewareHandler<OmzEnv> {
  return async (c, next) => {
    c.set("actor", await state.authenticator()(state, c.req.raw.headers));
    await next();
  };
}

/// `routes` behind the auth layer, with `api` behind it too.
function behindAuth(state: AppState, routes: Hono<OmzEnv>): Hono<OmzEnv> {
  const api = new Hono<OmzEnv>();
  api.onError(onError);
  api.use("*", authenticate(state));
  api.route("/", routes);
  const app = new Hono<OmzEnv>();
  app.onError(onError);
  app.use("*", authenticate(state));
  app.route("/", mcp.routes(state, api));
  return app;
}

async function rpc(app: Hono<OmzEnv>, method: string, params: unknown): Promise<Json> {
  const response = await app.request("/mcp", {
    method: "POST",
    headers: {
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: "Bearer any",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return JSON.parse(await response.text());
}

function file(bytes: Uint8Array): unknown[] {
  return [{ field: "file", filename: "ann.png", content_base64: Buffer.from(bytes).toString("base64") }];
}

describe("mcp against PostgreSQL", () => {
  test("config APIs become tools while the platform is enabled", async () => {
    if (!existsSync(PLATFORM)) {
      process.stderr.write("skipped: the platform module is not ported yet\n");
      return;
    }
    const db = await TempDb.create();
    if (db === null) return;
    const platform = await import(PLATFORM.href);
    const state = new AppState(Config.default(), [platform.spec(), mcp.spec()], admin);
    try {
      await state.attachDb(await db.connect());
      const app = behindAuth(state, platform.spec().routes(state));
      // The description built before the config API exists must not hide it afterwards.
      const before = oas.openApiValue(await mcp.openapi(state)) as Json;
      expect(before.paths["/api/v1/x/tickets"]).toBeUndefined();
      const spec = { title: "Tickets", fields: { title: { type: "string", required: true } } };
      const saved = await rpc(app, "tools/call", {
        name: "api_request",
        arguments: { method: "POST", path: "/api/v1/platform/apis", body: { slug: "tickets", spec } },
      });
      expect(saved.result.isError, JSON.stringify(saved)).toBe(false);

      let doc = oas.openApiValue(await mcp.openapi(state)) as Json;
      expect(typeof doc.paths["/api/v1/x/tickets"]?.post, JSON.stringify(doc)).toBe("object");
      const list = await rpc(app, "tools/list", {});
      const names = (list.result.tools as Json[]).map((t) => t.name as string);
      expect(names).toContain("x_tickets_create");
      const created = await rpc(app, "tools/call", { name: "x_tickets_create", arguments: { body: { title: "first" } } });
      expect(created.result.structuredContent.title, JSON.stringify(created)).toBe("first");

      await setState(state, "platform", "disabled");
      doc = oas.openApiValue(await mcp.openapi(state)) as Json;
      expect(doc.paths).toEqual({});
    } finally {
      await state.dbIfAttached()?.close();
      await db.drop();
    }
  });

  test("uploads reach the People photo route as multipart", async () => {
    if (!existsSync(PEOPLE)) {
      process.stderr.write("skipped: the people module is not ported yet\n");
      return;
    }
    const db = await TempDb.create();
    if (db === null) return;
    // A Keycloak that knows every user and takes every change, as a photo upload needs.
    const keycloak = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/kc/realms/master/protocol/openid-connect/token" && request.method === "POST") {
          return Response.json({ access_token: "t", expires_in: 300 });
        }
        if (path.startsWith("/kc/admin/realms/omz/users/")) {
          return request.method === "PUT" ? new Response(null, { status: 204 }) : Response.json({ enabled: true });
        }
        return new Response(null, { status: 404 });
      },
    });
    const people = await import(PEOPLE.href);
    const config = Config.default();
    config.keycloak = {
      url: `http://127.0.0.1:${keycloak.port}/kc`,
      adminUser: "admin",
      adminPassword: new Secret("pw"),
    };
    const state = new AppState(config, [people.spec(), mcp.spec()], admin);
    try {
      await state.attachDb(await db.connect());
      const sql = state.db().pool();
      const app = behindAuth(state, people.spec().routes(state));
      const person = newId();
      await sql`INSERT INTO omz.people (id, email, name) VALUES (${person}, 'ann@example.com', 'Ann')`;

      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new TextEncoder().encode("first")]);
      const set = await rpc(app, "tools/call", { name: "people_photo_upload", arguments: { id: person, files: file(png) } });
      expect(set.result.structuredContent.content_type, JSON.stringify(set)).toBe("image/png");
      const [stored] = await sql`SELECT photo, photo_content_type, photo_version FROM omz.people WHERE id = ${person}`;
      expect(new Uint8Array(stored?.["photo"])).toEqual(png);
      expect([stored?.["photo_content_type"], stored?.["photo_version"]]).toEqual(["image/png", 1]);

      const raw = await rpc(app, "tools/call", {
        name: "api_request",
        arguments: {
          method: "POST",
          path: `/api/v1/people/${person}/photo`,
          files: [
            { field: "file", filename: "ann", content_type: "image/webp", content_base64: Buffer.from("RIFF").toString("base64") },
          ],
        },
      });
      expect(raw.result.structuredContent, JSON.stringify(raw)).toEqual({ id: person, content_type: "image/webp", version: 2 });
      const wrong = await rpc(app, "tools/call", {
        name: "api_request",
        arguments: {
          method: "POST",
          path: `/api/v1/people/${person}/photo`,
          files: [{ field: "photo", filename: "a.png", content_base64: "AA==" }],
        },
      });
      expect(wrong.result.isError, JSON.stringify(wrong)).toBe(true);
      expect(wrong.result.content[0].text).toContain("invalid_multipart");
    } finally {
      await state.dbIfAttached()?.close();
      await db.drop();
      await keycloak.stop(true);
    }
  });
});
