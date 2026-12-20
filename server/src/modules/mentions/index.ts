// Mentions: the `@[Label](kind:id)` markup every module stores,
// a search across the people and objects one can mention,
// and a notify operation for text that mentions people.
//
// Modules that store text call `markup.people` (or `markup.linkedPeople` for rich text)
// and `activePeople` to find whom to tell. Agents and plugins use the HTTP operations
// `mentions.search` and `mentions.notify`.
// A module adds a kind of its own to the search with `hooks.register`.
// Docs adds pages with `pages.register`.

import type { ModuleSpec, Sql } from "../../core/index.ts";
import { routes } from "./handlers.ts";
import { openapi } from "./openapi.ts";

export * as hooks from "./hooks.ts";
export type { HookFuture, HookHit, HookQuery, SearchHook } from "./hooks.ts";
export * as markup from "./markup.ts";
export * as pages from "./pages.ts";
export type { PageHit, PageQuery, PageSearch } from "./pages.ts";

/** Module id; it has no permissions of its own and reads with the caller's. */
export const ID = "mentions";

export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "Mentions",
    defaultEnabled: true,
    migrations: null,
    routes,
    openapi,
  };
}

/** The active people among `ids`, in the order given. */
export async function activePeople(sql: Sql, ids: readonly string[]): Promise<string[]> {
  const rows = await sql.unsafe<{ id: string }[]>("SELECT id FROM omz.people WHERE id = ANY($1) AND active", [
    [...ids],
  ]);
  // PostgreSQL answers lowercase hyphenated UUIDs, the form `markup.people` gives.
  const found = new Set(rows.map((row) => row.id));
  return ids.filter((id) => found.has(id));
}
