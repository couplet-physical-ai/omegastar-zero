// Keyboard behaviour for rich blocks: markdown-style input rules, leaving/entering math and diagram sources,
// decision lists, unwrapping an empty expand, and Mod-Alt-o for the options of the block around the caret.
import { Extension, textblockTypeInputRule, wrappingInputRule, type Editor } from "@tiptap/core";
import { NodeSelection, Selection, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { richAsk, type RichAskKind } from "../../viewEdit";
import { ancestor, around, unwrapBlock, type Found } from "./commands";
import { richUi } from "./ui";

type Dispatch = ((tr: Transaction) => void) | undefined;

/** Bindings shown in tooltips and the shortcut sheet. */
export const RICH_KEYS = { options: "Mod-Alt-o", toggleDecision: "Mod-Enter", leaveSource: "Escape" } as const;

export const PANEL_RULE = /^:::(info|note|tip|warning|error|success)?\s$/i;
export const EXPAND_RULE = /^>>\s$/;
export const MATH_RULE = /^\$\$\s$/;

const SOURCE = ["mathBlock", "diagram"];

/** A caret at the first text position beyond `edge` (adds a paragraph there when nothing editable follows). */
export function selectBeyond(state: EditorState, edge: number, dir: 1 | -1): Transaction {
  const tr = state.tr;
  let sel = Selection.findFrom(tr.doc.resolve(edge), dir, true);
  if (!sel) {
    tr.insert(edge, state.schema.nodes.paragraph!.create());
    sel = TextSelection.create(tr.doc, edge + 1);
  }
  return tr.setSelection(sel).scrollIntoView();
}

/** Moves the caret out of a math/diagram source (forward or back). */
export function leaveSource(state: EditorState, dispatch: Dispatch, dir: 1 | -1): boolean {
  const hit = ancestor(state.selection.$from, ...SOURCE);
  if (!hit) return false;
  if (dispatch) dispatch(selectBeyond(state, dir > 0 ? hit.pos + hit.node.nodeSize : hit.pos, dir));
  return true;
}

/** The math/diagram node right before or after the caret's textblock. */
function sourceNeighbour(state: EditorState, dir: 1 | -1): { pos: number; size: number } | null {
  const { $from } = state.selection;
  if (!$from.parent.isTextblock || $from.depth < 1) return null;
  const at = dir > 0 ? $from.after() : $from.before();
  const $at = state.doc.resolve(at);
  const node = dir > 0 ? $at.nodeAfter : $at.nodeBefore;
  if (!node || !SOURCE.includes(node.type.name)) return null;
  return { pos: dir > 0 ? at : at - node.nodeSize, size: node.nodeSize };
}

/** Puts the caret into the adjacent math/diagram source (start when moving forward, end when moving back). */
export function enterSource(state: EditorState, dispatch: Dispatch, dir: 1 | -1): boolean {
  const n = sourceNeighbour(state, dir);
  if (!n) return false;
  if (dispatch) dispatch(state.tr.setSelection(TextSelection.create(state.doc, dir > 0 ? n.pos + 1 : n.pos + n.size - 1)).scrollIntoView());
  return true;
}

function atEdge(state: EditorState, dir: 1 | -1): boolean {
  const { $from, empty } = state.selection;
  return empty && (dir > 0 ? $from.parentOffset === $from.parent.content.size : $from.parentOffset === 0);
}

function horizontal(editor: Editor, dir: 1 | -1): boolean {
  const { state, view } = editor;
  if (!atEdge(state, dir)) return false;
  const inside = !!ancestor(state.selection.$from, ...SOURCE);
  return inside ? leaveSource(state, view.dispatch, dir) : enterSource(state, view.dispatch, dir);
}

function vertical(editor: Editor, dir: 1 | -1): boolean {
  const { state, view } = editor;
  if (!state.selection.empty || !view.endOfTextblock(dir > 0 ? "down" : "up")) return false;
  const inside = !!ancestor(state.selection.$from, ...SOURCE);
  return inside ? leaveSource(state, view.dispatch, dir) : enterSource(state, view.dispatch, dir);
}

/** Backspace at the start of an expand whose body is one empty paragraph: the expand goes, the paragraph stays. */
export function unwrapEmptyExpand(state: EditorState, dispatch: Dispatch): boolean {
  const { $from, empty } = state.selection;
  if (!empty || $from.parentOffset !== 0 || $from.depth < 2) return false;
  const exp = $from.node($from.depth - 1);
  if (exp.type.name !== "expand" || exp.childCount !== 1 || $from.parent.content.size) return false;
  if (dispatch) dispatch(unwrapBlock(state.tr, $from.before($from.depth - 1)));
  return true;
}

/** Enter on an empty item, or Backspace at the start of the first item, leaves the list. */
function exitsDecision(state: EditorState, mode: "enter" | "backspace"): boolean {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type.name !== "decisionItem") return false;
  if (mode === "enter") return !$from.parent.content.size;
  return $from.parentOffset === 0 && $from.index($from.depth - 1) === 0;
}

