// Local, never-shared media state: pending uploads, the file-drop target, the paste choice menu and the URL prompt.
// Nothing here reaches the Y.Doc, so a tab closed mid-upload leaves no trace in the page.
import { PluginKey, type EditorState, type Selection, type Transaction } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import * as Y from "yjs";
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from "@tiptap/y-tiptap";

/** A document position that survives local edits (mapping) and remote ones (a Y relative position). */
export interface Anchor {
  pos: number;
  rel: Y.RelativePosition | null;
}

export interface Upload {
  id: string;
  /** Files dropped or pasted together keep their order: `group` + `index`. */
  group: string;
  index: number;
  anchor: Anchor;
  kind: "image" | "file";
  file: File;
  w: number | null;
  h: number | null;
  /** The size read finished (the placeholder shows only then, at its final size). */
  sized: boolean;
  /** Object URL of the local file (the uploader's own bytes), shown dimmed while uploading. */
  preview: string | null;
  status: "uploading" | "error";
  error?: string;
  /** blockId of an image being replaced (no placeholder; the image shows progress instead). */
  replace?: string;
}

export interface PasteMenu {
  anchor: Anchor;
  url: string;
  embeddable: boolean;
  active: number;
}

export interface Prompt {
  kind: "embed" | "linkCard";
  provider?: string;
  anchor: Anchor;
  /** A URL handed to the command that could not be used (shown with the refusal). */
  initial?: string;
}

/** A pasted image that could not be copied: a local, removable note where it stood (never its URL). */
export interface Lost {
  id: string;
  anchor: Anchor;
  reason: string;
}

/** A pasted image waiting for the view to start its upload (`files`, a `data:` `src`) or its note (`reason`). */
export interface Queued {
  pos: number;
  files?: File[];
  src?: string;
  reason?: string;
}

export interface MediaState {
  uploads: Upload[];
  lost: Lost[];
  queued: Queued[];
  /** attachmentIds already inserted per group, by index (placement keeps the group's order). */
  done: Record<string, Record<number, string>>;
  drop: number | null;
  menu: PasteMenu | null;
  prompt: Prompt | null;
}

export type MediaAction =
  | { type: "add"; uploads: Upload[] }
  | { type: "patch"; id: string; patch: Partial<Upload> }
  | { type: "finish"; id: string; attachmentId: string | null; after?: number }
  | { type: "remove"; id: string }
  | { type: "drop"; pos: number | null }
  | { type: "menu"; menu: PasteMenu | null }
  | { type: "prompt"; prompt: Prompt | null }
  | { type: "queue"; items: Queued[] }
  | { type: "dequeue" }
  | { type: "lost"; lost: Lost[] }
  | { type: "forget"; id: string };

export const mediaKey = new PluginKey<MediaState>("osMedia");

export const EMPTY: MediaState = { uploads: [], lost: [], queued: [], done: {}, drop: null, menu: null, prompt: null };

export const getMedia = (state: EditorState): MediaState => mediaKey.getState(state) ?? EMPTY;

export const isRemote = (tr: Transaction) => !!tr.getMeta(ySyncPluginKey);

function binding(state: EditorState) {
  return ySyncPluginKey.getState(state)?.binding ?? null;
}

export function makeAnchor(state: EditorState, pos: number): Anchor {
  const b = binding(state);
  if (!b) return { pos, rel: null };
  try {
    return { pos, rel: absolutePositionToRelativePosition(pos, b.type as Y.XmlFragment, b.mapping) };
  } catch {
    return { pos, rel: null };
  }
}

/** Local steps map the position; y-sync transactions re-resolve it from Y (they may replace whole blocks). */
export function mapAnchor(a: Anchor, tr: Transaction, state: EditorState): Anchor {
  if (!tr.docChanged) return a;
  const b = isRemote(tr) && a.rel ? binding(state) : null;
  if (b) {
    try {
      const pos = relativePositionToAbsolutePosition(b.doc, b.type as Y.XmlFragment, a.rel!, b.mapping);
      if (pos !== null && pos <= tr.doc.content.size) return { ...a, pos };
    } catch {
      /* fall back to the step mapping */
    }
  }
  return { ...a, pos: Math.min(tr.mapping.map(a.pos, -1), tr.doc.content.size) };
}

/** The paragraph still holds only the pasted link (whatever its label became, e.g. a smart-link title). */
export function onlyLink(para: PMNode | null | undefined, url: string): boolean {
  if (!para || para.type.name !== "paragraph" || para.childCount === 0) return false;
  let ok = true;
  para.forEach((child) => {
    ok = ok && child.isText && child.marks.some((m) => m.type.name === "link" && m.attrs.href === url);
  });
  return ok;
}

