// The PDF editor's engine side under node: EmbedPDF's real plugins (no DOM), two clients joined through Y.Docs,
// and the saved file read back with pdf.js. testdata/example.pdf was made with jsPDF (neutral text and one note
// without a name, so each open gives it a new id). testdata/corpus holds neutral PDFs of many structures
// (testdata/make-corpus.ts writes them); set OMZ_PDF_CORPUS to a folder of PDFs to open those too.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import { PluginRegistry, createPluginRegistration } from "@embedpdf/core";
import { PdfAnnotationSubtype, type PdfAnnotationObject, type PdfEngine } from "@embedpdf/models";
import { AnnotationPlugin, AnnotationPluginPackage, LockModeType, type AnnotationScope, type HandlerServices } from "@embedpdf/plugin-annotation";
import { DocumentManagerPlugin, DocumentManagerPluginPackage } from "@embedpdf/plugin-document-manager";
import { ExportPlugin, ExportPluginPackage } from "@embedpdf/plugin-export";
import { InteractionManagerPlugin, InteractionManagerPluginPackage } from "@embedpdf/plugin-interaction-manager";
import { SelectionPluginPackage } from "@embedpdf/plugin-selection";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

import { ANNOTATIONS, META, fingerprint, readShared, toShared, type SharedAnnotation } from "./annots";
import { createPdfiumEngine, readAnnotations, snapshotRoom, writeAnnotations } from "./snapshot";
import { bindAnnotations, type AnnotationScopeLike } from "./sync";
import { tuneTools } from "./tools";

const require = createRequire(import.meta.url);
const WASM = readFileSync(require.resolve("@embedpdf/pdfium/pdfium.wasm"));
const EXAMPLE = new Uint8Array(readFileSync(new URL("./testdata/example.pdf", import.meta.url)));
const DOC = "file";
/** Every corpus file: testdata/corpus, then OMZ_PDF_CORPUS when it names a folder. */
const CORPUS = [fileURLToPath(new URL("./testdata/corpus/", import.meta.url)), process.env.OMZ_PDF_CORPUS ?? ""]
  .filter((dir) => dir !== "" && existsSync(dir))
  .flatMap((dir) => readdirSync(dir).filter((name) => name.endsWith(".pdf")).toSorted().map((name) => join(dir, name)));

const rect = (x: number, y: number, width: number, height: number) => ({ origin: { x, y }, size: { width, height } });
const highlight = (id: string, color = "#f2c94c") =>
  ({ id, pageIndex: 0, type: PdfAnnotationSubtype.HIGHLIGHT, rect: rect(72, 76, 170, 16), segmentRects: [rect(72, 76, 170, 16)], strokeColor: color, color, opacity: 1 }) as PdfAnnotationObject;
const ink = (id: string) =>
  ({ id, pageIndex: 0, type: PdfAnnotationSubtype.INK, rect: rect(80, 200, 200, 40), inkList: [{ points: [0, 1, 2, 3, 4].map((i) => ({ x: 80 + i * 50, y: 200 + (i % 2) * 40 })) }], strokeColor: "#e5776c", color: "#e5776c", strokeWidth: 3, opacity: 1 }) as PdfAnnotationObject;
const textNote = (id: string, contents: string) =>
  ({ id, pageIndex: 1, type: PdfAnnotationSubtype.TEXT, rect: rect(300, 60, 24, 24), contents, strokeColor: "#f2c94c", color: "#f2c94c", opacity: 1 }) as PdfAnnotationObject;

/** What pdf.js finds in a saved file: subtype and text of every annotation, by page (`pages` gets the page count). */
async function pdfjsAnnotations(bytes: Uint8Array, pages?: { count: number }): Promise<string[]> {
  const task = getDocument({ data: bytes.slice(), verbosity: 0 });
  const pdf = await task.promise;
  if (pages) pages.count = pdf.numPages;
  const out: string[] = [];
  for (let page = 1; page <= pdf.numPages; page += 1) {
    for (const one of await (await pdf.getPage(page)).getAnnotations()) {
      const contents = (one as { contentsObj?: { str?: string } }).contentsObj?.str ?? "";
      out.push(`${page}:${String(one.subtype)}${contents ? `:${contents}` : ""}`);
    }
  }
  await task.destroy();
  return out.toSorted();
}

const settle = async (scope: AnnotationScope) => {
  for (let round = 0; round < 50 && (await scope.commit().toPromise(), scope.getState().hasPendingChanges); round += 1) await new Promise((resolve) => setTimeout(resolve, 20));
};

interface Client {
  scope: AnnotationScope;
  registry: PluginRegistry;
  doc: Y.Doc;
  changes: number;
  stop(): void;
  save(): Promise<Uint8Array>;
}

const open: Client[] = [];
afterEach(() => {
  for (const client of open.splice(0)) {
    client.stop();
    client.registry.destroy();
  }
});

