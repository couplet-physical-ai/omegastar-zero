//! Platform: config APIs with generated tables and routes, the layout with its overlays,
//! plugins and the platform settings.

import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";

import { type AppState, bodyLimit, logger, type ModuleSpec, type OmzEnv, type OpenApi } from "../../core/index.ts";
import * as apiAccess from "./apis/access.ts";
import * as http from "./apis/http.ts";
import * as manage from "./apis/manage.ts";
import * as layoutHttp from "./layout/http.ts";
import { MIGRATOR } from "./migrations/index.ts";
import { openapi } from "./openapi.ts";
import * as pluginsHttp from "./plugins/http.ts";
import * as settings from "./settings.ts";

const log = logger("omz_platform");

export type { BatchBody, BatchOp, BatchResult, OpResult } from "./apis/batch.ts";
export type {
  ApiDetail,
  ApiStatus,
  ApiUpdate,
  DeleteMode,
  NewApi,
  Revision,
  Saved,
  ValidateBody,
  Validation,
} from "./apis/manage.ts";
export type { Change } from "./apis/migrate.ts";
export type { Condition, Op, QueryBody } from "./apis/query.ts";
export type { ApiSpec, Field, FieldKind, Issue, Rules, Sequence, Transition, Unique } from "./apis/spec.ts";
export { ApiSpecSchema, parseApiSpec, serializeApiSpec } from "./apis/spec.ts";
export type { Audience } from "./audience.ts";
export { AudienceSchema, defaultAudience, serializeAudience } from "./audience.ts";
export type {
  Layout,
  LayoutInputs,
  LayoutNode,
  LayoutOp,
  LayoutWarning,
  MyOverlay,
  Overlay,
  OverlayInput,
  OverlayPut,
  OverlayScope,
  Placement,
  SetValues,
} from "./layout/model.ts";
export { LAYOUT_SCHEMA } from "./layout/model.ts";
export type { Paged } from "./paged.ts";
export type { HostedPlugin } from "./plugins/hosted.ts";
export { registerHosted, removeHosted, setHostedState } from "./plugins/hosted.ts";
export type {
  BundleUpload,
  ContributedNav,
  ContributedPage,
  ContributedSpace,
  Contributes,
  Expose,
  ExposeKind,
  Manifest,
  ManifestRemote,
  PluginIngest,
  PluginInput,
  PluginPatch,
  PluginPut,
  PluginRemote,
  PluginStatus,
  PluginSummary,
  PluginVersion,
  RemoteVersion,
  SourceKind,
  VersionSource,
} from "./plugins/model.ts";
export { MANIFEST_FILE, ManifestSchema, serializeManifest } from "./plugins/model.ts";
export type { Setting, SettingValue } from "./settings.ts";

/// The request body limit of a plugin upload; the `plugins.max_bundle_mb` setting caps the decoded size.
export const MAX_UPLOAD = 200 << 20;

/// The platform's own management operations (`platform.*`), generated from zod (openapi.ts).
export { MIGRATOR, openapi };

export function spec(): ModuleSpec {
  return {
    id: "platform",
    name: "Platform",
    defaultEnabled: true,
    migrations: MIGRATOR,
    routes,
    openapi,
  };
}

/// Starts the background work: every config API's permissions join identity's catalog and get their roles.
export function start(state: AppState): void {
  void apiAccess.sync(state).catch((error: unknown) => log.warn("config API permissions not registered", { error }));
}

/// The generated `/api/v1/x/<slug>` operations of every live config API (`x.<slug>.*`).
export async function dynamicOpenapi(state: AppState): Promise<OpenApi> {
  return manage.liveDocument(state);
}

type Handler = (c: Context<OmzEnv>, state: AppState) => Promise<Response>;

/// Route registration follows the Rust `Router` order, with one registration per method.
/// For each path, the Rust `MethodRouter` order sets the `Allow` header returned for a 405.
/// Server composition in `server/src/server/compose.ts` defines path precedence.
/// Static segments beat parameters, which beat catch-alls.
/// Server composition also determines 405 responses, matching behavior from `matchit` and axum's `MethodRouter`.
function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  const to =
    (handler: Handler): MiddlewareHandler<OmzEnv> =>
    (c) =>
      handler(c, state);
  app.get("/api/v1/platform/apis", to(manage.list));
  app.post("/api/v1/platform/apis", to(manage.create));
  app.post("/api/v1/platform/apis/_validate", to(manage.validate));
  app.get("/api/v1/platform/apis/:slug", to(manage.get));
  app.put("/api/v1/platform/apis/:slug", to(manage.update));
  app.delete("/api/v1/platform/apis/:slug", to(manage.del));
  app.get("/api/v1/platform/apis/:slug/revisions", to(manage.revisions));
  app.get("/api/v1/platform/apis/:slug/openapi.json", to(manage.openapi));
  app.get("/api/v1/platform/apis/:slug/types.ts", to(manage.types));
  app.get("/api/v1/x/:slug", to(http.list));
  app.post("/api/v1/x/:slug", to(http.create));
  app.post("/api/v1/x/:slug/_query", to(http.query));
  app.post("/api/v1/x/:slug/_batch", to(http.batch));
  app.get("/api/v1/x/:slug/:id", to(http.get));
  app.patch("/api/v1/x/:slug/:id", to(http.update));
  app.delete("/api/v1/x/:slug/:id", to(http.del));
  app.get("/api/v1/platform/layout", to(layoutHttp.getInputs));
  app.get("/api/v1/platform/layout/resolved", to(layoutHttp.getResolved));
  app.get("/api/v1/platform/layout/base", to(layoutHttp.getBase));
  app.put("/api/v1/platform/layout/base", to(layoutHttp.putBase));
  app.get("/api/v1/platform/layout/overlays", to(layoutHttp.listOverlays));
  app.get("/api/v1/platform/layout/overlays/:slug", to(layoutHttp.getOverlay));
  app.put("/api/v1/platform/layout/overlays/:slug", to(layoutHttp.putOverlay));
  app.delete("/api/v1/platform/layout/overlays/:slug", to(layoutHttp.deleteOverlay));
  app.get("/api/v1/platform/layout/me", to(layoutHttp.getMine));
  app.put("/api/v1/platform/layout/me", to(layoutHttp.putMine));
  app.get("/api/v1/platform/plugins", to(pluginsHttp.list));
  app.get("/api/v1/platform/plugins/:id", to(pluginsHttp.get));
  app.put("/api/v1/platform/plugins/:id", to(pluginsHttp.put));
  app.patch("/api/v1/platform/plugins/:id", to(pluginsHttp.patch));
  app.delete("/api/v1/platform/plugins/:id", to(pluginsHttp.del));
  // `.layer(DefaultBodyLimit::max(MAX_UPLOAD))` on this route only.
  app.post("/api/v1/platform/plugins/:id/versions", bodyLimit(MAX_UPLOAD), to(pluginsHttp.addVersion));
  app.delete("/api/v1/platform/plugins/:id/versions/:version", to(pluginsHttp.deleteVersion));
  // `{*path}`: the rest of the path, one or more characters, slashes included (a catch-all in compose.ts).
  app.get("/plugins/:id/:path{.+}", to(pluginsHttp.file));
  app.get("/api/v1/platform/settings", to(settings.list));
  app.get("/api/v1/platform/settings/:key", to(settings.get));
  app.put("/api/v1/platform/settings/:key", to(settings.set));
  app.delete("/api/v1/platform/settings/:key", to(settings.reset));
  return app;
}
