// Sign: documents out for electronic signature, templates, and links to sign or to share a signed PDF.
//
// The work runs on a bundled signing engine, Documenso Community Edition (AGPL-3.0),
// run unmodified from its official image (see `engine.ts`).
// An admin installs it; the server then keeps it running on K3s.
//
// - Every OMZ person gets an account in the engine and an API token that the server keeps and never shows
//   (see `people.ts`). Calls run with the caller's own token, so the engine's audit trail names them.
// - Recipients sign on the engine's own signing pages at the Sign host, `sign.<domain>` or Sign's dedicated
//   port, which passes only those pages through (see `gate.ts`).
// - Engine webhooks become sender notifications and live updates of open screens (see `hooks.ts`).
//   OMZ keeps completed PDFs and certificates. Share links serve them (see `files.ts`).
//
// The wire contract is `contract/sign.md`.

import { Hono } from "hono";

import type { AppState, ModuleSpec, OmzEnv } from "../../core/index.ts";
import { routes as adminRoutes } from "./admin.ts";
import { routes as documentsRoutes } from "./documents.ts";
import { routes as filesRoutes } from "./files.ts";
import { routes as hooksRoutes } from "./hooks.ts";
import { routes as ndaRoutes } from "./nda/routes.ts";
import { events, PATH as LIVE_PATH } from "./live.ts";
import { MIGRATOR } from "./migrations/index.ts";
import { openapi } from "./openapi.ts";
import { ID } from "./perms.ts";
import { routes as templatesRoutes } from "./templates.ts";

export { register, start } from "./engine.ts";
export { MIGRATOR } from "./migrations/index.ts";

export { ADMIN, ID, READ, WRITE } from "./perms.ts";

export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "Sign",
    defaultEnabled: true,
    migrations: MIGRATOR,
    routes,
    openapi,
  };
}

export function allRoutes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.route("/", adminRoutes(state));
  app.route("/", documentsRoutes(state));
  app.route("/", filesRoutes(state));
  app.route("/", templatesRoutes(state));
  app.route("/", hooksRoutes(state));
  app.route("/", ndaRoutes(state));
  app.get(LIVE_PATH, (c) => events(c));
  return app;
}

function routes(state: AppState): Hono<OmzEnv> {
  return allRoutes(state);
}
