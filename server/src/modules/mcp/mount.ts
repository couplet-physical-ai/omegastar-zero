//! The server side of the module: the `/mcp` route and its empty module routes. `index.ts` loads this file
//! on first use, so importing the module for its operations (as the CLI does) loads no Hono, core or merge code.

import { Hono } from "hono";

import { type AppState, actorOf, OmzError, type OmzEnv } from "../../core/index.ts";
import { Cache, Mcp } from "./server.ts";

export { emptyOpenApi } from "../../core/index.ts";
export { describe, openapi } from "./merge.ts";

/// The module's own routes: none, the server mounts [`routes`] itself.
export function emptyRoutes(): Hono<OmzEnv> {
  return new Hono<OmzEnv>();
}

/// `/mcp`, streamable HTTP in stateless JSON mode. `api` is the server's router with its auth layer;
/// every tool call runs through it with the caller's `Authorization` and `Cookie` headers.
export function routes(state: AppState, api: Hono<OmzEnv>): Hono<OmzEnv> {
  const mcp = new Mcp(state, api, new Cache());
  const app = new Hono<OmzEnv>();
  app.all("/mcp", async (c) => {
    if (actorOf(c).isAnonymous()) {
      return OmzError.unauthorized().toResponse();
    }
    return mcp.handle(c.req.raw);
  });
  return app;
}
