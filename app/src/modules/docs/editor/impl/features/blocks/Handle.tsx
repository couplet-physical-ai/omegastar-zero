// Gutter handle: "+" (insert below, opens the slash menu) and a six-dot grip (drag to move, click for the block
// menu). Absolutely positioned inside .os-doc, so it scrolls with the page and never shifts content.
import { Suspense, forwardRef, lazy, useCallback, useEffect, useImperativeHandle, useRef, useState, type DragEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import type { Editor } from "@tiptap/core";
import { NodeSelection, Selection, type Transaction } from "@tiptap/pm/state";
import { Check, GripVertical, Plus, X } from "lucide-react";
import { Popover } from "../../../ui/Popover";
import { keyLabel } from "../../../ui/keys";
import { shortcut } from "../../../ui/shortcuts";
import type { FeatureCtx } from "../types";
import { copyText } from "../../../clipboard";
import { blockIdOf, firstTextblock, selectionTarget, targetAtCoords, targetAtPos, type BlockRef } from "./target";
import { markTarget } from "./targetDeco";
import { viewDom } from "./useEditorState";

// The menu loads when a handle first shows, so the first click opens it at once.
const loadMenu = () => import("./BlockMenu");
const BlockMenu = lazy(() => loadMenu().then((m) => ({ default: m.BlockMenu })));

const HANDLE_W = 44;
const HANDLE_H = 24;
const GAP = 4;
const TOAST_MS = 1600;
const ITEMS = new Set(["listItem", "taskItem", "decisionItem"]);

interface Shown {
  ref: BlockRef;
  top: number;
  left: number;
  menu: boolean;
}

export interface HandleApi {
  /** Opens the block menu for the selection's block (Alt-Enter); false when there is none. */
  openMenuAtSelection(): boolean;
}

/** Handle position inside `host`, centred on the block's first line. */
function measure(editor: Editor, host: HTMLElement, ref: BlockRef): { top: number; left: number } | null {
  const dom = editor.view.nodeDOM(ref.pos);
  if (!(dom instanceof HTMLElement)) return null;
  const r = dom.getBoundingClientRect();
  const h = host.getBoundingClientRect();
  const own = ref.node.type.name === "listItem" && dom.parentElement ? dom.parentElement.getBoundingClientRect().left : r.left;
  // Never left of the text column (a numbered table hangs its row numbers into the gutter).
  const left = Math.max(own, editor.view.dom.getBoundingClientRect().left);
  let cy = r.top + Math.min(r.height / 2, 14);
  const tb = firstTextblock(ref);
  try {
    const c = tb === null ? null : editor.view.coordsAtPos(tb + 1);
    if (c && c.top - r.top < 48) cy = (c.top + c.bottom) / 2;
  } catch {
    // Node views without a mapped content position keep the box-based centre.
  }
  return { top: Math.round(cy - h.top - HANDLE_H / 2), left: Math.round(left - h.left - HANDLE_W - GAP) };
}

/** Read-only pages: the reader's DOM selection (the editor state does not follow it while not editable). */
function domSelectionPos(editor: Editor): number | null {
  const sel = document.getSelection();
  if (!sel?.anchorNode || !editor.view.dom.contains(sel.anchorNode)) return null;
  try {
    return editor.view.posAtDOM(sel.anchorNode, sel.anchorOffset);
  } catch {
    return null;
  }
}

/** Types `text` at the caret the way a keystroke does (input rules and the slash menu's typed-"/" check see it). */
function typeText(editor: Editor, text: string): void {
  const { view } = editor;
  const { from, to } = view.state.selection;
  const deflt = () => view.state.tr.insertText(text, from, to);
  if (!view.someProp("handleTextInput", (f) => f(view, from, to, text, deflt))) view.dispatch(deflt());
}

/** "/" in a new block after `ref` (or in `ref` itself when it is an empty paragraph), so the slash menu opens. */
function insertSlash(editor: Editor, ref: BlockRef, above: boolean): void {
  const { schema } = editor.state;
  const tr = editor.state.tr;
  const name = ref.node.type.name;
  if (name === "paragraph" && ref.node.content.size === 0) {
    tr.setSelection(Selection.near(tr.doc.resolve(ref.pos + 1)));
  } else {
    const block = ITEMS.has(name) ? schema.nodes[name]!.createAndFill()! : schema.nodes.paragraph!.create();
    const at = above ? ref.pos : ref.pos + ref.node.nodeSize;
    tr.insert(at, block);
    tr.setSelection(Selection.near(tr.doc.resolve(at + 1)));
  }
  editor.view.dispatch(tr.scrollIntoView());
  editor.view.focus();
  typeText(editor, "/");
}

function useHover(editor: Editor, host: HTMLElement, locked: () => boolean, onTarget: (ref: BlockRef | null) => void, handleEl: () => HTMLElement | null) {
  useEffect(() => {
    const dom = viewDom(editor);
    if (!dom) return;
    let frame = 0;
    let last: { x: number; y: number } | null = null;
    const run = () => {
      frame = 0;
      if (!last || locked() || !editor.isEditable || editor.isDestroyed) return;
      onTarget(targetAtCoords(editor.view, last.x, last.y));
    };
    const aim = (e: PointerEvent) => {
      if (handleEl()?.contains(e.target as Node)) return;
      last = { x: e.clientX, y: e.clientY };
      if (!frame) frame = requestAnimationFrame(run);
    };
    // Touch has no hover: a tap into a block shows its handle (a scroll ends in pointercancel, not pointerup).
    const onMove = (e: PointerEvent) => e.pointerType !== "touch" && aim(e);
    const onTap = (e: PointerEvent) => e.pointerType === "touch" && aim(e);
    const onLeave = (e: PointerEvent) => e.pointerType !== "touch" && !locked() && onTarget(null);
    const typing = (e: KeyboardEvent) => !e.defaultPrevented && !e.metaKey && !e.ctrlKey && !e.altKey && !["Shift", "Control", "Alt", "Meta"].includes(e.key);
    const onKey = (e: KeyboardEvent) => !locked() && typing(e) && onTarget(null);
    host.addEventListener("pointermove", onMove, { passive: true });
    host.addEventListener("pointerup", onTap, { passive: true });
    host.addEventListener("pointerleave", onLeave);
    dom.addEventListener("keydown", onKey);
    return () => {
      host.removeEventListener("pointermove", onMove);
      host.removeEventListener("pointerup", onTap);
      host.removeEventListener("pointerleave", onLeave);
      dom.removeEventListener("keydown", onKey);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [editor, host, locked, onTarget, handleEl]);
}

export interface HandleProps {
  editor: Editor;
  ctx: FeatureCtx;
  host: HTMLElement;
}

export const BlockHandle = forwardRef<HandleApi, HandleProps>(function BlockHandle({ editor, ctx, host }, api) {
  const [shown, setShown] = useState<Shown | null>(null);
  const [toast, setToast] = useState<{ ok: boolean; rect: DOMRect } | null>(null);
  const cur = useRef<Shown | null>(null);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  cur.current = shown;
  const dragging = useRef(false);
  const wrap = useRef<HTMLDivElement>(null);
  const grip = useRef<HTMLButtonElement>(null);
  const locked = useCallback(() => dragging.current || !!cur.current?.menu, []);
  const handleEl = useCallback(() => wrap.current, []);

  const show = useCallback(
    (ref: BlockRef | null, menu = false) => {
      const box = ref ? measure(editor, host, ref) : null;
      if (!ref || !box) return setShown(null);
      void loadMenu();
      setShown((prev) => (prev && !menu && prev.ref.pos === ref.pos && prev.ref.node === ref.node && prev.top === box.top ? prev : { ref, ...box, menu }));
    },
    [editor, host],
  );
  useHover(editor, host, locked, show, handleEl);

  useEffect(() => {
    let frame = 0;
    const onTr = ({ transaction }: { transaction: Transaction }) => {
      const s = cur.current;
      if (!s || !transaction.docChanged) return;
      const m = transaction.mapping.mapResult(s.ref.pos, 1);
      const node = m.deleted ? null : editor.state.doc.nodeAt(m.pos);
      if (!node || node.type !== s.ref.node.type) return setShown(null);
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const box = measure(editor, host, { pos: m.pos, node });
        setShown((prev) => (prev && box ? { ...prev, ref: { pos: m.pos, node }, ...box } : null));
      });
    };
    editor.on("transaction", onTr);
    return () => {
      editor.off("transaction", onTr);
      cancelAnimationFrame(frame);
    };
  }, [editor, host]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), TOAST_MS);
    return () => clearTimeout(t);
  }, [toast]);

  const openMenu = useCallback(
    (ref: BlockRef) => {
      const box = measure(editor, host, ref);
      if (!box) return false;
      setShown({ ref, ...box, menu: true });
      markTarget(editor, { pos: ref.pos, cls: "is-menu" });
      return true;
    },
    [editor, host],
  );
  useImperativeHandle(api, () => ({ openMenuAtSelection: () => {
    const pos = editor.isEditable ? null : domSelectionPos(editor);
    const ref = pos === null ? selectionTarget(editor.state) : targetAtPos(editor.state.doc, pos);
    return ref ? openMenu(ref) : false;
  } }), [editor, openMenu]);

  const closeMenu = (focusEditor: boolean) => {
    setShown((prev) => (prev ? { ...prev, menu: false } : null));
    markTarget(editor, null);
    if (focusEditor) editor.commands.focus();
  };
  const copyLink = async () => {
    const s = cur.current;
    const rect = grip.current?.getBoundingClientRect() ?? anchorRect(host, s);
    const id = s ? blockIdOf(editor.state.doc, s.ref) : null;
    closeMenu(true);
    const ok = !!id && (await copyText(ctx.services.linkToBlock(id)));
    setToast({ ok, rect });
  };

  const onDragStart = (e: DragEvent<HTMLButtonElement>) => {
    const s = cur.current;
    if (!s) return;
    const { view } = editor;
    const sel = NodeSelection.create(view.state.doc, s.ref.pos);
    const slice = sel.content();
    const out = view.serializeForClipboard(slice);
    e.dataTransfer.clearData();
    e.dataTransfer.setData("text/html", out.dom.innerHTML);
    e.dataTransfer.setData("text/plain", out.text);
    e.dataTransfer.effectAllowed = "copyMove";
    const el = view.nodeDOM(s.ref.pos);
    if (el instanceof HTMLElement) e.dataTransfer.setDragImage(el, 0, HANDLE_H / 2);
    // oxlint-disable-next-line react/immutability -- ProseMirror reads view.dragging; its own drag code sets it the same way
    view.dragging = { slice, move: true, node: sel } as typeof view.dragging;
    dragging.current = true;
    markTarget(editor, { pos: s.ref.pos, cls: "is-dragging" });
  };
  const onDragEnd = () => {
    // oxlint-disable-next-line react/immutability -- ProseMirror reads view.dragging; its own drag code sets it the same way
    editor.view.dragging = null;
    dragging.current = false;
    markTarget(editor, null);
    setShown(null);
  };
  const onPlus = (e: MouseEvent) => {
    const s = cur.current;
    if (s) insertSlash(editor, s.ref, e.altKey);
    setShown(null);
  };

  const menuAnchor = useCallback(() => grip.current?.getBoundingClientRect() ?? anchorRect(host, cur.current), [host]);
  const readOnly = !editor.isEditable;
  return (
    <>
      {shown && !readOnly
        ? createPortal(
            <div ref={wrap} className="os-blk-handle" style={{ top: shown.top, left: shown.left }} data-os-editor-layer="">
              <button type="button" className="os-blk-hbtn" tabIndex={-1} aria-label="Insert below" title="Insert below (Alt-click: above)" onMouseDown={(e) => e.preventDefault()} onClick={onPlus}>
                <Plus size={16} strokeWidth={1.75} aria-hidden />
              </button>
              <button
                ref={grip}
                type="button"
                className="os-blk-hbtn os-blk-grip"
                tabIndex={-1}
                draggable
                aria-label="Drag to move, click for block actions"
                aria-haspopup="menu"
                aria-expanded={shown.menu}
                title={`Drag to move · Click for actions (${keyLabel(shortcut("blockMenu")?.keys[0] ?? "Alt-Enter")})`}
                onClick={() => openMenu(shown.ref)}
                onDragStart={onDragStart}
                onDragEnd={onDragEnd}
              >
                <GripVertical size={16} strokeWidth={1.75} aria-hidden />
              </button>
            </div>,
            host,
          )
        : null}
      {shown?.menu ? (
        <Suspense fallback={null}>
          <BlockMenu editor={editor} target={shown.ref} anchor={menuAnchor} readOnly={readOnly} onClose={closeMenu} onCopyLink={() => void copyLink()} />
        </Suspense>
      ) : null}
      <Popover open={!!toast} anchor={toast ? () => toast.rect : null} placement="left" gap={8} className="os-blk-toast" role="status" label={toast?.ok ? "Link copied" : "Could not copy the link"} bar>
        {toast?.ok ? <Check size={14} strokeWidth={2} className="os-blk-ok" aria-hidden /> : <X size={14} strokeWidth={2} className="os-blk-bad" aria-hidden />}
        <span>{toast?.ok ? "Link copied" : "Could not copy the link"}</span>
      </Popover>
    </>
  );
});

/** Where the handle would be, in viewport coordinates (read-only has no handle to anchor to). */
function anchorRect(host: HTMLElement, s: Shown | null): DOMRect {
  const h = host.getBoundingClientRect();
  return new DOMRect(h.left + (s?.left ?? 0) + HANDLE_W - 20, h.top + (s?.top ?? 0), 20, HANDLE_H);
}
