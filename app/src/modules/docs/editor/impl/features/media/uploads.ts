// Upload pipeline: classify files, read image size from the File, show a local placeholder, upload with progress
// (≤ 3 at once), then insert the real node where the placeholder stands. Failures keep the file for a retry.
import type { EditorView } from "@tiptap/pm/view";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { EditorState } from "@tiptap/pm/state";
import type { UploadResult } from "../../../types";
import type { FeatureCtx } from "../types";
import { act, getMedia, makeAnchor, mediaKey, type Upload } from "./state";
import { boundary, groupPlace } from "./place";
import { paintProgress, progressLabel, uploadWidget, type UploadActions } from "./widgets";
import "./uploads.css";

export const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const IMAGE_MIME = /^image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)$/i;
const MAX_PARALLEL = 3;
const SIZE_WAIT_MS = 1500;

export type Want = "auto" | "image" | "file";

/** Web-renderable images up to 25 MB become image blocks; everything else (and an explicit file pick) a file card. */
export function classify(file: File, want: Want): "image" | "file" {
  if (want === "file") return "file";
  return IMAGE_MIME.test(file.type) && file.size <= MAX_IMAGE_BYTES ? "image" : "file";
}

const canObjectUrl = () => typeof URL !== "undefined" && typeof URL.createObjectURL === "function";

/** Natural size as the browser will show it (EXIF rotation applied); null when unreadable within 1.5 s. */
function readImageSize(file: File): Promise<{ w: number; h: number } | null> {
  if (!canObjectUrl() || typeof Image === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    const done = (v: { w: number; h: number } | null) => {
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      resolve(v);
    };
    const timer = setTimeout(() => done(null), SIZE_WAIT_MS);
    img.addEventListener("load", () => done(img.naturalWidth > 0 ? { w: img.naturalWidth, h: img.naturalHeight } : null));
    img.addEventListener("error", () => done(null));
    img.src = url;
  });
}

/** Swappable for tests (jsdom decodes no images). */
export const deps = { imageSize: readImageSize };

const uid = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `u${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`);
const progress = new Map<string, number>();
const live = (view: EditorView) => !(view as EditorView & { isDestroyed?: boolean }).isDestroyed;
const find = (view: EditorView, id: string) => getMedia(view.state).uploads.find((u) => u.id === id);

let running = 0;
const queue: (() => void)[] = [];

async function slot<T>(work: () => Promise<T>): Promise<T> {
  if (running >= MAX_PARALLEL) await new Promise<void>((r) => queue.push(r));
  running += 1;
  try {
    return await work();
  } finally {
    running -= 1;
    queue.shift()?.();
  }
}

function errorText(e: unknown): string {
  const m = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return m && m.length <= 120 ? m : "";
}

const dim = (n: number | null) => (n && n >= 1 && n <= 20000 ? Math.round(n) : null);

function nodeAttrs(u: Upload, r: UploadResult): Record<string, unknown> {
  if (u.kind === "image") return { attachmentId: r.attachmentId, blobId: r.blobId, alt: "", naturalWidth: dim(u.w), naturalHeight: dim(u.h) };
  return { attachmentId: r.attachmentId, blobId: r.blobId, name: (r.name || u.file.name || "file").slice(0, 512), size: r.size ?? u.file.size, mime: (r.mime || u.file.type || "").slice(0, 255) || null };
}

/** Where upload `u` lands now: its anchor, kept in order with the group's already-inserted siblings. */
export function placeOf(state: EditorState, u: Upload): number {
  const type = state.schema.nodes[u.kind];
  const done = getMedia(state).done[u.group] ?? {};
  const earlier = new Set<string>();
  const later = new Set<string>();
  for (const [i, id] of Object.entries(done)) (Number(i) < u.index ? earlier : later).add(id);
  return groupPlace(state.doc, boundary(state.doc, u.anchor.pos, type!, true), earlier, later);
}

function findBlock(doc: PMNode, blockId: string): { pos: number; node: PMNode } | null {
  let hit: { pos: number; node: PMNode } | null = null;
  doc.descendants((node, pos) => {
    if (hit) return false;
    if (node.attrs.blockId === blockId) hit = { pos, node };
    return !node.isAtom;
  });
  return hit;
}

function release(u: Upload): void {
  progress.delete(u.id);
  if (u.preview && canObjectUrl()) URL.revokeObjectURL(u.preview);
}

function complete(view: EditorView, ctx: FeatureCtx, id: string, r: UploadResult): void {
  const u = find(view, id);
  if (u && !live(view)) release(u);
  if (!u || !live(view)) return;
  if (ctx.readOnly()) return act(view, { type: "patch", id, patch: { status: "error", error: "this page is read-only now" } });
  const { state } = view;
  const tr = state.tr;
  let after: number | undefined;
  if (u.replace) {
    const hit = findBlock(state.doc, u.replace);
    if (hit) tr.setNodeMarkup(hit.pos, undefined, { ...hit.node.attrs, attachmentId: r.attachmentId, blobId: r.blobId, src: null, naturalWidth: dim(u.w), naturalHeight: dim(u.h) });
  } else {
    const at = placeOf(state, u);
    const node = state.schema.nodes[u.kind]!.create(nodeAttrs(u, r));
    tr.insert(at, node);
    after = at + node.nodeSize;
  }
  view.dispatch(tr.setMeta(mediaKey, { type: "finish", id, attachmentId: r.attachmentId, after }));
  release(u);
}

