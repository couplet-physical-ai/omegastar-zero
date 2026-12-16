// Hover handles: a grip on the top edge of the hovered column and the left edge of the hovered row (fixed
// layer, no layout shift). Click selects the row/column and opens its menu; drag moves it.
import { useCallback, useEffect, useId, useRef, useState, type PointerEvent as RPointerEvent } from "react";
import { createPortal } from "react-dom";
import type { Editor } from "@tiptap/core";
import type { EditorView } from "@tiptap/pm/view";
import { TableMap } from "@tiptap/pm/tables";
import { GripHorizontal, GripVertical } from "lucide-react";
import { focusSoon } from "./focus";
import { LineMenu, type MenuState } from "./LineMenu";
import type { Axis } from "./model";

interface Spot {
  tablePos: number;
  row: number;
  col: number;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Span {
  a: number;
  b: number;
}

interface Geo {
  col: Box;
  row: Box;
  /** Every row's top/bottom and every column's left/right, for drag targets and the drop line. */
  rows: Span[];
  cols: Span[];
  table: DOMRect;
}

const HIDE_MS = 220;
const DRAG_PX = 4;

/** The hovered cell as (table position, row, column). */
function spotOf(view: EditorView, cell: Element): Spot | null {
  const $pos = view.state.doc.resolve(view.posAtDOM(cell, 0));
  for (let d = $pos.depth; d > 1; d -= 1) {
    const role = $pos.node(d).type.spec.tableRole;
    if (role !== "cell" && role !== "header_cell") continue;
    const table = $pos.node(d - 2);
    const start = $pos.start(d - 2);
    const rect = TableMap.get(table).findCell($pos.before(d) - start);
    return { tablePos: start - 1, row: rect.top, col: rect.left };
  }
  return null;
}

function cellEl(view: EditorView, tablePos: number, map: TableMap, row: number, col: number): HTMLElement | null {
  return view.nodeDOM(tablePos + 1 + map.map[row * map.width + col]!) as HTMLElement | null;
}

/** A cell that covers exactly this column (else any covering cell). */
function columnCell(view: EditorView, s: Spot, map: TableMap): HTMLElement | null {
  for (let r = 0; r < map.height; r += 1) {
    const rect = map.findCell(map.map[r * map.width + s.col]!);
    if (rect.right - rect.left === 1) return cellEl(view, s.tablePos, map, r, s.col);
  }
  return cellEl(view, s.tablePos, map, s.row, s.col);
}

function geometry(view: EditorView, s: Spot): Geo | null {
  const node = view.state.doc.nodeAt(s.tablePos);
  if (!node || node.type.spec.tableRole !== "table") return null;
  const map = TableMap.get(node);
  const tableEl = (view.nodeDOM(s.tablePos) as HTMLElement | null)?.querySelector(":scope > table") as HTMLTableElement | null;
  if (!tableEl || s.row >= map.height || s.col >= map.width) return null;
  const t = tableEl.getBoundingClientRect();
  const c = columnCell(view, s, map)?.getBoundingClientRect();
  const r = tableEl.rows[s.row]?.getBoundingClientRect();
  if (!c || !r) return null;
  const rows = [...tableEl.rows].map((tr) => {
    const b = tr.getBoundingClientRect();
    return { a: b.top, b: b.bottom };
  });
  const cols = Array.from({ length: map.width }, (_, i) => {
    const b = columnCell(view, { ...s, col: i }, map)?.getBoundingClientRect();
    return { a: b?.left ?? 0, b: b?.right ?? 0 };
  });
  return { col: { x: c.left, y: t.top, w: c.width, h: 0 }, row: { x: t.left, y: r.top, w: 0, h: r.height }, rows, cols, table: t };
}

/** The row/column whose span is closest to `v`. */
const nearest = (spans: Span[], v: number) => {
  const d = (s: Span) => (v < s.a ? s.a - v : v > s.b ? v - s.b : 0);
  return spans.reduce((best, s, i) => (d(s) < d(spans[best]!) ? i : best), 0);
};

interface Drag {
  axis: Axis;
  from: number;
  x: number;
  y: number;
  to: number | null;
}

function useHover(editor: Editor, pinned: boolean) {
  const [spot, setSpot] = useState<Spot | null>(null);
  const timer = useRef(0);
  const pin = useRef(pinned);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  pin.current = pinned;
  const hold = useCallback(() => window.clearTimeout(timer.current), []);
  const release = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => !pin.current && setSpot(null), HIDE_MS);
  }, []);
  useEffect(() => {
    const dom = editor.view.dom;
    const onMove = (e: PointerEvent) => {
      if (pin.current) return;
      const cell = editor.isEditable ? (e.target as Element).closest?.("td, th") : null;
      const s = cell && dom.contains(cell) ? spotOf(editor.view, cell) : null;
      if (!s) return release();
      hold();
      setSpot((p) => (p && p.tablePos === s.tablePos && p.row === s.row && p.col === s.col ? p : s));
    };
    const onKey = () => !pin.current && setSpot(null);
    dom.addEventListener("pointermove", onMove, { passive: true });
    dom.addEventListener("pointerleave", release);
    dom.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(timer.current);
      dom.removeEventListener("pointermove", onMove);
      dom.removeEventListener("pointerleave", release);
      dom.removeEventListener("keydown", onKey);
    };
  }, [editor, hold, release]);
  return { spot, hold, release };
}

