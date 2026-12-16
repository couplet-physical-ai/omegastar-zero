// What the table chrome renders from: a small snapshot of the table around the selection, and whether the
// editor (or one of its popovers) holds focus. Both re-render only when their value actually changes.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Editor } from "@tiptap/core";
import type { EditorState } from "@tiptap/pm/state";
import { columnIsHeader, mergeCells, rowIsHeader, splitCell } from "@tiptap/pm/tables";
import type { ColorToken, TableLayout } from "../../../../schema/types";
import { busOf, subscribeBus } from "./bus";
import { selectedLine, spans, tableHere, type Axis } from "./model";
import { columnKind, sortBlocker, type Kind } from "./sort";

export interface TableSnap {
  pos: number;
  /** Directly in the doc (layout applies only there). */
  topLevel: boolean;
  rows: number;
  cols: number;
  row: number;
  col: number;
  headerRow: boolean;
  headerCol: boolean;
  numbered: boolean;
  layout: TableLayout;
  canMerge: boolean;
  canSplit: boolean;
  background: ColorToken | null;
  sortBlocked: string | null;
  /** What the selection's column holds (number, date, text). */
  sortKind: Kind;
  /** Merged cells block moving rows (rowspan) or columns (colspan). */
  rowMerged: boolean;
  colMerged: boolean;
  line: { axis: Axis; index: number } | null;
}

export function snapOf(state: EditorState): TableSnap | null {
  const t = tableHere(state);
  if (!t) return null;
  const cell = t.table.nodeAt(t.map.map[t.top * t.map.width + t.left]!);
  return {
    pos: t.pos,
    topLevel: state.doc.resolve(t.pos).depth === 0,
    rows: t.map.height,
    cols: t.map.width,
    row: t.top,
    col: t.left,
    headerRow: rowIsHeader(t.map, t.table, 0),
    headerCol: columnIsHeader(t.map, t.table, 0),
    numbered: !!t.table.attrs.numbered,
    layout: (t.table.attrs.layout as TableLayout) ?? "default",
    canMerge: mergeCells(state),
    canSplit: splitCell(state),
    background: (cell?.attrs.background as ColorToken | null) ?? null,
    sortBlocked: sortBlocker(t.table),
    sortKind: columnKind(t.table, t.left),
    rowMerged: spans(t.table, "rowspan"),
    colMerged: spans(t.table, "colspan"),
    line: selectedLine(state),
  };
}

/** The table snapshot, recomputed per transaction and kept referentially stable while unchanged. */
export function useTableSnap(editor: Editor): TableSnap | null {
  const cache = useRef<{ state: EditorState | null; snap: TableSnap | null; key: string }>({ state: null, snap: null, key: "" });
  const get = () => {
    const c = cache.current;
    if (c.state === editor.state) return c.snap;
    const snap = snapOf(editor.state);
    const key = JSON.stringify(snap);
    cache.current = { state: editor.state, snap: key === c.key ? c.snap : snap, key };
    return cache.current.snap;
  };
  const subscribe = (fn: () => void) => {
    editor.on("transaction", fn);
    return () => void editor.off("transaction", fn);
  };
  return useSyncExternalStore(subscribe, get);
}

const inLayer = (t: EventTarget | null) => t instanceof Element && !!t.closest("[data-os-editor-layer]");

/** True while focus is in the editor or in one of its floating layers (menus, pickers, the table bar). */
export function useEditorActive(editor: Editor): boolean {
  const [active, setActive] = useState(() => editor.isFocused);
  useEffect(() => {
    const dom = editor.view.dom;
    const onFocusIn = (e: FocusEvent) => setActive(dom.contains(e.target as Node) || inLayer(e.target));
    const onBlur = ({ event }: { event: FocusEvent }) => {
      if (!inLayer(event.relatedTarget)) setActive(false);
    };
    const onFocus = () => setActive(true);
    document.addEventListener("focusin", onFocusIn, true);
    editor.on("blur", onBlur);
    editor.on("focus", onFocus);
    return () => {
      document.removeEventListener("focusin", onFocusIn, true);
      editor.off("blur", onBlur);
      editor.off("focus", onFocus);
    };
  }, [editor]);
  return active;
}

/** The bus fields the overlay reacts to (picker request, toolbar focus requests). */
export function useBus(editor: Editor) {
  useSyncExternalStore((fn) => subscribeBus(editor, fn), () => busOf(editor).version);
  return busOf(editor);
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
