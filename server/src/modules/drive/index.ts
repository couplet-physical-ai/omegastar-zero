/**
 * Drive: files and folders, shared drives, sharing, public links, trash, versions, search and comments,
 * on a bundled file engine (OpenCloud on K3s) that people never see. People use OMZ's Drive section, agents
 * the `drive_*` MCP tools and `omzero drive` commands, and sync apps the Drive host. Other modules import from here
 * only.
 */

import { Hono } from "hono";

import type { AppState, ModuleSpec, OmzEnv } from "../../core/index.ts";
import { register as registerMention } from "../mentions/hooks.ts";
import type { Setup } from "../setup/index.ts";
import { routes as adminRoutes } from "./admin.ts";
import { routes as apiRoutes } from "./api.ts";
import { start as startEngine } from "./engine.ts";
import { MENTIONS } from "./mention.ts";
import { MIGRATOR } from "./migrations/index.ts";
import { ID } from "./model.ts";
import { openapi } from "./openapi.ts";

export { handOver, type Leaver, type Receiver } from "./handover.ts";
export { disablePerson } from "./sso.ts";
export { setConnector } from "./context.ts";
export { ADMIN, READ, SHARE_PUBLIC, WRITE } from "./model.ts";
export { ID, MIGRATOR };

function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.route("/", adminRoutes(state));
  app.route("/", apiRoutes(state));
  return app;
}

export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "Drive",
    defaultEnabled: true,
    migrations: MIGRATOR,
    routes,
    openapi,
  };
}

/** Starts the engine's background work and puts files in `mentions.search`. */
export function start(state: AppState, setup: Setup): void {
  registerMention(MENTIONS);
  startEngine(state, setup);
}
