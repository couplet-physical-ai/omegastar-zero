// The media extension: commands (pickers, embed, link card), paste/drop of files, the bare-URL paste menu, the
// file-drop target, and the local plugin state behind upload placeholders.
import { Extension, type Editor } from "@tiptap/core";
import { NodeSelection, Plugin, type EditorState } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import type { FeatureCtx } from "../types";
import { embedProvider, parseEmbed } from "../../../embeds";
import { EMBED_PLAY } from "../../../embedInfo";
import { act, applyMedia, EMPTY, getMedia, makeAnchor, mediaKey, type MediaState, type Prompt } from "./state";
import { fits, insertPos, onEmptyLine, dropTarget } from "./place";
import { bareUrl, clipboardFiles, dragHasFiles, wantsFiles } from "./paste";
import { cardNode, cardUrlOk, embedNode, insertBlockTr, pasteChoices, pickPaste } from "./insert";
import type { Want } from "./uploads";
import { safeHref } from "../../marks";
import { embedHold, holdEmbed } from "./hold";
import { flushQueued, takeHeld, withLost } from "./pasted";
import { attachFiles } from "../../paste/held";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    osMedia: {
      /** Opens the image picker (several at once); files upload into placeholders at the caret. */
      osInsertImage: () => ReturnType;
      /** Opens the file picker; each file becomes a file card. */
      osInsertFile: () => ReturnType;
      /** Embeds an allow-listed URL; without one (or with a refused one) opens the URL prompt. */
      osInsertEmbed: (url?: string, opts?: { provider?: string }) => ReturnType;
      /** Inserts a link card for `url`, or opens the URL prompt. */
      osInsertLinkCard: (url?: string) => ReturnType;
    };
  }
}

export const MEDIA_NODES = new Set(["image", "file", "embed", "linkCard"]);

type Uploads = typeof import("./uploads");
let uploads: Uploads | null = null;

/** The upload pipeline is its own chunk (preloaded when idle); placeholders exist only once it has loaded. */
export const loadUploads = (): Promise<Uploads> => import("./uploads").then((m) => (uploads = m));

function withUploads(run: (m: Uploads) => void): void {
  if (uploads) run(uploads);
  else void loadUploads().then(run);
}

export function selectedMedia(state: EditorState): { pos: number; node: NodeSelection["node"] } | null {
  const sel = state.selection;
  return sel instanceof NodeSelection && MEDIA_NODES.has(sel.node.type.name) ? { pos: sel.from, node: sel.node } : null;
}

/** Opens a hidden file input; `onFiles` gets the picked files (nothing happens when the picker is cancelled). */
export function pickFiles(accept: string, multiple: boolean, onFiles: (files: File[]) => void): void {
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = multiple;
  if (accept) input.accept = accept;
  input.tabIndex = -1;
  input.setAttribute("aria-hidden", "true");
  input.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
  const done = () => input.remove();
  input.addEventListener("change", () => {
    const files = Array.from(input.files ?? []);
    done();
    if (files.length) onFiles(files);
  }, { once: true });
  input.addEventListener("cancel", done, { once: true });
  document.body.append(input);
  input.click();
}

function picker(editor: Editor, ctx: FeatureCtx, accept: string, want: Want) {
  return () => {
    const type = editor.schema.nodes[want === "file" ? "file" : "image"];
    pickFiles(accept, true, (files) => withUploads((m) => !editor.isDestroyed && m.startUploads(editor.view, ctx, files, insertPos(editor.state, type!), want)));
  };
}

function pasteUrl(view: EditorView, url: string): void {
  const { state } = view;
  const para = state.selection.$from.before();
  const marks = safeHref(url) ? [state.schema.marks.link!.create({ href: url })] : [];
  const menu = { anchor: makeAnchor(state, para), url, embeddable: !!parseEmbed(url), active: 0 };
  view.dispatch(state.tr.replaceSelectionWith(state.schema.text(url, marks), false).setMeta(mediaKey, { type: "menu", menu }).setMeta("uiEvent", "paste"));
}

const flushing = new WeakSet<EditorView>();

