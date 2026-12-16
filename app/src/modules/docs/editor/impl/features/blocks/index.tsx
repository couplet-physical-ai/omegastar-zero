// Feature "blocks" (M2): drag handles + block menu, markdown input rules, block keymap, keyboard shortcut sheet,
// find and replace. Owner: the blocks worker; see impl/features/README.md.
import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import type { Feature, FeatureCtx, OverlayProps } from "../types";
import { BlockCommands } from "./blockCommands";
import { BlockInputRules } from "./rules";
import { RuleUndo } from "./ruleUndo";
import { BlockKeymap, TabKeymap } from "./keymap";
import { FindReplace } from "./find/plugin";
import { BlockTarget } from "./targetDeco";
import { bus } from "./bus";
import { safely, viewDom } from "./useEditorState";
import type { HandleApi } from "./Handle";
import "./blocks.css";

// The find bar and the shortcut sheet load on first use (they are not needed to paint or type).
const FindBar = lazy(() => import("./FindBar").then((m) => ({ default: m.FindBar })));
const ShortcutSheet = lazy(() => import("./ShortcutSheet").then((m) => ({ default: m.ShortcutSheet })));
const BlockHandle = lazy(() => import("./Handle").then((m) => ({ default: m.BlockHandle })));

const MAX_SEED = 200;
const WARM_MS = 1500;

const hostOf = (editor: Editor): HTMLElement | null => viewDom(editor)?.closest<HTMLElement>(".os-doc") ?? null;

/** The text to search for when find opens: a short one-line selection. */
function seedText(editor: Editor): string {
  const { from, to, empty } = editor.state.selection;
  if (empty) return "";
  const text = editor.state.doc.textBetween(from, to, "\n");
  return text.length <= MAX_SEED && !text.includes("\n") ? text : "";
}

const hasMod = (e: KeyboardEvent): boolean => e.metaKey || e.ctrlKey;
const isFindKey = (e: KeyboardEvent): boolean => hasMod(e) && e.key.toLowerCase() === "f" && !e.altKey && !e.shiftKey;
const isSheetKey = (e: KeyboardEvent): boolean => hasMod(e) && e.key.toLowerCase() === "/";
const isMenuKey = (e: KeyboardEvent): boolean => e.altKey && !hasMod(e) && e.key === "Enter";

function readOnlyKey(e: KeyboardEvent, open: { find(): void; sheet(): void; menu(): boolean }): boolean {
  if (isFindKey(e)) open.find();
  else if (isSheetKey(e)) open.sheet();
  else return isMenuKey(e) && open.menu();
  return true;
}

/** Read-only pages have no focusable editor: Mod-F, Mod-/ and Alt-Enter work while the reader's selection is in the page. */
function useReadOnlyKeys(editor: Editor, open: { find(): void; sheet(): void; menu(): boolean }) {
  const ref = useRef(open);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  ref.current = open;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (editor.isEditable || e.defaultPrevented) return;
      const sel = document.getSelection();
      if (!sel?.anchorNode || !viewDom(editor)?.contains(sel.anchorNode)) return;
      if (readOnlyKey(e, ref.current)) e.preventDefault();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [editor]);
}

/** The handle loads on the first pointer move over the page (or the first Alt-Enter): painting and typing never wait for it. */
function useHandle(host: HTMLElement | null) {
  const [on, setOn] = useState(false);
  const api = useRef<HandleApi | null>(null);
  const pending = useRef(false);
  useEffect(() => {
    if (!host || on) return;
    const wake = () => setOn(true);
    const warm = setTimeout(() => void import("./Handle"), WARM_MS);
    host.addEventListener("pointermove", wake, { once: true, passive: true });
    host.addEventListener("pointerdown", wake, { once: true, passive: true });
    return () => {
      clearTimeout(warm);
      host.removeEventListener("pointermove", wake);
      host.removeEventListener("pointerdown", wake);
    };
  }, [host, on]);
  const ref = useCallback((h: HandleApi | null) => {
    api.current = h;
    if (h && pending.current) {
      pending.current = false;
      h.openMenuAtSelection();
    }
  }, []);
  const openMenu = useCallback(() => {
    if (api.current) return api.current.openMenuAtSelection();
    pending.current = true;
    setOn(true);
    return true;
  }, []);
  return { on, ref, openMenu };
}

function BlocksOverlay({ editor, ctx }: OverlayProps) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [find, setFind] = useState({ open: false, seed: 0, initial: "" });
  const [sheet, setSheet] = useState(false);
  const [used, setUsed] = useState({ find: false, sheet: false });
  // oxlint-disable-next-line react/set-state-in-effect -- the host exists only once the editor has mounted
  useEffect(() => setHost(hostOf(editor)), [editor]);
  const handle = useHandle(host);
  const openMenu = handle.openMenu;
  const openFind = useCallback(() => {
    setUsed((u) => (u.find ? u : { ...u, find: true }));
    setFind((f) => ({ open: true, seed: f.seed + 1, initial: seedText(editor) }));
  }, [editor]);
  const openSheet = useCallback(() => {
    setUsed((u) => (u.sheet ? u : { ...u, sheet: true }));
    setSheet(true);
  }, []);
  useReadOnlyKeys(editor, { find: openFind, sheet: openSheet, menu: openMenu });

  useEffect(() => {
    const b = bus(editor);
    Object.assign(b, { openFind, openShortcuts: openSheet, openBlockMenu: openMenu });
    const ui: FeatureCtx["ui"] = ctx.ui;
    // oxlint-disable-next-line react/immutability -- ui is a mutable handle shared with the features
    ui.openFind = openFind;
    ui.openShortcuts = openSheet;
    return () => {
      Object.assign(b, { openFind: undefined, openShortcuts: undefined, openBlockMenu: undefined });
      ui.openFind = () => {};
      ui.openShortcuts = () => {};
      if (!editor.isDestroyed) safely(() => editor.commands.osFindClose());
    };
  }, [editor, ctx, openFind, openSheet, openMenu]);

  const closeFind = useCallback(() => setFind((f) => ({ ...f, open: false })), []);
  if (!host) return null;
  return (
    <>
      <Suspense fallback={null}>
        {handle.on ? <BlockHandle ref={handle.ref} editor={editor} ctx={ctx} host={host} /> : null}
        {used.find ? <FindBar editor={editor} host={host} open={find.open} seed={find.seed} initial={find.initial} onClose={closeFind} /> : null}
        {used.sheet ? <ShortcutSheet editor={editor} open={sheet} onClose={() => setSheet(false)} canComment={!!ctx.canComment?.()} /> : null}
      </Suspense>
    </>
  );
}

export const feature: Feature = {
  name: "blocks",
  extensions: () => [BlockCommands, BlockInputRules, RuleUndo, BlockKeymap, TabKeymap, FindReplace, BlockTarget],
  Overlay: BlocksOverlay,
};
