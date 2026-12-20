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
import { dormantBuiltIns, proxy } from "../modules/services/index.ts";
import { localAdmin } from "../modules/setup/index.ts";
import { healthz, listModules, noRoute, openapi, setModule } from "./api.ts";
import { all } from "./modules.ts";
import { compose, type Fallback, Node, type Owner, renderError, type Route, routesOf, takePeer } from "./compose.ts";
import { jsonRejections, setHeader, uriPath } from "./rejections.ts";
import { lockGate } from "./lock-gate.ts";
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
  if (databaseUrl !== undefined) await attach(state, await Db.connect(databaseUrl.expose()));
  return state;
}

/// Connects `state` to `db` as the server starts.
/// First the built-in modules whose ids a service module from v0.2.5 holds become dormant.
/// That comes before their state, routes or start work exist.
export async function attach(state: AppState, db: Db): Promise<void> {
  state.setDormant(await dormantBuiltIns(db));
  await state.attachDb(db);
}

/// All routes: health, the module registry, the API description, each module behind its enabled
/// check, MCP, then the web app.
export function router(state: AppState): Hono<OmzEnv> {
  const proxied = routesOf({ app: new Hono<OmzEnv>().all("/api/*", (c) => proxy(c, state)), gate: undefined });
  const owners: Owner[] = [{ app: coreRoutes(state), gate: undefined }];
  // A dormant module's routes are mounted too, so it answers once it wakes; until then they go to the proxy.
  for (const found of state.allModules()) {
    owners.push({ app: found.spec.routes(state), gate: moduleGate(state, found.spec.id, proxied) });
  }
  const routes = [...owners.flatMap(routesOf), ...proxied];
  const root = new Node();
  for (const [segments, route] of routes) root.insert(segments, route);
  if (state.module(MCP) !== undefined) {
    // MCP's own tree of the API routes is filled on the first tool call, not at every start.
    const api = new Node();
    let filled = false;
    const fill: MiddlewareHandler<OmzEnv> = async (_c, next) => {
      if (!filled) {
        for (const [segments, route] of routes) api.insert(segments, route);
        filled = true;
      }
      await next();
    };
    const inner = compose(api, () => new Response(null, { status: 404 }), [fill, takePeer, authenticate(state)]);
    const mcp = routesOf({ app: mcpRoutes(state, inner), gate: enabledGate(state, MCP) });
    for (const [segments, route] of mcp) root.insert(segments, route);
  }
  const dir = state.config().webDir;
  const web: Fallback = dir === undefined ? noRoute : webApp(dir);
  const fallback: Fallback = (c) => (isApiPath(uriPath(c.req.url)) ? proxy(c, state) : web(c));
  return compose(root, fallback, [takePeer, lockGate(state), traceLayer, stamp, jsonRejections, authenticate(state)]);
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
    // The lock's gate resolved this caller already.
    if ((c.get("actor") as Actor | undefined) !== undefined) {
      await next();
      return;
    }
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

/// While built-in module `id` is dormant, its paths go to the service module that holds the id.
/// v0.2.5 had no built-in module there and sent them through its `/api/*` proxy route, as this does.
/// An awake module gets the enabled check.
function moduleGate(state: AppState, id: string, proxied: [unknown, Route][]): MiddlewareHandler<OmzEnv> {
  const enabled = enabledGate(state, id);
  return async (c, next) => {
    if (!state.isDormant(id)) return enabled(c, next);
    for (const [, route] of proxied) {
      const answer = await route.forward(c);
      if (answer !== null) return answer;
    }
    return noRoute();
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
  // The fields are built only when the level is on.
  if (onRequest.enabled("debug")) {
    onRequest.debug("started processing request", { method: c.req.method, uri: uriPath(c.req.url) });
  }
  await next();
  const status = c.res.status;
  if (status < 500 && !onResponse.enabled("debug")) return;
  const latency = `${Math.floor(performance.now() - started)} ms`;
  onResponse.debug("finished processing request", { latency, status });
  if (status >= 500) {
    const reason = REASONS[status];
    const classification = `Status code: ${status}${reason === undefined ? "" : ` ${reason}`}`;
    onFailure.error("response failed", { classification, latency });
  }
};

