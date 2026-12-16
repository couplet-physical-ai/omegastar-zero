// The rich feature's commands (slash menu, toolbar and block menu call them by name through ../commands.ts).
import { Extension } from "@tiptap/core";
import type { Node as PMNode, NodeType, ResolvedPos } from "@tiptap/pm/model";
import { NodeSelection, TextSelection, type EditorState, type Selection, type Transaction } from "@tiptap/pm/state";
import { liftTarget } from "@tiptap/pm/transform";
import type { PanelKind } from "../../../../schema/types";
import { canonicalLanguage } from "./languages";
import { richUi } from "./ui";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    osRich: {
      /** Wraps the selected blocks in a panel (inside a panel: switches its kind). */
      osInsertPanel: (kind?: PanelKind) => ReturnType;
      /** Wraps the selected blocks in an expand (open for the person who inserted it). */
      osInsertExpand: () => ReturnType;
      /** A 2 or 3 column layout at the top level (after the top-level block around the caret). */
      osInsertColumns: (n?: 2 | 3) => ReturnType;
      osInsertToc: () => ReturnType;
      /** Child pages of this page (pageId null = the open page). */
      osInsertChildPages: () => ReturnType;
      /** With a page id it inserts at once; without, it opens the page picker. */
      osInsertInclude: (pageId?: string, targetBlockId?: string | null) => ReturnType;
      osInsertMathBlock: () => ReturnType;
      osInsertDiagram: () => ReturnType;
      /** Turns the paragraph into a code block (or sets the language of the code block around the caret). */
      osInsertCodeBlock: (language?: string | null) => ReturnType;
      /** Turns the paragraph into a decision (or inserts an empty one). */
      osInsertDecision: () => ReturnType;
    };
  }
}

export interface Found {
  pos: number;
  node: PMNode;
  depth: number;
}

/** The innermost ancestor of `$pos` whose type is one of `names`. */
export function ancestor($pos: ResolvedPos, ...names: string[]): Found | null {
  for (let d = $pos.depth; d > 0; d -= 1) {
    const node = $pos.node(d);
    if (names.includes(node.type.name)) return { pos: $pos.before(d), node, depth: d };
  }
  return null;
}

/** The node of one of `names` that is selected, or that holds the selection. */
export function around(sel: Selection, ...names: string[]): Found | null {
  if (sel instanceof NodeSelection && names.includes(sel.node.type.name)) return { pos: sel.from, node: sel.node, depth: sel.$from.depth + 1 };
  return ancestor(sel.$from, ...names);
}

const isEmptyParagraph = (n: PMNode) => n.type.name === "paragraph" && !n.content.size;

/** Where a block of `type` can go after the selection: the nearest level that accepts it. */
function insertPoint(sel: Selection, type: NodeType): number | null {
  const $p = sel instanceof NodeSelection ? sel.$to : sel.$from;
  const start = sel instanceof NodeSelection ? $p.depth + 1 : $p.depth;
  for (let d = start; d >= 1; d -= 1) {
    const parent = $p.node(d - 1);
    const index = d > $p.depth ? $p.index(d - 1) : $p.indexAfter(d - 1);
    if (parent.canReplaceWith(index, index, type)) return d > $p.depth ? $p.pos : $p.after(d);
  }
  return null;
}

/** Replaces an empty paragraph at the caret, else inserts after the current block. Returns the node's position. */
export function placeBlock(tr: Transaction, node: PMNode): number | null {
  const { $from, empty } = tr.selection;
  const d = $from.depth;
  if (empty && d > 0 && isEmptyParagraph($from.parent) && $from.node(d - 1).canReplaceWith($from.index(d - 1), $from.index(d - 1) + 1, node.type)) {
    const at = $from.before(d);
    tr.replaceWith(at, $from.after(d), node);
    return at;
  }
  const at = insertPoint(tr.selection, node.type);
  if (at === null) return null;
  tr.insert(at, node);
  return at;
}

/** Caret into the first text position inside the node at `at`. */
const caretInside = (tr: Transaction, at: number) => tr.setSelection(TextSelection.near(tr.doc.resolve(at + 1), 1));

/** Caret after an atom; adds an empty paragraph when nothing editable follows it. */
function caretAfter(tr: Transaction, at: number) {
  const end = at + tr.doc.nodeAt(at)!.nodeSize;
  const next = tr.doc.resolve(end).nodeAfter;
  if (!next?.isTextblock) tr.insert(end, tr.doc.type.schema.nodes.paragraph!.create());
  return tr.setSelection(TextSelection.create(tr.doc, end + 1));
}

function insertAtom(tr: Transaction, node: PMNode, dispatch: unknown): boolean {
  const at = placeBlock(tr, node);
  if (at === null) return false;
  if (dispatch) caretAfter(tr, at);
  return true;
}

function insertWithCaret(tr: Transaction, node: PMNode, caretOffset?: number): boolean {
  const at = placeBlock(tr, node);
  if (at === null) return false;
  if (caretOffset === undefined) caretInside(tr, at);
  else tr.setSelection(TextSelection.create(tr.doc, at + 1 + caretOffset));
  return true;
}