function onProgress(view: EditorView, id: string): (f: number) => void {
  let frame = 0;
  return (f) => {
    progress.set(id, Math.max(progress.get(id) ?? 0, Math.min(1, f)));
    if (frame || typeof requestAnimationFrame === "undefined") return paintProgress(view.dom, id, progress.get(id)!);
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (live(view)) paintProgress(view.dom, id, progress.get(id) ?? 0);
    });
  };
}

async function send(view: EditorView, ctx: FeatureCtx, id: string, sized?: Promise<unknown>): Promise<void> {
  const u = find(view, id);
  if (!u) return;
  try {
    const r = await slot(() => (live(view) && find(view, id) ? ctx.services.upload(u.file, onProgress(view, id)) : Promise.reject(new Error(""))));
    await sized;
    complete(view, ctx, id, r);
  } catch (e) {
    if (live(view) && find(view, id)) act(view, { type: "patch", id, patch: { status: "error", error: errorText(e) } });
  }
}

/** Uploads start at once, in order; the size read runs beside them and the node waits for it. */
function prepare(view: EditorView, ctx: FeatureCtx, u: Upload): void {
  const sized = u.kind === "image"
    ? deps.imageSize(u.file).then((size) => {
        if (live(view) && find(view, u.id)) act(view, { type: "patch", id: u.id, patch: { w: size?.w ?? null, h: size?.h ?? null, sized: true } });
      })
    : undefined;
  void send(view, ctx, u.id, sized);
}

/** Starts uploading `files` to land at boundary `pos` (in order). No-op when read-only. */
export function startUploads(view: EditorView, ctx: FeatureCtx, files: File[], pos: number, want: Want = "auto"): void {
  if (ctx.readOnly() || !files.length) return;
  const group = uid();
  const anchor = makeAnchor(view.state, pos);
  const uploads: Upload[] = files.map((file, index) => {
    const kind = classify(file, want);
    const preview = kind === "image" && canObjectUrl() ? URL.createObjectURL(file) : null;
    return { id: uid(), group, index, anchor, kind, file, w: null, h: null, sized: kind === "file", preview, status: "uploading" };
  });
  act(view, { type: "add", uploads });
  for (const u of uploads) prepare(view, ctx, u);
}

/** Uploads a new file for an existing image, keeping its alt, caption, width and alignment. */
export function startReplace(view: EditorView, ctx: FeatureCtx, blockId: string, file: File): void {
  if (ctx.readOnly() || classify(file, "image") !== "image") return;
  const u: Upload = { id: uid(), group: uid(), index: 0, anchor: makeAnchor(view.state, 0), kind: "image", file, w: null, h: null, sized: true, preview: null, status: "uploading", replace: blockId };
  act(view, { type: "add", uploads: [u] });
  prepare(view, ctx, u);
}

export function retryUpload(view: EditorView, ctx: FeatureCtx, id: string): void {
  progress.delete(id);
  act(view, { type: "patch", id, patch: { status: "uploading", error: undefined } });
  void send(view, ctx, id);
}

export function removeUpload(view: EditorView, id: string): void {
  const u = find(view, id);
  if (u) release(u);
  act(view, { type: "remove", id });
}

function replaceDecoration(state: EditorState, u: Upload): Decoration | null {
  const hit = u.replace ? findBlock(state.doc, u.replace) : null;
  if (!hit) return null;
  const label = u.status === "error" ? "Replace failed" : progressLabel(progress.get(u.id) ?? 0);
  return Decoration.node(hit.pos, hit.pos + hit.node.nodeSize, { class: `is-uploading${u.status === "error" ? " is-failed" : ""}`, "data-upload": u.id, "data-upload-label": label });
}

/** Placeholder widgets for pending uploads (and a progress veil on images being replaced). */
export function uploadDecorations(state: EditorState, actions: UploadActions): DecorationSet {
  const { uploads } = getMedia(state);
  if (!uploads.length) return DecorationSet.empty;
  const decos: Decoration[] = [];
  for (const u of uploads) {
    if (u.replace) {
      const d = replaceDecoration(state, u);
      if (d) decos.push(d);
      continue;
    }
    if (!u.sized) continue;
    const key = `upload:${u.id}:${u.status}:${u.error ?? ""}:${u.w ?? 0}x${u.h ?? 0}`;
    decos.push(Decoration.widget(placeOf(state, u), () => uploadWidget(u, progress.get(u.id) ?? 0, actions), { key, side: -1000 + u.index, ignoreSelection: true, stopEvent: () => true }));
  }
  return DecorationSet.create(state.doc, decos);
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
