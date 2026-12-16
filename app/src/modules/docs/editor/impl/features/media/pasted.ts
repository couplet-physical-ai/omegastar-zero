// Pasted images the paste kit held back (impl/paste/held.ts). Their stand-in nodes leave the page in the same
// transaction; then the view uploads the bytes (data:, the clipboard's files) or leaves a local note where each stood.
import type { EditorState, Transaction } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { anyHeld, heldFiles, isHeldAlt, newBatch, peek, type Held } from "../../paste/held";
import type { FeatureCtx } from "../types";
import { act, getMedia, isRemote, makeAnchor, mediaKey, type Lost, type Queued } from "./state";
import { boundary } from "./place";

type Uploads = typeof import("./uploads");
type Found = { pos: number; size: number; held: Held | null };

export const LOST_TEXT: Record<string, [string, string]> = {
  notCopied: ["This image could not be copied", "Paste the image on its own"],
  tooBig: ["This image is too large to paste", "Images up to 25 MB; save it and upload it as a file"],
};

function changedRange(a: PMNode, b: PMNode): [number, number] | null {
  const start = a.content.findDiffStart(b.content);
  if (start === null) return null;
  return [start, Math.max(start, a.content.findDiffEnd(b.content)?.b ?? start)];
}

function findHeld(old: PMNode, doc: PMNode): Found[] {
  const range = changedRange(old, doc);
  const out: Found[] = [];
  if (range) doc.nodesBetween(range[0], range[1], (node, pos) => {
    if (node.type.name === "image" && isHeldAlt(node.attrs.alt)) out.push({ pos, size: node.nodeSize, held: peek(node.attrs.alt) });
    return !node.isTextblock;
  });
  return out;
}

/** Clipboard-local images take the clipboard's files in order when the counts match (Word); else files go after. */
function pair(found: Found[], files: File[]): { items: Omit<Queued, "pos">[]; extra: File[] } {
  const locals = found.filter((f) => f.held?.kind === "local").length;
  const use = files.length === locals ? files : [];
  let next = 0;
  const items = found.map((f): Omit<Queued, "pos"> => {
    if (f.held?.kind === "data") return { src: f.held.src };
    const file = f.held?.kind === "local" ? use[next++] : undefined;
    return file ? { files: [file] } : { reason: "notCopied" };
  });
  return { items, extra: use.length ? [] : files };
}

function isLocalEdit(trs: readonly Transaction[]): boolean {
  return trs.some((t) => t.docChanged && !isRemote(t));
}

/** appendTransaction: removes held stand-ins in the paste's own transaction and queues what replaces them. */
export function takeHeld(trs: readonly Transaction[], old: EditorState, state: EditorState): Transaction | null {
  if (!anyHeld() || !isLocalEdit(trs)) return null;
  const found = findHeld(old.doc, state.doc);
  if (!found.length) return null;
  const { items, extra } = pair(found, heldFiles());
  const tr = state.tr;
  for (const f of [...found].toReversed()) tr.delete(f.pos, f.pos + f.size);
  const queued: Queued[] = items.map((it, i) => ({ ...it, pos: tr.mapping.map(found[i]!.pos, -1) }));
  if (extra.length) queued.push({ pos: tr.selection.to, files: extra });
  return tr.setMeta(mediaKey, { type: "queue", items: queued });
}

const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp" };

/** A base64 `data:image/…` URL as a File (never rendered, never fetched); null when it does not decode. */
export function dataFile(src: string): File | null {
  const m = /^data:(image\/[a-z]+);base64,([\s\S]*)$/i.exec(src);
  const type = m?.[1]!.toLowerCase() ?? "";
  if (!m || !EXT[type]) return null;
  try {
    const bin = atob(m[2]!.replace(/\s+/g, ""));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], `pasted-image.${EXT[type]}`, { type });
  } catch {
    return null;
  }
}

/** The files a queued image uploads, or the key of the note it leaves instead. */
function filesOf(q: Queued, max: number): File[] | string {
  if (q.files) return q.files;
  if (!q.src) return q.reason ?? "notCopied";
  if ((q.src.length - q.src.indexOf(",")) * 0.75 > max + 4) return "tooBig";
  const file = dataFile(q.src);
  if (!file) return "notCopied";
  return file.size > max ? "tooBig" : [file];
}

let seq = 0;

/** Starts the queued uploads and notes (after the paste reached Yjs, so upload anchors are relative to it). */
export function flushQueued(view: EditorView, ctx: FeatureCtx, m: Uploads): void {
  const { queued } = getMedia(view.state);
  if (!queued.length) return;
  act(view, { type: "dequeue" });
  newBatch();
  const lost: Lost[] = [];
  for (const q of queued) {
    const got = filesOf(q, m.MAX_IMAGE_BYTES);
    seq += 1;
    if (typeof got === "string") lost.push({ id: `lost${seq}`, anchor: makeAnchor(view.state, q.pos), reason: got });
    else m.startUploads(view, ctx, got, q.pos);
  }
  if (lost.length) act(view, { type: "lost", lost });
}

const SVG = "http://www.w3.org/2000/svg";
const IMAGE_OFF = ["M2 2l20 20", "M10.41 10.41a2 2 0 1 1-2.83-2.83", "M13.5 13.5L6 21", "M18 12l3 3", "M3.59 3.59A2 2 0 0 0 3 5v14a2 2 0 0 0 2 2h14c.55 0 1.05-.22 1.41-.59", "M21 15V5a2 2 0 0 0-2-2H9"];

function icon(): SVGSVGElement {
  const s = document.createElementNS(SVG, "svg");
  for (const [k, v] of Object.entries({ width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) s.setAttribute(k, String(v));
  for (const d of IMAGE_OFF) {
    const p = document.createElementNS(SVG, "path");
    p.setAttribute("d", d);
    s.append(p);
  }
  return s;
}

function span(className: string, text?: string): HTMLSpanElement {
  const e = document.createElement("span");
  e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** A neutral card in the upload placeholders' style: what happened, what to do, Remove. No image, no link. */
export function lostWidget(l: Lost, forget: (id: string) => void): HTMLElement {
  const [title, hint] = LOST_TEXT[l.reason] ?? LOST_TEXT.notCopied!;
  const root = document.createElement("div");
  root.className = "os-upload os-upload--file os-paste-lost";
  root.contentEditable = "false";
  root.setAttribute("role", "group");
  root.setAttribute("aria-label", `${title}. ${hint}`);
  const card = document.createElement("div");
  card.className = "os-upload-card";
  const ic = span("os-upload-icon");
  ic.append(icon());
  const text = span("os-upload-text");
  text.append(span("os-upload-name", title), span("os-upload-meta", hint));
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "os-upload-btn";
  remove.textContent = "Remove";
  remove.addEventListener("mousedown", (e) => e.preventDefault());
  remove.addEventListener("click", () => forget(l.id));
  card.append(ic, text, remove);
  root.append(card);
  return root;
}

/** The notes for images that could not be copied, added to the upload placeholders. */
export function withLost(state: EditorState, set: DecorationSet | undefined, forget: (id: string) => void): DecorationSet | undefined {
  const { lost } = getMedia(state);
  if (!lost.length) return set;
  const image = state.schema.nodes.image;
  const decos = lost.map((l) => Decoration.widget(boundary(state.doc, l.anchor.pos, image!, true), () => lostWidget(l, forget), { key: `lost:${l.id}`, side: -1000, ignoreSelection: true, stopEvent: () => true }));
  return (set ?? DecorationSet.empty).add(state.doc, decos);
}
