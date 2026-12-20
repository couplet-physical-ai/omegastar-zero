/**
 * Comments: page and inline threads, replies, edit,
 * delete (a tombstone that keeps replies threaded), resolve and reopen.
 * Lists live in `comment_reads`, anchors in `anchors`, mentions in `mentions`.
 */
import type { Context } from "hono";
import { z } from "zod";

import {
  type AppState,
  ListQuery,
  type OmzEnv,
  OmzError,
  json,
  jsonBody,
  queryParams,
  serde,
  u32,
  value,
} from "../../../../core/index.ts";
import type { Json } from "../../../../lib/docmodel/index.ts";
import { Caller } from "../../caller.ts";
import { serdeUuid } from "../../db/schemas.ts";
import { pathUuid } from "../../http.ts";
import type { Person } from "../../principals.ts";
import { CommentFilter, list } from "../comment_reads.ts";
import type { Reaction } from "../reactions.ts";
import { create, del, reopen, resolve, update } from "./write.ts";

export { type Body, MAX_BODY_BYTES, addresses, markdown, parse } from "./body.ts";
export { type Located, create, del as delete, locate, reopen, resolve, update } from "./write.ts";

export type CommentKind = "page" | "inline";

export const CommentKind = {
  Page: "page",
  Inline: "inline",
  asStr(kind: CommentKind): string {
    return kind;
  },
} as const;

/** A new comment, thread root or reply. */
export interface NewComment {
  /** Client-chosen id; one already used is 409 `docs_id_taken`. */
  id: string | null;
  /** page | inline on a new thread (inline when it has an anchor, page otherwise); a reply takes its thread's kind. */
  kind: CommentKind | null;
  /** Markdown text with `@[Name](person:<uuid>)` mentions, or a `ProseMirror` doc in the comment subset. */
  body: Json;
  /** Reply to this comment of the same page. */
  parent_id: string | null;
  /** Required on inline thread roots: `{start, end, quote, blockId?, offset?}`; replies store none. */
  anchor: Json | null;
}

/** A new body for your own comment. */
export interface CommentPatch {
  body: Json;
}

export interface Resolved {
  at: string;
  by: Person | null;
}

/** One comment; thread roots in a list carry their replies. */
export interface Comment {
  id: string;
  page_id: string;
  thread_id: string;
  parent_id: string | null;
  /** page | inline */
  kind: string;
  /** The `ProseMirror` doc; empty once deleted. */
  body: Json;
  body_text: string;
  /** The body as Markdown, mentions as `@[Name](person:<uuid>)`. */
  markdown: string;
  anchor: Json | null;
  /** Thread roots only. */
  resolved: Resolved | null;
  author: Person | null;
  /** Written by an agent through MCP. */
  via_agent: boolean;
  created_at: string;
  edited_at: string | null;
  deleted: boolean;
  reactions: Reaction[];
  /** Thread roots in a list: their replies, oldest first, at most 100. Absent otherwise. */
  replies?: Comment[];
  /** Absent outside lists. */
  reply_count?: number;
}

/** A page 404 met while finding a comment is that comment's 404. */
export function hidden(error: unknown): unknown {
  if (error instanceof OmzError && error.kind === "not_found") {
    return commentNotFound();
  }
  return error;
}

export function commentNotFound(): OmzError {
  return OmzError.notFound("comment");
}

/** Query parameters of the list. */
export interface PageList {
  limit: number | null;
  /** `next_cursor` of the previous page. */
  cursor: string | null;
  /** page | inline */
  kind: CommentKind | null;
  /** false | true | all (default all) */
  resolved: string | null;
}

/** `enum CommentKind` on the wire. */
export const KIND = serde(z.enum(["page", "inline"]), { name: "CommentKind" });

/** `struct NewComment` (`deny_unknown_fields`): every `Option` takes missing or null; `body` is a required Value. */
export const NewCommentSchema = serde(
  z.strictObject({
    id: serdeUuid().nullish(),
    kind: KIND.nullish(),
    body: value(),
    parent_id: serdeUuid().nullish(),
    anchor: value().nullish(),
  }),
  { name: "NewComment" },
).transform(
  (b): NewComment => ({
    id: b.id ?? null,
    kind: b.kind ?? null,
    body: b.body as Json,
    parent_id: b.parent_id ?? null,
    anchor: (b.anchor ?? null) as Json | null,
  }),
);

/** `struct CommentPatch` (`deny_unknown_fields`). */
export const CommentPatchSchema = serde(z.strictObject({ body: value() }), { name: "CommentPatch" }).transform(
  (p): CommentPatch => ({ body: p.body as Json }),
);

/** `struct PageList` as serde_urlencoded reads it (every field an `Option`). */
export const PageListSchema = serde(
  z.object({
    limit: u32().nullish(),
    cursor: z.string().nullish(),
    kind: KIND.nullish(),
    resolved: z.string().nullish(),
  }),
  { name: "PageList" },
).transform(
  (q): PageList => ({
    limit: q.limit ?? null,
    cursor: q.cursor ?? null,
    kind: q.kind ?? null,
    resolved: q.resolved ?? null,
  }),
);

/** `GET /api/v1/docs/pages/{id}/comments` (`docs.comments_list`). */
export async function commentsList(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const pageList: PageList = queryParams(c, PageListSchema);
  caller.read();
  const filter = CommentFilter.parse(pageList.kind, pageList.resolved);
  const query = new ListQuery({
    limit: pageList.limit ?? undefined,
    cursor: pageList.cursor ?? undefined,
  });
  return json(c, await list(state, caller, id, query, filter));
}

/** `POST /api/v1/docs/pages/{id}/comments` (`docs.comment_create`). */
export async function commentCreate(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const input: NewComment = await jsonBody(c, NewCommentSchema);
  caller.write();
  const comment = await create(state, caller, id, input);
  return json(c, comment, 201);
}

/** `PATCH /api/v1/docs/comments/{id}` (`docs.comment_update`). */
export async function commentUpdate(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const patch: CommentPatch = await jsonBody(c, CommentPatchSchema);
  caller.write();
  return json(c, await update(state, caller, id, patch.body));
}

/** `DELETE /api/v1/docs/comments/{id}` (`docs.comment_delete`). */
export async function commentDelete(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  caller.write();
  await del(state, caller, id);
  return c.body(null, 204);
}

/** `POST /api/v1/docs/comments/{id}/resolve` (`docs.comment_resolve`). */
export async function commentResolve(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  caller.write();
  return json(c, await resolve(state, caller, id));
}

/** `POST /api/v1/docs/comments/{id}/reopen` (`docs.comment_reopen`). */
export async function commentReopen(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  caller.write();
  return json(c, await reopen(state, caller, id));
}
