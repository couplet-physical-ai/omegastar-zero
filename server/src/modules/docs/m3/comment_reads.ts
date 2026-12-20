/**
 * Comment reads: a page's threads newest first, each with its replies oldest first, and single comments.
 * The access decision and the rows come from one snapshot.
 */
import { type AppState, type ListQuery, OmzError, Page } from "../../../core/index.ts";
import { json, type Json } from "../../../lib/docmodel/index.ts";
import type { Caller } from "../caller.ts";
import * as acl from "../db/acl.ts";
import * as db from "../db/index.ts";
import type { Tx } from "../db/index.ts";
import { serdeUuid } from "../db/schemas.ts";
import { parseUuid } from "../http.ts";
import type { Person } from "../principals.ts";
import { type Comment, CommentKind, type Resolved, commentNotFound, hidden, markdown } from "./comments/index.ts";
import * as reactions from "./reactions.ts";
import type { Reaction } from "./reactions.ts";

/** Replies a listed thread shows, oldest first. */
export const MAX_REPLIES = 100;

/** One page of threads. */
export interface CommentPage {
  items: Comment[];
  next_cursor: string | null;
}

/** Which threads a list shows. */
export class CommentFilter {
  constructor(
    public kind: CommentKind | null = null,
    /** null: resolved and open alike. */
    public resolved: boolean | null = null,
  ) {}

  static default(): CommentFilter {
    return new CommentFilter();
  }

  static parse(kind: CommentKind | null, resolved: string | null): CommentFilter {
    let wanted: boolean | null;
    switch (resolved === null ? null : resolved.trim()) {
      case null:
      case "":
      case "all":
        wanted = null;
        break;
      case "true":
        wanted = true;
        break;
      case "false":
        wanted = false;
        break;
      default:
        throw OmzError.badRequest("bad_request", "resolved is false, true or all");
    }
    return new CommentFilter(kind, wanted);
  }
}

interface Row {
  id: string;
  page_id: string;
  thread_id: string;
  parent_id: string | null;
  kind: string;
  body_json: Json;
  body_text: string;
  anchor: Json | null;
  resolved_at: string | null;
  resolver: Json | null;
  author: Json | null;
  via_agent: boolean;
  created_at: string;
  edited_at: string | null;
  deleted: boolean;
}

const COLUMNS =
  "c.id, c.page_id, c.thread_id, c.parent_id, c.kind, c.body_json, c.body_text, c.anchor, c.resolved_at, " +
  "omz.docs_person_json(c.resolved_by) AS resolver, omz.docs_person_json(c.author_id) AS author, " +
  "c.via_agent, c.created_at, c.edited_at, c.deleted_at IS NOT NULL AS deleted";

const ROOTS =
  "SELECT " +
  COLUMNS +
  " FROM omz.docs_comments c " +
  "WHERE c.page_id = $1 AND c.parent_id IS NULL " +
  "AND ($2::text IS NULL OR c.kind = $2) " +
  "AND ($3::bool IS NULL OR (c.resolved_at IS NOT NULL) = $3) " +
  "AND ($4::uuid IS NULL OR c.id < $4) " +
  "AND (c.deleted_at IS NULL OR EXISTS (SELECT 1 FROM omz.docs_comments r " +
  "WHERE r.thread_id = c.id AND r.id <> c.id AND r.deleted_at IS NULL)) " +
  "ORDER BY c.id DESC LIMIT $5";

const REPLIES =
  "SELECT " +
  COLUMNS +
  " FROM (SELECT r.*, row_number() OVER (PARTITION BY r.thread_id ORDER BY r.id) AS n " +
  "FROM omz.docs_comments r " +
  "WHERE r.thread_id = ANY($1) AND r.parent_id IS NOT NULL " +
  "AND r.deleted_at IS NULL) c " +
  "WHERE c.n <= $2 ORDER BY c.thread_id, c.id";

const COUNTS =
  "SELECT thread_id, count(*) FROM omz.docs_comments " +
  "WHERE thread_id = ANY($1) AND parent_id IS NOT NULL AND deleted_at IS NULL GROUP BY thread_id";

const ONE = "SELECT " + COLUMNS + " FROM omz.docs_comments c WHERE c.id = $1 AND c.deleted_at IS NULL";

