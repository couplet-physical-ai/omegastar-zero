/**
 * Which files open in a live room, and the server's side of each kind, with the editors' own library cores running
 * headless under Bun. Every room is written into its file by the server:
 * - Word: the room is sequenced by Folio's authority (the server runs it, the editors follow it) and saved
 *   by replaying its journal over the seed.
 * - Spreadsheets (xlsx, csv): the server fills the room with the shared workbook and saves by reading it back
 *   over the seed (whose theme the room does not carry). A CSV is read as the editor reads it, never
 *   with a spreadsheet's automatic conversions, and written back in its own dialect (`csv.ts`).
 * - Slides: one elected editor fills the room (the viewer's own binding). The server saves by reading the room's
 *   slides back over the seed (masters, layouts and the theme come from the seed).
 * - PDF: one elected editor copies the file's annotations into the room; the server saves by writing the room's
 *   annotations into the seed with pdfium (`pdf.ts`).
 *
 * The heavy steps (parsing a file, writing one) run in the blocking pool as `drive.liveBase` and `drive.liveExport`
 * (`src/blocking-tasks.ts` lists `tasks` below as `drive`), never on the event loop.
 */

import type { Workbook } from "ooxml-core/xlsx";
import * as Y from "yjs";

import { runBlocking } from "../../../core/blocking.ts";

/** A file kind with a live room. */
export type LiveKind = "docx" | "xlsx" | "csv" | "pptx" | "pdf";

/** Who fills a new room from the file: the server, or one elected editor (the library's binding does it). */
export type SeededBy = "server" | "client";

const BY_EXTENSION: Record<string, LiveKind> = {
  docx: "docx",
  xlsx: "xlsx",
  csv: "csv",
  pptx: "pptx",
  pdf: "pdf",
};

const BY_MIME: Record<string, LiveKind> = {
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "text/csv": "csv",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/pdf": "pdf",
};

/** The live kind of a file by its name, then its type; null when no editor takes it. */
export function kindOf(name: string, mime: string | null): LiveKind | null {
  const dot = name.lastIndexOf(".");
  const ext = dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
  return BY_EXTENSION[ext] ?? (mime === null ? null : (BY_MIME[mime.split(";")[0]?.trim().toLowerCase() ?? ""] ?? null));
}

/** Who fills new rooms of `kind`. */
export function seededBy(kind: LiveKind): SeededBy {
  return kind === "docx" || kind === "xlsx" || kind === "csv" ? "server" : "client";
}

/** The Yjs root Folio's canonical room keeps its journal in (a change there is a change to the document). */
export const DOCX_JOURNAL = "folio.canonical.journal";
/** The Yjs map where Folio's authority records the snapshot id of the room's seed (key `snapshot`). */
export const DOCX_ROOM = "folio.canonical.room";

/** A Word room's revision 0, which its authority is seeded with. */
export interface DocxBase {
  snapshot: string;
  /** Folio's `Document` (plain data that crosses threads). */
  document: unknown;
}

/** What a room needs from its seed: a Word room's base, or a spreadsheet room's first update. */
export type Base = { kind: "docx"; base: DocxBase } | { kind: "update"; update: Uint8Array } | { kind: "none" };

/** What the pool's tasks get: the room's kind, its seed and the file's name (a CSV's sheet is named after it). */
interface FileArgs {
  kind: LiveKind;
  seed: Uint8Array;
  name: string;
}

// The workbook a spreadsheet room is laid over.
async function baseWorkbook(args: FileArgs): Promise<Workbook> {
  if (args.kind === "csv") {
    const { csvWorkbook } = await import("./csv.ts");
    return csvWorkbook(args.seed, args.name);
  }
  const { loadWorkbook } = await import("ooxml-core/xlsx/load");
  return await loadWorkbook(args.seed);
}

