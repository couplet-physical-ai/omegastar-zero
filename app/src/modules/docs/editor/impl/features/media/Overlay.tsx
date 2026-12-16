// The media overlay: node toolbar, URL prompt, paste menu, drop line, viewer. Everything but the drop line is a
// lazy chunk, preloaded once the page is idle so the first selection shows its toolbar at once.
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { useEditorState } from "@tiptap/react";
import type { OverlayProps } from "../types";
import { getMedia, type MediaState } from "./state";
import { loadUploads, selectedMedia } from "./extension";
import { DropLine } from "./DropLine";
import { loadChrome, loadLightbox, loadPrompts, loadToolbar } from "./lazy";

const MediaToolbar = lazy(() => loadToolbar().then((m) => ({ default: m.MediaToolbar })));
const UrlPrompt = lazy(() => loadPrompts().then((m) => ({ default: m.UrlPrompt })));
const PasteMenu = lazy(() => loadPrompts().then((m) => ({ default: m.PasteMenu })));
const Lightbox = lazy(loadLightbox);

function usePreload(on: boolean): void {
  useEffect(() => {
    if (!on) return;
    const run = () => void Promise.all([loadToolbar(), loadPrompts(), loadChrome(), loadUploads()]).catch(() => {});
    if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback(run, { timeout: 3000 });
      return () => cancelIdleCallback(id);
    }
    const t = setTimeout(run, 1200);
    return () => clearTimeout(t);
  }, [on]);
}

interface Snapshot {
  menu: MediaState["menu"];
  prompt: MediaState["prompt"];
  drop: number | null;
  sel: { pos: number; node: PMNode } | null;
}

function snapshot(editor: Editor): Snapshot {
  const m = getMedia(editor.state);
  return { menu: m.menu, prompt: m.prompt, drop: m.drop, sel: editor.isEditable ? selectedMedia(editor.state) : null };
}

const same = (a: Snapshot, b: Snapshot | null) =>
  !!b && a.menu === b.menu && a.prompt === b.prompt && a.drop === b.drop && a.sel?.pos === b.sel?.pos && a.sel?.node === b.sel?.node;

const lazyPart = (node: ReactNode) => (node ? <Suspense fallback={null}>{node}</Suspense> : null);

export function MediaOverlay({ editor, ctx, visible }: OverlayProps) {
  const s = useEditorState({ editor, selector: ({ editor: e }) => snapshot(e), equalityFn: same });
  const [viewing, setViewing] = useState<number | null>(null);
  usePreload(visible && editor.isEditable);
  useEffect(() => {
    const dom = editor.view.dom;
    const onView = (e: Event) => {
      const pos = (e as CustomEvent<{ pos?: number }>).detail?.pos;
      if (typeof pos === "number") setViewing(pos);
    };
    dom.addEventListener("os-media-view", onView);
    return () => dom.removeEventListener("os-media-view", onView);
  }, [editor]);
  if (!visible) return null;
  const close = () => {
    setViewing(null);
    editor.view.focus();
  };
  return (
    <>
      {lazyPart(s.sel && viewing === null ? <MediaToolbar key={`${s.sel.pos}:${s.sel.node.type.name}`} editor={editor} ctx={ctx} pos={s.sel.pos} node={s.sel.node} onView={setViewing} /> : null)}
      {lazyPart(s.menu ? <PasteMenu editor={editor} menu={s.menu} /> : null)}
      {lazyPart(s.prompt ? <UrlPrompt key={`${s.prompt.kind}:${s.prompt.provider ?? ""}`} editor={editor} prompt={s.prompt} /> : null)}
      {s.drop !== null ? <DropLine editor={editor} pos={s.drop} /> : null}
      {lazyPart(viewing !== null ? <Lightbox editor={editor} services={ctx.services} pos={viewing} onClose={close} /> : null)}
    </>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
