/**
 * The server's snapshot of a PDF room: the file it was seeded from, with the room's annotations written
 * in by EmbedPDF's pdfium engine (no page is drawn). The room keeps every annotation as JSON in the Y.Map
 * `pdf.annotations`, keyed by id; form fields, links and popups stay the file's own.
 *
 * The matching rules are the PDF editor's (app/src/modules/drive/editors/pdf/annots.ts and snapshot.ts).
 * An annotation is matched by id, else by page, type, place and text, since EmbedPDF names an unnamed annotation anew
 * each time a file opens. Change both together.
 */

import { PdfEngine as PdfiumEngine, PdfiumNative } from "@embedpdf/engines/pdfium";
import { type PdfAnnotationObject, PdfAnnotationSubtype, type PdfEngine } from "@embedpdf/models";
import { init } from "@embedpdf/pdfium";
import wasmPath from "@embedpdf/pdfium/pdfium.wasm" with { type: "file" };
import type * as Y from "yjs";

/** The Y.Map of a PDF room that holds its annotations, `id → SharedAnnotation`. */
export const PDF_ANNOTATIONS = "pdf.annotations";

/** One annotation as the room stores it: EmbedPDF's object as JSON, dates as ISO strings. */
type SharedAnnotation = { id: string; type: PdfAnnotationSubtype; pageIndex: number } & Record<string, unknown>;

const FILE_ONLY = new Set<PdfAnnotationSubtype>([PdfAnnotationSubtype.WIDGET, PdfAnnotationSubtype.LINK, PdfAnnotationSubtype.POPUP]);
const NOT_RECREATED = new Set<PdfAnnotationSubtype>([PdfAnnotationSubtype.STAMP]);
const isShared = (a: { type: PdfAnnotationSubtype }): boolean => !FILE_ONLY.has(a.type);
const canRecreate = (a: { type: PdfAnnotationSubtype }): boolean => !NOT_RECREATED.has(a.type);
const DATE_KEYS = ["created", "modified"] as const;
const IGNORED = new Set(["id", "created", "modified", "appearanceModes", "author"]);

function toShared(a: PdfAnnotationObject): SharedAnnotation {
  return JSON.parse(JSON.stringify(a)) as SharedAnnotation;
}

function fromShared(shared: SharedAnnotation): PdfAnnotationObject {
  const copy: Record<string, unknown> = structuredClone(shared);
  for (const key of DATE_KEYS) {
    const value = copy[key];
    if (typeof value === "string") {
      copy[key] = new Date(value);
    }
  }
  return copy as unknown as PdfAnnotationObject;
}

function canonical(value: unknown): unknown {
  if (typeof value === "number") {
    return Math.round(value * 100) / 100;
  }
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).toSorted()) {
      const field = (value as Record<string, unknown>)[key];
      if (IGNORED.has(key) || field === undefined || field === null) {
        continue;
      }
      out[key] = canonical(field);
    }
    return out;
  }
  if (typeof value === "string" && /^#[0-9a-f]{3,8}$/iu.test(value)) {
    return value.toLowerCase();
  }
  return value;
}

function same(a: SharedAnnotation, b: SharedAnnotation): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

const round = (value: unknown): string => (typeof value === "number" ? value.toFixed(1) : "");

function fingerprint(a: SharedAnnotation): string {
  const rect = a["rect"] as { origin?: { x?: number; y?: number }; size?: { width?: number; height?: number } } | undefined;
  const contents = typeof a["contents"] === "string" ? a["contents"] : "";
  return [a.pageIndex, a.type, round(rect?.origin?.x), round(rect?.origin?.y), round(rect?.size?.width), round(rect?.size?.height), contents].join("|");
}

interface Plan {
  create: SharedAnnotation[];
  update: SharedAnnotation[];
  remove: SharedAnnotation[];
}

