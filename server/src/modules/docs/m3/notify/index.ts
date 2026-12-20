/**
 * Sends notifications for comments, mentions, shares, watches, and access requests.
 * Recipients can view the page as themselves. Admin overrides do not apply.
 * Exclude the actor.
 * Decide recipients before the write. Record one `doc_notification.sent` audit row per set.
 * Deliver to each person's `notify.inbox` after commit.
 */

import { type AppState, type Executor, OmzError, sortKeys } from "../../../../core/index.ts";
import { Kind as NotifyKind, nameOf, send as deliver } from "../../../notify/index.ts";

import { Caller } from "../../caller.ts";
import { pageOn } from "../../db/acl.ts";
import { audit, begin, type Tx } from "../../db/index.ts";

import { emptyPageLine, notification, type PageLine } from "./message.ts";

export { emptyPageLine, notification } from "./message.ts";
export type { PageLine } from "./message.ts";

/** The audit action of every notification batch; its data holds the count and the kinds, never the text. */
export const SENT = "doc_notification.sent";
/** Longest excerpt a notification carries, in characters. */
export const EXCERPT_CHARS = 200;

/** What a docs notification is about. */
export type Kind = "Mention" | "Comment" | "Reply" | "WatchUpdate" | "Share" | "AccessRequest" | "AccessGranted";

export const Kind = {
  Mention: "Mention",
  Comment: "Comment",
  Reply: "Reply",
  WatchUpdate: "WatchUpdate",
  Share: "Share",
  AccessRequest: "AccessRequest",
  AccessGranted: "AccessGranted",

  name(kind: Kind): string {
    switch (kind) {
      case "Mention":
        return "mention";
      case "Comment":
        return "comment";
      case "Reply":
        return "reply";
      case "WatchUpdate":
        return "watch_update";
      case "Share":
        return "share";
      case "AccessRequest":
        return "access_request";
      case "AccessGranted":
        return "access_granted";
    }
  },

  /** The notify kind, which decides the person's push switch. */
  notifyKind(kind: Kind): NotifyKind {
    switch (kind) {
      case "Mention":
        return NotifyKind.DocsMention;
      case "Comment":
      case "Reply":
        return NotifyKind.DocsComment;
      case "WatchUpdate":
        return NotifyKind.DocsWatch;
      case "Share":
      case "AccessGranted":
        return NotifyKind.DocsShare;
      case "AccessRequest":
        return NotifyKind.DocsAccessRequest;
    }
  },

  /** Comment kinds share one slot per (person, comment), where mention beats reply beats comment. */
  slot(kind: Kind): [number, number] {
    switch (kind) {
      case "Mention":
        return [0, 3];
      case "Reply":
        return [0, 2];
      case "Comment":
        return [0, 1];
      case "WatchUpdate":
        return [1, 0];
      case "Share":
        return [2, 0];
      case "AccessRequest":
        return [3, 0];
      case "AccessGranted":
        return [4, 0];
    }
  },
} as const;

/** One notification to send; [`prepare`] checks that its person can view its page. */
export class Outgoing {
  person_id: string;
  kind: Kind;
  page_id: string;
  comment_id: string | null = null;
  /** Comment text or the mention's context, at most [`EXCERPT_CHARS`]. */
  excerpt: string | null = null;
  /** Kind-specific fields, such as `{"level": "edit", "request_id": …}`. */
  data: Record<string, unknown> = {};

  constructor(personId: string, kind: Kind, pageId: string) {
    this.person_id = personId;
    this.kind = kind;
    this.page_id = pageId;
  }

  static new(personId: string, kind: Kind, pageId: string): Outgoing {
    return new Outgoing(personId, kind, pageId);
  }

  /** `Clone`: a copy with its own data map. */
  clone(): Outgoing {
    const copy = new Outgoing(this.person_id, this.kind, this.page_id);
    copy.comment_id = this.comment_id;
    copy.excerpt = this.excerpt;
    copy.data = { ...this.data };
    return copy;
  }
}

/** The first [`EXCERPT_CHARS`] characters of `text`, or null for blank text. */
export function excerpt(text: string): string | null {
  // Read only through the cutoff. A page's full text can be megabytes, which would stall the event loop.
  const rest = text.trimStart();
  if (rest === "") return null;
  const kept: string[] = [];
  let at = 0;
  for (const ch of rest) {
    at += ch.length;
    kept.push(ch);
    if (kept.length === EXCERPT_CHARS) break;
  }
  const cut = kept.join("");
  // The cut keeps whitespace at its end only when more text follows it.
  return kept.length === EXCERPT_CHARS && /\S/.test(rest.slice(at)) ? cut : cut.trimEnd();
}

/** Recipients decided before the write's transaction: each as a reader, and their items. */
export class Prepared {
  constructor(
    /** Each person reading as themselves. */
    readonly readers: Map<string, Caller>,
    /** The items to send. */
    public planned: Outgoing[],
    /** The view check waits for [`insertIn`], after the write that grants the view. */
    public deferred: boolean,
  ) {}

  /** Keeps the items `keep` accepts, such as only the mentions the write actually added. */
  retain(keep: (item: Outgoing) => boolean): void {
    this.planned = this.planned.filter(keep);
  }

  items(): readonly Outgoing[] {
    return this.planned;
  }
}

