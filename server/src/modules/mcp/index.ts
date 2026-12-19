//! MCP: the Model Context Protocol server at `/mcp` that exposes every API operation as a tool.
//! Tools come from the merged `OpenAPI` description and run in-process through the server's router,
//! as the caller, with the caller's own credentials.

import { Hono } from "hono";

import { type AppState, actorOf, emptyOpenApi, type ModuleSpec, OmzError, type OmzEnv } from "../../core/index.ts";
import { Cache, Mcp } from "./server.ts";

export * from "./ops.ts";
export { openapi } from "./merge.ts";

/// The module id, also the prefix of its permissions.
export const ID = "mcp";

/// The module entry. Its routes are empty on purpose: the server mounts [`routes`] itself,
/// since the tools dispatch through the rest of the server's routes.
export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "MCP",
    defaultEnabled: true,
    migrations: null,
    routes: () => new Hono<OmzEnv>(),
    openapi: emptyOpenApi,
  };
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
