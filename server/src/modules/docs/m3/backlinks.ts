/** Backlinks: the pages that link to (or include) a page, only those the caller can view. */
import type { Context } from "hono";
import { Hono } from "hono";

import { type AppState, json, type ListQuery, MAX_UUID, type OmzEnv, Page } from "../../../core/index.ts";
import { Caller, Level } from "../caller.ts";
import { auditBreakGlass, page as pageAccess } from "../db/acl.ts";
import { pathUuid } from "../http.ts";
import { PAGE_REF, type PageRef, type PageRefs, Paged, pageRef, VISIBLE, VISIBLE_JOINS } from "./labels/index.ts";
import { uuidKey } from "./labels/query.ts";

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/docs/pages/:id/backlinks", (c) => backlinksGet(c, state));
  return app;
}

/** `GET /api/v1/docs/pages/{id}/backlinks` (`docs.page_backlinks`). */
export async function backlinksGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const paged = Paged.fromQuery(c);
  caller.read();
  return json(c, await backlinks(state, caller, id, Paged.into(paged)), 200);
}

/** The visible pages linking to `id`, newest first, keyset on their id. */
export async function backlinks(state: AppState, caller: Caller, id: string, list: ListQuery): Promise<PageRefs> {
  const access = await pageAccess(state, caller, id);
  access.require(Level.View);
  await auditBreakGlass(state, caller, access);
  const before = list.cursorKey(uuidKey) ?? MAX_UUID;
  const rows = (await state.db().sql.unsafe(
      `SELECT ${PAGE_REF} FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id ${VISIBLE_JOINS} \
WHERE p.id IN (SELECT l.from_page FROM omz.docs_page_links l \
WHERE l.to_page = $3 AND l.kind IN ('page', 'include') AND l.from_page <> $3) \
AND p.id < $4 AND ${VISIBLE} \
ORDER BY p.id DESC LIMIT $5`,
      [[...caller.keys()], caller.superAdmin(), id, before, list.fetch(), caller.personId()],
    )) as unknown as PageRef[];
  const page = Page.fromRows(rows.map(pageRef), list, (row: PageRef) => row.id);
  return { items: page.items, next_cursor: page.next_cursor };
}