/** Held pasted images queue up in the paste's transaction; their uploads and notes start once it has settled. */
function flushLater(view: EditorView, ctx: FeatureCtx): void {
  if (!getMedia(view.state).queued.length || flushing.has(view)) return;
  flushing.add(view);
  queueMicrotask(() =>
    withUploads((m) => {
      flushing.delete(view);
      if (!view.isDestroyed) flushQueued(view, ctx, m);
    }),
  );
}

function canTakeBlock(state: EditorState): boolean {
  const { $from } = state.selection;
  return $from.depth > 0 && fits(state.doc, $from.before(), state.schema.nodes.linkCard!);
}

function handlePaste(view: EditorView, event: ClipboardEvent, ctx: FeatureCtx): boolean {
  const data = event.clipboardData;
  if (!data || ctx.readOnly() || view.state.selection.$from.parent.type.spec.code) return false;
  if (wantsFiles(data)) {
    event.preventDefault();
    const files = clipboardFiles(data);
    const pos = insertPos(view.state, view.state.schema.nodes.image!);
    withUploads((m) => m.startUploads(view, ctx, files, pos));
    return true;
  }
  attachFiles(clipboardFiles(data));
  const url = bareUrl(data);
  if (!url || !onEmptyLine(view.state) || !canTakeBlock(view.state)) return false;
  event.preventDefault();
  pasteUrl(view, url);
  return true;
}

function handleDrop(view: EditorView, event: DragEvent, moved: boolean, ctx: FeatureCtx): boolean {
  const files = Array.from(event.dataTransfer?.files ?? []);
  if (moved || !files.length || ctx.readOnly()) return false;
  event.preventDefault();
  const image = view.state.schema.nodes.image;
  const pos = dropTarget(view, event.clientX, event.clientY, image!) ?? insertPos(view.state, image!);
  if (getMedia(view.state).drop !== null) act(view, { type: "drop", pos: null });
  withUploads((m) => m.startUploads(view, ctx, files, pos));
  return true;
}

function dragOver(view: EditorView, event: DragEvent, ctx: FeatureCtx): boolean {
  if (!dragHasFiles(event.dataTransfer) || ctx.readOnly()) return false;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  const pos = dropTarget(view, event.clientX, event.clientY, view.state.schema.nodes.image!);
  if (pos !== getMedia(view.state).drop) act(view, { type: "drop", pos });
  return true;
}

function dragLeave(view: EditorView, event: DragEvent): boolean {
  const to = event.relatedTarget as Node | null;
  if ((!to || !view.dom.contains(to)) && getMedia(view.state).drop !== null) act(view, { type: "drop", pos: null });
  return false;
}

const plain = (e: KeyboardEvent) => !e.metaKey && !e.ctrlKey && !e.altKey;

function menuKey(view: EditorView, event: KeyboardEvent): boolean {
  const m = getMedia(view.state).menu;
  if (!m || !plain(event)) return false;
  const choices = pasteChoices(m.embeddable);
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    const active = (m.active + (event.key === "ArrowDown" ? 1 : choices.length - 1)) % choices.length;
    act(view, { type: "menu", menu: { ...m, active } });
    return true;
  }
  if (event.key !== "Enter" && event.key !== "Tab") return false;
  pickPaste(view, choices[m.active] ?? "link");
  return true;
}

/** Space on a selected image or file opens the viewer (like Quick Look), instead of typing over the block. */
function viewKey(view: EditorView, event: KeyboardEvent): boolean {
  const sel = event.key === " " && plain(event) && !event.shiftKey ? selectedMedia(view.state) : null;
  if (!sel || (sel.node.type.name !== "image" && sel.node.type.name !== "file")) return false;
  view.dom.dispatchEvent(new CustomEvent("os-media-view", { detail: { pos: sel.pos } }));
  return true;
}

/** Enter on a selected embed loads it (keyboard twin of the poster's play button). */
function playKey(view: EditorView, event: KeyboardEvent): boolean {
  const sel = event.key === "Enter" && plain(event) && !event.shiftKey ? selectedMedia(view.state) : null;
  if (!sel || sel.node.type.name !== "embed") return false;
  const dom = view.nodeDOM(sel.pos);
  const frame = dom instanceof HTMLElement ? dom.querySelector(".os-embed-frame") : null;
  if (!frame) return false;
  holdEmbed(view, sel.pos);
  return frame.dispatchEvent(new CustomEvent(EMBED_PLAY));
}

