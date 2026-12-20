/**
 * The comment writes. Each holds its page row and access lists in its transaction, so a level the access check
 * decided holds until commit, and stores its notifications' audit row before its own.
 */
import { type AppState, OmzError, jsonParam, newId } from "../../../../core/index.ts";
import type { Json } from "../../../../lib/docmodel/index.ts";
import { type Caller, Level } from "../../caller.ts";
import * as acl from "../../db/acl.ts";
import type { PageAccess } from "../../db/acl.ts";
import * as db from "../../db/index.ts";
import type { Tx } from "../../db/index.ts";
import { idTaken } from "../../error.ts";
import * as events from "../../events.ts";
import { check } from "../anchors.ts";
import * as commentReads from "../comment_reads.ts";
import * as mentions from "../mentions/index.ts";
import * as notify from "../notify/index.ts";
import { type Body, addresses, parse } from "./body.ts";
import * as fanout from "./fanout.ts";
import type { Fanout } from "./fanout.ts";
import { type Comment, CommentKind, type NewComment, commentNotFound, hidden } from "./index.ts";

/** A stored comment as the writes need it, and the caller's access to its page. */
export interface Located {
  page_id: string;
  thread_id: string;
  parent_id: string | null;
  author_id: string | null;
  access: PageAccess;
}

interface LocatedRow {
  page_id: string;
  thread_id: string;
  parent_id: string | null;
  author_id: string | null;
}

/** Comment `id` with the caller's access to its page; unknown, deleted or on a page hidden from the caller: 404. */
export async function locate(state: AppState, caller: Caller, id: string): Promise<Located> {
  const rows = await state
    .db()
    .pool()
    .unsafe<LocatedRow[]>(
      "SELECT page_id, thread_id, parent_id, author_id FROM omz.docs_comments " +
        "WHERE id = $1 AND deleted_at IS NULL",
      [id],
    );
  const row = rows[0];
  if (row === undefined) {
    throw commentNotFound();
  }
  let access: PageAccess;
  try {
    access = await acl.page(state, caller, row.page_id);
  } catch (error) {
    throw hidden(error);
  }
  return {
    page_id: row.page_id,
    thread_id: row.thread_id,
    parent_id: row.parent_id,
    author_id: row.author_id,
    access,
  };
}

function bad(message: string): OmzError {
  return OmzError.badRequest("bad_request", message);
}

function authorOnly(): OmzError {
  return OmzError.domain(
    403,
    "docs_comment_author_only",
    "only the comment's author can change it",
    "Reply in the thread instead; a page admin may delete it.",
  );
}

/** Where a new comment goes: its thread, kind, stored anchor and whether it replies. */
interface Place {
  thread: string;
  kind: CommentKind;
  anchor: Json | null;
  reply: boolean;
}

async function place(state: AppState, page: string, id: string, input: NewComment): Promise<Place> {
  if (input.parent_id !== null) {
    if (input.anchor !== null) {
      throw bad("a reply takes its thread's anchor; send no anchor");
    }
    const found = await state
      .db()
      .pool()
      .unsafe<{ id: string; kind: string }[]>(
        "SELECT t.id, t.kind FROM omz.docs_comments c JOIN omz.docs_comments t ON t.id = c.thread_id " +
          "WHERE c.id = $1 AND c.page_id = $2",
        [input.parent_id, page],
      );
    const row = found[0];
    if (row === undefined) {
      throw commentNotFound();
    }
    const kind = row.kind === "inline" ? CommentKind.Inline : CommentKind.Page;
    return { thread: row.id, kind, anchor: null, reply: true };
  }
  const kind = input.kind ?? (input.anchor !== null ? CommentKind.Inline : CommentKind.Page);
  let anchor: Json | null;
  if (kind === CommentKind.Inline) {
    if (input.anchor === null) {
      throw bad("an inline thread needs an anchor");
    }
    anchor = check(input.anchor);
  } else {
    if (input.anchor !== null) {
      throw bad("a page comment has no anchor");
    }
    anchor = null;
  }
  return { thread: id, kind, anchor, reply: false };
}

async function bodyOf(state: AppState, sent: Json): Promise<Body> {
  const people = await mentions.peopleFor(state, addresses(sent));
  return parse(sent, people);
}

/** `POST /pages/{id}/comments`: a thread root or a reply; mentions, participants and watchers are told once. */
export async function create(state: AppState, caller: Caller, page: string, input: NewComment): Promise<Comment> {
  (await acl.page(state, caller, page)).require(Level.Comment);
  const body = await bodyOf(state, input.body);
  const id = input.id ?? newId();
  const at = await place(state, page, id, input);
  const fan: Fanout = {
    page,
    comment: id,
    thread: at.thread,
    text: body.text,
    mentioned: body.people,
    reply: at.reply,
  };
  const plan = await fanout.plan(state, caller, fan);
  const sent = await db.begin(state, async (tx) => {
    (await acl.pageIn(tx, caller, page)).require(Level.Comment);
    await insert(tx, caller, [page, id, input.parent_id], at, body);
    const added = await mentions.syncComment(tx, caller, [page, id], body.people);
    plan.retain((item) => item.kind !== notify.Kind.Mention || added.includes(item.person_id));
    const out = await notify.insertIn(tx, caller, plan);
    await audit(tx, caller, "doc_comment.created", id, [page, at.thread]);
    return out;
  });
  events.publishComment(state, page, id, at.thread, "created");
  await notify.announce(state, caller.personId(), sent);
  return commentReads.one(state, caller, id);
}

