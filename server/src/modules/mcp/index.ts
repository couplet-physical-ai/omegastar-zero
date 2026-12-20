//! MCP: the Model Context Protocol server at `/mcp` that exposes every API operation as a tool.
//! Tools come from the merged `OpenAPI` description and run in-process through the server's router,
//! as the caller, with the caller's own credentials.
//!
//! The CLI imports this file for the operations in `ops.ts`, so it loads nothing else up front: the server
//! side (Hono, core, the merged description) lives in `mount.ts` and loads on the first call that needs it.

import type { Hono } from "hono";

import type { AppState, ModuleSpec, OmzEnv, OpenApi } from "../../core/index.ts";
import type { Described } from "./merge.ts";

export * from "./ops.ts";

/// The module id, also the prefix of its permissions.
export const ID = "mcp";

type Mount = typeof import("./mount.ts");

/// Keeps CLI imports lightweight by loading the server side on first use.
/// `require` stays synchronous for `ModuleSpec.routes` and [`routes`].
/// The bundler leaves the required module lazy, so a compiled CLI never evaluates it.
function mount(): Mount {
  return require("./mount.ts") as Mount;
}

/// The module entry. Its routes are empty on purpose: the server mounts [`routes`] itself,
/// since the tools dispatch through the rest of the server's routes.
export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "MCP",
    defaultEnabled: true,
    migrations: null,
    routes: () => mount().emptyRoutes(),
    openapi: () => mount().emptyOpenApi(),
  };
}

/// `/mcp`, streamable HTTP in stateless JSON mode. `api` is the server's router with its auth layer;
/// every tool call runs through it with the caller's `Authorization` and `Cookie` headers.
export function routes(state: AppState, api: Hono<OmzEnv>): Hono<OmzEnv> {
  return mount().routes(state, api);
}

/// The server's whole API description: every module's operations, the services' and the platform's.
export async function openapi(state: AppState): Promise<OpenApi> {
  return mount().openapi(state);
}

/// Builds the API description and the `/mcp` catalog, so the first call finds them built.
export async function prepare(state: AppState): Promise<void> {
  return mount().prepare(state);
}

/// The same description shared and not copied, with its text. It is built again only after it changed.
export async function describe(state: AppState): Promise<Described> {
  return mount().describe(state);
}