/** The paste menu lives while its line holds only the link and the caret stays on it (typing or moving closes it). */
function menuHolds(m: PasteMenu, doc: PMNode, sel: Selection): boolean {
  const para = doc.nodeAt(m.anchor.pos);
  return onlyLink(para, m.url) && sel.empty && sel.from > m.anchor.pos && sel.from < m.anchor.pos + para!.nodeSize;
}

function mapAll(s: MediaState, tr: Transaction, state: EditorState, next: EditorState): MediaState {
  const moved = s.menu && tr.docChanged ? { ...s.menu, anchor: mapAnchor(s.menu.anchor, tr, state) } : s.menu;
  const menu = moved && (tr.docChanged || tr.selectionSet) && !menuHolds(moved, tr.doc, next.selection) ? null : moved;
  if (!tr.docChanged) return menu === s.menu ? s : { ...s, menu };
  return {
    ...s,
    uploads: s.uploads.map((u) => ({ ...u, anchor: mapAnchor(u.anchor, tr, state) })),
    lost: s.lost.map((l) => ({ ...l, anchor: mapAnchor(l.anchor, tr, state) })),
    queued: s.queued.map((q) => ({ ...q, pos: tr.mapping.map(q.pos, -1) })),
    drop: null,
    menu,
    prompt: s.prompt ? { ...s.prompt, anchor: mapAnchor(s.prompt.anchor, tr, state) } : null,
  };
}

/** Later pastes waiting at the same spot move below the node that just landed (they stood below its placeholder). */
function bump(s: MediaState, id: string, after: number | undefined): MediaState {
  const i = s.uploads.findIndex((x) => x.id === id);
  const u = s.uploads[i];
  if (!u || after === undefined) return s;
  const below = (x: Upload, j: number) => j > i && x.group !== u.group && x.anchor.pos === u.anchor.pos;
  return { ...s, uploads: s.uploads.map((x, j) => (below(x, j) ? { ...x, anchor: { ...x.anchor, pos: after } } : x)) };
}

/** Drops `id`; a group's done list is kept only while others of the group are still pending. */
function without(s: MediaState, id: string, attachmentId: string | null): MediaState {
  const u = s.uploads.find((x) => x.id === id);
  if (!u) return s;
  const uploads = s.uploads.filter((x) => x.id !== id);
  const done = { ...s.done };
  if (!uploads.some((x) => x.group === u.group)) delete done[u.group];
  else if (attachmentId) done[u.group] = { ...done[u.group], [u.index]: attachmentId };
  return { ...s, uploads, done };
}

type Reducers = { [K in MediaAction["type"]]: (s: MediaState, a: Extract<MediaAction, { type: K }>) => MediaState };

const REDUCERS: Reducers = {
  add: (s, a) => ({ ...s, uploads: [...s.uploads, ...a.uploads] }),
  patch: (s, a) => ({ ...s, uploads: s.uploads.map((u) => (u.id === a.id ? { ...u, ...a.patch } : u)) }),
  finish: (s, a) => without(bump(s, a.id, a.after), a.id, a.attachmentId),
  remove: (s, a) => without(s, a.id, null),
  drop: (s, a) => (s.drop === a.pos ? s : { ...s, drop: a.pos }),
  menu: (s, a) => ({ ...s, menu: a.menu }),
  prompt: (s, a) => ({ ...s, prompt: a.prompt }),
  queue: (s, a) => ({ ...s, queued: [...s.queued, ...a.items] }),
  dequeue: (s) => ({ ...s, queued: [] }),
  lost: (s, a) => ({ ...s, lost: [...s.lost, ...a.lost] }),
  forget: (s, a) => ({ ...s, lost: s.lost.filter((l) => l.id !== a.id) }),
};

const reduce = (s: MediaState, a: MediaAction): MediaState => (REDUCERS[a.type] as (s: MediaState, a: MediaAction) => MediaState)(s, a);

const idle = (s: MediaState) => !s.uploads.length && !s.lost.length && !s.queued.length && s.drop === null && !s.menu && !s.prompt && !Object.keys(s.done).length;

/** Plugin state apply: map positions, then apply this transaction's action (if any). */
export function applyMedia(tr: Transaction, s: MediaState, old: EditorState, next: EditorState): MediaState {
  const mapped = mapAll(s, tr, old, next);
  const action = tr.getMeta(mediaKey) as MediaAction | undefined;
  const out = action ? reduce(mapped, action) : mapped;
  return idle(out) ? EMPTY : out;
}

/** Uploads not in the page yet (uploading or failed): leaving the page now loses them. */
export const pendingUploads = (state: EditorState): number => getMedia(state).uploads.length;

export function act(view: { state: EditorState; dispatch(tr: Transaction): void }, action: MediaAction): void {
  view.dispatch(view.state.tr.setMeta(mediaKey, action).setMeta("addToHistory", false));
}
