// The inline feature's ProseMirror side: popover state, clicks on atoms, atom keys (Backspace/Delete/Enter,
// the passive date picker's arrows), input rules and plain-text serialisation of every inline atom.
import { Extension, type Editor } from "@tiptap/core";
import { NodeSelection, Plugin } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import { applyPop, currentPop, openPop, popKey, type Pop, type PopAt, type PopKind } from "./state";
import { dateRule, emojiRule, mathRule } from "./rules";
import { moveDay, todayIso, weekStartOf } from "./dates";
import { formatDate } from "../../../views/inline";
import { peek } from "../../../views/cache";

type Attrs = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : "");

function pageTitle(a: Attrs): string {
  const e = peek<{ title?: string }>(`page:${str(a.pageId)}`);
  return e?.state === "done" && e.value?.title ? e.value.title : "page";
}

/** What the chip shows: the person its id resolved to (views/inline.tsx), else the stored label. */
function personName(a: Attrs): string {
  const e = peek<{ name?: string } | null>(`person:${str(a.id)}`);
  const name = a.id && e?.state === "done" ? e.value?.name : "";
  return name || str(a.label);
}

/** `editor.getText()` and text/plain clipboard for each atom. */
const TEXT: Record<string, (a: Attrs) => string> = {
  mention: (a) => `@${personName(a) || "someone"}`,
  pageLink: (a) => pageTitle(a),
  entityLink: (a) => str(a.label) || str(a.id),
  date: (a) => formatDate(str(a.date) || null),
  status: (a) => (str(a.text) ? `[${str(a.text)}]` : ""),
  emoji: (a) => str(a.char),
  math: (a) => `$${str(a.latex)}$`,
};

export const INLINE_ATOMS = new Set(Object.keys(TEXT));
const CLICK: Record<string, PopKind> = { mention: "person", date: "date", status: "status", math: "math" };
const OPEN_ON_ENTER = new Set(["date", "status", "math", "mention"]);
const FOLLOW_ON_ENTER = new Set(["pageLink", "entityLink"]);

function clickAtom(editor: Editor, node: PMNode, pos: number, event: MouseEvent): boolean {
  const kind = CLICK[node.type.name];
  if (!kind || event.button !== 0 || event.shiftKey || event.metaKey || event.ctrlKey) return false;
  if (kind !== "person" && !editor.isEditable) return false;
  editor.view.dispatch(openPop(editor.state.tr, { kind }, pos));
  return true;
}

/** Backspace/Delete next to an atom removes it as one unit (native contenteditable deletion is unreliable). */
function deleteAtom(editor: Editor, view: EditorView, back: boolean): boolean {
  const sel = view.state.selection;
  if (!sel.empty || !editor.isEditable) return false;
  const node = back ? sel.$from.nodeBefore : sel.$from.nodeAfter;
  if (!node || !INLINE_ATOMS.has(node.type.name)) return false;
  if (back && editor.commands.undoInputRule()) return true;
  const from = back ? sel.from - node.nodeSize : sel.from;
  view.dispatch(view.state.tr.delete(from, from + node.nodeSize).scrollIntoView());
  return true;
}

const modifierOnly = (e: KeyboardEvent) => ["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn"].includes(e.key);

/** The date a key moves the passive picker to (no modifiers but Shift, which makes PageUp/PageDown a year). */
function passiveMove(at: PopAt, e: KeyboardEvent): string | null {
  if (e.metaKey || e.ctrlKey || e.altKey) return null;
  return moveDay(e.key, str(at.node?.attrs.date) || todayIso(), e.shiftKey, weekStartOf(), false);
}

function passiveDateKey(view: EditorView, at: PopAt, e: KeyboardEvent): boolean {
  const next = passiveMove(at, e);
  if (next) view.dispatch(view.state.tr.setNodeAttribute(at.pos, "date", next));
  else if (e.key === "Tab" && !e.shiftKey) view.dispatch(openPop(view.state.tr, { kind: "date", isNew: at.isNew }, at.pos));
  else if (e.key === "Enter" || e.key === "Escape") view.dispatch(view.state.tr.setMeta(popKey, null));
  else {
    if (!modifierOnly(e)) view.dispatch(view.state.tr.setMeta(popKey, null));
    return false;
  }
  return true;
}

/** Enter on a selected page or record link follows it, as a click does (the view's own handler decides how). */
function follow(view: EditorView, pos: number): boolean {
  const dom = view.nodeDOM(pos);
  const a = dom instanceof HTMLElement ? dom.querySelector("a") : null;
  a?.click();
  return !!a;
}

function openSelected(editor: Editor, view: EditorView): boolean {
  const sel = view.state.selection;
  if (!(sel instanceof NodeSelection)) return false;
  if (FOLLOW_ON_ENTER.has(sel.node.type.name)) return follow(view, sel.from);
  if (!OPEN_ON_ENTER.has(sel.node.type.name) || !editor.isEditable) return false;
  view.dispatch(openPop(view.state.tr, { kind: CLICK[sel.node.type.name]! }, sel.from));
  return true;
}

function keyDown(editor: Editor, view: EditorView, e: KeyboardEvent): boolean {
  const at = currentPop(view.state);
  if (at?.passive) return passiveDateKey(view, at, e);
  const plain = !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
  if (plain && (e.key === "Backspace" || e.key === "Delete")) return deleteAtom(editor, view, e.key === "Backspace");
  if (plain && e.key === "Enter") return openSelected(editor, view);
  return false;
}

export const InlineCore = Extension.create({
  name: "osInlineCore",
  priority: 200,
  extendNodeSchema(extension) {
    const text = TEXT[extension.name];
    return text ? { toText: ({ node }: { node: PMNode }) => text(node.attrs) } : {};
  },
  addInputRules() {
    return [dateRule(), mathRule(), emojiRule()];
  },
  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin<Pop | null>({
        key: popKey,
        state: { init: () => null, apply: (tr, prev, _old, next) => applyPop(tr, prev, next) },
        props: {
          handleClickOn: (_view, _pos, node, nodePos, event, direct) => direct && clickAtom(editor, node, nodePos, event),
          handleKeyDown: (view, event) => keyDown(editor, view, event),
        },
      }),
    ];
  },
});
