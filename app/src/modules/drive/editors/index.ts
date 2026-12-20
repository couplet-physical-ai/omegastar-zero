// The four in-app editors, registered with the editor hook (../editors.ts). Each is its own chunk, loaded only
// when a file of its type opens (or its row is pointed at). The blank files the New menu makes are tiny chunks
// of their own.
import { lazy } from "react";

import { registerEditor } from "../editors";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

const load = {
  docx: () => import("./docx/index"),
  xlsx: () => import("./xlsx/index"),
  pptx: () => import("./pptx/index"),
  pdf: () => import("./pdf/index"),
};

// The Word editor reads the file while the room syncs and shows it once the room has synced.
registerEditor({ id: "docx", name: "Document", types: [".docx", DOCX], edits: true, opensEarly: true, component: lazy(load.docx), preload: load.docx });
// The spreadsheet editor opens the file beside the room's sync and joins the room once it has synced.
registerEditor({ id: "xlsx", name: "Spreadsheet", types: [".xlsx", ".csv", XLSX, "text/csv"], edits: true, opensEarly: true, component: lazy(load.xlsx), preload: load.xlsx });
// The slides editor reads the file while the room syncs and joins the room once it has synced.
registerEditor({ id: "pptx", name: "Presentation", types: [".pptx", PPTX], edits: true, opensEarly: true, component: lazy(load.pptx), preload: load.pptx });
// The PDF engine (its worker and pdfium's wasm) starts when a PDF opens, beside the room.
// The document opens while the room syncs; its annotations join the room after.
const warmPdf = () => void load.pdf().then((pdf) => pdf.warmEngine(), () => undefined);
registerEditor({ id: "pdf", name: "PDF", types: [".pdf", "application/pdf"], edits: true, opensEarly: true, component: lazy(load.pdf), preload: load.pdf, warm: warmPdf });

/** What Drive's New menu makes: a blank file of each kind, opened in its editor at once. */
export interface NewKind {
  id: "docx" | "xlsx" | "pptx";
  /** The menu's words. */
  label: string;
  /** The new file's name before numbering ("Untitled document.docx"). */
  name: string;
  mime: string;
  icon: "doc" | "grid" | "box";
  blank: () => Promise<Blob>;
}

export const NEW_KINDS: readonly NewKind[] = [
  { id: "docx", label: "Document", name: "Untitled document.docx", mime: DOCX, icon: "doc", blank: () => import("./docx/blank").then((m) => m.blankFile()) },
  { id: "xlsx", label: "Spreadsheet", name: "Untitled spreadsheet.xlsx", mime: XLSX, icon: "grid", blank: () => import("./xlsx/blank").then((m) => m.blankFile()) },
  { id: "pptx", label: "Presentation", name: "Untitled presentation.pptx", mime: PPTX, icon: "box", blank: () => import("./pptx/blank").then((m) => m.blankFile()) },
];
