/**
 * Who hears about a comment: people it newly mentions,
 * the thread's earlier participants on a reply and the page's watchers on a new comment.
 * Decided before the comment's transaction; never the caller.
 */
import type { AppState } from "../../../../core/index.ts";
import type { Caller } from "../../caller.ts";
import { pageWatchers } from "../../watch.ts";
import { Kind, Outgoing, type Prepared, excerpt, prepare } from "../notify/index.ts";

export interface Fanout {
  page: string;
  comment: string;
  thread: string;
  text: string;
  /** Every person the body names by id; the write keeps those it newly mentions. */
  mentioned: readonly string[];
  /** A reply: the thread's earlier participants hear about it. A new thread: the page's watchers do. */
  reply: boolean;
}

/** The plan for a new comment. */
export async function plan(state: AppState, caller: Caller, fan: Fanout): Promise<Prepared> {
  const out = outgoing(fan, fan.mentioned, Kind.Mention);
  if (fan.reply) {
    out.push(...outgoing(fan, await participants(state, fan.thread, fan.comment), Kind.Reply));
  } else {
    out.push(...outgoing(fan, await pageWatchers(state, fan.page), Kind.Comment));
  }
  return prepare(state, [caller.personId()], out);
}

/** The plan for an edit: mentions only. */
export async function mentionsOnly(state: AppState, caller: Caller, fan: Fanout): Promise<Prepared> {
  return prepare(state, [caller.personId()], outgoing(fan, fan.mentioned, Kind.Mention));
}

function outgoing(fan: Fanout, people: readonly string[], kind: Kind): Outgoing[] {
  const text = excerpt(fan.text);
  return people.map((person) => {
    const item = Outgoing.new(person, kind, fan.page);
    item.comment_id = fan.comment;
    item.excerpt = text;
    item.data["thread_id"] = fan.thread;
    return item;
  });
}

/** The thread root's author and everyone who replied before `comment`. */
async function participants(state: AppState, thread: string, comment: string): Promise<string[]> {
  const rows = await state
    .db()
    .pool()
    .unsafe<{ author_id: string }[]>(
      "SELECT DISTINCT author_id FROM omz.docs_comments " +
        "WHERE thread_id = $1 AND id <> $2 AND author_id IS NOT NULL ORDER BY author_id",
      [thread, comment],
    );
  return rows.map((row) => row.author_id);
}
