/**
 * Watching pages and spaces. Watchers hear about new comment threads on a page and about edits by others,
 * coalesced to one unread `docs.watch` notification per page.
 *
 * The handlers are mounted by `m3/index.ts` (`m3::routes` in Rust); this file has no routes of its own.
 */
import type { Context } from "hono";

import { type AppState, type OmzEnv, json } from "../../core/index.ts";
import { Caller } from "./caller.ts";
import * as acl from "./db/acl.ts";
import { audit, begin } from "./db/index.ts";
import { pathString, pathUuid } from "./http.ts";
import { Kind, Outgoing, send } from "./m3/notify/index.ts";

/** Whether you watch the target now. */
export interface WatchOut {
  watching: boolean;
}

/** What a watch row names. */
type Target = "page" | "space";

const Target = {
  Page: "page",
  Space: "space",
  asStr(target: Target): string {
    return target;
  },
} as const;

/** `docs.page_watch`: start watching a page you can view. */
export async function pageWatch(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  caller.read();
  await acl.page(state, caller, id);
  return json(c, await set(state, caller, Target.Page, id, { watching: true }));
}

/** `docs.page_unwatch`: stop watching a page you can view. */
export async function pageUnwatch(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  caller.read();
  await acl.page(state, caller, id);
  return json(c, await set(state, caller, Target.Page, id, { watching: false }));
}

/** `docs.space_watch`: start watching a space you can open. */
export async function spaceWatch(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const key = pathString(c, "key");
  caller.read();
  const space = await acl.space(state, caller, key);
  return json(c, await set(state, caller, Target.Space, space.space_id, { watching: true }));
}

/** `docs.space_unwatch`: stop watching a space you can open. */
export async function spaceUnwatch(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const key = pathString(c, "key");
  caller.read();
  const space = await acl.space(state, caller, key);
  return json(c, await set(state, caller, Target.Space, space.space_id, { watching: false }));
}

async function set(state: AppState, caller: Caller, target: Target, id: string, want: WatchOut): Promise<WatchOut> {
  await begin(state, async (tx) => {
    const sql = want.watching
      ? "INSERT INTO omz.docs_watchers (person_id, target_kind, target_id) VALUES ($1, $2, $3) " +
        "ON CONFLICT DO NOTHING"
      : "DELETE FROM omz.docs_watchers WHERE person_id = $1 AND target_kind = $2 AND target_id = $3";
    const changed = await tx.unsafe(sql, [caller.personId(), Target.asStr(target), id]);
    if (changed.count > 0) {
      const action = want.watching ? "doc_watch.added" : "doc_watch.removed";
      await audit(tx, caller, action, `${Target.asStr(target)}:${id}`, {});
    }
  });
  return want;
}

/** The people watching `page` or its space, each once. */
export async function pageWatchers(state: AppState, page: string): Promise<string[]> {
  const rows = (await state.db().sql.unsafe(
    "SELECT DISTINCT w.person_id FROM omz.docs_watchers w JOIN omz.docs_pages p ON p.id = $1 " +
      "WHERE (w.target_kind = 'page' AND w.target_id = p.id) " +
      "OR (w.target_kind = 'space' AND w.target_id = p.space_id) " +
      "ORDER BY w.person_id",
    [page],
  )) as unknown as { person_id: string }[];
  return rows.map((r) => r.person_id);
}

/**
 * After `caller` saved `page`: its watchers who can view it hear about the edit,
 * except those still holding an unread `docs.watch` notification for the page. Returns how many were told.
 */
export async function pageEdited(state: AppState, caller: Caller, page: string): Promise<number> {
  const watchers = await pageWatchers(state, page);
  const waiting = (
    (await state.db().sql.unsafe(
      "SELECT DISTINCT person_id FROM omz.notify_inbox " +
        "WHERE person_id = ANY($1) AND kind = 'docs.watch' AND read_at IS NULL AND data ->> 'page_id' = $2",
      [watchers, page],
    )) as unknown as { person_id: string }[]
  ).map((r) => r.person_id);
  const items = watchers
    .filter((person) => !waiting.includes(person))
    .map((person) => {
      const item = Outgoing.new(person, Kind.WatchUpdate, page);
      item.data["edited"] = true;
      return item;
    });
  return await send(state, caller, items);
}
