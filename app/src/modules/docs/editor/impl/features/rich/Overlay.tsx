// The rich feature's overlay: answers view requests (panel/code/include popovers, caret moves), shows the floating
// bar for the layout or atom around the selection, column resize handles, and keeps TOCs, expands and code live.
import { lazy, Suspense, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { Editor } from "@tiptap/core";
import { NodeSelection, TextSelection, type EditorState } from "@tiptap/pm/state";
import { expandState, outlineSignal } from "../../../views/blocks";
import { richAsk, type RichAsk } from "../../viewEdit";
import type { Anchor } from "../../../ui/Popover";
import { outlineOf } from "../../api";
import type { OverlayProps } from "../types";
import { ancestor } from "./commands";
import { kickHighlighting } from "./codeHighlight";
import { selectBeyond } from "./keys";
import { domPos, locateNode, useTransactions, type Located } from "./live";
import { registerRichUi } from "./ui";
import { FOCUS_WINDOW_MS, focusIsFree, focusWhenReady } from "../../../ui/focusWhenReady";

const loadChrome = () => import("./Chrome");
const Chrome = lazy(() => loadChrome().then((m) => ({ default: m.Chrome })));

export type Pop = { kind: "panel" | "code"; el: HTMLElement; getPos?: () => number | undefined } | { kind: "include"; anchor: Anchor; editPos?: number };
type SetPop = Dispatch<SetStateAction<Pop | null>>;

const ATOM_BARS = new Set(["toc", "childPages", "include"]);

/** The layout or atom whose floating bar shows: a selected toc/child pages/include, or the columns around the caret. */
export function barTarget(state: EditorState): Located | null {
  const sel = state.selection;
  if (sel instanceof NodeSelection) {
    if (ATOM_BARS.has(sel.node.type.name) || sel.node.type.name === "columns") return { pos: sel.from, node: sel.node };
  }
  const cols = ancestor(sel.$from, "columns");
  return cols ? { pos: cols.pos, node: cols.node } : null;
}

const posOf = (editor: Editor, a: RichAsk, type: string) => a.getPos?.() ?? domPos(editor.view, a.el, type);

function moveCaret(editor: Editor, a: RichAsk) {
  const type = a.kind === "editSource" ? (a.el.closest(".os-diagram") ? "diagram" : "mathBlock") : "expand";
  const t = locateNode(editor, posOf(editor, a, type), type);
  if (!t) return;
  if (a.kind === "expandBody") {
    // The body was display:none a moment ago: select once it has painted, or the browser drops the caret.
    requestAnimationFrame(() => placeCaret(editor, a, t));
    return;
  }
  placeCaret(editor, a, t);
}

function placeCaret(editor: Editor, a: RichAsk, t: Located) {
  const { state } = editor;
  if (a.kind === "editSource") editor.view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, t.pos + 1 + t.node.content.size)));
  else if (a.kind === "expandBody") editor.view.dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(t.pos + 1), 1)).scrollIntoView());
  else editor.view.dispatch(selectBeyond(state, t.pos + t.node.nodeSize, 1));
  editor.view.focus();
}

function answer(editor: Editor, a: RichAsk, setPop: SetPop) {
  if (a.kind === "panel" || a.kind === "code") return setPop({ kind: a.kind, el: a.el, getPos: a.getPos });
  if (a.kind !== "include") return moveCaret(editor, a);
  const pos = posOf(editor, a, "include");
  if (pos !== null && pos !== undefined) setPop({ kind: "include", anchor: a.el, editPos: pos });
}

function useAsk(editor: Editor, setPop: SetPop, on: boolean) {
  useEffect(() => {
    if (!on) return;
    return richAsk.listen((a) => {
      if (!editor.isEditable || a.el.closest(".ProseMirror") !== editor.view.dom) return false;
      answer(editor, a, setPop);
      return true;
    });
  }, [editor, setPop, on]);
}

/** Debounced outline check: tables of contents re-render only when headings actually change. */
function useOutlinePublisher(editor: Editor) {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let last = "";
    const check = () => {
      timer = null;
      if (!outlineSignal.watched()) return;
      const key = JSON.stringify(outlineOf(editor.state.doc));
      if (key === last) return;
      last = key;
      outlineSignal.bump();
    };
    const onTr = ({ transaction }: { transaction: { docChanged: boolean } }) => {
      if (transaction.docChanged && !timer) timer = setTimeout(check, 200);
    };
    check();
    editor.on("transaction", onTr);
    return () => {
      editor.off("transaction", onTr);
      if (timer) clearTimeout(timer);
    };
  }, [editor]);
}

/** An expand opens for this viewer when the caret goes inside it (undo, find, arrow keys). */
function useExpandAutoOpen(editor: Editor) {
  useEffect(() => {
    const open = () => {
      const { $from } = editor.state.selection;
      for (let d = $from.depth; d > 0; d -= 1) {
        const n = $from.node(d);
        if (n.type.name === "expand" && typeof n.attrs.blockId === "string") expandState.set(n.attrs.blockId, true);
      }
    };
    editor.on("selectionUpdate", open);
    return () => void editor.off("selectionUpdate", open);
  }, [editor]);
}

