// A click on a page before its editor is live.
// The page looks editable from its first paint, so the place of that click is kept.
// The caret goes there once the live editor is on screen. Typed keys are not kept.

export interface QueuedClick {
  x: number;
  y: number;
  /** The block clicked in (its blockId), when the static copy names it. */
  block: string | null;
  /** Characters of the block's text before the click. */
  offset: number;
}

interface Point {
  node: Node;
  offset: number;
}

type CaretDocument = Document & {
  caretPositionFromPoint?(x: number, y: number): { offsetNode: Node; offset: number } | null;
  caretRangeFromPoint?(x: number, y: number): Range | null;
};

/** Clicks that are kept: on the page's static copy, never on a link, a control or an embedded page. */
export function keptClick(target: EventTarget | null): boolean {
  const t = target instanceof Element ? target : null;
  if (!t?.closest(".dx-page-main") || !t.closest("[data-static='true'], .dx-doc-static")) return false;
  return !t.closest(".os-doc-live, .os-doc--embedded, a, button, input, textarea, select, summary, [role='button']");
}

function caretAt(x: number, y: number): Point | null {
  const d = document as CaretDocument;
  const p = d.caretPositionFromPoint?.(x, y);
  if (p) return { node: p.offsetNode, offset: p.offset };
  const r = d.caretRangeFromPoint?.(x, y);
  return r ? { node: r.startContainer, offset: r.startOffset } : null;
}

/** Where a click at (x, y) landed: its block and the characters before it there. */
export function clickAt(x: number, y: number): QueuedClick {
  const at = caretAt(x, y);
  const el = at && (at.node instanceof Element ? at.node : at.node.parentElement);
  const block = el?.closest("[data-block-id]");
  if (!at || !block) return { x, y, block: null, offset: 0 };
  const before = document.createRange();
  before.setStart(block, 0);
  before.setEnd(at.node, at.offset);
  return { x, y, block: block.getAttribute("data-block-id"), offset: before.toString().length };
}

/** The point `offset` characters into `block`'s text (its end when the text is shorter). */
function textPoint(block: Element, offset: number): Point {
  const walk = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  let left = offset;
  let last: Text | null = null;
  for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) {
    if (left <= n.data.length) return { node: n, offset: left };
    left -= n.data.length;
    last = n;
  }
  return last ? { node: last, offset: last.data.length } : { node: block, offset: 0 };
}

/** Focuses the live editor with the caret where `q` was clicked. False when no live editor is on screen. */
export function placeCaret(q: QueuedClick): boolean {
  const host = document.querySelector<HTMLElement>(".os-doc-live:not(.os-doc-pending) [contenteditable='true']");
  if (!host) return false;
  const block = q.block ? [...host.querySelectorAll("[data-block-id]")].find((b) => b.getAttribute("data-block-id") === q.block) : undefined;
  const byPoint = caretAt(q.x, q.y);
  const at = block ? textPoint(block, q.offset) : byPoint && host.contains(byPoint.node) ? byPoint : null;
  host.focus({ preventScroll: true });
  if (at) document.getSelection()?.collapse(at.node, at.offset);
  return true;
}
