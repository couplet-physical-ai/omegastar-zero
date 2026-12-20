// The selection bubble: after mouse-up or once a keyboard selection settles, over the live selection rect (fixed
// position, re-read on scroll). Bold … code, link, colour, highlight, and Comment when the app handles comments.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";
import { posToDOMRect, type Editor } from "@tiptap/core";
import { Check, Highlighter, Link, Link2, MessageSquarePlus } from "lucide-react";
import { Popover, type Anchor } from "../../../../ui/Popover";
import { blockIdAt } from "../../../api";
import type { FeatureCtx } from "../../types";
import { setHighlight, setTextColor, toggleHighlight } from "../actions";
import { formatStorage, type FormatStorage } from "../extension";
import { useFormat, type FormatState } from "../state";
import { ColorPicker, paletteVars, type ColorKind } from "../ui/ColorPicker";
import { MarkButton, MARK_BUTTONS } from "../ui/marks";
import { MenuButton } from "../ui/menus";
import { tipProps, TipLayer } from "../ui/tips";
import { shouldShowBubble } from "./rules";
import { COPY_FAILED, useCopyState } from "../../../../clipboard";

const SETTLE_MS = 300;

export const canComment = (ctx: FeatureCtx): boolean => !!ctx.canComment?.();

interface Range {
  from: number;
  to: number;
}

function useBubbleTriggers(editor: Editor, ctx: FeatureCtx, root: RefObject<HTMLElement | null>) {
  const [shown, setShown] = useState<Range | null>(null);
  const storage = formatStorage(editor);
  useEffect(() => {
    let pointerDown = false;
    let timer = 0;
    const env = () => ({ storage, canComment: canComment(ctx), pointerDown, ownFocus: !!root.current?.contains(document.activeElement) });
    const check = () => {
      const { from, to } = editor.state.selection;
      setShown(shouldShowBubble(editor, env()) ? { from, to } : null);
    };
    const schedule = (ms: number) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(check, ms);
    };
    const onSel = () => {
      const { from, to } = editor.state.selection;
      setShown((s) => (s && s.from === from && s.to === to ? s : null));
      if (!pointerDown) schedule(SETTLE_MS);
    };
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      pointerDown = true;
      setShown(null);
    };
    const onUp = () => {
      if (!pointerDown) return;
      pointerDown = false;
      schedule(0);
    };
    const onBlur = ({ event }: { event: FocusEvent }) => {
      const next = event.relatedTarget as Element | null;
      if (next?.closest?.(".os-fmt-bubblepop, .os-fmt-bubblepick")) return;
      window.clearTimeout(timer);
      if (editor.isEditable) setShown(null);
    };
    const dom = editor.view.dom;
    editor.on("selectionUpdate", onSel);
    editor.on("blur", onBlur);
    dom.addEventListener("pointerdown", onDown);
    window.addEventListener("pointerup", onUp, true);
    // oxlint-disable-next-line react/immutability -- tiptap storage is the editor's mutable object, not React state
    storage.hideBubble = () => setShown(null);
    return () => {
      window.clearTimeout(timer);
      editor.off("selectionUpdate", onSel);
      editor.off("blur", onBlur);
      dom.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointerup", onUp, true);
      storage.hideBubble = null;
    };
  }, [editor, ctx, storage, root]);
  useEffect(() => {
    // oxlint-disable-next-line react/immutability -- tiptap storage is the editor's mutable object, not React state
    storage.bubbleOpen = shown !== null;
  }, [storage, shown]);
  return [shown, setShown] as const;
}

function pickColor(editor: Editor, storage: FormatStorage, kind: ColorKind, color: FormatState["color"]) {
  if (kind === "text") {
    setTextColor(editor, color);
    storage.color = color;
  } else {
    setHighlight(editor, color);
    if (color) storage.highlight = color;
  }
}

interface ToolsProps {
  editor: Editor;
  storage: FormatStorage;
  pickerRef(el: HTMLDivElement | null): void;
  picker: boolean;
  setPicker(open: boolean): void;
}

