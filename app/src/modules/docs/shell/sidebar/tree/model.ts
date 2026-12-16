// The tree's rules as plain functions: where a drop lands, what Move up/down means, who will see a moved page, and
// refusals in people's words. Drag, keys and the row menu all go through these, so they always agree.

import { asConnectError } from "../../../host/connect";
import { childrenOf, isWithin, type Row, type TreeIndex } from "../../../data/tree";
import type { Level, TreeNode } from "../../../data/types";
import { codeWords } from "../../../data/codeWords";

export const titleOf = (n: Pick<TreeNode, "title"> | null | undefined) => n?.title.trim() || "Untitled";

export const canEditSpace = (level: Level | null | undefined) => level === "edit" || level === "admin";

/** The parent a row shows under (null: the top level; a parent missing from the tree counts as the top level). */
export function parentOf(ix: TreeIndex, n: TreeNode): string | null {
  return n.parent_id && ix.byId.has(n.parent_id) ? n.parent_id : null;
}

export const siblingsOf = (ix: TreeIndex, n: TreeNode) => childrenOf(ix, parentOf(ix, n));

const places = new WeakMap<readonly TreeNode[], Map<string, number>>();

/** Its place among its siblings (1-based, for aria-posinset) and how many there are; one map per sibling list. */
export function placeOf(ix: TreeIndex, n: TreeNode): { pos: number; size: number } {
  const sibs = siblingsOf(ix, n);
  let m = places.get(sibs);
  if (!m) places.set(sibs, (m = new Map(sibs.map((s, i) => [s.id, i]))));
  return { pos: (m.get(n.id) ?? 0) + 1, size: sibs.length };
}

/** The sibling just before `n`, passing over `skip` (the page being moved). */
function before(ix: TreeIndex, n: TreeNode, skip?: string): string | null {
  const sibs = siblingsOf(ix, n);
  let i = placeOf(ix, n).pos - 2;
  if (sibs[i]?.id === skip) i--;
  return sibs[i]?.id ?? null;
}

function lastChild(ix: TreeIndex, parent: string | null, skip: string): string | null {
  const kids = childrenOf(ix, parent);
  const last = kids.at(-1);
  return (last?.id === skip ? kids.at(-2) : last)?.id ?? null;
}

export type Zone = "before" | "inside" | "after";

/** Where a dragged page would land: under `parent` after `after` (null: first), drawn against row `index`. */
export interface Drop {
  parent: string | null;
  after: string | null;
  index: number;
  zone: Zone;
  depth: number;
}

/** The drop for the pointer over row `index` in `zone`; null where it can't go (into itself or its own pages). */
export function dropAt(ix: TreeIndex, rows: readonly Row[], index: number, zone: Zone, drag: string): Drop | null {
  const row = rows[index];
  if (!row) return dropAtEnd(ix, rows, drag);
  if (zone === "inside" || (zone === "after" && row.expanded)) return dropInto(ix, row, index, zone, drag);
  const n = row.node;
  const parent = parentOf(ix, n);
  if (n.id === drag || (parent && isWithin(ix, parent, drag))) return null;
  return { parent, after: zone === "after" ? n.id : before(ix, n, drag), index, zone, depth: row.depth };
}

/** Onto a row: its last child; just below an open row: its first child. */
function dropInto(ix: TreeIndex, row: Row, index: number, zone: Zone, drag: string): Drop | null {
  if (isWithin(ix, row.node.id, drag)) return null;
  const after = zone === "after" ? null : lastChild(ix, row.node.id, drag);
  return { parent: row.node.id, after, index, zone, depth: row.depth + 1 };
}

/** Below the last row: the end of the top level. */
function dropAtEnd(ix: TreeIndex, rows: readonly Row[], drag: string): Drop | null {
  if (!rows.length) return null;
  return { parent: null, after: lastChild(ix, null, drag), index: rows.length - 1, zone: "after", depth: 0 };
}

/** Said before asking when a create or move would nest pages past the server's limit (/me limits.max_depth). */
export const tooDeepWords = (max: number) => `That would put pages more than ${max} ${max === 1 ? "level" : "levels"} deep, the most Docs allows. Choose a place higher up.`;

/** The drop would leave the page exactly where it is. */
export function isNoop(ix: TreeIndex, n: TreeNode, d: Pick<Drop, "parent" | "after">): boolean {
  return parentOf(ix, n) === d.parent && (d.after === n.id || d.after === before(ix, n));
}