/** One person's editor without a screen: EmbedPDF's own plugins on its own engine, bound to `doc`. */
async function openEditor(doc: Y.Doc, { seeder = false, readOnly = false, bytes = EXAMPLE as Uint8Array } = {}): Promise<Client> {
  const engine = await createPdfiumEngine(WASM);
  const registry = new PluginRegistry(engine);
  registry.registerPluginBatch([
    createPluginRegistration(DocumentManagerPluginPackage, {}),
    createPluginRegistration(InteractionManagerPluginPackage),
    createPluginRegistration(SelectionPluginPackage),
    createPluginRegistration(AnnotationPluginPackage, { annotationAuthor: "Ada Example", ...(readOnly ? { locked: { type: LockModeType.All } } : {}) }),
    createPluginRegistration(ExportPluginPackage),
  ]);
  await registry.initialize();
  const annotations = registry.getPlugin<AnnotationPlugin>(AnnotationPlugin.id)!.provides();
  tuneTools(annotations);
  const loaded = new Promise<void>((resolve) => {
    const off = annotations.onAnnotationEvent((event) => {
      if (event.type === "loaded") {
        off();
        resolve();
      }
    });
  });
  const manager = registry.getPlugin<DocumentManagerPlugin>(DocumentManagerPlugin.id)!.provides();
  const opened = await manager.openDocumentBuffer({ buffer: bytes.slice().buffer, name: "example.pdf", documentId: DOC }).toPromise();
  await opened.task.toPromise();
  await loaded;
  const scope = annotations.forDocument(DOC);
  const one: Client = {
    scope,
    registry,
    doc,
    changes: 0,
    stop: () => undefined,
    async save() {
      await settle(scope);
      return new Uint8Array(await registry.getPlugin<ExportPlugin>(ExportPlugin.id)!.provides().forDocument(DOC).saveAsCopy().toPromise());
    },
  };
  one.stop = bindAnnotations({ doc, scope: scope as unknown as AnnotationScopeLike, seeder, readOnly, seeded: () => undefined, onChange: () => (one.changes += 1) });
  open.push(one);
  return one;
}

/** Two Y.Docs joined in-process, like two browsers on one room; `pause` holds updates until `resume`. */
function joined() {
  const a = new Y.Doc();
  const b = new Y.Doc();
  let held: Array<() => void> | null = null;
  const relay = (from: Y.Doc, to: Y.Doc) =>
    from.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === "relay") return;
      const send = () => Y.applyUpdate(to, update, "relay");
      if (held) held.push(send);
      else send();
    });
  relay(a, b);
  relay(b, a);
  return {
    a,
    b,
    pause: () => (held = []),
    resume: () => {
      const queue = held ?? [];
      held = null;
      for (const send of queue) send();
    },
  };
}

/** A client's annotations, comparable across clients whatever ids the file gave them. */
const view = (one: Client) =>
  one.scope
    .getAnnotations()
    .map((tracked) => toShared(tracked.object))
    .filter((annotation) => annotation.type !== PdfAnnotationSubtype.POPUP)
    .map((annotation) => `${fingerprint(annotation)}|${String(annotation.strokeColor ?? annotation.color ?? "")}`)
    .toSorted();

