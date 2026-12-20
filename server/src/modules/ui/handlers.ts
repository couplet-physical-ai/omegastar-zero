//! The sidebar's routes: `/api/v1/ui/sidebar`, its server default and each person's own layout.

import { type Context, Hono } from "hono";

import {
  ADMIN,
  type Actor,
  type AppState,
  actorOf,
  audit,
  json,
  jsonBody,
  OmzError,
  type OmzEnv,
} from "../../core/index.ts";
import { effective, type Layout, layoutBuiltIn, layoutDefault, LayoutSchema, layoutOnly, layoutValidate, type Source } from "./layout.ts";
import * as store from "./store.ts";
import { DEFAULT_OWNER, type Stored } from "./store.ts";

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/ui/sidebar", (c) => sidebarGet(c, state));
  app.get("/api/v1/ui/sidebar/default", (c) => defaultGet(c, state));
  app.put("/api/v1/ui/sidebar/default", (c) => defaultPut(c, state));
  app.get("/api/v1/ui/sidebar/personal", (c) => personalGet(c, state));
  app.put("/api/v1/ui/sidebar/personal", (c) => personalPut(c, state));
  app.delete("/api/v1/ui/sidebar/personal", (c) => personalDelete(c, state));
  return app;
}

/** The layout that applies to the caller and where it comes from. */
export interface Effective {
  source: Source;
  /** Modules at the top, in order. Modules that are turned off are left out. */
  pinned: string[];
  /** Modules under More, in order. The app puts any other module it shows under More, after these. */
  more: string[];
}

/** A saved layout, or what applies while none is saved. */
export interface SavedSidebar {
  /** Whether this layout was saved; `false` gives the built-in default, or an empty personal layout. */
  saved: boolean;
  pinned: string[];
  more: string[];
  updated_at: string | null;
}

/** `SavedSidebar::new`: the stored layout, or `unsaved` with `saved: false`. */
export function savedSidebarNew(stored: Stored | undefined, unsaved: Layout): SavedSidebar {
  if (stored !== undefined) {
    return { saved: true, pinned: stored.layout.pinned, more: stored.layout.more, updated_at: stored.updated_at };
  }
  return { saved: false, pinned: unsaved.pinned, more: unsaved.more, updated_at: null };
}

function signedIn(actor: Actor): void {
  if (actor.isAnonymous()) throw OmzError.unauthorized();
}

function person(actor: Actor): string {
  const id = actor.person();
  if (id === undefined) throw OmzError.unauthorized();
  return id;
}

/** `ui.sidebar_get`: the layout that applies to the caller, without built-in modules that are turned off. */
export async function sidebarGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  signedIn(actor);
  const pool = state.db().pool();
  const fallback = await store.load(pool, DEFAULT_OWNER);
  const id = actor.person();
  const personal = id === undefined ? undefined : await store.load(pool, id);
  const [source, resolved] = effective(personal?.layout, fallback?.layout);
  const layout = layoutOnly(resolved, (module) => state.module(module)?.isEnabled() ?? true);
  const body: Effective = { source, pinned: layout.pinned, more: layout.more };
  return json(c, body);
}

/** `ui.sidebar_default_get`: the server's default; unsaved, Tasks, Chat and Docs pinned. */
export async function defaultGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  signedIn(actorOf(c));
  const stored = await store.load(state.db().pool(), DEFAULT_OWNER);
  return json(c, savedSidebarNew(stored, layoutBuiltIn()));
}

/** `ui.sidebar_default_put`: sets the server's default; admins only. Recorded in the audit log. */
export async function defaultPut(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const layout = await jsonBody(c, LayoutSchema);
  actor.require(ADMIN);
  layoutValidate(layout);
  // `pool.begin()?`, the two writes, `tx.commit()?`: a failed begin or commit is a database error like any other.
  const updatedAt = await state
    .db()
    .transaction(async (tx) => {
      const at = await store.save(tx, DEFAULT_OWNER, layout);
      // `json!(layout)`: a `serde_json::Value` map (keys sorted; stored as `jsonb` either way).
      await audit.record(tx, actor, "ui.sidebar_default_put", "ui.sidebar", { more: layout.more, pinned: layout.pinned });
      return at;
    })
    .catch((error: unknown) => {
      throw OmzError.from(error);
    });
  return json(c, savedSidebarNew({ layout, updated_at: updatedAt }, layoutDefault()));
}

/** `ui.sidebar_personal_get`: the caller's layout; `saved` is false while they follow the default. */
export async function personalGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const id = person(actorOf(c));
  const stored = await store.load(state.db().pool(), id);
  return json(c, savedSidebarNew(stored, layoutDefault()));
}

/** `ui.sidebar_personal_put`: sets the caller's layout; it always beats the server default. */
export async function personalPut(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const layout = await jsonBody(c, LayoutSchema);
  const id = person(actor);
  layoutValidate(layout);
  const updatedAt = await store.save(state.db().pool(), id, layout);
  return json(c, savedSidebarNew({ layout, updated_at: updatedAt }, layoutDefault()));
}

/** `ui.sidebar_personal_delete`: drops the caller's layout; they follow the default again. */
export async function personalDelete(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const id = person(actorOf(c));
  await store.remove(state.db().pool(), id);
  return c.body(null, 204);
}
