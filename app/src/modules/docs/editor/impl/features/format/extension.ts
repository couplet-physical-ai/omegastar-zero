// The format feature's Tiptap side: keys it owns (Mod-K rule, Alt-F10, highlight, alignment), link clicks that
// never navigate, link text/href sync and smart links. The overlay plugs its openers into `storage.osFormat`.
import { Extension, type Editor } from "@tiptap/core";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import type { ColorToken, TextAlign } from "../../../../schema/types";
import type { FeatureCtx } from "../types";
import { isMac } from "../../../ui/keys";
import { align, openHref, toggleHighlight } from "./actions";
import { markLinkOf } from "./links/ranges";
import { fromYjs } from "./links/runs";
import { smartLinksPlugin } from "./links/smart";
import { linkSyncPlugin } from "./links/sync";
import { createTitleSource, type TitleSource } from "./links/titles";

export interface FormatStorage {
  ctx: FeatureCtx;
  titles: TitleSource;
  /** Set by the overlay while it is mounted. */
  openLink: (() => boolean) | null;
  focusToolbar: (() => boolean) | null;
  hideBubble: (() => void) | null;
  linkFormOpen: boolean;
  bubbleOpen: boolean;
  /** The bubble steps aside for this selection until it changes (bug 12). */
  quiet: { from: number; to: number } | null;
  highlight: ColorToken;
  color: ColorToken | null;
}

declare module "@tiptap/core" {
  interface Storage {
    osFormat: FormatStorage;
  }
}

export const formatStorage = (editor: Editor): FormatStorage => editor.storage.osFormat;

/** Mod-K while editing always opens the link form, like the toolbar's Link button (a bare caret inserts text + href),
 * and always claims the key so the browser never takes it (Ctrl+K focuses Chrome's address bar). */
export function handleModK(editor: Editor): boolean {
  if (!editor.isEditable) return false;
  if (editor.state.selection instanceof TextSelection) formatStorage(editor).openLink?.();
  return true;
}

const modClick = (e: MouseEvent) => (isMac ? e.metaKey : e.ctrlKey);

function clickedLink(view: EditorView, event: MouseEvent) {
  const a = (event.target as Element | null)?.closest?.("a[href]") ?? null;
  return a && view.dom.contains(a) ? markLinkOf(view, a) : null;
}

const isMiddleClick = (e: MouseEvent) => e.type === "auxclick" && e.button === 1;
const isReading = (view: EditorView, ctx: FeatureCtx) => (ctx.readOnly() || !view.editable) && !!window.getSelection()?.isCollapsed;

function onLinkClick(view: EditorView, event: MouseEvent, ctx: FeatureCtx): boolean {
  const link = clickedLink(view, event);
  if (!link) return false;
  event.preventDefault();
  const newTab = modClick(event) || isMiddleClick(event);
  if (newTab || isReading(view, ctx)) openHref(ctx.services, link.href, newTab);
  return false;
}

/** Clicking a link never navigates: Mod-click (or any click while reading) opens it through the app. */
function linkClickPlugin(ctx: FeatureCtx): Plugin {
  return new Plugin({
    key: new PluginKey("osLinkClick"),
    props: {
      handleDOMEvents: {
        click: (view, e) => onLinkClick(view, e, ctx),
        auxclick: (view, e) => onLinkClick(view, e, ctx),
      },
    },
  });
}

/** Yjs-origin changes (collaborators, undo/redo) must not autolink: that would write and drop the redo stack. */
function yjsAutolinkGuard(): Plugin {
  return new Plugin({
    key: new PluginKey("osYjsAutolinkGuard"),
    filterTransaction: (tr) => {
      if (fromYjs(tr)) tr.setMeta("preventAutolink", true);
      return true;
    },
  });
}

const opener = new WeakMap<Editor, () => boolean>();

/** Google Docs and Word keys; center (Mod-Shift-E there) is kept for the app's "Ask about this page", so it has none. */
const ALIGN_KEYS: [string, TextAlign][] = [
  ["Mod-Shift-l", "left"],
  ["Mod-Shift-r", "right"],
  ["Mod-Shift-j", "justify"],
];

const alignKeys = (ed: () => Editor) => Object.fromEntries(ALIGN_KEYS.map(([k, v]) => [k, () => align(ed(), v)]));

export function formatExtension(ctx: FeatureCtx) {
  const titles = createTitleSource(() => ctx.services);
  return Extension.create<Record<string, never>, FormatStorage>({
    name: "osFormat",
    addStorage: () => ({
      ctx, titles, openLink: null, focusToolbar: null, hideBubble: null, linkFormOpen: false, bubbleOpen: false, quiet: null, highlight: "yellow", color: null,
    }),
    onBeforeCreate() {
      const open = () => this.editor.isEditable && (this.storage.openLink?.() ?? false);
      opener.set(this.editor, open);
      ctx.ui.openLink = open;
    },
    onDestroy() {
      if (ctx.ui.openLink === opener.get(this.editor)) ctx.ui.openLink = () => false;
    },
    addKeyboardShortcuts() {
      const ed = () => this.editor;
      return {
        "Mod-k": () => handleModK(ed()),
        "Alt-F10": () => this.storage.focusToolbar?.() ?? false,
        "Mod-Shift-h": () => ed().isEditable && toggleHighlight(ed(), this.storage.highlight),
        ...alignKeys(ed),
      };
    },
    addProseMirrorPlugins() {
      return [yjsAutolinkGuard(), linkSyncPlugin(), smartLinksPlugin(titles), linkClickPlugin(ctx)];
    },
  });
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