function EditTools({ editor, storage, pickerRef, picker, setPicker }: ToolsProps) {
  const f = useFormat(editor);
  const vars = useMemo(() => paletteVars(editor), [editor]);
  const glyph: CSSProperties = f.color ? { color: `var(--doc-c-${f.color})` } : {};
  return (
    <>
      {MARK_BUTTONS.map((m) => <MarkButton key={m.id} editor={editor} spec={m} pressed={f.marks[m.id]} disabled={f.inCode} />)}
      <span className="os-tb-sep" aria-hidden="true" />
      <button type="button" className="os-ib" aria-pressed={f.marks.link} onMouseDown={(e) => e.preventDefault()} onClick={() => storage.openLink?.()} {...tipProps("Link", "link")}>
        <Link size={16} strokeWidth={2} aria-hidden="true" />
      </button>
      <MenuButton label="Text colour" open={picker} onOpen={setPicker} popClass="os-fmt-bubblepick" placement="bottom-start" face={<span className="os-fmt-a" style={{ ...vars, ...glyph }}>A</span>}>
        <div ref={pickerRef}>
          <ColorPicker editor={editor} text={f.color} highlight={f.highlight} onPick={(k, c) => {
              pickColor(editor, storage, k, c);
              setPicker(false);
            }} />
        </div>
      </MenuButton>
      <button type="button" className="os-ib" aria-pressed={f.highlight !== null} onMouseDown={(e) => e.preventDefault()} onClick={() => toggleHighlight(editor, storage.highlight)} {...tipProps("Highlight", "highlight")}>
        <Highlighter size={16} strokeWidth={2} aria-hidden="true" />
      </button>
    </>
  );
}

/** Read-only (comment-level) readers: copy a link to the selection's block. */
function CopyBlockLink({ editor, ctx }: { editor: Editor; ctx: FeatureCtx }) {
  const [state, copyLink] = useCopyState(1500);
  const done = state === "copied";
  const id = blockIdAt(editor.state.doc, editor.state.selection.from);
  if (!id || typeof ctx.services.linkToBlock !== "function") return null;
  const copy = () => copyLink(ctx.services.linkToBlock(id));
  return (
    <button type="button" className="os-ib os-fmt-labelled" onMouseDown={(e) => e.preventDefault()} onClick={copy} {...tipProps("Copy link to block")}>
      {done ? <Check size={16} strokeWidth={2} aria-hidden="true" /> : <Link2 size={16} strokeWidth={2} aria-hidden="true" />}
      <span aria-live="polite">{done ? "Link copied" : state === "failed" ? COPY_FAILED : "Copy link"}</span>
    </button>
  );
}

function CommentButton({ ctx, onDone }: { ctx: FeatureCtx; onDone(): void }) {
  return (
    <button type="button" className="os-ib os-fmt-labelled" onMouseDown={(e) => e.preventDefault()} onClick={() => {
        if (ctx.comment?.()) onDone();
      }} {...tipProps("Comment", "comment")}>
      <MessageSquarePlus size={16} strokeWidth={2} aria-hidden="true" />
      <span>Comment</span>
    </button>
  );
}

/** Touch screens draw their own copy menu above a selection and its handles below it.
 *  The bubble goes under the selection, past the handles, so neither covers the other. */
const below = (): boolean => typeof matchMedia === "function" && matchMedia("(pointer: coarse), (max-width: 640px)").matches;
const BELOW_GAP = 28;

export function Bubble({ editor, ctx }: { editor: Editor; ctx: FeatureCtx }) {
  const storage = formatStorage(editor);
  const root = useRef<HTMLDivElement | null>(null);
  const [rootEl, setRootEl] = useState<HTMLDivElement | null>(null);
  const [pickerEl, setPickerEl] = useState<HTMLDivElement | null>(null);
  const [picker, setPicker] = useState(false);
  const [shown, setShown] = useBubbleTriggers(editor, ctx, root);
  const anchor = useMemo<Anchor | null>(() => (shown ? () => (editor.isDestroyed ? null : posToDOMRect(editor.view, editor.state.selection.from, editor.state.selection.to)) : null), [editor, shown]);
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- resets local state when its input changes
    if (!shown) setPicker(false);
  }, [shown]);
  if (!shown) return null;
  const comment = canComment(ctx);
  const editable = editor.isEditable;
  const close = (reason: "escape" | "outside") => {
    if (reason === "escape") storage.quiet = { from: shown.from, to: shown.to };
    setShown(null);
  };
  const ref = (el: HTMLDivElement | null) => {
    root.current = el;
    setRootEl(el);
  };
  return (
    <Popover open anchor={anchor} placement={below() ? "bottom" : "top"} gap={below() ? BELOW_GAP : 8} onClose={picker ? undefined : close} inside={[pickerEl]} className="os-fmt-layer os-fmt-bubblepop">
      <div ref={ref} className="os-tb os-fmt-bubble" role="toolbar" aria-label={editable ? "Format selection" : "Selection actions"}>
        {editable ? <EditTools editor={editor} storage={storage} pickerRef={setPickerEl} picker={picker} setPicker={setPicker} /> : null}
        {comment && editable ? <span className="os-tb-sep" aria-hidden="true" /> : null}
        {comment ? <CommentButton ctx={ctx} onDone={() => setShown(null)} /> : null}
        {!editable ? <CopyBlockLink editor={editor} ctx={ctx} /> : null}
        <TipLayer root={rootEl} placement="top" />
      </div>
    </Popover>
  );
}