/** Move up (-1) or down (1) among its siblings, as a move: same parent, the new sibling before it. */
export function shifted(ix: TreeIndex, n: TreeNode, dir: -1 | 1): { parent: string | null; after: string | null } | null {
  const sibs = siblingsOf(ix, n);
  const i = placeOf(ix, n).pos - 1;
  if (i + dir < 0 || i + dir >= sibs.length) return null;
  return { parent: parentOf(ix, n), after: dir < 0 ? (sibs[i - 2]?.id ?? null) : (sibs[i + 1]?.id ?? null) };
}

/** The nearest page at or above `id` with its own access list: it decides who sees what hangs under it. */
export function guardOf(ix: TreeIndex, id: string | null): TreeNode | null {
  for (let cur = id, hops = 0; cur && hops < 10_000; hops++) {
    const n = ix.byId.get(cur);
    if (!n) return null;
    if (n.restricted) return n;
    cur = n.parent_id;
  }
  return null;
}

/** Whether moving under `parent` (same space) could show the page to more people: only what the tree proves is "no"
 *  (its own access list, nothing restricted above it now, or a place inside what restricts it now). */
export function mayWiden(ix: TreeIndex, n: Pick<TreeNode, "id" | "restricted">, from: string | null, parent: string | null): boolean {
  if (n.restricted) return false;
  const now = guardOf(ix, from);
  if (!now) return false;
  const then = guardOf(ix, parent);
  return !then || !isWithin(ix, then.id, now.id);
}

/** A move that changes who can see the page asks first: a detached page, or a new restricted ancestor (or none). A
 *  move that may widen is the server's to judge (its dry run), so it asks nothing here. */
export function moveQuestion(ix: TreeIndex, n: TreeNode, parent: string | null): string | null {
  if (parentOf(ix, n) === parent || mayWiden(ix, n, parentOf(ix, n), parent)) return null;
  const guard = guardOf(ix, parent);
  if (!n.detached && (n.restricted || guardOf(ix, parentOf(ix, n)) === guard)) return null;
  return `Move “${titleOf(n)}” ${whereTo(ix, parent)}? ${audience(n, guard)}`;
}

/** "into “Runbooks”" or "to the top level". */
export const whereTo = (ix: TreeIndex, parent: string | null) => (parent ? `into “${titleOf(ix.byId.get(parent))}”` : "to the top level");

/** Whether a move may widen who can see `n` (the server's dry run decides; see mayWiden). */
export function mayWidenMove(ix: TreeIndex, n: TreeNode, parent: string | null): boolean {
  return parentOf(ix, n) !== parent && mayWiden(ix, n, parentOf(ix, n), parent);
}

function audience(n: TreeNode, guard: TreeNode | null): string {
  if (n.restricted) return "Its own access list still decides who can see it.";
  return guard ? `Only people who can see “${titleOf(guard)}” will see it.` : "Everyone who can see this space will see it.";
}

/** Every page under `id` you can see. */
export function descendantCount(ix: TreeIndex, id: string): number {
  let count = 0;
  for (const stack = [id]; stack.length; ) {
    for (const c of childrenOf(ix, stack.pop()!)) {
      count++;
      stack.push(c.id);
    }
  }
  return count;
}

/** The next row (from `from`, wrapping) whose title starts with `prefix`, else -1. */
export function findByPrefix(rows: readonly Row[], from: number, prefix: string): number {
  const p = prefix.toLowerCase();
  for (let k = 0; k < rows.length; k++) {
    const i = (from + k) % rows.length;
    const r = rows[i];
    if (r && titleOf(r.node).toLowerCase().startsWith(p)) return i;
  }
  return -1;
}

const WORDS: Record<string, string> = {
  docs_level_required: "You need edit access here.",
  forbidden: "You need edit access here.",
  not_found: "It isn't available to you any more. It may have moved or been deleted.",
  network: "Omega Star can't be reached. Check your connection.",
  timeout: "Omega Star took too long to answer. Try again.",
};

/** Why the server said no, in people's words, with its hint when it gave one. */
export function whyNot(e: unknown): string {
  const x = asConnectError(e);
  const said = codeWords(e) ?? (Object.hasOwn(WORDS, x.code) ? WORDS[x.code] : undefined) ?? (x.status === 403 ? WORDS.forbidden : x.status === 404 ? WORDS.not_found : undefined) ?? (x.message || "Try again.");
  return x.hint ? `${said} ${x.hint}` : said;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