// The pool's tasks; each imports its library on first use, so the server starts without them.
async function liveBase(args: FileArgs): Promise<Base> {
  if (args.kind === "docx") {
    const { FolioDocxReviewer } = await import("@stll/folio-core/server");
    const base = await FolioDocxReviewer.openRoomBase(bufferOf(args.seed));
    return { kind: "docx", base: { snapshot: base.snapshot, document: base.document } };
  }
  if (args.kind === "xlsx" || args.kind === "csv") {
    const { writeSharedWorkbook } = await import("ooxml-core/xlsx/collab");
    const workbook = await baseWorkbook(args);
    // A client id of its own: a seed is written once per room, never twice under one id.
    const doc = new Y.Doc();
    writeSharedWorkbook(doc, workbook);
    return { kind: "update", update: Y.encodeStateAsUpdate(doc) };
  }
  return { kind: "none" };
}

async function liveExport(args: FileArgs & { state: Uint8Array }): Promise<Uint8Array> {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, args.state);
  if (args.kind === "docx") {
    const { FolioDocxReviewer } = await import("@stll/folio-core/server");
    const { readCanonicalYjsJournal } = await import("@stll/folio-core/controller/canonicalYjsRoom");
    const snapshot = doc.getMap(DOCX_ROOM).get("snapshot");
    if (typeof snapshot !== "string") {
      // No authority ever served the room: nothing was sequenced, the file is its seed.
      return args.seed;
    }
    const journal = readCanonicalYjsJournal({ doc, snapshot });
    if (journal.isErr()) {
      throw journal.error;
    }
    const reviewer = await FolioDocxReviewer.fromBuffer(bufferOf(args.seed));
    reviewer.applyRoomJournal(journal.value);
    return new Uint8Array(await reviewer.toBuffer());
  }
  if (args.kind === "xlsx" || args.kind === "csv") {
    const { readSharedWorkbook } = await import("ooxml-core/xlsx/collab");
    const workbook = readSharedWorkbook(doc, await baseWorkbook(args));
    if (args.kind === "csv") {
      const { csvBytes, csvDialect } = await import("./csv.ts");
      return csvBytes(workbook, csvDialect(args.seed));
    }
    const { saveWorkbook } = await import("ooxml-core/xlsx/load");
    return await saveWorkbook(workbook, "xlsx");
  }
  if (args.kind === "pptx") {
    const { PptxHandler } = await import("ooxml-core/pptx");
    const { readSlidesFromYDoc } = await import("ooxml-core/pptx/editor/render/collaboration-sync");
    const slides = readSlidesFromYDoc(doc as unknown as Parameters<typeof readSlidesFromYDoc>[0]);
    if (slides.length === 0) {
      // A room is filled before it is saved; an empty one is never written over a deck.
      throw new Error("the room holds no slides");
    }
    const handler = new PptxHandler();
    await handler.load(bufferOf(args.seed));
    return new Uint8Array(await handler.save(slides));
  }
  const { writePdfRoom } = await import("./pdf.ts");
  return await writePdfRoom(args.seed, doc);
}

function bufferOf(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** The tasks `src/blocking-tasks.ts` lists as `drive` (run as `drive.liveBase` and `drive.liveExport`). */
export const tasks = { liveBase, liveExport };

// In the blocking pool (its inline mode, for hosts without workers, is the pool's own switch). `moved`: a buffer
// of the caller's own that goes to the worker instead of being copied.
function pooled<T, A>(task: keyof typeof tasks, args: A, moved?: Uint8Array): Promise<T> {
  const whole = moved !== undefined && moved.byteOffset === 0 && moved.byteLength === moved.buffer.byteLength;
  return runBlocking<T>(`drive.${task}`, args, whole ? { transfer: [moved.buffer as ArrayBuffer] } : {});
}

/** What a room of `kind` seeded from `seed` (file `name`) starts with. */
export function baseOf(kind: LiveKind, seed: Uint8Array, name: string): Promise<Base> {
  if (seededBy(kind) === "client") {
    return Promise.resolve({ kind: "none" });
  }
  return pooled("liveBase", { kind, seed, name });
}

/**
 * The file a room holds now: its seed (file `name`) with the room's document `state` applied. `state` moves
 * to the pool's worker (the caller's copy is emptied).
 */
export function exportFile(kind: LiveKind, seed: Uint8Array, state: Uint8Array, name: string): Promise<Uint8Array> {
  return pooled("liveExport", { kind, seed, state, name }, state);
}
