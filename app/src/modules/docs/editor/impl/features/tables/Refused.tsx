// What a refused table edit looks like (limits.ts says it to screen readers): a note by the caret for a few
// seconds. A grey glyph and the message on the menu sheet; nothing moves.
import { useEffect, useState } from "react";
import type { Editor } from "@tiptap/core";
import { CircleAlert } from "lucide-react";
import { Popover } from "../../../ui/Popover";
import { busOf, subscribeBus } from "./bus";
import "./limits.css";

const SHOW_MS = 5000;

function caretRect(editor: Editor): DOMRect {
  try {
    const c = editor.view.coordsAtPos(editor.state.selection.head);
    return new DOMRect(c.left, c.top, 0, c.bottom - c.top);
  } catch {
    return editor.view.dom.getBoundingClientRect();
  }
}

export function Refused({ editor }: { editor: Editor }) {
  const [said, setSaid] = useState<{ text: string; rect: DOMRect } | null>(null);
  useEffect(() => {
    let seen = busOf(editor).refused?.n ?? 0;
    const off = subscribeBus(editor, () => {
      const r = busOf(editor).refused;
      if (!r || r.n === seen) return;
      seen = r.n;
      setSaid({ text: r.text, rect: caretRect(editor) });
    });
    return () => void off();
  }, [editor]);
  useEffect(() => {
    if (!said) return;
    const t = setTimeout(() => setSaid((now) => (now === said ? null : now)), SHOW_MS);
    return () => clearTimeout(t);
  }, [said]);
  return (
    <Popover open={!!said} anchor={said ? () => said.rect : null} className="os-tbl-refused" onClose={() => setSaid(null)} bar>
      <CircleAlert size={14} strokeWidth={2} aria-hidden />
      <span>{said?.text}</span>
    </Popover>
  );
}
