/**
 * Sharing and conversation: comments, reactions, mentions, notifications and access requests,
 * plus the watch and share routes; search, labels, backlinks, attachments, export and events.
 * [`replacesV1`] holds the comment routes whose v0.1 forms still live in `handlers.rs`.
 */
import { Hono } from "hono";

import type { AppState, OmzEnv } from "../../../core/index.ts";
import { pageUnwatch, pageWatch, spaceUnwatch, spaceWatch } from "../watch.ts";
import {
  accessRequestCreate,
  accessRequestDeny,
  accessRequestGrant,
  accessRequestWithdraw,
  accessRequestsList,
} from "./access_requests/index.ts";
import {
  commentCreate,
  commentDelete,
  commentReopen,
  commentResolve,
  commentUpdate,
  commentsList,
} from "./comments/index.ts";
import { reactionAdd, reactionRemove } from "./reactions.ts";

export * as accessRequests from "./access_requests/index.ts";
export * as anchors from "./anchors.ts";
export * as attachments from "./attachments/index.ts";
export * as backlinks from "./backlinks.ts";
export * as commentReads from "./comment_reads.ts";
export * as comments from "./comments/index.ts";
export * as events from "./events/index.ts";
export * as export from "./export/index.ts";
export * as labels from "./labels/index.ts";
export * as mentions from "./mentions/index.ts";
export * as notify from "./notify/index.ts";
export * as reactions from "./reactions.ts";
export * as search from "./search/index.ts";

/** One documented operation: HTTP method and OpenAPI path. */
export type Operation = readonly [method: "get" | "put" | "post" | "delete" | "patch", path: string];

/**
 * The operations this module documents (Rust `Operations`); their OpenAPI entries ship in the module's
 * Rust-generated fragment.
 */
export const OPERATIONS: readonly Operation[] = [
  ["patch", "/api/v1/docs/comments/{id}"],
  ["delete", "/api/v1/docs/comments/{id}"],
  ["post", "/api/v1/docs/comments/{id}/reopen"],
  ["put", "/api/v1/docs/reactions"],
  ["delete", "/api/v1/docs/reactions"],
  ["put", "/api/v1/docs/pages/{id}/watch"],
  ["delete", "/api/v1/docs/pages/{id}/watch"],
  ["put", "/api/v1/docs/spaces/{key}/watch"],
  ["delete", "/api/v1/docs/spaces/{key}/watch"],
  ["post", "/api/v1/docs/pages/{id}/access-requests"],
  ["delete", "/api/v1/docs/pages/{id}/access-requests"],
  ["get", "/api/v1/docs/access-requests"],
  ["post", "/api/v1/docs/access-requests/{id}/grant"],
  ["post", "/api/v1/docs/access-requests/{id}/deny"],
];

/**
 * The routes whose v0.1 forms (`docs.comments_list`, `docs.comment_create`, `docs.comment_resolve`)
 * still live in `handlers.rs`; merged where it goes (Rust `ReplacesV1`).
 */
export const REPLACES_V1: readonly Operation[] = [
  ["get", "/api/v1/docs/pages/{id}/comments"],
  ["post", "/api/v1/docs/pages/{id}/comments"],
  ["post", "/api/v1/docs/comments/{id}/resolve"],
];

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.patch("/api/v1/docs/comments/:id", (c) => commentUpdate(c, state));
  app.delete("/api/v1/docs/comments/:id", (c) => commentDelete(c, state));
  app.post("/api/v1/docs/comments/:id/reopen", (c) => commentReopen(c, state));
  app.put("/api/v1/docs/reactions", (c) => reactionAdd(c, state));
  app.delete("/api/v1/docs/reactions", (c) => reactionRemove(c, state));
  app.put("/api/v1/docs/pages/:id/watch", (c) => pageWatch(c, state));
  app.delete("/api/v1/docs/pages/:id/watch", (c) => pageUnwatch(c, state));
  app.put("/api/v1/docs/spaces/:key/watch", (c) => spaceWatch(c, state));
  app.delete("/api/v1/docs/spaces/:key/watch", (c) => spaceUnwatch(c, state));
  app.post("/api/v1/docs/pages/:id/access-requests", (c) => accessRequestCreate(c, state));
  app.delete("/api/v1/docs/pages/:id/access-requests", (c) => accessRequestWithdraw(c, state));
  app.get("/api/v1/docs/access-requests", (c) => accessRequestsList(c, state));
  app.post("/api/v1/docs/access-requests/:id/grant", (c) => accessRequestGrant(c, state));
  app.post("/api/v1/docs/access-requests/:id/deny", (c) => accessRequestDeny(c, state));
  return app;
}

export function replacesV1(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/docs/pages/:id/comments", (c) => commentsList(c, state));
  app.post("/api/v1/docs/pages/:id/comments", (c) => commentCreate(c, state));
  app.post("/api/v1/docs/comments/:id/resolve", (c) => commentResolve(c, state));
  return app;
}
