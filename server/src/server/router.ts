//! The router composes health, module registry and API description routes, followed by enabled modules, service APIs,
//! MCP and the web app. The version stamp, JSON rejections and auth layer wrap the composed routes.
//!
//! Paths match as axum 0.8 did with matchit 0.8, regardless of registration order.
//! Static segments beat parameters, which beat catch-alls, with backtracking.
//! A matching path with an unsupported method answers 405 with axum's `Allow` header.
//! A less-specific route with the requested method cannot override the 405.
//! Each matched path runs only its own handlers and module layers in a copy of its Hono router.
//! Module middleware does not run on another module's paths.

import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";

import {
  type Actor,
  AppState,
  type Config,
  Db,
  logger,
  OmzError,
  type OmzEnv,
} from "../core/index.ts";
import { CURRENT, VERSION_HEADER } from "../lib/update/index.ts";
import { routes as mcpRoutes } from "../modules/mcp/index.ts";
import { authenticator, membership } from "../modules/identity/index.ts";
import { proxy } from "../modules/services/index.ts";
import { localAdmin } from "../modules/setup/index.ts";
import { healthz, listModules, noRoute, openapi, setModule } from "./api.ts";
import { all } from "./modules.ts";
import { compose, type Fallback, Node, type Owner, renderError, routesOf, takePeer } from "./compose.ts";
import { jsonRejections, setHeader, uriPath } from "./rejections.ts";
import { webApp } from "./web.ts";

/// The MCP module's id (`omz_mcp::ID`).
const MCP = "mcp";

/// Builds the state for `config`.
/// With a `databaseUrl` it connects, migrates and loads module states.
/// Without one, the server stays in setup mode until setup supplies the database.
export async function boot(config: Config): Promise<AppState> {
  const databaseUrl = config.databaseUrl;
  const state = new AppState(config, all(), authenticator());
  state.setMembership(membership());
  if (databaseUrl !== undefined) await state.attachDb(await Db.connect(databaseUrl.expose()));
  return state;
}

/// All routes: health, the module registry, the API description, each module behind its enabled
/// check, MCP, then the web app.
export function router(state: AppState): Hono<OmzEnv> {
  const owners: Owner[] = [{ app: coreRoutes(state), gate: undefined }];
  for (const found of state.modules()) {
    owners.push({ app: found.spec.routes(state), gate: enabledGate(state, found.spec.id) });
  }
  owners.push({ app: new Hono<OmzEnv>().all("/api/*", (c) => proxy(c, state)), gate: undefined });
  const routes = owners.flatMap(routesOf);
  const api = new Node();
  for (const [segments, route] of routes) api.insert(segments, route);
  const root = new Node();
  for (const [segments, route] of routes) root.insert(segments, route);
  if (state.module(MCP) !== undefined) {
    const inner = compose(api, () => new Response(null, { status: 404 }), [takePeer, authenticate(state)]);
    const mcp = routesOf({ app: mcpRoutes(state, inner), gate: enabledGate(state, MCP) });
    for (const [segments, route] of mcp) root.insert(segments, route);
  }
  const dir = state.config().webDir;
  const web: Fallback = dir === undefined ? noRoute : webApp(dir);
  const fallback: Fallback = (c) => (isApiPath(uriPath(c.req.url)) ? proxy(c, state) : web(c));
  return compose(root, fallback, [takePeer, traceLayer, stamp, jsonRejections, authenticate(state)]);
}

/// Whether `path` is one v0.2.5's `/api/{*rest}` route took: `/api/` and at least one more byte.
/// That route answered every such path no other route served, so the web app never answers one.
export function isApiPath(path: string): boolean {
  return path.startsWith("/api/") && path.length > "/api/".length;
}

function coreRoutes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/healthz", healthz(state));
  app.get("/api/modules", listModules(state));
  app.patch("/api/modules/:id", setModule(state));
  app.get("/api/openapi.json", openapi(state));
  return app;
}

/// Every answer says the server's version, so open apps and the CLI notice an update.
/// Pages of the web app are revalidated on every load, so a reload after an update gets the new bundle.
/// Its assets have hashed names.
export const stamp: MiddlewareHandler = async (c, next) => {
  await next();
  setHeader(c, VERSION_HEADER, CURRENT);
  const html = c.res.headers.get("content-type")?.startsWith("text/html") ?? false;
  if (html && !c.res.headers.has("cache-control")) setHeader(c, "cache-control", "no-cache");
};

/// Resolves the caller: the local admin token from the loopback first, then the state's authenticator.
export function authenticate(state: AppState): MiddlewareHandler<OmzEnv> {
  return async (c, next) => {
    const headers = c.req.raw.headers;
    let actor: Actor;
    try {
      const local = localAdmin.actor(state.config().dataDir, headers, c.get("peer"));
      actor = local ?? (await state.authenticator()(state, headers));
    } catch (error) {
      return renderError(error, c);
    }
    c.set("actor", actor);
    await next();
  };
}

/// 404 `module_disabled` while module `id` is disabled; the routes of an enabled module run.
export function enabledGate(state: AppState, id: string): MiddlewareHandler<OmzEnv> {
  return async (_c, next) => {
    if (state.module(id)?.isEnabled() === true) {
      await next();
      return;
    }
    return OmzError.domain(
      404,
      "module_disabled",
      `the ${id} module is disabled`,
      "An admin can enable it under Settings, Modules.",
    ).toResponse();
  };
}

const onRequest = logger("tower_http::trace::on_request");
const onResponse = logger("tower_http::trace::on_response");
const onFailure = logger("tower_http::trace::on_failure");

const REASONS: Record<number, string> = {
  500: "Internal Server Error",
  501: "Not Implemented",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
  505: "HTTP Version Not Supported",
  506: "Variant Also Negotiates",
  507: "Insufficient Storage",
  508: "Loop Detected",
  510: "Not Extended",
  511: "Network Authentication Required",
};

/// `TraceLayer::new_for_http()`: requests and answers at debug level, 5xx answers at error level.
const traceLayer: MiddlewareHandler<OmzEnv> = async (c, next) => {
  const started = performance.now();
  onRequest.debug("started processing request", { method: c.req.method, uri: uriPath(c.req.url) });
  await next();
  const latency = `${Math.floor(performance.now() - started)} ms`;
  const status = c.res.status;
  onResponse.debug("finished processing request", { latency, status });
  if (status >= 500) {
    const reason = REASONS[status];
    const classification = `Status code: ${status}${reason === undefined ? "" : ` ${reason}`}`;
    onFailure.error("response failed", { classification, latency });
  }
};

