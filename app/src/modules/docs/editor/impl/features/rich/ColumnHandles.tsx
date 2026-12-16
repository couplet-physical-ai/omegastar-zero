// Drag handles between columns (pointer, or arrow keys when focused). The drag previews through a temporary
// stylesheet, so the editor's DOM is never touched until the one transaction on release.
import { useEffect, useReducer, useState, type KeyboardEvent, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import type { Editor } from "@tiptap/core";
import { columnWidthsOf, dragBoundary, MIN_COLUMN, round1, setWidths, storedWidths } from "./columns";
import type { Located } from "./live";

interface Gap {
  i: number;
  x: number;
  top: number;
  height: number;
}

interface Geometry {
  gaps: Gap[];
  row: DOMRect;
  gapPx: number;
}

function measure(el: HTMLElement): Geometry | null {
  const cols = [...el.children].filter((c) => c.classList.contains("os-column"));
  if (cols.length < 2) return null;
  const rects = cols.map((c) => c.getBoundingClientRect());
  if (rects[1]!.top >= rects[0]!.bottom - 1) return null;
  const row = el.getBoundingClientRect();
  const gaps = rects.slice(0, -1).map((r, i) => ({ i, x: (r.right + rects[i + 1]!.left) / 2, top: row.top, height: row.height }));
  return { gaps, row, gapPx: rects[1]!.left - rects[0]!.right };
}

/** Cumulative percent at a pointer x for boundary `i` (gaps excluded from the flex space). */
export function boundaryAt(geo: Pick<Geometry, "row" | "gapPx">, n: number, i: number, clientX: number): number {
  const flex = geo.row.width - geo.gapPx * (n - 1) || 1;
  return ((clientX - geo.row.left - i * geo.gapPx - geo.gapPx / 2) / flex) * 100;
}

/** Screen x of boundary `i` for the given widths (inverse of boundaryAt). */
export function boundaryX(geo: Pick<Geometry, "row" | "gapPx">, n: number, i: number, widths: number[]): number {
  const flex = geo.row.width - geo.gapPx * (n - 1);
  const at = widths.slice(0, i + 1).reduce((s, w) => s + w, 0);
  return geo.row.left + (at / 100) * flex + i * geo.gapPx + geo.gapPx / 2;
}

function usePositionTick(el: HTMLElement | null) {
  const [, tick] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    if (!el) return;
    let frame = 0;
    const on = () => {
      if (!frame) frame = requestAnimationFrame(() => ((frame = 0), tick()));
    };
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(on);
    ro?.observe(el);
    window.addEventListener("scroll", on, { capture: true, passive: true });
    window.addEventListener("resize", on, { passive: true });
    return () => {
      ro?.disconnect();
      window.removeEventListener("scroll", on, { capture: true });
      window.removeEventListener("resize", on);
      cancelAnimationFrame(frame);
    };
  }, [el]);
}

/** Live preview: flex-grow per column through a stylesheet keyed by the layout's blockId. */
function previewSheet(blockId: string | null) {
  const style = document.createElement("style");
  document.head.appendChild(style);
  return {
    show(widths: number[]) {
      if (!blockId) return;
      style.textContent = widths.map((w, k) => `.os-columns[data-block-id="${blockId}"] > .os-column:nth-child(${k + 1}) { flex-grow: ${w} !important; }`).join("\n");
    },
    remove: () => style.remove(),
  };
}

export function ColumnHandles({ editor, target, onLeave }: { editor: Editor; target: Located; onLeave?(): void }) {
  const dom = editor.view.nodeDOM(target.pos);
  const el = dom instanceof HTMLElement ? dom : null;
  usePositionTick(el);
  const [drag, setDrag] = useState<{ i: number; x: number } | null>(null);
  const geo = el ? measure(el) : null;
  const widths = columnWidthsOf(target.node);
  const n = target.node.childCount;
  const commit = (ws: number[]) => {
    const now = editor.state.doc.nodeAt(target.pos);
    if (now?.type.name === "columns") editor.view.dispatch(setWidths(editor.state.tr, target.pos, now, storedWidths(ws)));
  };
  const onPointerDown = (e: PointerEvent<HTMLDivElement>, i: number) => {
    if (!geo || e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    try {
      handle.setPointerCapture(e.pointerId);
    } catch {
      /* no live pointer (synthetic events): moves still reach the handle */
    }
    const sheet = previewSheet((target.node.attrs.blockId as string | null) ?? null);
    let last = widths;
    const move = (ev: globalThis.PointerEvent) => {
      last = dragBoundary(widths, i, boundaryAt(geo, n, i, ev.clientX));
      sheet.show(last);
      setDrag({ i, x: boundaryX(geo, n, i, last) });
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      setDrag(null);
      commit(last);
      requestAnimationFrame(sheet.remove);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up, { once: true });
    handle.addEventListener("pointercancel", up, { once: true });
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>, i: number) => {
    const d = e.key === "ArrowLeft" ? -5 : e.key === "ArrowRight" ? 5 : 0;
    if (!d) return;
    e.preventDefault();
    const at = widths.slice(0, i + 1).reduce((s, w) => s + w, 0) + d;
    commit(dragBoundary(widths, i, at));
  };
  if (!geo || !editor.isEditable) return null;
  return createPortal(
    <div
      className="os-col-handles"
      data-os-editor-layer=""
      onPointerLeave={(e) => !(e.relatedTarget instanceof Element && e.relatedTarget.closest(".os-columns")) && onLeave?.()}
    >
      {geo.gaps.map((g) => (
        <div
          key={g.i}
          className={drag?.i === g.i ? "os-col-handle is-dragging" : "os-col-handle"}
          role="separator"
          aria-orientation="vertical"
          aria-label={`Resize columns ${g.i + 1} and ${g.i + 2}`}
          aria-valuemin={MIN_COLUMN}
          aria-valuemax={100 - MIN_COLUMN}
          aria-valuenow={round1(widths[g.i]!)}
          title="Drag to resize (or focus and use ← →)"
          tabIndex={0}
          style={{ left: drag?.i === g.i ? drag.x : g.x, top: g.top, height: g.height }}
          onPointerDown={(e) => onPointerDown(e, g.i)}
          onKeyDown={(e) => onKey(e, g.i)}
        >
          <span className="os-col-handle-line" />
        </div>
      ))}
    </div>,
    document.body,
  );
}
