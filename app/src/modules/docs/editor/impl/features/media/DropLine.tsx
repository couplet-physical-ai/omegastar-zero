// The file-drop target: a still line between blocks, drawn over the page (no layout change in the document).
import type { CSSProperties } from "react";
import { createPortal } from "react-dom";
import type { Editor } from "@tiptap/core";
import type { EditorView } from "@tiptap/pm/view";
import "./bars.css";

function dropRect(view: EditorView, pos: number): { left: number; width: number; y: number } | null {
  if (pos > view.state.doc.content.size) return null;
  const $p = view.state.doc.resolve(pos);
  const rect = (p: number) => {
    const d = view.nodeDOM(p);
    return d instanceof Element ? d.getBoundingClientRect() : null;
  };
  const b = $p.nodeBefore ? rect(pos - $p.nodeBefore.nodeSize) : null;
  const a = $p.nodeAfter ? rect(pos) : null;
  const host = ($p.depth ? view.nodeDOM($p.before()) : view.dom) as Element | null;
  const h = host?.getBoundingClientRect();
  if (!h) return null;
  const y = b && a ? (b.bottom + a.top) / 2 : b ? b.bottom + 6 : a ? a.top - 6 : h.top;
  return { left: h.left, width: h.width, y };
}

/** The page's neutral drop-line colour (the line is portalled out of `.os-doc`, where the token lives). */
function lineColour(view: EditorView): string | undefined {
  const doc = view.dom.closest(".os-doc");
  return (doc && getComputedStyle(doc).getPropertyValue("--doc-drop-line").trim()) || undefined;
}

export function DropLine({ editor, pos }: { editor: Editor; pos: number }) {
  const r = dropRect(editor.view, pos);
  if (!r) return null;
  const style = { left: r.left, top: r.y - 1, width: r.width, "--doc-drop-line": lineColour(editor.view) } as CSSProperties;
  return createPortal(<div className="os-media-dropline" aria-hidden="true" style={style} />, document.body);
}
