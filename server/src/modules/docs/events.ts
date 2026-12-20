/**
 * Docs change events: ids only, never titles or content. Each change is published once into one in-process
 * channel; the SSE dispatcher forwards it to the streams whose reader may see it when it is sent.
 */

import { type AppState, logger, OmzError } from "../../core/index.ts";
import { type BroadcastReceiver, type BroadcastSender, SendError, broadcast } from "./sync.ts";

const log = logger("omz_docs::events");

/** Events buffered for a slow dispatcher; one further behind makes every stream `resync`. */
export const CHANNEL_CAPACITY = 1024;

/** A docs change event (serde: internally tagged by `type`, snake_case variants). */
export type DocsEvent =
  | {
      type: "tree";
      space_id: string;
      space_key: string;
      page_id: string | null;
      op: string;
      tree_rev: number;
    }
  | {
      type: "page";
      page_id: string;
      space_id: string;
      op: string;
      content_rev: number | null;
    }
  | {
      type: "comment";
      page_id: string;
      comment_id: string;
      thread_id: string;
      op: string;
    }
  | {
      type: "notification";
      /** Never serialized (`#[serde(skip)]`). */
      person_id: string;
      notification_id: string | null;
      unread_count: number;
    }
  | {
      type: "space";
      space_id: string;
      space_key: string;
      op: string;
    }
  | {
      /** A page deleted forever. `viewers`: the principal keys that could view it before the delete; never sent. */
      type: "purged";
      space_id: string;
      space_key: string;
      page_id: string;
      tree_rev: number;
      /** Never serialized (`#[serde(skip)]`). */
      viewers: string[];
    };

/** Helpers over [`DocsEvent`] values. */
export const DocsEvent = {
  /** The serde JSON of an event: `type` first, fields in declaration order, skipped fields left out. */
  toJson(event: DocsEvent): Record<string, unknown> {
    switch (event.type) {
      case "tree":
        return {
          type: "tree",
          space_id: event.space_id,
          space_key: event.space_key,
          page_id: event.page_id,
          op: event.op,
          tree_rev: event.tree_rev,
        };
      case "page":
        return {
          type: "page",
          page_id: event.page_id,
          space_id: event.space_id,
          op: event.op,
          content_rev: event.content_rev,
        };
      case "comment":
        return {
          type: "comment",
          page_id: event.page_id,
          comment_id: event.comment_id,
          thread_id: event.thread_id,
          op: event.op,
        };
      case "notification":
        return {
          type: "notification",
          notification_id: event.notification_id,
          unread_count: event.unread_count,
        };
      case "space":
        return { type: "space", space_id: event.space_id, space_key: event.space_key, op: event.op };
      case "purged":
        return {
          type: "purged",
          space_id: event.space_id,
          space_key: event.space_key,
          page_id: event.page_id,
          tree_rev: event.tree_rev,
        };
    }
  },
} as const;

/** The server's one events channel. */
export class Events {
  private readonly tx: BroadcastSender<DocsEvent>;

  constructor() {
    const [tx, rx] = broadcast<DocsEvent>(CHANNEL_CAPACITY);
    // The first receiver is dropped at once, as `broadcast::channel(..).0` does.
    rx.close();
    this.tx = tx;
  }

  /** Never blocks; nobody listening is fine. */
  publish(event: DocsEvent): void {
    try {
      this.tx.send(event);
    } catch (e) {
      if (!(e instanceof SendError)) throw e;
      log.trace("docs: event with no listener");
    }
  }

  subscribe(): BroadcastReceiver<DocsEvent> {
    return this.tx.subscribe();
  }

  /** `Events::default()`. */
  static default(): Events {
    return new Events();
  }
}

/** The extension key of the events channel in `AppState`. */
const EVENTS_KEY = Symbol("docs.events");

/** The events channel of `state`. */
export function events(state: AppState): Events {
  return state.extension(EVENTS_KEY, () => new Events());
}

/** Publishes `event` on the server of `state`. */
export function publish(state: AppState, event: DocsEvent): void {
  events(state).publish(event);
}

/** A `tree` event in `space_id` (its key and current `tree_rev` read now) about `page_id`. */
export async function publishTree(
  state: AppState,
  spaceId: string,
  pageId: string | null,
  op: string,
): Promise<void> {
  const row = await spaceRow(state, spaceId);
  if (row === null) return;
  const [spaceKey, treeRev] = row;
  publish(state, {
    type: "tree",
    space_id: spaceId,
    space_key: spaceKey,
    page_id: pageId,
    op,
    tree_rev: treeRev,
  });
}

/** A `tree` event in the space `page` is in now. */
export async function publishTreeOf(state: AppState, page: string, op: string): Promise<void> {
  const space = await spaceOf(state, page);
  if (space !== null) {
    await publishTree(state, space, page, op);
  }
}

/** `moved` in the space a page left and, if another, the one it entered: each frame names its own space. */
export async function publishMoved(state: AppState, page: string, from: string, to: string): Promise<void> {
  await publishTree(state, from, page, "moved");
  if (to !== from) {
    await publishTree(state, to, page, "moved");
  }
}

/** A purge's `tree` `deleted` event, with the keys that could view the page inside the purge (`viewers`). */
export async function publishPurged(
  state: AppState,
  spaceId: string,
  pageId: string,
  viewers: string[],
): Promise<void> {
  const row = await spaceRow(state, spaceId);
  if (row === null) return;
  const [spaceKey, treeRev] = row;
  publish(state, {
    type: "purged",
    space_id: spaceId,
    space_key: spaceKey,
    page_id: pageId,
    tree_rev: treeRev,
    viewers,
  });
}

/** A `page` event (`meta`, `access`, `reaction`, `version`) without a content rev. */
export function publishPage(state: AppState, pageId: string, spaceId: string, op: string): void {
  publish(state, { type: "page", page_id: pageId, space_id: spaceId, op, content_rev: null });
}

/** A `space` event (`created`, `updated`, `deleted`, `restored`, `access`). */
export function publishSpace(state: AppState, spaceId: string, spaceKey: string, op: string): void {
  publish(state, { type: "space", space_id: spaceId, space_key: spaceKey, op });
}

/** A `comment` event on `page_id`. */
export function publishComment(
  state: AppState,
  pageId: string,
  commentId: string,
  threadId: string,
  op: string,
): void {
  publish(state, { type: "comment", page_id: pageId, comment_id: commentId, thread_id: threadId, op });
}

/** The space of `page`, deleted or not: null for a page that is gone. */
export async function spaceOf(state: AppState, page: string): Promise<string | null> {
  try {
    const sql = state.db().sql;
    const rows = await sql.unsafe<{ space_id: string }[]>(
      "SELECT space_id FROM omz.docs_pages WHERE id = $1",
      [page],
    );
    return rows[0]?.space_id ?? null;
  } catch (e) {
    log.debug("no event: the page's space is unreadable", { page, error: String(OmzError.from(e).message) });
    return null;
  }
}

async function spaceRow(state: AppState, space: string): Promise<[string, number] | null> {
  try {
    const sql = state.db().sql;
    const rows = await sql.unsafe<{ key: string; tree_rev: number }[]>(
      "SELECT key, tree_rev FROM omz.docs_spaces WHERE id = $1",
      [space],
    );
    const row = rows[0];
    return row === undefined ? null : [row.key, Number(row.tree_rev)];
  } catch (e) {
    log.debug("no event: the space row is unreadable", { space, error: String(OmzError.from(e).message) });
    return null;
  }
}