/** `serde_json::from_value::<Person>(value).ok()`: unknown keys ignored, `avatar_url` may be absent. */
function person(value: Json | null): Person | null {
  if (!json.isObject(value)) {
    return null;
  }
  const { id, email, name } = value;
  const avatar = Object.hasOwn(value, "avatar_url") ? value["avatar_url"] : null;
  if (typeof id !== "string" || typeof email !== "string" || typeof name !== "string") {
    return null;
  }
  if (avatar !== null && avatar !== undefined && typeof avatar !== "string") {
    return null;
  }
  const parsed = parseUuid(id);
  if (!parsed.ok) {
    return null;
  }
  return { id: parsed.uuid, email, name, avatar_url: avatar ?? null };
}

function comment(stored: Row, shown: Reaction[]): Comment {
  const isRoot = stored.parent_id === null;
  const resolved: Resolved | null =
    stored.resolved_at !== null && isRoot ? { at: stored.resolved_at, by: person(stored.resolver) } : null;
  const text = stored.deleted ? "" : markdown(stored.body_json);
  return {
    id: stored.id,
    page_id: stored.page_id,
    thread_id: stored.thread_id,
    parent_id: stored.parent_id,
    kind: stored.kind,
    body: stored.body_json,
    body_text: stored.body_text,
    markdown: text,
    anchor: stored.anchor,
    resolved,
    author: person(stored.author),
    via_agent: stored.via_agent,
    created_at: stored.created_at,
    edited_at: stored.edited_at,
    deleted: stored.deleted,
    reactions: stored.deleted ? [] : shown,
  };
}

/** The keyset key of a comment list: a `Uuid` (`cursor_key::<Uuid>()`). */
const CURSOR_KEY = serdeUuid();

/** `GET /pages/{id}/comments`. */
export async function list(
  state: AppState,
  caller: Caller,
  page: string,
  query: ListQuery,
  filter: CommentFilter,
): Promise<CommentPage> {
  const before = query.cursorKey(CURSOR_KEY) ?? null;
  const [roots, replies, counts, shown] = await db.snapshot(state, async (tx) => {
    await acl.pageOn(tx, caller, page);
    const rootRows = await tx.unsafe<Row[]>(ROOTS, [
      page,
      filter.kind === null ? null : CommentKind.asStr(filter.kind),
      filter.resolved,
      before,
      query.fetch(),
    ]);
    const threads = rootRows.map((root) => root.id);
    const replyRows = await tx.unsafe<Row[]>(REPLIES, [threads, MAX_REPLIES]);
    const countRows = await tx.unsafe<{ thread_id: string; count: number }[]>(COUNTS, [threads]);
    const ids = [...threads, ...replyRows.map((reply) => reply.id)];
    const reacted = await reactions.forComments(tx, caller, ids);
    return [[...rootRows], [...replyRows], [...countRows], reacted] as const;
  });
  const items: Comment[] = [];
  let next = 0;
  for (const root of roots) {
    const thread = root.id;
    const under: Comment[] = [];
    while (next < replies.length && replies[next]?.thread_id === thread) {
      const reply = replies[next] as Row;
      next += 1;
      const reacted = shown.get(reply.id) ?? [];
      shown.delete(reply.id);
      under.push(comment(reply, reacted));
    }
    const reacted = shown.get(thread) ?? [];
    shown.delete(thread);
    const rootComment = comment(root, reacted);
    rootComment.replies = under;
    rootComment.reply_count = counts.find((count) => count.thread_id === thread)?.count ?? 0;
    items.push(rootComment);
  }
  const found = Page.fromRows(items, query, (item) => item.id);
  return { items: found.items, next_cursor: found.next_cursor };
}

/** One live comment the caller can view, without replies. */
export async function one(state: AppState, caller: Caller, id: string): Promise<Comment> {
  const [found, shown] = await db.snapshot(state, async (tx) => {
    const live = await row(tx, id);
    if (live === null) {
      throw commentNotFound();
    }
    try {
      await acl.pageOn(tx, caller, live.page_id);
    } catch (error) {
      throw hidden(error);
    }
    const reacted = await reactions.forComments(tx, caller, [id]);
    return [live, reacted] as const;
  });
  return comment(found, shown.get(id) ?? []);
}

async function row(tx: Tx, id: string): Promise<Row | null> {
  const rows = await tx.unsafe<Row[]>(ONE, [id]);
  return rows[0] ?? null;
}