/** Tab on a selected media block moves focus into its floating toolbar. */
function toolbarKey(view: EditorView, event: KeyboardEvent): boolean {
  if (event.key !== "Tab" || event.shiftKey || !plain(event) || !selectedMedia(view.state)) return false;
  const bar = document.querySelector<HTMLElement>("[data-media-toolbar] button:not([disabled])");
  if (!bar) return false;
  bar.focus();
  return true;
}

function promptMeta(state: EditorState, kind: Prompt["kind"], extra: Partial<Prompt>): { type: "prompt"; prompt: Prompt } {
  const type = state.schema.nodes[kind];
  return { type: "prompt", prompt: { kind, anchor: makeAnchor(state, insertPos(state, type!)), ...extra } };
}

export function mediaExtension(ctx: FeatureCtx) {
  return Extension.create({
    name: "osMedia",
    priority: 150,
    addCommands() {
      return {
        osInsertImage: () => ({ editor, dispatch }) => {
          if (ctx.readOnly() || !editor.isEditable) return false;
          if (dispatch) picker(editor, ctx, "image/*", "image")();
          return true;
        },
        osInsertFile: () => ({ editor, dispatch }) => {
          if (ctx.readOnly() || !editor.isEditable) return false;
          if (dispatch) picker(editor, ctx, "", "file")();
          return true;
        },
        osInsertEmbed: (url?: string, opts?: { provider?: string }) => ({ state, tr, dispatch }) => {
          if (ctx.readOnly()) return false;
          const provider = embedProvider(opts?.provider)?.id;
          const node = url ? embedNode(state.schema, url, provider) : null;
          if (!dispatch) return true;
          if (node) insertBlockTr(tr, insertPos(state, node.type), node);
          else tr.setMeta(mediaKey, promptMeta(state, "embed", { provider, initial: url }));
          return true;
        },
        osInsertLinkCard: (url?: string) => ({ state, tr, dispatch }) => {
          if (ctx.readOnly()) return false;
          const node = url && cardUrlOk(url.trim()) ? cardNode(state.schema, url.trim()) : null;
          if (!dispatch) return true;
          if (node) insertBlockTr(tr, insertPos(state, node.type), node);
          else tr.setMeta(mediaKey, promptMeta(state, "linkCard", { initial: url }));
          return true;
        },
      };
    },
    addProseMirrorPlugins() {
      const actions = { retry: (id: string) => uploads?.retryUpload(this.editor.view, ctx, id), remove: (id: string) => uploads?.removeUpload(this.editor.view, id) };
      const forget = (id: string) => act(this.editor.view, { type: "forget", id });
      return [
        embedHold(),
        new Plugin<MediaState>({
          key: mediaKey,
          state: { init: () => EMPTY, apply: (tr, s, old, next) => applyMedia(tr, s, old, next) },
          appendTransaction: (trs, old, state) => takeHeld(trs, old, state),
          view: () => ({ update: (view) => flushLater(view, ctx) }),
          props: {
            decorations: (state) => withLost(state, uploads?.uploadDecorations(state, actions), forget),
            handlePaste: (view, event) => handlePaste(view, event, ctx),
            handleDrop: (view, event, _slice, moved) => handleDrop(view, event as DragEvent, moved, ctx),
            handleKeyDown: (view, event) => menuKey(view, event) || toolbarKey(view, event) || viewKey(view, event) || playKey(view, event),
            handleDOMEvents: {
              dragover: (view, event) => dragOver(view, event as DragEvent, ctx),
              dragleave: (view, event) => dragLeave(view, event as DragEvent),
              dragend: (view) => (getMedia(view.state).drop !== null && act(view, { type: "drop", pos: null }), false),
            },
            attributes: (state): Record<string, string> => {
              const m = getMedia(state);
              return { ...(m.drop !== null ? { "data-media-drop": "" } : {}), ...(m.menu ? { "data-media-menu": "" } : {}) };
            },
          },
        }),
      ];
    },
  });
}

// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