/** Leaves a decision list: the item becomes a paragraph between the items before and after it. */
export function exitDecision(state: EditorState, dispatch: Dispatch, mode: "enter" | "backspace"): boolean {
  if (!exitsDecision(state, mode)) return false;
  if (!dispatch) return true;
  const { $from } = state.selection;
  const d = $from.depth;
  const { schema } = state;
  const list = $from.node(d - 1);
  const items = list.content;
  const before = items.cut(0, $from.before(d) - $from.start(d - 1));
  const after = items.cut($from.after(d) - $from.start(d - 1));
  const parts = [
    ...(before.size ? [list.type.create(list.attrs, before)] : []),
    schema.nodes.paragraph!.create(null, $from.parent.content),
    ...(after.size ? [list.type.create({ ...list.attrs, blockId: null }, after)] : []),
  ];
  const at = $from.before(d - 1);
  const tr = state.tr.replaceWith(at, at + list.nodeSize, parts);
  dispatch(tr.setSelection(TextSelection.create(tr.doc, at + (before.size ? parts[0]!.nodeSize : 0) + 1)).scrollIntoView());
  return true;
}

/** Enter inside a decision with text: a new decision after it (items are isolating, so splitBlock refuses). */
export function splitDecision(state: EditorState, dispatch: Dispatch): boolean {
  const { $from } = state.selection;
  if ($from.parent.type.name !== "decisionItem") return false;
  if (!dispatch) return true;
  const tr = state.tr.deleteSelection();
  const $p = tr.selection.$from;
  const item = $p.parent;
  const at = $p.before();
  const first = item.type.create(item.attrs, item.content.cut(0, $p.parentOffset));
  const second = item.type.create({ ...item.attrs, blockId: null }, item.content.cut($p.parentOffset));
  tr.replaceWith(at, $p.after(), [first, second]);
  dispatch(tr.setSelection(TextSelection.create(tr.doc, at + first.nodeSize + 1)).scrollIntoView());
  return true;
}

/** Backspace at the start of a later decision: its text joins the end of the one before. */
export function joinDecisionBackward(state: EditorState, dispatch: Dispatch): boolean {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type.name !== "decisionItem" || $from.parentOffset !== 0) return false;
  const index = $from.index($from.depth - 1);
  if (index === 0) return false;
  if (!dispatch) return true;
  const join = $from.before() - 1;
  const tr = state.tr.delete(join, $from.before() + 1);
  dispatch(tr.setSelection(TextSelection.create(tr.doc, join)).scrollIntoView());
  return true;
}

/** Mod-Enter in a task item: done / not done (the checkbox has no keyboard stop inside the editor). */
export function toggleTask(state: EditorState, dispatch: Dispatch): boolean {
  const hit = ancestor(state.selection.$from, "taskItem");
  if (!hit) return false;
  if (dispatch) dispatch(state.tr.setNodeMarkup(hit.pos, undefined, { ...hit.node.attrs, checked: !hit.node.attrs.checked }));
  return true;
}

