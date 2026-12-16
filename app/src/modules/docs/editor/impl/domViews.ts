// Plain-DOM node views (no React): task items and tables, kept identical to DocStatic's output.
import type { Node as PMNode } from "@tiptap/pm/model";
import type { EditorView, NodeView, ViewMutationRecord } from "@tiptap/pm/view";
import type { NodeViewRendererProps } from "@tiptap/core";
import { colStyle, MAX_COLUMNS, tableFrame, tableWrapperAttrs, type CellWidth } from "../tableDom";
import { hiddenNote, modeOf, overNote, Rows, syncNote, type Mode } from "./bigTable";
import { taskItemLabel } from "../a11y";
import { nodeAttrs } from "../../schema/check";

const isChecked = (node: PMNode) => nodeAttrs("taskItem", node.attrs).checked === true;

export class TaskItemView implements NodeView {
  dom: HTMLLIElement;
  contentDOM: HTMLDivElement;
  private box: HTMLInputElement;
  private node: PMNode;

  constructor(private props: NodeViewRendererProps) {
    this.node = props.node;
    this.dom = document.createElement("li");
    this.dom.dataset.type = "taskItem";
    const label = document.createElement("label");
    label.contentEditable = "false";
    this.box = document.createElement("input");
    this.box.type = "checkbox";
    this.box.addEventListener("mousedown", (e) => e.preventDefault());
    this.box.addEventListener("change", () => this.toggle());
    label.append(this.box);
    this.contentDOM = document.createElement("div");
    this.dom.append(label, this.contentDOM);
    this.sync(this.node);
  }

  private toggle(): void {
    const { editor, getPos } = this.props;
    const pos = typeof getPos === "function" ? getPos() : undefined;
    if (!editor.isEditable || typeof pos !== "number") {
      this.box.checked = isChecked(this.node);
      return;
    }
    editor.view.dispatch(editor.state.tr.setNodeAttribute(pos, "checked", this.box.checked));
  }

  private sync(node: PMNode): void {
    const a = nodeAttrs("taskItem", node.attrs);
    const checked = a.checked === true;
    this.dom.dataset.checked = String(checked);
    if (a.blockId) this.dom.dataset.blockId = a.blockId as string;
    else delete this.dom.dataset.blockId;
    this.box.checked = checked;
    this.box.setAttribute("aria-label", taskItemLabel(checked));
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false;
    this.node = node;
    this.sync(node);
    return true;
  }

  ignoreMutation(m: ViewMutationRecord): boolean {
    return m.type === "attributes" || (m.type !== "selection" && !this.contentDOM.contains(m.target));
  }
}

/** The first row's widths; each cell spans a column or more, so MAX_COLUMNS cells are enough. */
function firstRow(node: PMNode): CellWidth[] {
  const cells: CellWidth[] = [];
  const row = node.firstChild;
  if (!row) return cells;
  for (let i = 0; i < Math.min(row.childCount, MAX_COLUMNS); i += 1) {
    const c = row.child(i);
    const a = nodeAttrs(c.type.name, c.attrs);
    cells.push({ colspan: (a.colspan as number) ?? 1, colwidth: (a.colwidth as number[] | null) ?? null });
  }
  return cells;
}

function syncCols(group: HTMLElement, cols: (number | null)[], cellMinWidth: number): void {
  while (group.children.length > cols.length) group.lastElementChild!.remove();
  while (group.children.length < cols.length) group.append(document.createElement("col"));
  cols.forEach((w, i) => group.children[i]!.setAttribute("style", colStyle(w, cellMinWidth)));
}

/** Tiptap's TableView shape from tableDom with schema-checked attrs (Tiptap's adds a <col> per raw colspan). Past
 * the floor or the page bound it has no contentDOM (bigTable.ts): ProseMirror builds none of its cells. */
export class OsTableView implements NodeView {
  dom: HTMLDivElement;
  table: HTMLTableElement;
  colgroup: HTMLTableColElement;
  contentDOM?: HTMLTableSectionElement;
  private mode: Mode;
  private note: HTMLDivElement | null = null;
  private rows: Rows | null = null;

  constructor(
    public node: PMNode,
    public cellMinWidth: number,
    private view?: EditorView,
  ) {
    this.mode = modeOf(node, view, false);
    this.dom = document.createElement("div");
    this.dom.className = "tableWrapper";
    this.table = document.createElement("table");
    this.colgroup = this.table.appendChild(document.createElement("colgroup"));
    if (this.mode !== "hidden") this.dom.append(this.table);
    if (this.mode === "full") this.contentDOM = this.table.appendChild(document.createElement("tbody"));
    else this.build();
    this.paint(node);
  }

  private build(): void {
    const node = () => this.node;
    this.dom.setAttribute("contenteditable", "false");
    this.note = this.mode === "hidden" ? hiddenNote(this.view, node) : overNote(node);
    if (this.mode === "over" && this.view) this.rows = new Rows(this.view, this.table, node);
    this.dom.append(this.note);
  }

  private paint(node: PMNode): void {
    for (const a of ["data-block-id", "data-numbered", "data-layout"]) this.dom.removeAttribute(a);
    for (const [k, v] of Object.entries(tableWrapperAttrs(nodeAttrs("table", node.attrs)))) this.dom.setAttribute(k, v);
    if (this.note) syncNote(this.note, node, this.mode);
    if (this.mode === "hidden") return;
    const frame = tableFrame(firstRow(node), this.cellMinWidth);
    this.table.style.width = frame.width;
    this.table.style.minWidth = frame.minWidth;
    syncCols(this.colgroup, frame.cols, this.cellMinWidth);
  }

  /** Rebuilt when the table crosses the floor, or a collapsed one is shown. */
  update(node: PMNode): boolean {
    if (node.type !== this.node.type || modeOf(node, this.view, this.mode !== "hidden") !== this.mode) return false;
    this.node = node;
    this.paint(node);
    this.rows?.update();
    return true;
  }

  /** As Tiptap's TableView: the frame outside the cells is ours to change (all of it without cells). */
  ignoreMutation(m: ViewMutationRecord): boolean {
    if (!this.contentDOM) return true;
    return m.type !== "selection" && this.dom.contains(m.target) && !this.contentDOM.contains(m.target);
  }

  /** The note's buttons are ours; a click on painted rows selects the table as a block; pointer moves over a table
   * without cells never reach column resizing (it would map the table). */
  stopEvent(e: Event): boolean {
    return !!this.note?.contains(e.target as Node) || (!this.contentDOM && /^(mouse|pointer)(move|over)$/.test(e.type));
  }

  destroy(): void {
    this.rows?.destroy();
  }
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