async function insert(
  tx: Tx,
  caller: Caller,
  [page, id, parent]: [string, string, string | null],
  at: Place,
  body: Body,
): Promise<void> {
  const done = await tx.unsafe(
    "INSERT INTO omz.docs_comments (id, page_id, thread_id, parent_id, kind, body_json, body_text, anchor, " +
      "author_id, api_key_id, via_agent) " +
      "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT (id) DO NOTHING",
    [
      id,
      page,
      at.thread,
      parent,
      CommentKind.asStr(at.kind),
      jsonParam(tx, body.json),
      body.text,
      at.anchor === null ? null : jsonParam(tx, at.anchor),
      caller.personId(),
      caller.apiKeyId(),
      caller.viaAgent(),
    ],
  );
  if (done.count === 0) {
    throw idTaken();
  }
}

async function audit(
  tx: Tx,
  caller: Caller,
  action: string,
  comment: string,
  [page, thread]: [string, string],
): Promise<void> {
  const data: Record<string, unknown> = { page_id: page, thread_id: thread };
  await db.audit(tx, caller, action, `comment:${comment}`, data);
}

/** The comment re-read inside the write, still live: deleted meanwhile is the unknown 404. */
export async function hold(tx: Tx, caller: Caller, id: string, at: Located, needed: Level): Promise<void> {
  let access: PageAccess;
  try {
    access = await acl.pageIn(tx, caller, at.page_id);
  } catch (error) {
    throw hidden(error);
  }
  access.require(needed);
  const live = await tx.unsafe<{ id: string }[]>(
    "SELECT id FROM omz.docs_comments WHERE id = $1 AND deleted_at IS NULL FOR UPDATE",
    [id],
  );
  if (live[0] === undefined) {
    throw commentNotFound();
  }
}

/** `PATCH /comments/{id}`: the author's new body; people it newly mentions are told. */
export async function update(state: AppState, caller: Caller, id: string, sent: Json): Promise<Comment> {
  const at = await locate(state, caller, id);
  at.access.require(Level.Comment);
  if (at.author_id !== caller.personId()) {
    throw authorOnly();
  }
  const body = await bodyOf(state, sent);
  const fan: Fanout = {
    page: at.page_id,
    comment: id,
    thread: at.thread_id,
    text: body.text,
    mentioned: body.people,
    reply: false,
  };
  const plan = await fanout.mentionsOnly(state, caller, fan);
  const out = await db.begin(state, async (tx) => {
    await hold(tx, caller, id, at, Level.Comment);
    await tx.unsafe(
      "UPDATE omz.docs_comments SET body_json = $2, body_text = $3, edited_at = now() WHERE id = $1",
      [id, jsonParam(tx, body.json), body.text],
    );
    const added = await mentions.syncComment(tx, caller, [at.page_id, id], body.people);
    plan.retain((item) => added.includes(item.person_id));
    const told = await notify.insertIn(tx, caller, plan);
    await audit(tx, caller, "doc_comment.updated", id, [at.page_id, at.thread_id]);
    return told;
  });
  events.publishComment(state, at.page_id, id, at.thread_id, "updated");
  await notify.announce(state, caller.personId(), out);
  return commentReads.one(state, caller, id);
}

/** `DELETE /comments/{id}`: the author's, or any by a page admin; a tombstone with no body. */
async function del(state: AppState, caller: Caller, id: string): Promise<void> {
  const at = await locate(state, caller, id);
  const needed = at.author_id === caller.personId() ? Level.Comment : Level.Admin;
  at.access.require(needed);
  await db.begin(state, async (tx) => {
    await hold(tx, caller, id, at, needed);
    await tx.unsafe(
      "UPDATE omz.docs_comments SET deleted_at = now(), body_text = '', " +
        "body_json = '{\"type\":\"doc\",\"content\":[{\"type\":\"paragraph\"}]}' WHERE id = $1",
      [id],
    );
    await audit(tx, caller, "doc_comment.deleted", id, [at.page_id, at.thread_id]);
  });
  events.publishComment(state, at.page_id, id, at.thread_id, "deleted");
}

/** Where a resolve or reopen leaves a thread. */
type Thread = "Resolved" | "Open";

/** `POST /comments/{id}/resolve`: thread roots only; a repeat changes nothing. */
export async function resolve(state: AppState, caller: Caller, id: string): Promise<Comment> {
  return settle(state, caller, id, "Resolved");
}

/** `POST /comments/{id}/reopen`. */
export async function reopen(state: AppState, caller: Caller, id: string): Promise<Comment> {
  return settle(state, caller, id, "Open");
}

async function settle(state: AppState, caller: Caller, id: string, to: Thread): Promise<Comment> {
  const on = to === "Resolved";
  const at = await locate(state, caller, id);
  at.access.require(Level.Comment);
  if (at.parent_id !== null) {
    throw bad("resolve or reopen the thread's root comment, not a reply");
  }
  const changed = await db.begin(state, async (tx) => {
    await hold(tx, caller, id, at, Level.Comment);
    const done = await tx.unsafe(
      "UPDATE omz.docs_comments SET resolved_at = CASE WHEN $2 THEN now() END, " +
        "resolved_by = CASE WHEN $2 THEN $3::uuid END " +
        "WHERE id = $1 AND (resolved_at IS NOT NULL) <> $2",
      [id, on, caller.personId()],
    );
    if (done.count > 0) {
      const action = on ? "doc_comment.resolved" : "doc_comment.reopened";
      await audit(tx, caller, action, id, [at.page_id, at.thread_id]);
    }
    return done.count;
  });
  if (changed > 0) {
    const op = on ? "resolved" : "reopened";
    events.publishComment(state, at.page_id, id, at.thread_id, op);
  }
  return commentReads.one(state, caller, id);
}

export { del as delete, del };