/** Re-render on scroll, resize and document changes while something is shown (positions are read live). */
function useLiveLayout(editor: Editor, on: boolean) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!on) return;
    let frame = 0;
    const bump = () => {
      if (!frame) frame = requestAnimationFrame(() => ((frame = 0), setTick((t) => t + 1)));
    };
    window.addEventListener("scroll", bump, { capture: true, passive: true });
    window.addEventListener("resize", bump, { passive: true });
    editor.on("transaction", bump);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", bump, { capture: true });
      window.removeEventListener("resize", bump);
      editor.off("transaction", bump);
    };
  }, [editor, on]);
}

type GripEvent = RPointerEvent<HTMLButtonElement>;

const lineOf = (axis: Axis, s: Spot): number => (axis === "row" ? s.row : s.col);

function capturePointer(e: GripEvent): void {
  try {
    e.currentTarget.setPointerCapture(e.pointerId);
  } catch {
    // A pointer that is no longer active cannot be captured; the drag still works over the grip.
  }
}

const movedFar = (d: Drag, e: GripEvent): boolean => Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) > DRAG_PX;

/** The line the dragged one would land on: the nearest one it can move to, else where it started. */
function dropTarget(editor: Editor, geo: Geo, d: Drag, tablePos: number, e: GripEvent): number {
  const at = d.axis === "row" ? nearest(geo.rows, e.clientY) : nearest(geo.cols, e.clientX);
  return at === d.from || editor.can().osTableMoveLine(d.axis, d.from, at, tablePos) ? at : d.from;
}

interface GripDeps {
  editor: Editor;
  spot: Spot;
  geo: Geo;
  drag: Drag | null;
  setDrag(d: Drag | null): void;
  openMenu(axis: Axis, el: HTMLElement): void;
  release(): void;
}

/** Pointer handlers shared by both grips: a click opens the line's menu, a drag past DRAG_PX moves the line. */
function gripHandlers({ editor, spot, geo, drag, setDrag, openMenu, release }: GripDeps) {
  const down = (axis: Axis) => (e: GripEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    capturePointer(e);
    setDrag({ axis, from: lineOf(axis, spot), x: e.clientX, y: e.clientY, to: null });
  };
  const move = (e: GripEvent) => {
    if (!drag) return;
    if (!movedFar(drag, e) && drag.to === null) return;
    const to = dropTarget(editor, geo, drag, spot.tablePos, e);
    if (to !== drag.to) setDrag({ ...drag, to });
  };
  const up = (e: GripEvent) => {
    const d = drag;
    setDrag(null);
    if (!d) return;
    if (d.to === null) openMenu(d.axis, e.currentTarget);
    else if (d.to !== d.from) {
      editor.chain().focus(undefined, { scrollIntoView: false }).osTableSelectLine(d.axis, d.from, spot.tablePos).osTableMoveLine(d.axis, d.from, d.to, spot.tablePos).run();
      release();
    }
  };
  return { down, move, up };
}

