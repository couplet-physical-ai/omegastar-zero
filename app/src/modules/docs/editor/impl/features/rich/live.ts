// Small hooks the rich overlay shares: re-render on editor transactions, find a node from its DOM, palette vars.
import { useEffect, useReducer, type CSSProperties } from "react";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import { ancestor } from "./commands";
import { FOCUS_WINDOW_MS, focusWhenReady } from "../../../ui/focusWhenReady";

/** Re-renders the caller on every editor transaction. */
export function useTransactions(editor: Editor): void {
  const [, tick] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    editor.on("transaction", tick);
    return () => void editor.off("transaction", tick);
  }, [editor]);
}

/** Position of the `type` node that holds (or is) `el`, read from the live DOM. */
export function domPos(view: EditorView, el: HTMLElement, type: string): number | null {
  if (!el.isConnected || !view.dom.contains(el)) return null;
  try {
    const at = view.posAtDOM(el, 0);
    const $p = view.state.doc.resolve(at);
    if ($p.nodeAfter?.type.name === type) return at;
    return ancestor($p, type)?.pos ?? null;
  } catch {
    return null;
  }
}

export interface Located {
  pos: number;
  node: PMNode;
}

/** The node of `type` at the position `locate` gives (null once it is gone). */
export function locateNode(editor: Editor, pos: number | null | undefined, type: string): Located | null {
  if (pos === null || pos === undefined) return null;
  const node = editor.state.doc.nodeAt(pos);
  return node && node.type.name === type ? { pos, node } : null;
}

const PALETTE = ["purple", "blue", "green", "orange", "red", "yellow", "teal", "pink", "gray"];

/** The doc content palette lives on `.os-doc`; popovers (portaled to body) copy it from the editor. */
export function paletteStyle(editor: Editor): CSSProperties {
  const css = getComputedStyle(editor.view.dom);
  const out: Record<string, string> = {};
  for (const c of PALETTE) {
    const v = css.getPropertyValue(`--doc-c-${c}`).trim();
    if (v) out[`--doc-c-${c}`] = v;
  }
  return out as CSSProperties;
}

/** Puts focus back in the editor without moving its selection. */
export const refocus = (editor: Editor): void => void editor.commands.focus(undefined, { scrollIntoView: false });

/** Focuses an element once its popover is visible (Popover paints hidden until it has measured). */
export function useFocusSoon(get: () => HTMLElement | null | undefined, deps: unknown[] = []): void {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => focusWhenReady(get, () => true, Date.now() + FOCUS_WINDOW_MS), deps);
}
