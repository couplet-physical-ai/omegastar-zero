import type { Page } from "./types";

export interface PageNode extends Page {
  children: PageNode[];
}

export interface PageMove {
  id: string;
  parent_id: string | null;
  position: number;
}

export type DropPlacement = "before" | "after" | "inside" | "root";

const pageOrder = (left: Page, right: Page) => left.position - right.position || left.id.localeCompare(right.id);

export function buildPageTree(pages: readonly Page[]): PageNode[] {
  const nodes = new Map(pages.map((page) => [page.id, { ...page, children: [] as PageNode[] }]));
  const roots: PageNode[] = [];
  for (const page of pages.toSorted(pageOrder)) {
    const node = nodes.get(page.id);
    if (!node) continue;
    const parent = page.parent_id ? nodes.get(page.parent_id) : undefined;
    if (parent && parent.id !== page.id) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

function isDescendant(pages: readonly Page[], candidateId: string, ancestorId: string): boolean {
  let current = pages.find((page) => page.id === candidateId);
  const visited = new Set<string>();
  while (current?.parent_id && !visited.has(current.parent_id)) {
    if (current.parent_id === ancestorId) return true;
    visited.add(current.parent_id);
    current = pages.find((page) => page.id === current?.parent_id);
  }
  return false;
}

export function planPageMove(
  pages: readonly Page[],
  pageId: string,
  targetId: string | null,
  placement: DropPlacement,
): PageMove[] {
  const moving = pages.find((page) => page.id === pageId);
  const target = targetId ? pages.find((page) => page.id === targetId) : undefined;
  if (!moving || (targetId && !target) || target?.id === moving.id) return [];
  if (placement === "inside" && target && isDescendant(pages, target.id, moving.id)) return [];

  const parent_id = placement === "inside" && target ? target.id :
    (placement === "before" || placement === "after") && target ? target.parent_id : null;
  if (parent_id === moving.id || (parent_id && isDescendant(pages, parent_id, moving.id))) return [];
  const siblings = pages.filter((page) => page.parent_id === parent_id && page.id !== moving.id).toSorted(pageOrder);
  const targetIndex = target ? siblings.findIndex((page) => page.id === target.id) : -1;
  const insertAt = placement === "before" && targetIndex >= 0 ? targetIndex :
    placement === "after" && targetIndex >= 0 ? targetIndex + 1 : siblings.length;
  siblings.splice(insertAt, 0, moving);
  return siblings.flatMap((page, index) => {
    const nextParent = page.id === moving.id ? parent_id : page.parent_id;
    const position = (index + 1) * 1024;
    return page.parent_id === nextParent && page.position === position ? [] : [{ id: page.id, parent_id: nextParent, position }];
  });
}

export function applyPageMoves(pages: readonly Page[], moves: readonly PageMove[]): Page[] {
  const byId = new Map(moves.map((move) => [move.id, move]));
  return pages.map((page) => {
    const move = byId.get(page.id);
    return move ? { ...page, parent_id: move.parent_id, position: move.position } : page;
  });
}
