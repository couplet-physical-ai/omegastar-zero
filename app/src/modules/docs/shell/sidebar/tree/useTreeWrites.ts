// What the tree changes: new pages (in rename mode at once), titles, moves (asking first when who-can-see changes),
// Move up/down, trash with Undo, and Copy link. Every write is optimistic; a refusal snaps back with a reason.

import { useMemo, type RefObject } from "react";
import { createPage, movePage, renamePage, restorePage, trashPage } from "../../../data/actions";
import { moveRefusal, movesMore, ONLY_ADMIN_MOVES, savedAnyway, type MoveRefusal } from "../../../data/codeWords";
import { paths } from "../../../data/client";
import { cache, docs } from "../../../data/store";
import { heightOf, tooDeep, type Row, type TreeIndex } from "../../../data/tree";
import type { Page, SpaceTree } from "../../../data/types";
import { uuidv7 } from "../../../host/omega";
import { writeClipboard } from "../../../host/shell";
import { showLinkToast } from "../../../host/shell";
import { docsWebLink } from "../../links";
import { descendantCount, mayWidenMove, moveQuestion, shifted, titleOf, tooDeepWords, whereTo, whyNot, type Drop } from "./model";
import { isPinned, pinnedNotice, type Notice } from "./Notice";

export interface Editing {
  id: string;
  fresh: boolean;
}

/** The tree's own state the writes drive. */
export interface TreeUi {
  setEditing(e: Editing | null): void;
  setNotice(n: Notice | null): void;
  focusRow(id: string | null): void;
  expand(ids: readonly string[]): void;
  open(id: string): void;
  /** Open the page's Share dialog. */
  share(id: string): void;
}

export interface TreeNow {
  index: TreeIndex;
  rows: readonly Row[];
  /** The server's depth limit (/me limits.max_depth); null: unknown, nothing checked before asking. */
  maxDepth: number | null;
}

const settled = (p: Promise<unknown>) => p.then(() => true, savedAnyway);

function putTitle(space: string, id: string, title: string) {
  const key = paths.tree(space);
  const t = cache.peek<SpaceTree>(key);
  if (t?.nodes.some((n) => n.id === id && n.title !== title)) cache.set<SpaceTree>(key, { ...t, nodes: t.nodes.map((n) => (n.id === id ? { ...n, title } : n)) });
}

/** A tree refetch already in flight when a rename landed can bring the old title back: put the new one in. */
async function keepTitle(space: string, id: string, title: string) {
  await cache.entry(paths.tree(space))?.inflight?.catch(() => {});
  putTitle(space, id, title);
}

const error = (after: string | null, word: string, e: unknown): Notice => ({ kind: "error", after, word, detail: whyNot(e) });

/** The row that takes the focus when `id` (and its pages) leave: the next one below, else the one above. */
function nextFocus(now: TreeNow, id: string): string | null {
  const i = now.rows.findIndex((r) => r.node.id === id);
  if (i < 0) return null;
  const depth = now.rows[i]?.depth ?? 0;
  let j = i + 1;
  while (j < now.rows.length && (now.rows[j]?.depth ?? 0) > depth) j++;
  return now.rows[j]?.node.id ?? now.rows[i - 1]?.node.id ?? null;
}