/** Columns go only at the top level: they replace an empty top-level paragraph or follow the top-level block. */
export function insertColumns(tr: Transaction, n: 2 | 3): boolean {
  const { schema } = tr.doc.type;
  const cols = Array.from({ length: n }, () => schema.nodes.column!.create({ width: null }, schema.nodes.paragraph!.create()));
  const node = schema.nodes.columns!.create(null, cols);
  const { $from } = tr.selection;
  const top = $from.depth ? $from.node(1) : tr.selection instanceof NodeSelection ? $from.nodeAfter : null;
  const start = $from.depth ? $from.before(1) : $from.pos;
  const replace = !!top && $from.depth === 1 && isEmptyParagraph(top);
  const at = !top || replace ? start : start + top.nodeSize;
  if (replace) tr.replaceWith(start, start + top!.nodeSize, node);
  else tr.insert(at, node);
  tr.setSelection(TextSelection.create(tr.doc, at + 3));
  return true;
}

/** Turns the paragraph at the caret into a one-item decision list (same text, same caret offset). */
function paragraphToDecision(tr: Transaction): boolean {
  const { $from } = tr.selection;
  const { schema } = tr.doc.type;
  const d = $from.depth;
  if (d < 1 || $from.parent.type.name !== "paragraph") return false;
  const parent = $from.node(d - 1);
  const index = $from.index(d - 1);
  if (!parent.canReplaceWith(index, index + 1, schema.nodes.decisionList!)) return false;
  const item = schema.nodes.decisionItem!.create({ state: "decided" }, $from.parent.content);
  const offset = $from.parentOffset;
  const at = $from.before(d);
  tr.replaceWith(at, $from.after(d), schema.nodes.decisionList!.create(null, item));
  tr.setSelection(TextSelection.create(tr.doc, at + 2 + offset));
  return true;
}

/** Unwraps a panel or expand (its blocks take its place; positions inside map through). */
export function unwrapBlock(tr: Transaction, pos: number): Transaction {
  const node = tr.doc.nodeAt(pos);
  if (!node) return tr;
  const range = tr.doc.resolve(pos + 1).blockRange(tr.doc.resolve(pos + node.nodeSize - 1));
  const target = range ? liftTarget(range) : null;
  if (range && target !== null && target !== undefined) return tr.lift(range, target);
  return tr.replaceWith(pos, pos + node.nodeSize, node.content);
}

function wrapOrInsert(state: EditorState, tr: Transaction, name: string, attrs: Record<string, unknown>, wrap: () => boolean): boolean {
  if (wrap()) return true;
  const { schema } = state;
  return insertWithCaret(tr, schema.nodes[name]!.create(attrs, schema.nodes.paragraph!.create()));
}

const DIAGRAM_TEMPLATE = "flowchart LR\n  A[Start] --> B[Done]";

export const RichCommands = Extension.create({
  name: "osRich",
  addCommands() {
    const editor = this.editor;
    return {
      osInsertPanel:
        (kind = "info") =>
        ({ state, tr, dispatch, commands }) => {
          const hit = around(state.selection, "panel");
          if (hit) {
            if (dispatch) tr.setNodeMarkup(hit.pos, undefined, { ...hit.node.attrs, kind });
            return true;
          }
          return wrapOrInsert(state, tr, "panel", { kind }, () => commands.wrapIn("panel", { kind }));
        },
      osInsertExpand:
        () =>
        ({ state, tr, commands }) =>
          wrapOrInsert(state, tr, "expand", {}, () => commands.wrapIn("expand")),
      osInsertColumns:
        (n = 2) =>
        ({ tr }) =>
          insertColumns(tr, n === 3 ? 3 : 2),
      osInsertToc:
        () =>
        ({ state, tr, dispatch }) =>
          insertAtom(tr, state.schema.nodes.toc!.create(), dispatch),
      osInsertChildPages:
        () =>
        ({ state, tr, dispatch }) =>
          insertAtom(tr, state.schema.nodes.childPages!.create({ pageId: null, depth: 1 }), dispatch),
      osInsertInclude:
        (pageId, targetBlockId = null) =>
        ({ state, tr, dispatch }) => {
          if (pageId) return insertAtom(tr, state.schema.nodes.include!.create({ pageId, targetBlockId }), dispatch);
          const ui = richUi(editor);
          return dispatch ? !!ui?.openIncludePicker() : !!ui;
        },
      osInsertMathBlock:
        () =>
        ({ state, tr }) =>
          !!around(state.selection, "mathBlock") || insertWithCaret(tr, state.schema.nodes.mathBlock!.create()),
      osInsertDiagram:
        () =>
        ({ state, tr }) =>
          !!around(state.selection, "diagram") || insertWithCaret(tr, state.schema.nodes.diagram!.create({ kind: "mermaid" }, state.schema.text(DIAGRAM_TEMPLATE)), DIAGRAM_TEMPLATE.length),
      osInsertCodeBlock:
        (language) =>
        ({ state, tr, dispatch, commands }) => {
          const lang = canonicalLanguage(language);
          const hit = around(state.selection, "codeBlock");
          if (hit) {
            if (dispatch && language !== undefined) tr.setNodeMarkup(hit.pos, undefined, { ...hit.node.attrs, language: lang });
            return true;
          }
          if (state.selection.$from.parent.type.name === "paragraph" && commands.setNode("codeBlock", { language: lang })) return true;
          return insertWithCaret(tr, state.schema.nodes.codeBlock!.create({ language: lang }));
        },
      osInsertDecision:
        () =>
        ({ state, tr }) => {
          if (around(state.selection, "decisionItem")) return true;
          if (paragraphToDecision(tr)) return true;
          const { schema } = state;
          return insertWithCaret(tr, schema.nodes.decisionList!.create(null, schema.nodes.decisionItem!.create({ state: "decided" })));
        },
    };
  },
});
