//! The server side of the module: the `/mcp` route and its empty module routes. `index.ts` loads this file
//! on first use, so importing the module for its operations (as the CLI does) loads no Hono, core or merge code.

import { Hono } from "hono";

import { type AppState, actorOf, OmzError, type OmzEnv } from "../../core/index.ts";
import { Cache, Mcp } from "./server.ts";

export { emptyOpenApi } from "../../core/index.ts";
export { describe, openapi } from "./merge.ts";

/// The key of each server's catalog cache in [`AppState.extension`].
const CACHE = Symbol("omz_mcp.catalog");

/// The catalog cache of `state`'s `/mcp` route. [`prepare`] fills the same one.
export function cacheOf(state: AppState): Cache {
  return state.extension(CACHE, () => new Cache());
}

/// Builds the API description and the `/mcp` catalog ahead of the first call that needs them.
export async function prepare(state: AppState): Promise<void> {
  await new Mcp(state, emptyRoutes(), cacheOf(state)).catalog();
}

/// The module's own routes: none, the server mounts [`routes`] itself.
export function emptyRoutes(): Hono<OmzEnv> {
  return new Hono<OmzEnv>();
}

/// `/mcp`, streamable HTTP in stateless JSON mode. `api` is the server's router with its auth layer;
/// every tool call runs through it with the caller's `Authorization` and `Cookie` headers.
export function routes(state: AppState, api: Hono<OmzEnv>): Hono<OmzEnv> {
  const mcp = new Mcp(state, api, cacheOf(state));
  const app = new Hono<OmzEnv>();
  app.all("/mcp", async (c) => {
    if (actorOf(c).isAnonymous()) {
      return OmzError.unauthorized().toResponse();
    }
    return mcp.handle(c.req.raw);
  });
  return app;
}
