// Row and column menus (shared by the toolbar's Row/Column buttons and the hover handles).
import type { Editor } from "@tiptap/core";
import {
  ArrowDown, ArrowDownAZ, ArrowDownZA, ArrowLeft, ArrowRight, ArrowUp, BetweenHorizontalEnd, BetweenHorizontalStart,
  BetweenVerticalEnd, BetweenVerticalStart, Check, Columns3, Eraser, FoldHorizontal, PanelLeft, PanelTop, Trash2, UnfoldHorizontal,
} from "lucide-react";
import type { MenuEntry } from "../../../ui/MenuList";
import { keyLabel } from "../../../ui/keys";
import type { TableSnap } from "./useTable";

export interface TableAction extends MenuEntry {
  run(editor: Editor): void;
  /** Stay open after running (width steps). */
  keepOpen?: boolean;
}

const ICON = 16;
/** A visible tick for toggles (MenuList only sets aria-checked). */
const merged = (on: boolean) => (on ? "Unmerge cells to move" : undefined);
export const tick = (on: boolean) => (on ? <Check size={14} aria-hidden="true" /> : undefined);
export const WIDTH_STEP = 24;
type Chain = ReturnType<Editor["chain"]>;
const go = (fn: (c: Chain) => Chain) => (editor: Editor) => void fn(editor.chain().focus(undefined, { scrollIntoView: false })).run();
/** Runs without moving focus (the menu stays open and keeps focus). */
const quiet = (fn: (c: Chain) => Chain) => (editor: Editor) => void fn(editor.chain()).run();

export function rowActions(s: TableSnap): TableAction[] {
  const out: TableAction[] = [
    { key: "above", label: "Insert row above", icon: <BetweenHorizontalStart size={ICON} />, run: go((c) => c.addRowBefore()) },
    { key: "below", label: "Insert row below", icon: <BetweenHorizontalEnd size={ICON} />, hint: keyLabel("Mod-Enter"), run: go((c) => c.addRowAfter()) },
    { key: "up", label: "Move row up", icon: <ArrowUp size={ICON} />, detail: merged(s.rowMerged), disabled: s.rowMerged || s.row === 0, run: go((c) => c.osTableMove("row", -1)) },
    { key: "down", label: "Move row down", icon: <ArrowDown size={ICON} />, detail: merged(s.rowMerged), disabled: s.rowMerged || s.row >= s.rows - 1, run: go((c) => c.osTableMove("row", 1)) },
  ];
  if (s.row === 0) out.push({ key: "head", label: "Header row", icon: <PanelTop size={ICON} />, checked: s.headerRow, hint: tick(s.headerRow), run: go((c) => c.toggleHeaderRow()) });
  out.push(
    { key: "clear", label: "Clear cells", icon: <Eraser size={ICON} />, run: go((c) => c.osTableClearCells()) },
    { key: "delete", label: s.rows === 1 ? "Delete table" : "Delete row", icon: <Trash2 size={ICON} />, danger: true, run: go((c) => (s.rows === 1 ? c.deleteTable() : c.deleteRow())) },
  );
  return out;
}

const SORT_LABELS: Record<TableSnap["sortKind"], [string, string]> = {
  text: ["Sort A → Z", "Sort Z → A"],
  number: ["Sort 1 → 9", "Sort 9 → 1"],
  date: ["Sort oldest first", "Sort newest first"],
};

export function sortActions(s: TableSnap): TableAction[] {
  const detail = s.sortBlocked ?? undefined;
  const [up, down] = SORT_LABELS[s.sortKind];
  return [
    { key: "asc", group: "Sort", label: up, text: `Sort ascending (${up.slice(5)})`, icon: <ArrowDownAZ size={ICON} />, detail, disabled: !!s.sortBlocked, run: go((c) => c.osTableSort("asc")) },
    { key: "desc", group: "Sort", label: down, text: `Sort descending (${down.slice(5)})`, icon: <ArrowDownZA size={ICON} />, detail, disabled: !!s.sortBlocked, run: go((c) => c.osTableSort("desc")) },
  ];
}

function widthActions(): TableAction[] {
  return [
    { key: "wider", group: "Width", label: "Wider", icon: <UnfoldHorizontal size={ICON} />, keepOpen: true, run: quiet((c) => c.osTableResizeColumn(WIDTH_STEP)) },
    { key: "narrower", group: "Width", label: "Narrower", icon: <FoldHorizontal size={ICON} />, keepOpen: true, run: quiet((c) => c.osTableResizeColumn(-WIDTH_STEP)) },
    { key: "even", group: "Width", label: "Distribute columns evenly", icon: <Columns3 size={ICON} />, run: go((c) => c.osTableDistribute()) },
  ];
}

export function colActions(s: TableSnap): TableAction[] {
  const out: TableAction[] = [
    { key: "left", label: "Insert column left", icon: <BetweenVerticalStart size={ICON} />, run: go((c) => c.addColumnBefore()) },
    { key: "right", label: "Insert column right", icon: <BetweenVerticalEnd size={ICON} />, run: go((c) => c.addColumnAfter()) },
    { key: "mleft", label: "Move column left", icon: <ArrowLeft size={ICON} />, detail: merged(s.colMerged), disabled: s.colMerged || s.col === 0, run: go((c) => c.osTableMove("col", -1)) },
    { key: "mright", label: "Move column right", icon: <ArrowRight size={ICON} />, detail: merged(s.colMerged), disabled: s.colMerged || s.col >= s.cols - 1, run: go((c) => c.osTableMove("col", 1)) },
    ...sortActions(s),
    ...widthActions(),
  ];
  if (s.col === 0) out.push({ key: "head", group: "Column", label: "Header column", icon: <PanelLeft size={ICON} />, checked: s.headerCol, hint: tick(s.headerCol), run: go((c) => c.toggleHeaderColumn()) });
  out.push(
    { key: "clear", group: "Column", label: "Clear cells", icon: <Eraser size={ICON} />, run: go((c) => c.osTableClearCells()) },
    { key: "delete", group: "Column", label: s.cols === 1 ? "Delete table" : "Delete column", icon: <Trash2 size={ICON} />, danger: true, run: go((c) => (s.cols === 1 ? c.deleteTable() : c.deleteColumn())) },
  );
  return out;
}

