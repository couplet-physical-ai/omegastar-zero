// Feature "tables" (M2): insert (grid picker), floating table toolbar, row/column handles and menus, sort,
// widths, cell backgrounds and spreadsheet paste. Owner: the tables worker; see impl/features/README.md.
import { useEffect, useState, type ComponentType } from "react";
import type { Editor } from "@tiptap/core";
import { isInTable } from "@tiptap/pm/tables";
import type { Feature, OverlayProps } from "../types";
import { busOf, subscribeBus } from "./bus";
import { TableTools } from "./extension";
import { Refused } from "./Refused";

type ChromeView = ComponentType<{ editor: Editor }>;
let loaded: ChromeView | null = null;
let loading: Promise<unknown> | null = null;
/** One load, started on the editor's first focus so the bar and picker are ready when first wanted. */
const loadChrome = () => (loading ??= import("./Chrome").then((m) => (loaded = m.default)));

/** The chrome component once loaded (no Suspense: React would hold the reveal back for a moment). */
function useChrome(want: boolean): ChromeView | null {
  const [view, setView] = useState<ChromeView | null>(() => loaded);
  useEffect(() => {
    if (!want || view) return;
    let live = true;
    void loadChrome().then(() => live && setView(() => loaded));
    return () => {
      live = false;
    };
  }, [want, view]);
  return view;
}

const wanted = (editor: Editor) => isInTable(editor.state) || !!busOf(editor).picker;

/** The chrome loads the first time a table is entered or hovered, or the size picker is asked for. */
function useWanted(editor: Editor): boolean {
  const [want, setWant] = useState(() => wanted(editor));
  useEffect(() => {
    if (want) return;
    const check = () => wanted(editor) && setWant(true);
    const over = (e: PointerEvent) => (e.target as Element).closest?.("td, th") && setWant(true);
    const dom = editor.view.dom;
    const preload = () => editor.isEditable && void loadChrome();
    const off = subscribeBus(editor, check);
    editor.on("selectionUpdate", check);
    editor.on("focus", preload);
    dom.addEventListener("pointerover", over, { passive: true });
    return () => {
      off();
      editor.off("selectionUpdate", check);
      editor.off("focus", preload);
      dom.removeEventListener("pointerover", over);
    };
  }, [editor, want]);
  return want;
}

function TablesOverlay({ editor, ctx, visible }: OverlayProps) {
  const want = useWanted(editor);
  const Chrome = useChrome(want);
  if (!visible || ctx.readOnly() || !editor.isEditable) return null;
  return (
    <>
      <Refused editor={editor} />
      {/* oxlint-disable-next-line react/static-components -- a lazily loaded component, loaded once */}
      {want && Chrome ? <Chrome editor={editor} /> : null}
    </>
  );
}

export const feature: Feature = {
  name: "tables",
  extensions: () => [TableTools],
  Overlay: TablesOverlay,
};

export { loadClipboard, tableFromClipboard } from "./paste";
export type { InsertTableOptions } from "./extension";
