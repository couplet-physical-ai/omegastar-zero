// A page's comment threads: one cached read (key = paths.comments(pageId), so SSE `comment` events refresh it),
// the groups the panel shows, and the optimistic writes (post, edit, delete, resolve, react) with rollback.

import { useMemo } from "react";
import { uuidv7 } from "../../../host/omega";
import { asConnectError } from "../../../host/connect";
import { mutate } from "../../../data/cache";
import { paths, qs } from "../../../data/client";
import { useDocsQuery } from "../../../data/hooks";
import { cache, docs } from "../../../data/store";
import type { Anchor, Comment, ListOut, PersonRef, Reaction } from "../../../data/types";
import type { InlineThread } from "../../../shell/editorApi";
import { usePageUi, type PageCommentsUi } from "./store";
import { codeWords } from "../../../data/codeWords";

/** A comment as the panel holds it: `pending` until the server has it. */
export type Row = Comment & { pending?: boolean };
type List = ListOut<Row>;

export const commentsKey = (pageId: string) => paths.comments(pageId);
const PAGES = 10;

/** Every thread (open and resolved), following cursors: one list serves the panel, the count and the editor. */
async function loadAll(pageId: string): Promise<List> {
  const items: Row[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < PAGES; i++) {
    const r: List = await docs().get<List>(`${commentsKey(pageId)}${qs({ limit: 200, resolved: "all", cursor })}`);
    items.push(...r.items);
    cursor = r.next_cursor;
    if (!cursor) break;
  }
  return { items, next_cursor: cursor };
}

export function useComments(pageId: string | null) {
  return useDocsQuery<List>(pageId ? commentsKey(pageId) : null, pageId ? () => loadAll(pageId) : undefined, { maxAgeMs: 30_000 });
}

// ---------- what the panel shows ----------

const alive = (c: Row) => !c.deleted;
/** A deleted root stays only while a reply under it is still there. */
export const shown = (t: Row) => alive(t) || (t.replies ?? []).some(alive);

export interface Groups {
  page: Row[];
  inline: Row[];
  resolved: Row[];
}

export function groupThreads(items: Row[]): Groups {
  const g: Groups = { page: [], inline: [], resolved: [] };
  for (const t of items) {
    if (!shown(t)) continue;
    if (t.resolved) g.resolved.push(t);
    else g[t.kind === "inline" ? "inline" : "page"].push(t);
  }
  return g;
}

export const openCount = (items: Row[]) => items.filter((t) => shown(t) && !t.resolved).length;

export function inlineThreads(items: Row[], ui: PageCommentsUi): InlineThread[] {
  const out: InlineThread[] = [];
  for (const t of items) {
    if (t.kind !== "inline" || !t.anchor || !shown(t)) continue;
    if (t.resolved && !ui.showResolved) continue;
    out.push({ id: t.thread_id, anchor: t.anchor, resolved: !!t.resolved });
  }
  const d = ui.draft;
  if (d && !out.some((t) => t.id === d.id)) out.unshift({ id: d.id, anchor: d.anchor, resolved: false });
  return out;
}

/** Inline threads for the editor's decorations: open ones, resolved ones while the panel shows them, the draft. */
export function useInlineThreads(pageId: string): InlineThread[] {
  const q = useComments(pageId);
  const ui = usePageUi(pageId);
  return useMemo(() => inlineThreads(q.data?.items ?? [], ui), [q.data, ui]);
}

/** Open threads (page and inline), for the rail's toggle. */
export function useCommentCount(pageId: string): number {
  const q = useComments(pageId);
  return useMemo(() => openCount(q.data?.items ?? []), [q.data]);
}

// ---------- list edits ----------

function withMerged(prev: Row, next: Row): Row {
  return { ...next, replies: next.replies ?? prev.replies, reply_count: next.reply_count ?? prev.reply_count };
}

/** Replace comment `id` (a root or a reply) with `fn` of it. */
function mapComment(items: Row[], id: string, fn: (c: Row) => Row): Row[] {
  return items.map((t) => {
    if (t.id === id) return fn(t);
    if (!t.replies?.some((r) => r.id === id)) return t;
    return { ...t, replies: t.replies.map((r) => (r.id === id ? fn(r) : r)) };
  });
}

/** Put `c` in the list: replace it where it is, else a root first or a reply last in its thread. */
function upsert(items: Row[], c: Row): Row[] {
  const has = items.some((t) => t.id === c.id || t.replies?.some((r) => r.id === c.id));
  if (has) return mapComment(items, c.id, (prev) => withMerged(prev, c));
  if (!c.parent_id) return [c, ...items];
  return items.map((t) => (t.id === c.thread_id ? { ...t, replies: [...(t.replies ?? []), c], reply_count: (t.reply_count ?? t.replies?.length ?? 0) + 1 } : t));
}

function edit(pageId: string, fn: (items: Row[]) => Row[]) {
  cache.set<List>(commentsKey(pageId), (l) => (l ? { ...l, items: fn(l.items) } : l));
}

