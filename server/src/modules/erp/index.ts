// ERP: purchase orders, bills, invoices, payments, approvals, suppliers, items and reports.
// `ERPNext` keeps the books as a separate service; every call reaches it as the caller, with their own key.

import { Hono } from "hono";

import {
  type AppState,
  Migrator,
  type ModuleSpec,
  type OmzEnv,
  errorResponse,
  logger,
  onError,
} from "../../core/index.ts";
import type { ModuleAccess } from "../identity/index.ts";
import { engines } from "../services/index.ts";
import type { Setup } from "../setup/index.ts";
import { routes as adminRoutes } from "./admin.ts";
import { routes as approvalsRoutes } from "./approvals.ts";
import { withRequestSignal } from "./cancel.ts";
import { ERP } from "./backup.ts";
import { routes as documentsRoutes } from "./documents.ts";
import { boot, remember } from "./engine.ts";
import { routes as hooksRoutes } from "./hooks.ts";
import { routes as infoRoutes } from "./info.ts";
import { routes as linksRoutes } from "./links.ts";
import m13000 from "./migrations/13000_erp.sql" with { type: "text" };
import { ErpError } from "./model.ts";
import { openapi } from "./openapi.ts";
import { routes as partiesRoutes } from "./parties.ts";
import { routes as reportsRoutes } from "./reports.ts";

const log = logger("omz_erp");

// Migrations of this module, versions 13000 to 13999.
export const MIGRATOR: Migrator = Migrator.fromFiles({ "13000_erp.sql": m13000 });

export const ID = "erp";
export const READ = "erp:read";
export const WRITE = "erp:write";
export const APPROVE = "erp:approve";
export const ADMIN = "erp:admin";

export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "ERP",
    defaultEnabled: true,
    migrations: MIGRATOR,
    routes,
    openapi,
  };
}

// Starts the ERP's background work: its permissions, an installed ERP's processes, and its address following
// the server's domain.
export function start(state: AppState, setup: Setup): void {
  remember(setup);
  register();
  boot(state).catch((error: unknown) => log.warn("the ERP did not start", { error }));
}

// Puts the ERP among the engines `services.backup` and `services.restore` know.
export function register(): void {
  engines.register(ERP);
}

// The ERP's permissions beyond the three levels.
export function access(): ModuleAccess {
  return {
    id: ID,
    permissions: {
      [APPROVE]: "Act on approvals and cancel posted documents, as a purchase, sales and accounts manager",
    },
    defaults: {},
  };
}

type Routes = (state: AppState) => Hono<OmzEnv>;

// Every part's routes, in the Rust module's merge order.
export const PARTS: readonly Routes[] = [
  infoRoutes,
  partiesRoutes,
  documentsRoutes,
  approvalsRoutes,
  reportsRoutes,
  linksRoutes,
  hooksRoutes,
  adminRoutes,
];

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  // axum dropped a handler when its client went away; each handler here stops with its request instead.
  app.use("/api/v1/erp/*", withRequestSignal);
  for (const part of PARTS) {
    app.route("/", part(state));
  }
  // `IntoResponse for ErpError`: a validation error that names fields, or the server error inside.
  app.onError((error, c) => {
    if (error instanceof ErpError) {
      // With the request's signal: no `request failed` line for a client that went away, as core's `onError`.
      return error.error === null ? error.intoResponse() : errorResponse(error.error, new URL(c.req.url).pathname, c.req.raw.signal);
    }
    return onError(error, c);
  });
  return app;
}
