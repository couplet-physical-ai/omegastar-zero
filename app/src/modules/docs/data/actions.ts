// Docs' writes, each optimistic: the tree, the page and the lists change at once and roll back if the server says
// no. New pages get their UUIDv7 here, so the row in the tree is the page from the first frame.

import { uuidv7 } from "../host/uuid";
import { mutate } from "./cache";
import { paths } from "./client";
import { cache, docs } from "./store";
import { childrenOf, indexTree, positionBetween } from "./tree";
import type * as T from "./types";

const treeKey = paths.tree;

function editTree(space: string, fn: (nodes: T.TreeNode[]) => T.TreeNode[]) {
  cache.set<T.SpaceTree>(treeKey(space), (t) => (t ? { ...t, nodes: fn(t.nodes) } : t));
}

function editPage(id: string, patch: Partial<T.Page>) {
  cache.set<T.Page>(paths.page(id), (p) => (p ? { ...p, ...patch } : p));
}

/** A write's answer (format "none": no content) folded into the cached page, keeping its content. */
function settlePage(answer: T.Page) {
  const { content: _c, format: _f, images: _i, ...meta } = answer;
  editPage(answer.id, meta);
}

/** The API's neighbour fields for "after this sibling" (null: first; undefined: last). */
function neighbours(space: string, parent: string | null, after: string | null | undefined, moving?: string): { after_id?: string; before_id?: string } {
  if (after) return { after_id: after };
  if (after === undefined) return {};
  const tree = cache.peek<T.SpaceTree>(treeKey(space));
  const first = tree ? childrenOf(indexTree(tree.nodes), parent).find((n) => n.id !== moving) : undefined;
  return first ? { before_id: first.id } : {};
}

/** Where a page lands among `parent`'s children: after `after` (null: first; undefined: last). */
export function landing(space: string, parent: string | null, after: string | null | undefined, moving?: string): string {
  const tree = cache.peek<T.SpaceTree>(treeKey(space));
  const kids = tree ? childrenOf(indexTree(tree.nodes), parent).filter((n) => n.id !== moving) : [];
  if (after === undefined) return positionBetween(kids.at(-1)?.position ?? null, null);
  if (after === null) return positionBetween(null, kids[0]?.position ?? null);
  const i = kids.findIndex((n) => n.id === after);
  return positionBetween(kids[i]?.position ?? null, kids[i + 1]?.position ?? null);
}

export interface CreatePageArgs {
  /** A client UUIDv7 (the caller can find its new row); one is made when absent. */
  id?: string;
  space: string;
  parent: string | null;
  after?: string | null;
  title?: string;
  template?: string;
  icon?: string | null;
}

/** A new page (empty, or from a template), in the tree at once. Resolves the server's page. */
export function createPage(a: CreatePageArgs): Promise<T.Page> {
  const id = a.id ?? uuidv7();
  const node: T.TreeNode = { id, parent_id: a.parent, position: landing(a.space, a.parent, a.after), title: a.title ?? "", icon: a.icon ?? null, child_count: 0, restricted: false };
  const near = neighbours(a.space, a.parent, a.after);
  const run = () =>
    a.template
      ? docs().useTemplate(a.template, { space_key: a.space, parent_id: a.parent, ...near, ...(a.title ? { title: a.title } : {}) })
      : docs().createPage({ id, space_key: a.space, parent_id: a.parent, ...near, title: a.title ?? "", ...(a.icon ? { icon: a.icon } : {}) });
  return mutate(cache, {
    touches: [treeKey(a.space)],
    apply: () => editTree(a.space, (ns) => [...ns.map((n) => (n.id === a.parent ? { ...n, child_count: n.child_count + 1 } : n)), node]),
    run,
    settle: (c, page) => {
      c.set(paths.page(page.id), page);
      if (page.id !== id) editTree(a.space, (ns) => ns.map((n) => (n.id === id ? { ...n, id: page.id } : n)));
    },
    invalidate: [treeKey(a.space)],
  });
}