/** This window changed a page's comments (stored): the page tells the others in its room (signal.ts). */
const written = new Set<(pageId: string) => void>();
export function onCommentsWritten(fn: (pageId: string) => void): () => void {
  written.add(fn);
  return () => void written.delete(fn);
}

async function write<R>(pageId: string, apply: (items: Row[]) => Row[], run: () => Promise<R>, settle?: (items: Row[], r: R) => Row[]): Promise<R> {
  const out = await stored(pageId, apply, run, settle);
  written.forEach((f) => f(pageId));
  return out;
}

/** One optimistic write on the page's list: rolled back, then refetched, if the server says no. */
async function stored<R>(pageId: string, apply: (items: Row[]) => Row[], run: () => Promise<R>, settle?: (items: Row[], r: R) => Row[]): Promise<R> {
  const key = commentsKey(pageId);
  const loaded = !!cache.peek(key);
  try {
    return await mutate(cache, {
      touches: [key],
      apply: () => edit(pageId, apply),
      run,
      settle: settle ? (_c, r) => edit(pageId, (items) => settle(items, r)) : undefined,
      invalidate: loaded ? [] : [key],
    });
  } catch (e) {
    cache.invalidate(key);
    throw e;
  }
}

/** What went wrong, in the server's words: the hint says how to fix it, else the message. */
export function errorWords(e: unknown): string {
  const x = asConnectError(e);
  return codeWords(e) ?? (x.hint || x.message || "That didn't go through. Try again.");
}

// ---------- writes ----------

export interface NewCommentIn {
  kind: "page" | "inline";
  body: unknown;
  text: string;
  anchor?: Anchor;
  /** A reply: the thread's root. */
  parent?: Row;
  id?: string;
}

export function postComment(pageId: string, x: NewCommentIn, me: PersonRef | null): Promise<Comment> {
  const id = x.id ?? uuidv7();
  const root = x.parent ?? null;
  const row: Row = {
    id, page_id: pageId, thread_id: root?.thread_id ?? id, parent_id: root?.id ?? null, kind: root?.kind ?? x.kind, body: x.body, body_text: x.text,
    anchor: root ? null : (x.anchor ?? null), resolved: null, author: me, agent: null, created_at: new Date().toISOString(),
    edited_at: null, deleted: false, reactions: [], ...(root ? {} : { replies: [], reply_count: 0 }), pending: true,
  };
  const body = { id, kind: row.kind, body: x.body, ...(root ? { parent_id: root.id } : {}), ...(!root && x.anchor ? { anchor: x.anchor } : {}) };
  return write(pageId, (items) => upsert(items, row), () => docs().addComment(pageId, body), (items, c) => upsert(items, c));
}

export function editComment(pageId: string, id: string, body: unknown, text: string): Promise<Comment> {
  const now = new Date().toISOString();
  return write(pageId, (items) => mapComment(items, id, (c) => ({ ...c, body, body_text: text, edited_at: now })), () => docs().editComment(id, { body }), (items, c) => upsert(items, c));
}

export function deleteComment(pageId: string, id: string): Promise<unknown> {
  return write(pageId, (items) => mapComment(items, id, (c) => ({ ...c, deleted: true, body: null, body_text: "", reactions: [] })), () => docs().deleteComment(id));
}

export function setResolved(pageId: string, root: Row, on: boolean, me: PersonRef | null): Promise<Comment> {
  const resolved = on && me ? { at: new Date().toISOString(), by: me } : null;
  const run = () => (on ? docs().resolveComment(root.id) : docs().reopenComment(root.id));
  return write(pageId, (items) => mapComment(items, root.id, (c) => ({ ...c, resolved })), run, (items, c) => upsert(items, c));
}

/** One person's reaction added or taken back, counted at once. */
export function nextReactions(list: Reaction[], emoji: string, on: boolean): Reaction[] {
  const hit = list.find((r) => r.emoji === emoji);
  if (on && hit?.mine) return list;
  if (!on && !hit?.mine) return list;
  if (on) return hit ? list.map((r) => (r === hit ? { ...r, count: r.count + 1, mine: true } : r)) : [...list, { emoji, count: 1, mine: true }];
  return list.flatMap((r) => (r !== hit ? [r] : r.count > 1 ? [{ ...r, count: r.count - 1, mine: false }] : []));
}

export function toggleReaction(pageId: string, c: Row, emoji: string): Promise<unknown> {
  const on = !c.reactions.find((r) => r.emoji === emoji)?.mine;
  const run = () => (on ? docs().react("comment", c.id, emoji) : docs().unreact("comment", c.id, emoji));
  const apply = (items: Row[]) => mapComment(items, c.id, (x) => ({ ...x, reactions: nextReactions(x.reactions, emoji, on) }));
  return write(pageId, apply, run, (items, r) => mapComment(items, c.id, (x) => ({ ...x, reactions: r.reactions })));
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
