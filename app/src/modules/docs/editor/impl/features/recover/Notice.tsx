// The "couldn't be placed" notice (loaded when first needed): typing recovery could not put back, with Copy and
// Dismiss. Sits above the bottom of the visible page; Mod-Alt-N focuses it, Esc goes back to the text.
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { Editor } from "@tiptap/core";
import { CircleAlert } from "lucide-react";
import { Popover } from "../../../ui/Popover";
import { isMac } from "../../../ui/keys";
import type { RecoverStore, Unplaced } from "./store";
import { COPY_FAILED, useCopyState } from "../../../clipboard";
import "./recover.css";

const anchorOf =
  (editor: Editor) =>
  (): DOMRect | null => {
    if (editor.isDestroyed) return null;
    const r = (editor.view.dom.closest(".os-doc") ?? editor.view.dom).getBoundingClientRect();
    return new DOMRect(r.left + r.width / 2, Math.min(r.bottom, window.innerHeight) - 12, 0, 0);
  };

const LOST = "Your text couldn\u2019t be placed after someone moved or removed its block.";
const DOUBT = "Someone rewrote this block while you typed. Your text may already be in it, so it wasn\u2019t added again.";

function Item({ item, store, editor }: { item: Unplaced; store: RecoverStore; editor: Editor }) {
  const [state, copy] = useCopyState(2400);
  const dismiss = () => {
    store.dismiss(item.id);
    if (!store.items.length && !editor.isDestroyed) editor.view.focus();
  };
  return (
    <div className="os-recover-item">
      <p className="os-recover-head">
        <CircleAlert size={14} strokeWidth={2} className="os-recover-glyph" aria-hidden />
        <span>{item.doubt ? DOUBT : LOST}</span>
      </p>
      <p className="os-recover-where">{item.where ? `In \u201c${item.where}\u201d` : "In a block that held only your text"}</p>
      <p className="os-recover-text">{item.text}</p>
      {!store.kept && <p className="os-recover-where">Not kept on this computer: copy it before you leave the page.</p>}
      <div className="os-recover-actions">
        <button type="button" className="os-ib" onClick={() => copy(item.text)}>
          <span aria-live="polite">{state === "copied" ? "Copied" : state === "failed" ? `${COPY_FAILED}: select the text above` : "Copy"}</span>
        </button>
        <button type="button" className="os-ib" onClick={dismiss}>
          Dismiss
        </button>
      </div>
    </div>
  );
}

export function RecoverNotice({ editor, store, items }: { editor: Editor; store: RecoverStore; items: readonly Unplaced[] }) {
  const root = useRef<HTMLDivElement>(null);
  const [anchor] = useState(() => anchorOf(editor));
  useEffect(() => {
    // oxlint-disable-next-line react/immutability -- the notice store is a mutable handle, not React state
    store.focus = () => {
      const button = root.current?.querySelector<HTMLElement>("button");
      button?.focus();
      return !!button;
    };
    return () => void (store.focus = () => false);
  }, [store]);
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || editor.isDestroyed) return;
    e.stopPropagation();
    editor.view.focus();
  };
  return (
    <Popover open anchor={anchor} placement="top" gap={0} className="os-recover" bar>
      <div ref={root} role="status" aria-live="polite" aria-keyshortcuts={isMac ? "Meta+Alt+N" : "Control+Alt+N"} onKeyDown={onKey}>
        {items.map((item) => (
          <Item key={item.id} item={item} store={store} editor={editor} />
        ))}
      </div>
    </Popover>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