export function renamePage(space: string, id: string, title: string): Promise<T.Page> {
  return mutate(cache, {
    touches: [treeKey(space), paths.page(id)],
    apply: () => {
      editTree(space, (ns) => ns.map((n) => (n.id === id ? { ...n, title } : n)));
      editPage(id, { title });
    },
    run: () => docs().updatePage(id, { title }),
    settle: (_c, page) => settlePage(page),
    invalidate: [/^\/recent/, paths.starred()],
  });
}

export function updatePage(space: string, id: string, patch: T.PagePatch, me?: T.PersonRef | null): Promise<T.Page> {
  const local: Partial<T.Page> = {};
  if (patch.width) local.width = patch.width;
  if (patch.icon !== undefined) local.icon = patch.icon || null;
  if (patch.title !== undefined) local.title = patch.title;
  if (patch.verified !== undefined) local.verified = patch.verified && me ? { at: new Date().toISOString(), by: me } : null;
  return mutate(cache, {
    touches: [treeKey(space), paths.page(id)],
    apply: () => {
      editPage(id, local);
      if (patch.icon !== undefined) editTree(space, (ns) => ns.map((n) => (n.id === id ? { ...n, icon: patch.icon || null } : n)));
    },
    run: () => docs().updatePage(id, patch),
    settle: (_c, page) => settlePage(page),
  });
}

export interface MoveArgs {
  id: string;
  from: string;
  to?: string;
  parent: string | null;
  after: string | null;
  /** A page admin's go-ahead for a move that widens who can see the page (MoveIn.widen). */
  widen?: boolean;
}

/** Move a page (and its subtree) under `parent`, after `after`; across spaces the subtree leaves this tree. */
export function movePage(m: MoveArgs): Promise<T.PageSummary> {
  const to = m.to ?? m.from;
  const position = landing(to, m.parent, m.after, m.id);
  const near = neighbours(to, m.parent, m.after, m.id);
  return mutate(cache, {
    touches: [treeKey(m.from), treeKey(to), paths.page(m.id)],
    apply: () => {
      // Parents' child counts move with it, so an emptied parent loses its chevron at once.
      const was = cache.peek<T.SpaceTree>(treeKey(m.from))?.nodes.find((n) => n.id === m.id)?.parent_id ?? null;
      if (to === m.from) editTree(m.from, (ns) => bump(bump(ns.map((n) => (n.id === m.id ? { ...n, parent_id: m.parent, position } : n)), was, -1), m.parent, 1));
      else {
        editTree(m.from, (ns) => bump(withoutSubtree(ns, m.id), was, -1));
        editTree(to, (ns) => bump(ns, m.parent, 1));
      }
      editPage(m.id, { parent_id: m.parent, position });
    },
    run: () => docs().movePage(m.id, { ...(to !== m.from ? { space_key: to } : {}), parent_id: m.parent, ...near, ...(m.widen ? { widen: true } : {}) }),
    invalidate: [treeKey(m.from), treeKey(to), paths.ancestors(m.id), paths.page(m.id)],
  });
}

function bump(nodes: T.TreeNode[], parent: string | null, by: number): T.TreeNode[] {
  return parent ? nodes.map((n) => (n.id === parent ? { ...n, child_count: Math.max(0, n.child_count + by) } : n)) : nodes;
}

function withoutSubtree(nodes: T.TreeNode[], id: string): T.TreeNode[] {
  const gone = new Set([id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const n of nodes) if (n.parent_id && gone.has(n.parent_id) && !gone.has(n.id)) {
      gone.add(n.id);
      grew = true;
    }
  }
  return nodes.filter((n) => !gone.has(n.id));
}

