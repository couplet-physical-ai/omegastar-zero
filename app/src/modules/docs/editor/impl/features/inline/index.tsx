// Feature "inline": mentions (@), page links ([[), record links, emoji (:), dates (//), status lozenges and
// inline math ($…$). Popovers load lazily (preloaded when the editor is idle) to keep the editor chunk small.
import { lazy, Suspense, useEffect, useReducer, useRef } from "react";
import type { Editor } from "@tiptap/core";
import type { Feature, OverlayProps } from "../types";
import { InlineCore } from "./core";
import { inlineCommands } from "./commands";
import { emojiSuggest, mentionSuggest, pageSuggest } from "./suggest";
import { popKey, type Pop } from "./state";
import "./inline.css";

const loadPopovers = () => import("./popovers");
const Popovers = lazy(loadPopovers);

/** The open popover; re-renders on every transaction while one is open (its atom may move or change). */
function usePop(editor: Editor): Pop | null {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const last = useRef<Pop | null>(null);
  useEffect(() => {
    const onTx = () => {
      const pop = popKey.getState(editor.state) ?? null;
      if (pop || last.current) bump();
      last.current = pop;
    };
    editor.on("transaction", onTx);
    return () => {
      editor.off("transaction", onTx);
    };
  }, [editor]);
  return popKey.getState(editor.state) ?? null;
}

function usePreload(visible: boolean): void {
  useEffect(() => {
    if (!visible) return;
    const w = window as Window & { requestIdleCallback?(fn: () => void): number; cancelIdleCallback?(id: number): void };
    if (w.requestIdleCallback) {
      const id = w.requestIdleCallback(() => void loadPopovers().catch(() => {}));
      return () => w.cancelIdleCallback?.(id);
    }
    const t = setTimeout(() => void loadPopovers().catch(() => {}), 1500);
    return () => clearTimeout(t);
  }, [visible]);
}

function InlineOverlay({ editor, ctx, visible }: OverlayProps) {
  const pop = usePop(editor);
  usePreload(visible);
  if (!pop || !visible) return null;
  return (
    <Suspense fallback={null}>
      <Popovers editor={editor} ctx={ctx} pop={pop} />
    </Suspense>
  );
}

export const feature: Feature = {
  name: "inline",
  extensions: (ctx) => [InlineCore, inlineCommands(ctx), mentionSuggest(ctx), pageSuggest(ctx), emojiSuggest()],
  Overlay: InlineOverlay,
};
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
