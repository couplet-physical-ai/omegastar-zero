/**
 * Docs: spaces of pages with searchable ProseMirror content, revisions, comments, and attachments.
 */
import { Hono } from "hono";

import type { AppState, ModuleSpec, OmzEnv } from "../../core/index.ts";
import * as access from "./access.ts";
import * as content_routes from "./content_routes.ts";
import * as copy from "./copy.ts";
import * as health from "./health.ts";
import * as live from "./live.ts";
import * as m3 from "./m3/index.ts";
import * as me from "./me.ts";
import { MIGRATOR } from "./migrations/index.ts";
import * as moves from "./moves.ts";
import { openapi } from "./openapi.ts";
import * as page_reads from "./page_reads.ts";
import * as pages from "./pages.ts";
import * as principals from "./principals.ts";
import * as recent from "./recent.ts";
import * as resolve from "./resolve.ts";
import * as spaces from "./spaces.ts";
import * as stars from "./stars.ts";
import * as templates from "./templates.ts";
import * as trash from "./trash.ts";
import * as tree from "./tree.ts";
import * as unfurl from "./unfurl/index.ts";
import * as versions from "./versions.ts";

export { Docs, hub, start } from "./hub.ts";
export { MIGRATOR } from "./migrations/index.ts";

export const ID = "docs";

export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "Docs",
    defaultEnabled: false,
    migrations: MIGRATOR,
    routes,
    openapi,
  };
}

/**
 * The docs routers, registered in the order `lib.rs` merges them. Hono runs the first matching handler.
 * axum's matchit prefers static segments to parameters, so routes use matchit's stable priority order.
 * This keeps each route's middleware before its handler.
 */
function routes(state: AppState): Hono<OmzEnv> {
  const parts: Hono<OmzEnv>[] = [
    principals.routes(state),
    me.routes(state),
    spaces.routes(state),
    tree.routes(state),
    stars.routes(state),
    recent.routes(state),
    pages.routes(state),
    page_reads.routes(state),
    moves.routes(state),
    copy.routes(state),
    trash.routes(state),
    templates.routes(state),
    live.routes(state),
    content_routes.routes(state),
    m3.routes(state),
    m3.replacesV1(state),
    access.routes(state),
    resolve.routes(state),
    m3.search.routes(state),
    m3.labels.routes(state),
    m3.backlinks.routes(state),
    versions.routes(state),
    m3.attachments.routes(state),
    m3.export.routes(state),
    m3.events.routes(state),
    health.routes(state),
    unfurl.routes(state),
  ];
  return merged(parts);
}

/** One router holding every route of `parts`, ordered as matchit would prefer them. */
export function merged(parts: Hono<OmzEnv>[]): Hono<OmzEnv> {
  const all = parts.flatMap((part) => part.routes);
  const ranked = all.map((route, index) => ({ route, index, rank: segmentRanks(route.path) }));
  ranked.sort((a, b) => compareRanks(a.rank, b.rank) || a.index - b.index);
  const app = new Hono<OmzEnv>();
  for (const { route } of ranked) {
    app.on(route.method, route.path, route.handler);
  }
  return app;
}

/** Per path segment: 0 static, 1 parameter, 2 wildcard. */
function segmentRanks(path: string): number[] {
  return path
    .split("/")
    .filter((s) => s !== "")
    .map((s) => (s.startsWith(":") ? 1 : s === "*" || s.startsWith("*") ? 2 : 0));
}

function compareRanks(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) {
      return d;
    }
  }
  return 0;
}

/** Operations that overwrite or delete, flagged `x-omz-destructive` for MCP hints. */
export const DESTRUCTIVE: readonly string[] = [
  "docs.space_delete",
  "docs.trash_purge",
  "docs.page_labels_set",
  "docs.page_access_update",
  "docs.space_access_update",
  "docs.page_content_put",
  "docs.page_ops",
  "docs.revision_restore",
];