/** Enter on a selected math block or diagram puts the caret in its source (as the arrows do from a neighbour). */
export function enterSelectedSource(state: EditorState, dispatch: Dispatch): boolean {
  const sel = state.selection;
  if (!(sel instanceof NodeSelection) || !SOURCE.includes(sel.node.type.name)) return false;
  if (dispatch) dispatch(state.tr.setSelection(TextSelection.create(state.doc, sel.from + 1)).scrollIntoView());
  return true;
}

export function toggleDecision(state: EditorState, dispatch: Dispatch): boolean {
  const hit = ancestor(state.selection.$from, "decisionItem");
  if (!hit) return false;
  const next = hit.node.attrs.state === "undecided" ? "decided" : "undecided";
  if (dispatch) dispatch(state.tr.setNodeMarkup(hit.pos, undefined, { ...hit.node.attrs, state: next }));
  return true;
}

const ASK_TARGET: Record<string, [RichAskKind, string]> = { codeBlock: ["code", ".os-code-title"], panel: ["panel", ".os-panel-head"] };

function askFor(editor: Editor, hit: Found): boolean {
  const target = ASK_TARGET[hit.node.type.name];
  const dom = editor.view.nodeDOM(hit.pos);
  const el = dom instanceof HTMLElement ? dom.querySelector<HTMLElement>(target![1]) : null;
  return !!el && richAsk.emit({ kind: target![0], el });
}

/** Mod-Alt-o: the options of the innermost rich block around the caret (picker, popover or floating bar). */
export function openOptions(editor: Editor): boolean {
  if (!editor.isEditable) return false;
  const hit = around(editor.state.selection, "codeBlock", "panel", "columns", "toc", "childPages", "include");
  if (!hit) return false;
  if (ASK_TARGET[hit.node.type.name]) return askFor(editor, hit);
  return richUi(editor)?.focusBar() ?? false;
}

function backspace(e: Editor): boolean {
  const { state, view } = e;
  return unwrapEmptyExpand(state, view.dispatch) || exitDecision(state, view.dispatch, "backspace") || joinDecisionBackward(state, view.dispatch);
}

export function richKeys(readOnly: () => boolean) {
  const editing = (fn: (editor: Editor) => boolean) => ({ editor }: { editor: Editor }) => !readOnly() && editor.isEditable && fn(editor);
  return Extension.create({
    name: "osRichKeys",
    priority: 120,
    addKeyboardShortcuts() {
      return {
        [RICH_KEYS.options]: editing(openOptions),
        [RICH_KEYS.toggleDecision]: editing((e) => toggleDecision(e.state, e.view.dispatch) || toggleTask(e.state, e.view.dispatch)),
        [RICH_KEYS.leaveSource]: editing((e) => leaveSource(e.state, e.view.dispatch, 1)),
        Enter: editing((e) => enterSelectedSource(e.state, e.view.dispatch) || exitDecision(e.state, e.view.dispatch, "enter") || splitDecision(e.state, e.view.dispatch)),
        Backspace: editing(backspace),
        ArrowRight: editing((e) => horizontal(e, 1)),
        ArrowLeft: editing((e) => horizontal(e, -1)),
        ArrowDown: editing((e) => vertical(e, 1)),
        ArrowUp: editing((e) => vertical(e, -1)),
      };
    },
    addInputRules() {
      const { nodes } = this.editor.schema;
      const separate = () => false;
      return [
        wrappingInputRule({ find: PANEL_RULE, type: nodes.panel!, getAttributes: (m) => ({ kind: (m[1] ?? "info").toLowerCase() }), joinPredicate: separate }),
        wrappingInputRule({ find: EXPAND_RULE, type: nodes.expand!, joinPredicate: separate }),
        textblockTypeInputRule({ find: MATH_RULE, type: nodes.mathBlock! }),
      ];
    },
  });
}