/** To the trash with its children; the tree drops them at once. */
export function trashPage(space: string, id: string): Promise<{ id: string; deleted_at: string; trashed: number }> {
  return mutate(cache, {
    touches: [treeKey(space), paths.page(id)],
    apply: () => {
      editTree(space, (ns) => bump(withoutSubtree(ns, id), ns.find((n) => n.id === id)?.parent_id ?? null, -1));
      editPage(id, { deleted_at: new Date().toISOString() });
    },
    run: () => docs().trashPage(id),
    invalidate: [treeKey(space), /^\/trash/, /^\/recent/, paths.starred()],
  });
}

export function restorePage(space: string, id: string): Promise<T.PageSummary> {
  return mutate(cache, {
    touches: [paths.trash(space), paths.trash()],
    apply: () => {
      for (const k of [paths.trash(space), paths.trash()]) cache.set<T.ListOut<T.TrashItem>>(k, (l) => (l ? { ...l, items: l.items.filter((x) => x.id !== id) } : l));
    },
    run: () => docs().restorePage(id),
    invalidate: [treeKey(space), /^\/trash/, paths.page(id)],
  });
}

export function deleteForever(space: string, id: string): Promise<unknown> {
  return mutate(cache, {
    touches: [paths.trash(space), paths.trash()],
    apply: () => {
      for (const k of [paths.trash(space), paths.trash()]) cache.set<T.ListOut<T.TrashItem>>(k, (l) => (l ? { ...l, items: l.items.filter((x) => x.id !== id) } : l));
    },
    run: () => docs().deleteForever(id),
    invalidate: [/^\/trash/],
  });
}

export function setStar(page: T.PageSummary, on: boolean): Promise<unknown> {
  return mutate(cache, {
    touches: [paths.page(page.id), paths.starred()],
    apply: () => {
      editPage(page.id, { starred: on });
      cache.set<T.ListOut<T.StarredItem>>(paths.starred(), (l) => {
        if (!l) return l;
        const rest = l.items.filter((x) => x.page?.id !== page.id);
        return { ...l, items: on ? [{ kind: "page", page, space: null, starred_at: new Date().toISOString() }, ...rest] : rest };
      });
    },
    run: () => docs().star(page.id, on),
    invalidate: [paths.starred()],
  });
}

export function setWatch(id: string, on: boolean): Promise<unknown> {
  return mutate(cache, {
    touches: [paths.page(id)],
    apply: () => editPage(id, { watching: on }),
    run: () => docs().watch(id, on),
  });
}

export function setSpaceStar(key: string, on: boolean): Promise<unknown> {
  return mutate(cache, {
    touches: [paths.spaces(), paths.space(key)],
    apply: () => {
      cache.set<T.ListOut<T.DocSpace>>(paths.spaces(), (l) => (l ? { ...l, items: l.items.map((s) => (s.key === key ? { ...s, starred: on } : s)) } : l));
      cache.set<T.DocSpace>(paths.space(key), (s) => (s ? { ...s, starred: on } : s));
    },
    run: () => docs().starSpace(key, on),
    invalidate: [paths.starred()],
  });
}

export function markNotificationsRead(ids: string[] | "all"): Promise<unknown> {
  const now = new Date().toISOString();
  return mutate(cache, {
    touches: [paths.notifications(), paths.me()],
    apply: () => {
      cache.set<T.NotificationList>(paths.notifications(), (l) => {
        if (!l) return l;
        const items = l.items.map((n) => (ids === "all" || ids.includes(n.id) ? { ...n, read_at: n.read_at ?? now } : n));
        return { ...l, items, unread_count: items.filter((n) => !n.read_at).length };
      });
      cache.set<T.Me>(paths.me(), (m) => {
        if (!m) return m;
        const n = ids === "all" ? 0 : Math.max(0, m.counts.unread_notifications - ids.length);
        return { ...m, counts: { ...m.counts, unread_notifications: n } };
      });
    },
    run: () => docs().markRead(ids),
    invalidate: [/^\/notifications/, paths.me()],
  });
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