// The file's annotations (`local`) against the room's (`shared`): same id first, then same place and text.
function plan(local: readonly SharedAnnotation[], shared: readonly SharedAnnotation[]): Plan {
  const byId = new Map(local.filter(isShared).map((one) => [one.id, one]));
  const aliases = new Map<string, string>();
  const unmatched: SharedAnnotation[] = [];
  for (const entry of shared) {
    if (!byId.has(entry.id)) {
      unmatched.push(entry);
    }
  }
  const claimed = new Set(shared.map((entry) => entry.id));
  const free = new Map<string, SharedAnnotation[]>();
  for (const one of byId.values()) {
    if (claimed.has(one.id)) {
      continue;
    }
    const key = fingerprint(one);
    free.set(key, [...(free.get(key) ?? []), one]);
  }
  const create: SharedAnnotation[] = [];
  for (const entry of unmatched) {
    const twin = free.get(fingerprint(entry))?.shift();
    if (twin !== undefined) {
      aliases.set(entry.id, twin.id);
      claimed.add(twin.id);
    } else {
      create.push(entry);
    }
  }
  const update: SharedAnnotation[] = [];
  for (const entry of shared) {
    const localId = aliases.get(entry.id) ?? entry.id;
    const mine = byId.get(localId);
    if (mine !== undefined && !same(mine, entry)) {
      update.push({ ...entry, id: localId });
    }
  }
  const remove = [...byId.values()].filter((one) => !claimed.has(one.id));
  return { create, update, remove };
}

let engineOnce: Promise<PdfEngine> | null = null;

// One pdfium engine per thread, from the wasm embedded in the server; it renders nothing and fetches nothing.
function engine(): Promise<PdfEngine> {
  engineOnce ??= (async () => {
    const wasm = await Bun.file(wasmPath).arrayBuffer();
    const module = await init({ wasmBinary: wasm });
    const native = new PdfiumNative(module, { fontFallback: null });
    return new PdfiumEngine(native, { imageConverter: () => Promise.reject(new Error("rendering is off")) }) as unknown as PdfEngine;
  })();
  return engineOnce;
}

/** The file `seed` with its annotations replaced by those of the room `doc`; other annotations and fields stay. */
export async function writePdfRoom(seed: Uint8Array, doc: Y.Doc): Promise<Uint8Array> {
  const pdf = await engine();
  const shared = [...doc.getMap<SharedAnnotation>(PDF_ANNOTATIONS).values()];
  const file = await pdf.openDocumentBuffer({ id: crypto.randomUUID(), content: seed.slice().buffer }).toPromise();
  try {
    const pages = await pdf.getAllAnnotations(file).toPromise();
    const local = Object.values(pages).flat();
    const byId = new Map(local.map((one) => [one.id, one]));
    const steps = plan(local.filter(isShared).map(toShared), shared);
    // An annotation on a page the file lacks (from a room of a longer version) is left out.
    const page = (index: number) => file.pages.find((one) => one.index === index);
    for (const one of steps.remove) {
      const original = byId.get(one.id);
      const at = original === undefined ? undefined : page(original.pageIndex);
      if (original !== undefined && at !== undefined) {
        await pdf.removePageAnnotation(file, at, original).toPromise();
      }
    }
    for (const one of steps.update) {
      const original = byId.get(one.id);
      const from = original === undefined ? undefined : page(original.pageIndex);
      const to = page(one.pageIndex);
      if (original === undefined || from === undefined || to === undefined) {
        continue;
      }
      if (original.pageIndex === one.pageIndex) {
        await pdf.updatePageAnnotation(file, to, fromShared(one)).toPromise();
        continue;
      }
      await pdf.removePageAnnotation(file, from, original).toPromise();
      if (canRecreate(one)) {
        await pdf.createPageAnnotation(file, to, fromShared(one)).toPromise();
      }
    }
    for (const one of steps.create) {
      const to = page(one.pageIndex);
      if (to !== undefined && canRecreate(one)) {
        await pdf.createPageAnnotation(file, to, fromShared(one)).toPromise();
      }
    }
    return new Uint8Array(await pdf.saveAsCopy(file).toPromise());
  } finally {
    await pdf.closeDocument(file).toPromise();
  }
}

/** The annotations of a PDF as the room stores them (tests; the editor seeds rooms the same way). */
export async function pdfAnnotations(bytes: Uint8Array): Promise<Record<string, unknown>[]> {
  const pdf = await engine();
  const file = await pdf.openDocumentBuffer({ id: crypto.randomUUID(), content: bytes.slice().buffer }).toPromise();
  try {
    return Object.values(await pdf.getAllAnnotations(file).toPromise())
      .flat()
      .filter(isShared)
      .map(toShared);
  } finally {
    await pdf.closeDocument(file).toPromise();
  }
}