describe("PDF editor engine", () => {
  it("opens the example file and reads its note", async () => {
    const engine = await createPdfiumEngine(WASM);
    const found = await readAnnotations(engine, EXAMPLE);
    expect(found.map((one) => [one.type, one.contents ?? ""])).toEqual(expect.arrayContaining([[PdfAnnotationSubtype.TEXT, "Existing note"]]));
  });

  describe("opens every corpus PDF and saves it back", () => {
    let engine: Promise<PdfEngine> | undefined;
    it("has corpus files", () => {
      expect(CORPUS.length).toBeGreaterThanOrEqual(13);
    });
    it.each(CORPUS.map((path) => [basename(path), path]))("%s", async (name, path) => {
      engine ??= createPdfiumEngine(WASM);
      const pdfium = await engine;
      const bytes = new Uint8Array(readFileSync(path));
      const doc = await pdfium.openDocumentBuffer({ id: name, content: bytes.slice().buffer }).toPromise();
      const pageCount = doc.pageCount;
      await pdfium.closeDocument(doc).toPromise();
      expect(pageCount).toBeGreaterThan(0);
      const saved = await writeAnnotations(pdfium, bytes, [toShared(highlight("h1"))]);
      const pages = { count: 0 };
      expect(await pdfjsAnnotations(saved, pages)).toContain("1:Highlight");
      expect(pages.count).toBe(pageCount);
    });
  });

  it("saves a highlight and a note into the PDF", async () => {
    const room = new Y.Doc();
    const one = await openEditor(room, { seeder: true });
    one.scope.createAnnotation(0, highlight("h1"));
    one.scope.createAnnotation(1, textNote("n1", "Check the second table"));
    expect(one.changes).toBe(2);
    const saved = await one.save();
    expect(await pdfjsAnnotations(saved)).toEqual(expect.arrayContaining(["1:Highlight", "1:Text:Existing note", "2:Text:Check the second table"]));
    // The server path writes the same file from the room alone.
    const engine = await createPdfiumEngine(WASM);
    const fromRoom = await snapshotRoom(engine, EXAMPLE, room);
    expect(await pdfjsAnnotations(fromRoom)).toEqual(await pdfjsAnnotations(saved));
  });

  it("puts a drawn stroke into the room as soon as the pen lifts, and keeps the pen for the next one", async () => {
    const room = new Y.Doc();
    const ada = await openEditor(room, { seeder: true });
    const strokes = () => readShared(room).filter((entry) => entry.type === PdfAnnotationSubtype.INK);
    // The page's pointer handlers, as the page on screen registers them, with the pen chosen.
    const stopPage = ada.registry.getPlugin<AnnotationPlugin>(AnnotationPlugin.id)!.registerPageHandlers(DOC, 0, 1, { services: {} as HandlerServices, onPreview: () => undefined });
    ada.scope.setActiveTool("ink");
    const page = ada.registry.getPlugin<InteractionManagerPlugin>(InteractionManagerPlugin.id)!.provides().getHandlersForScope({ type: "page", documentId: DOC, pageIndex: 0 });
    if (!page) throw new Error("no page handlers");
    // The pointer event as the page passes it on: nothing stopped it before the pen's handler.
    const pointer = { isImmediatePropagationStopped: () => false } as unknown as Parameters<NonNullable<typeof page.onPointerDown>>[1];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      page.onPointerDown?.({ x: 100, y: 300 }, pointer, "ink");
      page.onPointerMove?.({ x: 160, y: 320 }, pointer, "ink");
      page.onPointerMove?.({ x: 220, y: 310 }, pointer, "ink");
      page.onPointerUp?.({ x: 220, y: 310 }, pointer, "ink");
      expect(strokes()).toHaveLength(0);
      // The pen lifted: the stroke is in the room on the next turn, not after a wait for more strokes.
      vi.advanceTimersByTime(0);
      expect(strokes()).toHaveLength(1);
      expect(ada.changes).toBe(1);
    } finally {
      vi.useRealTimers();
      stopPage();
    }
    expect(ada.scope.getSelectedAnnotations()).toEqual([]);
    expect(ada.scope.getActiveTool()?.id).toBe("ink");
    const saved = await ada.save();
    expect(await pdfjsAnnotations(saved)).toEqual(expect.arrayContaining(["1:Ink"]));
  });

  it("seeds the room from the file once", async () => {
    const room = new Y.Doc();
    let seeded = 0;
    const engine = await createPdfiumEngine(WASM);
    const before = await readAnnotations(engine, EXAMPLE);
    const one = await openEditor(room, { seeder: true });
    expect(room.getMap(META).get("seeded")).toBe(true);
    expect(readShared(room).map((entry) => entry.type)).toEqual([PdfAnnotationSubtype.TEXT]);
    expect(before.some((entry) => entry.type === PdfAnnotationSubtype.POPUP)).toBe(true);
    one.stop();
    one.stop = bindAnnotations({ doc: room, scope: one.scope as unknown as AnnotationScopeLike, seeder: false, readOnly: false, seeded: () => (seeded += 1), onChange: () => undefined });
    expect(seeded).toBe(0);
    expect(readShared(room)).toHaveLength(1);
  });

  it("brings two people to the same annotations", async () => {
    const link = joined();
    const ada = await openEditor(link.a, { seeder: true });
    const ben = await openEditor(link.b);
    // Each open named the file's unnamed note differently; the room still holds one note.
    expect(ada.scope.getAnnotations().find((one) => one.object.type === PdfAnnotationSubtype.TEXT)?.object.id).not.toBe(
      ben.scope.getAnnotations().find((one) => one.object.type === PdfAnnotationSubtype.TEXT)?.object.id,
    );
    expect(view(ada)).toEqual(view(ben));

    ada.scope.createAnnotation(0, highlight("h1"));
    ben.scope.createAnnotation(0, ink("i1"));
    expect(view(ben)).toEqual(view(ada));
    expect(view(ada)).toHaveLength(3);

    // Ben recolours Ada's highlight; Ada deletes the file's note through her own id for it.
    ben.scope.updateAnnotation(0, "h1", { strokeColor: "#7ea4de", color: "#7ea4de" } as Partial<PdfAnnotationObject>);
    const adasNote = ada.scope.getAnnotations().find((one) => one.object.type === PdfAnnotationSubtype.TEXT)!.object;
    ada.scope.deleteAnnotation(adasNote.pageIndex, adasNote.id);
    expect(view(ada)).toEqual(view(ben));
    expect(view(ada).some((entry) => entry.endsWith("#7ea4de"))).toBe(true);
    expect(readShared(link.a).map((entry) => entry.type).toSorted((x, y) => x - y)).toEqual([PdfAnnotationSubtype.HIGHLIGHT, PdfAnnotationSubtype.INK]);

    // Both save the same annotations.
    const [fromAda, fromBen] = [await ada.save(), await ben.save()];
    expect(await pdfjsAnnotations(fromBen)).toEqual(await pdfjsAnnotations(fromAda));
    expect((await pdfjsAnnotations(fromBen)).filter((entry) => !entry.includes("Popup"))).toEqual(["1:Highlight", "1:Ink"]);
  });

  it("merges edits made while apart", async () => {
    const link = joined();
    const ada = await openEditor(link.a, { seeder: true });
    const ben = await openEditor(link.b);
    link.pause();
    ada.scope.createAnnotation(1, textNote("n2", "Written offline"));
    ben.scope.createAnnotation(0, highlight("h2"));
    expect(view(ada)).not.toEqual(view(ben));
    link.resume();
    expect(view(ada)).toEqual(view(ben));
    expect(readShared(link.b)).toHaveLength(3);
  });

  it("catches up a person who joined before the room was seeded, and starts over when the room is refilled", async () => {
    const link = joined();
    const early = await openEditor(link.b);
    expect(readShared(link.b)).toEqual([]);
    const ada = await openEditor(link.a, { seeder: true });
    expect(view(early)).toEqual(view(ada));
    ada.scope.createAnnotation(0, highlight("h5"));
    expect(view(early)).toEqual(view(ada));

    // The frame empties the room (the file changed outside it) and a seeder fills it from the newer file.
    const newer = await ada.save();
    ada.stop();
    link.a.transact(() => {
      link.a.getMap(ANNOTATIONS).clear();
      link.a.getMap(META).clear();
    }, "frame");
    const again = await openEditor(link.a, { seeder: true, bytes: newer });
    expect(readShared(link.b).map((entry) => entry.type).toSorted((x, y) => x - y)).toEqual([PdfAnnotationSubtype.TEXT, PdfAnnotationSubtype.HIGHLIGHT].toSorted((x, y) => x - y));
    expect(view(early)).toEqual(view(again));
  });

  it("lets a viewer see changes and never write them", async () => {
    const link = joined();
    const ada = await openEditor(link.a, { seeder: true });
    const viewer = await openEditor(link.b, { readOnly: true });
    expect(viewer.scope.getLocked().type).toBe(LockModeType.All);
    expect(viewer.registry.getPlugin<AnnotationPlugin>(AnnotationPlugin.id)!.provides().isToolLocked("highlight")).toBe(true);

    ada.scope.createAnnotation(0, highlight("h3"));
    expect(view(viewer)).toEqual(view(ada));

    // A change that slips past the lock is put back from the room and never reaches it.
    const before = JSON.stringify(readShared(link.b).map((entry: SharedAnnotation) => entry.id).toSorted());
    viewer.scope.createAnnotation(0, ink("sneaky"));
    viewer.scope.deleteAnnotation(0, "h3");
    await settle(viewer.scope);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await settle(viewer.scope);
    expect(JSON.stringify(readShared(link.b).map((entry) => entry.id).toSorted())).toBe(before);
    expect(view(viewer)).toEqual(view(ada));
    expect(viewer.changes).toBe(0);
    expect(link.a.getMap(ANNOTATIONS).has("sneaky")).toBe(false);
  });
});

/** The engine and the shared state are plain data for the server. */
describe("snapshot without a screen", () => {
  it("writes the room into the file the room was seeded from", async () => {
    const engine: PdfEngine = await createPdfiumEngine(WASM);
    const room = new Y.Doc();
    const map = room.getMap<SharedAnnotation>(ANNOTATIONS);
    for (const one of await readAnnotations(engine, EXAMPLE)) if (one.type === PdfAnnotationSubtype.TEXT) map.set(one.id, toShared(one));
    map.set("h4", toShared(highlight("h4")));
    room.getMap(META).set("seeded", true);
    const once = await snapshotRoom(engine, EXAMPLE, room);
    expect(await pdfjsAnnotations(once)).toEqual(expect.arrayContaining(["1:Highlight", "1:Text:Existing note"]));
    // The file's note was deleted in the room: the next snapshot drops it, even from a file that already has it.
    for (const [id, entry] of map) if (entry.type === PdfAnnotationSubtype.TEXT) map.delete(id);
    const twice = await snapshotRoom(engine, once, room);
    expect((await pdfjsAnnotations(twice)).filter((entry) => entry.includes("Text"))).toEqual([]);
  });
});