/** Highlighting (and the editing chrome chunk) load after first paint, when the browser is idle. */
function useHighlightKick(editor: Editor, editable: boolean) {
  useEffect(() => {
    const kick = () => {
      if (editor.isDestroyed) return;
      kickHighlighting(editor.view);
      if (editable) void loadChrome();
    };
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(kick, { timeout: 1500 });
      return () => window.cancelIdleCallback(id);
    }
    const id = setTimeout(kick, 250);
    return () => clearTimeout(id);
  }, [editor, editable]);
}

/** The columns under the pointer (handles show on hover as well as with the caret inside). */
function useHoverColumns(editor: Editor, on: boolean): [number | null, () => void] {
  const [pos, setPos] = useState<number | null>(null);
  useEffect(() => {
    if (!on) return;
    const dom = editor.view.dom;
    let last: Element | null = null;
    const move = (e: MouseEvent) => {
      const el = (e.target as Element | null)?.closest?.(".os-columns") ?? null;
      if (el === last) return;
      last = el;
      setPos(el instanceof HTMLElement ? domPos(editor.view, el, "columns") : null);
    };
    const leave = (e: MouseEvent) => {
      if ((e.relatedTarget as Element | null)?.closest?.(".os-col-handles")) return;
      last = null;
      setPos(null);
    };
    dom.addEventListener("mousemove", move, { passive: true });
    dom.addEventListener("mouseleave", leave);
    return () => {
      dom.removeEventListener("mousemove", move);
      dom.removeEventListener("mouseleave", leave);
    };
  }, [editor, on]);
  return [pos, () => setPos(null)];
}

function caretAnchor(editor: Editor): Anchor {
  return () => {
    const c = editor.view.coordsAtPos(editor.state.selection.from);
    return new DOMRect(c.left, c.top, 0, c.bottom - c.top);
  };
}

function useRegisterUi(editor: Editor, setPop: SetPop, setDismissed: (k: string | null) => void, barRef: RefObject<HTMLDivElement | null>) {
  useEffect(
    () =>
      registerRichUi(editor, {
        openIncludePicker(pos) {
          if (!editor.isEditable) return false;
          const el = pos === undefined ? null : editor.view.nodeDOM(pos);
          setPop({ kind: "include", anchor: el instanceof HTMLElement ? el : caretAnchor(editor), editPos: pos });
          return true;
        },
        focusBar() {
          if (!barTarget(editor.state)) return false;
          setDismissed(null);
          setPop(null);
          // The bar may still be loading (lazy chrome) or hidden while it is positioned: keep the request a moment.
          // oxlint-disable-next-line unicorn/consistent-function-scoping -- false positive: it reads barRef from this scope
          const bar = () => barRef.current?.querySelector<HTMLElement>("button");
          focusWhenReady(bar, () => focusIsFree(editor.view.dom, barRef.current), Date.now() + FOCUS_WINDOW_MS);
          return true;
        },
      }),
    [editor, setPop, setDismissed, barRef],
  );
}

/** The block bar's target, its dismiss key, and the bar actually shown (none while dismissed or a popover is open). */
function barState(state: EditorState, dismissed: string | null, pop: Pop | null) {
  const bar = barTarget(state);
  const barKey = bar ? `${bar.node.type.name}:${bar.pos}` : null;
  const shownBar = bar && barKey !== dismissed && !pop ? bar : null;
  return { bar, barKey, shownBar };
}

export function RichOverlay({ editor, ctx, visible }: OverlayProps) {
  useTransactions(editor);
  useOutlinePublisher(editor);
  useExpandAutoOpen(editor);
  const editable = visible && editor.isEditable && !ctx.readOnly();
  useHighlightKick(editor, editable);
  const [pop, setPop] = useState<Pop | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [hover, clearHover] = useHoverColumns(editor, editable);
  // oxlint-disable-next-line react/refs -- a stable callback made once
  const close = useRef(() => setPop(null)).current;
  useAsk(editor, setPop, editable);
  useRegisterUi(editor, setPop, setDismissed, barRef);
  if (!editable) return null;
  const { bar, barKey, shownBar } = barState(editor.state, dismissed, pop);
  const cols = bar?.node.type.name === "columns" ? bar : locateNode(editor, hover, "columns");
  if (!shownBar && !cols && !pop) return null;
  const onDismiss = () => (setDismissed(barKey), editor.view.focus());
  return (
    <Suspense fallback={null}>
      <Chrome editor={editor} ctx={ctx} bar={shownBar} barRef={barRef} onDismiss={onDismiss} cols={cols} clearHover={clearHover} pop={pop} setPop={setPop} close={close} />
    </Suspense>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