function gripStyle(axis: Axis, geo: Geo): { left: number; top: number } {
  if (axis === "row") return { left: geo.row.x - 7, top: geo.row.y + geo.row.h / 2 - 12 };
  return { left: geo.col.x + geo.col.w / 2 - 12, top: geo.col.y - 7 };
}

const gripLabel = (axis: Axis, s: Spot): string => (axis === "row" ? `Row ${s.row + 1} options` : `Column ${s.col + 1} options`);

interface GripProps {
  axis: Axis;
  spot: Spot;
  geo: Geo;
  open: boolean;
  handlers: ReturnType<typeof gripHandlers>;
  onEnter(): void;
  onLeave(): void;
  onCancel(): void;
}

function Grip({ axis, spot, geo, open, handlers, onEnter, onLeave, onCancel }: GripProps) {
  const label = gripLabel(axis, spot);
  return (
    <button
      type="button"
      className={`os-tbl-grip os-tbl-grip--${axis}`}
      style={gripStyle(axis, geo)}
      aria-label={label}
      aria-haspopup="menu"
      aria-expanded={open}
      title={`${label}. Drag to move.`}
      tabIndex={-1}
      data-os-editor-layer=""
      onPointerEnter={onEnter}
      onPointerLeave={onLeave}
      onPointerDown={handlers.down(axis)}
      onPointerMove={handlers.move}
      onPointerUp={handlers.up}
      onPointerCancel={onCancel}
    >
      {axis === "row" ? <GripVertical size={12} /> : <GripHorizontal size={12} />}
    </button>
  );
}

export function TableHandles({ editor }: { editor: Editor }) {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [active, setActive] = useState(0);
  const { spot, hold, release } = useHover(editor, !!menu || !!drag);
  useLiveLayout(editor, !!spot);
  const popId = useId();
  useEffect(() => {
    if (!menu) return;
    return focusSoon(() => document.getElementById(popId)?.querySelector<HTMLElement>('[role="menu"] [tabindex="0"]'));
  }, [menu, popId]);
  const geo = spot ? geometry(editor.view, spot) : null;
  if (!spot || !geo) return null;

  const openMenu = (axis: Axis, el: HTMLElement) => {
    editor.chain().focus(undefined, { scrollIntoView: false }).osTableSelectLine(axis, lineOf(axis, spot), spot.tablePos).run();
    setActive(0);
    setMenu({ axis, el });
  };
  const handlers = gripHandlers({ editor, spot, geo, drag, setDrag, openMenu, release });
  const grip = (axis: Axis) => (
    <Grip axis={axis} spot={spot} geo={geo} open={menu?.axis === axis} handlers={handlers} onEnter={hold} onLeave={() => !menu && !drag && release()} onCancel={() => setDrag(null)} />
  );
  const line = dropLineFor(geo, drag);
  return createPortal(
    <>
      {grip("col")}
      {grip("row")}
      {line ? <div className={`os-tbl-drop os-tbl-drop--${drag!.axis}`} style={line} aria-hidden="true" data-os-editor-layer="" /> : null}
      <LineMenu editor={editor} menu={menu} popId={popId} active={active} setActive={setActive} setMenu={setMenu} release={release} />
    </>,
    document.body,
  );
}

/** The drop indicator while a drag points at another line; null otherwise. */
function dropLineFor(geo: Geo, drag: Drag | null): ReturnType<typeof dropLine> | null {
  return drag?.to != null && drag.to !== drag.from ? dropLine(geo, drag) : null;
}

/** Where the drop indicator goes: the edge of the target row/column that the dragged one lands against. */
function dropLine(geo: Geo, d: Drag): { left: number; top: number; width?: number; height?: number } {
  const t = geo.table;
  const after = d.to! > d.from;
  const span = (d.axis === "row" ? geo.rows : geo.cols)[d.to!];
  const at = (after ? span!.b : span!.a) - 1;
  return d.axis === "row" ? { left: t.left, top: at, width: t.width } : { left: at, top: t.top, height: t.height };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