export function useTreeWrites(space: string, now: RefObject<TreeNow>, ui: TreeUi) {
  return useMemo(() => {
    const making = new Map<string, Promise<Page>>();
    const node = (id: string) => now.current.index.byId.get(id);

    /** Refused here, before any write, when the server's depth limit says so (the server's 422 still answers). */
    const deep = (after: string | null, parent: string | null, height: number, word: string) => {
      const max = now.current.maxDepth;
      if (!tooDeep(now.current.index, parent, height, max)) return false;
      ui.setNotice({ kind: "error", after, word, detail: tooDeepWords(max!) });
      return true;
    };

    const create = (parent: string | null) => {
      if (deep(parent, parent, 1, "Couldn't add the page.")) return;
      const id = uuidv7();
      const made = createPage({ id, space, parent, title: "" });
      made.catch((e) => savedAnyway(e) || ui.setNotice(error(parent, "Couldn't add the page.", e)));
      const row = cache.peek<SpaceTree>(paths.tree(space))?.nodes.find((n) => n.id === id);
      if (!row) return;
      making.set(row.id, made);
      if (parent) ui.expand([parent]);
      ui.setNotice(null);
      ui.setEditing({ id: row.id, fresh: true });
      ui.focusRow(row.id);
    };

    const commit = async (id: string, title: string | null, fresh: boolean, refocus: boolean) => {
      ui.setEditing(null);
      if (refocus) ui.focusRow(id);
      const made = making.get(id);
      making.delete(id);
      const name = title?.trim() ?? "";
      const was = made ? "" : (node(id)?.title ?? "");
      // A new page shows its title at once, while the page itself may still be on its way.
      if (made && name) putTitle(space, id, name);
      if (made && !(await settled(made))) return;
      if (name && name !== was)
        renamePage(space, id, name).then(
          () => keepTitle(space, id, name),
          (e) => ui.setNotice(error(id, `Couldn't rename “${titleOf(node(id) ?? { title: was })}”.`, e)),
        );
      if (fresh) ui.open(id);
    };

    const move = (id: string, parent: string | null, after: string | null) => {
      const n = node(id);
      if (!n) return;
      if (n.parent_id !== parent && deep(id, parent, heightOf(now.current.index, id), `Couldn't move “${titleOf(n)}”.`)) return;
      if (!mayWidenMove(now.current.index, n, parent)) return write(id, parent, after, false);
      // It may let more people see it: the server's dry run says (unknown or failed: just try; a refusal says the same).
      docs().moveWidens(id, { parent_id: parent }).then(
        (r) => (r.widens === true ? widened(id, parent, after, { canWiden: r.can_widen === true, ...(r.more !== undefined ? { more: r.more } : {}) }) : write(id, parent, after, false)),
        () => write(id, parent, after, false),
      );
    };

    const write = (id: string, parent: string | null, after: string | null, widen: boolean) => {
      const n = node(id);
      if (!n) return;
      if (parent) ui.expand([parent]);
      ui.setNotice(null);
      ui.focusRow(id);
      movePage({ id, from: space, parent, after, ...(widen ? { widen } : {}) }).catch((e) => {
        const w = moveRefusal(e);
        ui.setNotice(w ? widenNotice(n, parent, after, w) : error(id, `Couldn't move “${titleOf(n)}”.`, e));
      });
    };

    /** Page admins are asked with the count ("Move anyway" sends widen); anyone else is told only an admin can. */
    const widenNotice = (n: { id: string; title: string }, parent: string | null, after: string | null, w: MoveRefusal): Notice =>
      w.canWiden
        ? { kind: "ask", after: n.id, text: `Move “${titleOf(n)}” ${whereTo(now.current.index, parent)}? ${movesMore(w.more)}`, yes: "Move anyway", onYes: () => write(n.id, parent, after, true) }
        : { kind: "error", after: n.id, word: `Couldn't move “${titleOf(n)}”.`, detail: ONLY_ADMIN_MOVES };
    const widened = (id: string, parent: string | null, after: string | null, w: MoveRefusal) => {
      const n = node(id);
      if (n) ui.setNotice(widenNotice(n, parent, after, w));
    };

    const drop = (id: string, d: Drop) => {
      const n = node(id);
      if (n && n.parent_id !== d.parent && deep(id, d.parent, heightOf(now.current.index, id), `Couldn't move “${titleOf(n)}”.`)) return;
      const question = n && moveQuestion(now.current.index, n, d.parent);
      if (!question) return move(id, d.parent, d.after);
      ui.setNotice({ kind: "ask", after: id, text: question, yes: "Move", onYes: () => move(id, d.parent, d.after) });
    };

    const shift = (id: string, dir: -1 | 1) => {
      const n = node(id);
      const to = n && shifted(now.current.index, n, dir);
      if (to) move(id, to.parent, to.after);
    };

    const reallyTrash = (id: string) => {
      const n = node(id);
      if (!n) return;
      const above = now.current.rows[now.current.rows.findIndex((r) => r.node.id === id) - 1]?.node.id ?? null;
      ui.focusRow(nextFocus(now.current, id));
      const undo = () =>
        void restorePage(space, id).then(
          (r) => isPinned(r) && ui.setNotice(pinnedNotice(id, () => ui.share(id))),
          (e) => ui.setNotice(error(above, "Couldn't bring it back.", e)),
        );
      trashPage(space, id).then(
        () => ui.setNotice({ kind: "done", after: above, text: `Moved “${titleOf(n)}” to the trash.`, action: { label: "Undo", run: undo } }),
        (e) => ui.setNotice(error(id, `Couldn't move “${titleOf(n)}” to the trash.`, e)),
      );
    };

    const trash = (id: string) => {
      const n = node(id);
      const under = n ? descendantCount(now.current.index, id) : 0;
      if (!n || !under) return reallyTrash(id);
      const text = `Trash “${titleOf(n)}” and its ${under} ${under === 1 ? "page" : "pages"}?`;
      ui.setNotice({ kind: "ask", after: id, text, yes: "Move to trash", danger: true, onYes: () => reallyTrash(id) });
    };

    const copyLink = (id: string) => {
      const link = docsWebLink(space, id);
      void writeClipboard(link).then((ok) => showLinkToast(ok ? "Link copied" : "Couldn't copy the link", link));
    };

    return { create, commit, move, drop, shift, trash, copyLink };
  }, [space, now, ui]);
}

export type TreeWrites = ReturnType<typeof useTreeWrites>;
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
