// Writes a room's annotations into the file's bytes with EmbedPDF's pdfium engine, without a page on screen.
// The browser uses it in tests, and the server can run it under Bun to snapshot a PDF room into a new version
// (`createPdfiumEngine` below needs only the wasm bytes). No DOM and no Vite imports in this file.
import { PdfEngine as PdfiumEngine, PdfiumNative } from "@embedpdf/engines/pdfium";
import type { PdfAnnotationObject, PdfEngine } from "@embedpdf/models";
import { init } from "@embedpdf/pdfium";
import type * as Y from "yjs";

import { canRecreate, fromShared, isShared, plan, readShared, toShared, type SharedAnnotation } from "./annots";

/** A pdfium engine on the calling thread from the wasm bytes (`@embedpdf/pdfium/pdfium.wasm`); it renders nothing. */
export async function createPdfiumEngine(wasm: ArrayBuffer | Uint8Array): Promise<PdfEngine> {
  const module = await init({ wasmBinary: wasm instanceof Uint8Array ? wasm.slice().buffer : wasm });
  // No fallback fonts: annotations bring their own appearance, and nothing is fetched.
  const native = new PdfiumNative(module, { fontFallback: null });
  return new PdfiumEngine(native, { imageConverter: () => Promise.reject(new Error("rendering is off")) }) as unknown as PdfEngine;
}

/** Every annotation of a PDF, flattened over pages. */
export async function readAnnotations(engine: PdfEngine, bytes: Uint8Array): Promise<PdfAnnotationObject[]> {
  const doc = await engine.openDocumentBuffer({ id: crypto.randomUUID(), content: bytes.slice().buffer }).toPromise();
  try {
    const pages = await engine.getAllAnnotations(doc).toPromise();
    return Object.values(pages).flat();
  } finally {
    await engine.closeDocument(doc).toPromise();
  }
}

/** The file with its annotations replaced by `shared` (the room's set); other annotations and form fields stay. */
export async function writeAnnotations(engine: PdfEngine, bytes: Uint8Array, shared: readonly SharedAnnotation[]): Promise<Uint8Array> {
  const doc = await engine.openDocumentBuffer({ id: crypto.randomUUID(), content: bytes.slice().buffer }).toPromise();
  try {
    const pages = await engine.getAllAnnotations(doc).toPromise();
    const local = Object.values(pages).flat();
    const byId = new Map(local.map((one) => [one.id, one]));
    const steps = plan(local.filter(isShared).map(toShared), shared);
    // An annotation on a page the file does not have (a room from a longer version) is left out.
    const page = (index: number) => doc.pages.find((one) => one.index === index);
    for (const one of steps.remove) {
      const original = byId.get(one.id);
      const at = original && page(original.pageIndex);
      if (original && at) await engine.removePageAnnotation(doc, at, original).toPromise();
    }
    for (const one of steps.update) {
      const original = byId.get(one.id);
      const from = original && page(original.pageIndex);
      const to = page(one.pageIndex);
      if (!original || !from || !to) continue;
      if (original.pageIndex !== one.pageIndex) {
        await engine.removePageAnnotation(doc, from, original).toPromise();
        if (canRecreate(one)) await engine.createPageAnnotation(doc, to, fromShared(one)).toPromise();
      } else await engine.updatePageAnnotation(doc, to, fromShared(one)).toPromise();
    }
    for (const one of steps.create) {
      const to = page(one.pageIndex);
      if (to && canRecreate(one)) await engine.createPageAnnotation(doc, to, fromShared(one)).toPromise();
    }
    return new Uint8Array(await engine.saveAsCopy(doc).toPromise());
  } finally {
    await engine.closeDocument(doc).toPromise();
  }
}

/** A room's snapshot: the file it was seeded from with the room's annotations written in. */
export function snapshotRoom(engine: PdfEngine, bytes: Uint8Array, doc: Y.Doc): Promise<Uint8Array> {
  return writeAnnotations(engine, bytes, readShared(doc));
}
