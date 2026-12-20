// Two modules that register the same route pattern: the server starts, and the module registered first serves it.

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { AppState, Config, emptyOpenApi, type ModuleSpec, type OmzEnv, setupAuthenticator } from "../core/index.ts";
import { router } from "./router.ts";

/** A module whose routes answer with its own id. */
function module(id: string): ModuleSpec {
  const routes = (): Hono<OmzEnv> =>
    new Hono<OmzEnv>()
      .get("/api/v1/shared/ping", (c) => c.text(id))
      .get("/api/v1/shared/items/:item", (c) => c.text(`${id} ${c.req.param("item")}`))
      .get(`/api/v1/${id}/own`, (c) => c.text(`${id} own`));
  return { id, name: id, defaultEnabled: true, migrations: null, routes, openapi: emptyOpenApi };
}

async function call(app: Hono<OmzEnv>, uri: string): Promise<[number, string]> {
  const response = await app.request(uri);
  return [response.status, await response.text()];
}

describe("overlapping module routes", () => {
  test("the module registered first serves a route pattern two modules register", async () => {
    const app = router(new AppState(Config.default(), [module("alpha"), module("beta")], setupAuthenticator));
    expect(await call(app, "/api/v1/shared/ping")).toEqual([200, "alpha"]);
    expect(await call(app, "/api/v1/shared/items/7")).toEqual([200, "alpha 7"]);
    // Each module still serves the routes only it registers.
    expect(await call(app, "/api/v1/alpha/own")).toEqual([200, "alpha own"]);
    expect(await call(app, "/api/v1/beta/own")).toEqual([200, "beta own"]);
  });

  test("the registration order decides, not the module id", async () => {
    const app = router(new AppState(Config.default(), [module("beta"), module("alpha")], setupAuthenticator));
    expect(await call(app, "/api/v1/shared/ping")).toEqual([200, "beta"]);
    expect(await call(app, "/api/v1/shared/items/7")).toEqual([200, "beta 7"]);
  });
});
