// What the media toolbars do to a node: attributes, delete, convert, open, copy, download.
import type { Editor } from "@tiptap/core";
import { NodeSelection, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import type { DocServices } from "../../../types";
import { safeHref } from "../../marks";

const PREVIEW_IMAGE = /^image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)$/i;

/** A paragraph holding `url` as a link (the label is the URL; titles are resolved per viewer, never stored). */
export function linkParagraph(schema: Schema, url: string): PMNode {
  const marks = safeHref(url) ? [schema.marks.link!.create({ href: url })] : [];
  return schema.nodes.paragraph!.create(null, schema.text(url, marks));
}

/** Swaps the media block at `pos` for `node` (another media block stays selected; a link paragraph gets the caret). */
export function convertTr(tr: Transaction, pos: number, node: PMNode): Transaction {
  const old = tr.doc.nodeAt(pos);
  if (!old) return tr;
  tr.replaceWith(pos, pos + old.nodeSize, node);
  return tr.setSelection(node.isTextblock ? TextSelection.create(tr.doc, pos + node.nodeSize - 1) : NodeSelection.create(tr.doc, pos));
}

/** The node at `pos` when it is still of `type` (positions are re-read at click time, never cached). */
export function nodeAt(editor: Editor, pos: number, type: string): PMNode | null {
  const n = editor.state.doc.nodeAt(pos);
  return n && n.type.name === type ? n : null;
}

export function setAttrs(editor: Editor, pos: number, type: string, attrs: Record<string, unknown>): void {
  const n = nodeAt(editor, pos, type);
  if (n) editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, { ...n.attrs, ...attrs }));
}

export function deleteAt(editor: Editor, pos: number, type: string): void {
  const n = nodeAt(editor, pos, type);
  if (!n) return;
  editor.view.dispatch(editor.state.tr.delete(pos, pos + n.nodeSize).scrollIntoView());
  editor.view.focus();
}

export function convertAt(editor: Editor, pos: number, type: string, next: PMNode | null): void {
  if (!next || !nodeAt(editor, pos, type)) return;
  editor.view.dispatch(convertTr(editor.state.tr, pos, next).scrollIntoView());
  editor.view.focus();
}

const httpsOnly = (s: unknown) => (typeof s === "string" && /^https:\/\//i.test(s) ? s : null);

/** The page-checked attachment URL (or the image proxy for an external https image). */
export function fileHref(services: Partial<DocServices>, attrs: Record<string, unknown>, asDownload = false): string | null {
  const ref = { attachmentId: attrs.attachmentId as string | null, blobId: attrs.blobId as string | null, src: httpsOnly(attrs.src) };
  return services.fileUrl?.(ref, asDownload ? { download: true } : undefined) ?? null;
}

export function absolute(url: string): string {
  try {
    return new URL(url, location.href).href;
  } catch {
    return url;
  }
}

export function download(url: string, name: string): void {
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.append(a);
  a.click();
  a.remove();
}

export const canPreviewFile = (mime: string | null | undefined): boolean => !!mime && (PREVIEW_IMAGE.test(mime) || mime === "application/pdf");
