/**
 * CRM: companies, people, deals and notes, kept in a bundled CRM engine that OMZ reaches through `provider.ts`.
 * People use it through OMZ only; they never sign in to the engine. Other modules import what they need from this
 * file only.
 */

import { Hono } from "hono";

import type { AppState, ModuleSpec, OmzEnv } from "../../core/index.ts";
import { adminRoutes } from "./admin.ts";
import { openapi } from "./openapi.ts";
import { routes } from "./routes.ts";

export type { Company, CrmEngine, CrmKind, CrmRecord, Deal, Note, Person } from "./engine.ts";
export { CrmEngineError } from "./engine.ts";
export { type CrmProvider, type CrmState, crmProvider, setCrmProvider } from "./provider.ts";
export { ADMIN, READ, WRITE } from "./routes.ts";

/** Module id: the URL segment `/api/v1/crm` and the permission prefix `crm:`. */
export const ID = "crm";

function allRoutes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.route("/", adminRoutes(state));
  app.route("/", routes(state));
  return app;
}

export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "CRM",
    defaultEnabled: true,
    migrations: null,
    routes: allRoutes,
    openapi,
  };
}
