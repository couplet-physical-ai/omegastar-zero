// OsTableView past the floor (rows within it by DocStatic's renderer, then render.tsx's note) or the page bound
// ("Show table"): DocStatic's DOM, read-only, and no contentDOM, so ProseMirror builds nothing below it.
import type { Editor } from "@tiptap/core";
import { ReactRenderer } from "@tiptap/react";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import { COPY_CSV_TEXT, moreRowsText, showTableText } from "../tableDom";
import type { Grid } from "../tableCsv";
import { BUDGET_TEXT, fitTable, isHiddenTable, noMap, showTable } from "./features/tables/limits";
import { PaintedRows } from "./tableRows";

export type Mode = "full" | "over" | "hidden";

/** Collapsed only when a view is made: a table painted once never folds away under the person. */
export function modeOf(node: PMNode, view: EditorView | undefined, painted: boolean): Mode {
  if (!painted && view && isHiddenTable(view.state, node)) return "hidden";
  return noMap(node) ? "over" : "full";
}

type Csv = typeof import("../tableCsv");
let csv: Csv | null = null;
const loadCsv = () => import("../tableCsv").then((m) => (csv = m));

/** Every row of `t`, read when the copy runs (a slice at a time). */
function pmGrid(table: PMNode, m: Csv): Grid {
  const leaf = (n: PMNode) => m.atomText(n.type.name, n.attrs);
  return {
    rows: table.childCount,
    cells: (r) => table.child(r).childCount,
    cell: (r, c) => {
      const n = table.child(r).child(c);
      return m.csvCell(n.textBetween(0, n.content.size, "\n", leaf), n.attrs);
    },
  };
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** render.tsx's `note`, as DOM. */
function noteDom(text: string | null, control: HTMLButtonElement): HTMLDivElement {
  const box = el("div", "os-include-notice os-tbl-more");
  if (text) box.append(el("span", undefined, text));
  box.append(control);
  if (!text) return box;
  const status = el("span", "os-tbl-status");
  status.setAttribute("role", "status");
  box.append(status);
  return box;
}

/** Attributes in DocStatic's order (type, then class). */
function button(text: string, onClick: () => void): HTMLButtonElement {
  const b = el("button");
  b.type = "button";
  b.className = "os-include-link";
  b.textContent = text;
  b.addEventListener("click", onClick);
  return b;
}

export function overNote(node: () => PMNode): HTMLDivElement {
  const b = button(COPY_CSV_TEXT, () => {
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- false positive: it reads b and node from this scope
    const run = (m: Csv) => m.copyTable(b.parentElement!, pmGrid(node(), m));
    if (csv) run(csv);
    else void loadCsv().then(run);
  });
  b.addEventListener("pointerenter", loadCsv);
  b.addEventListener("focus", loadCsv);
  return noteDom(moreRowsText(0), b);
}

export const hiddenNote = (view: EditorView | undefined, node: () => PMNode): HTMLDivElement =>
  noteDom(null, button(showTableText(0), () => view && showTable(view, node())));

/** The note's words for `node` (rows not shown, or the rows behind "Show table"). */
export function syncNote(note: HTMLElement, node: PMNode, mode: Mode): void {
  if (mode === "hidden") note.firstElementChild!.textContent = showTableText(node.childCount);
  else note.firstElementChild!.textContent = fitTable(node).over ? moreRowsText(node.childCount - fitTable(node).rows) : BUDGET_TEXT;
}

/** The rows within the floor, into a <tbody> through Tiptap's portals. While y-sync builds the first doc inside
 * Tiptap's createView the editor is not on the view yet: then it waits a microtask. */
export class Rows {
  private renderer: ReactRenderer | null = null;
  private gone = false;

  constructor(
    private view: EditorView,
    private table: HTMLTableElement,
    private node: () => PMNode,
  ) {
    this.mount();
  }

  private rows(): PMNode[] {
    const table = this.node();
    return Array.from({ length: fitTable(table).rows }, (_, i) => table.child(i));
  }

  private mount(): void {
    const editor = (this.view.dom as { editor?: Editor }).editor;
    if (!editor) return void queueMicrotask(() => !this.gone && (this.view.dom as { editor?: Editor }).editor && this.mount());
    this.renderer = new ReactRenderer(PaintedRows, { editor, props: { rows: this.rows() }, as: "tbody" });
    this.renderer.element.removeAttribute("class");
    this.table.append(this.renderer.element);
  }

  update(): void {
    this.renderer?.updateProps({ rows: this.rows() });
  }

  destroy(): void {
    this.gone = true;
    this.renderer?.destroy();
  }
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