/**
 * Pool reads before the write (no writes): drops `exclude`, people People does not list as active and items
 * whose person cannot view the page.
 */
export async function prepare(state: AppState, exclude: readonly string[], items: Outgoing[]): Promise<Prepared> {
  const plan = await prepareDeferred(state, exclude, items);
  const conn = state.db().sql;
  const taken = plan.planned;
  plan.planned = [];
  plan.planned = await visible(conn, plan.readers, taken);
  plan.deferred = false;
  return plan;
}

/** [`prepare`] whose view check runs inside [`insertIn`], after the write that grants the view. */
export async function prepareDeferred(
  state: AppState,
  exclude: readonly string[],
  items: Outgoing[],
): Promise<Prepared> {
  const kept = dedupe(items.filter((item) => !exclude.includes(item.person_id)));
  const readers = new Map<string, Caller>();
  for (const person of people(kept)) {
    const reader = await Caller.reader(state, person);
    if (reader !== null && reader !== undefined) {
      readers.set(person, reader);
    }
  }
  return new Prepared(
    readers,
    kept.filter((item) => readers.has(item.person_id)),
    true,
  );
}

/**
 * Inside the write's transaction, right before its own audit: the deferred view check, then one
 * `doc_notification.sent` row; nothing for an empty plan. Returns what [`announce`] sends after the commit.
 */
export async function insertIn(tx: Tx, caller: Caller, plan: Prepared): Promise<Outgoing[]> {
  const items = plan.deferred
    ? await visible(tx, plan.readers, plan.planned.map((item) => item.clone()))
    : plan.planned.map((item) => item.clone());
  const first = items[0];
  if (first === undefined) {
    return items;
  }
  const kinds = [...new Set(items.map((item) => Kind.name(item.kind)))].toSorted(byBytes);
  await audit(tx, caller, SENT, `page:${first.page_id}`, sortKeys({ count: items.length, kinds }));
  return items;
}

/** After the commit: each item goes to its person's inbox, open apps and devices. */
export async function announce(state: AppState, by: string, sent: readonly Outgoing[]): Promise<void> {
  if (sent.length === 0) {
    return;
  }
  const who = await nameOf(state, by);
  const lines = await pageLines(state, sent);
  for (const item of sent) {
    const line = lines.get(item.page_id) ?? emptyPageLine();
    await deliver(state, item.person_id, notification(item, by, who, line));
  }
}

/**
 * For a caller with no write of its own: [`prepare`], [`insertIn`] in a transaction of its own, then
 * [`announce`]. The caller's own person is never told. Returns how many were sent.
 */
export async function send(state: AppState, caller: Caller, items: Outgoing[]): Promise<number> {
  const plan = await prepare(state, [caller.personId()], items);
  const sent = await begin(state, async (tx) => insertIn(tx, caller, plan));
  await announce(state, caller.personId(), sent);
  return sent.length;
}

/** One item per (person, comment or page, slot group); a mention replaces a reply, a reply a comment. */
export function dedupe(items: readonly Outgoing[]): Outgoing[] {
  const at = new Map<string, number>();
  const out: Outgoing[] = [];
  for (const item of items) {
    const [group, rank] = Kind.slot(item.kind);
    const key = `${item.person_id}|${item.comment_id ?? item.page_id}|${group}`;
    const index = at.get(key);
    const kept = index === undefined ? undefined : out[index];
    if (index !== undefined && kept !== undefined) {
      if (Kind.slot(kept.kind)[1] < rank) {
        out[index] = item;
      }
    } else {
      at.set(key, out.length);
      out.push(item);
    }
  }
  return out;
}

/** Each person once, in id order. */
export function people(items: readonly Outgoing[]): string[] {
  return [...new Set(items.map((item) => item.person_id))].toSorted(byBytes);
}

/** Uuid / str `Ord`: byte order (lowercase hyphenated uuids sort like their bytes). */
function byBytes(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The items whose person, reading as themselves, can view the page now (not trashed, not hidden). */
async function visible(
  conn: Executor,
  readers: ReadonlyMap<string, Caller>,
  items: Outgoing[],
): Promise<Outgoing[]> {
  const out: Outgoing[] = [];
  for (const item of items) {
    const reader = readers.get(item.person_id);
    if (reader === undefined) {
      continue;
    }
    try {
      await pageOn(conn, reader, item.page_id);
      out.push(item);
    } catch (error) {
      if (error instanceof OmzError && error.kind === "not_found") {
        continue;
      }
      throw error;
    }
  }
  return out;
}

/** Each page's title and space key, for the notification text and link. */
async function pageLines(state: AppState, sent: readonly Outgoing[]): Promise<Map<string, PageLine>> {
  const ids = [...new Set(sent.map((item) => item.page_id))].toSorted(byBytes);
  const out = new Map<string, PageLine>();
  let rows: unknown[][];
  try {
    rows = (await state
      .db()
      .sql.unsafe(
        "SELECT p.id, p.title, s.key FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id \
WHERE p.id = ANY($1)",
        [ids],
      )
      .values()) as unknown as unknown[][];
  } catch {
    return out;
  }
  for (const [id, title, spaceKey] of rows) {
    out.set(String(id), { title: String(title), space_key: String(spaceKey) });
  }
  return out;
}
