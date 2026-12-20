// Writes testdata/corpus/, the PDFs pdf.test.ts opens and saves back. Each file is made here from neutral text, so
// the corpus copies nothing and carries no third-party licence. The files differ in producer and structure.
// Among them are classic and stream cross-references, object streams, an incremental update and a damaged
// cross-reference table. Others bring RC4 and AES encryption with an empty user password, form fields, notes and links,
// rotated and mixed-size pages, a linearized file and a long one. Base-14 fonts only, never embedded.
//
// Run from app/: `node src/modules/drive/editors/pdf/testdata/make-corpus.ts` (or bun). It needs Ghostscript 10
// on the PATH; pdfkit comes from server/node_modules (pdfmake brings it) and jsPDF from app/node_modules.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

import { jsPDF } from "jspdf";

const OUT = fileURLToPath(new URL("./corpus/", import.meta.url));
const DATE = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
const INFO = { Title: "Example corpus file", Author: "Ada Example", Subject: "PDF editor test", CreationDate: DATE, ModDate: DATE };
const TEXT = "Example Corp keeps this page as plain neutral text for the PDF editor tests.";

interface PdfKitDoc {
  page: { dictionary: { data: Record<string, unknown> } };
  on(event: "data", listener: (chunk: Uint8Array) => void): void;
  on(event: "end", listener: () => void): void;
  font(name: string): PdfKitDoc;
  fontSize(size: number): PdfKitDoc;
  text(text: string, x?: number, y?: number): PdfKitDoc;
  addPage(options?: Record<string, unknown>): PdfKitDoc;
  note(x: number, y: number, w: number, h: number, contents: string): PdfKitDoc;
  link(x: number, y: number, w: number, h: number, url: string): PdfKitDoc;
  highlight(x: number, y: number, w: number, h: number): PdfKitDoc;
  underline(x: number, y: number, w: number, h: number): PdfKitDoc;
  initForm(): PdfKitDoc;
  formText(name: string, x: number, y: number, w: number, h: number, options?: Record<string, unknown>): PdfKitDoc;
  formCheckbox(name: string, x: number, y: number, w: number, h: number, options?: Record<string, unknown>): PdfKitDoc;
  end(): void;
}
const serverRequire = createRequire(new URL("../../../../../../../server/package.json", import.meta.url));
const PDFDocument = serverRequire("pdfkit") as new (options: Record<string, unknown>) => PdfKitDoc;

/** A pdfkit document drawn by `draw`, as bytes. */
async function pdfkit(options: Record<string, unknown>, draw: (doc: PdfKitDoc) => void): Promise<Uint8Array> {
  const doc = new PDFDocument({ size: "LETTER", info: INFO, ...options });
  const chunks: Uint8Array[] = [];
  doc.on("data", (chunk) => chunks.push(chunk));
  const done = new Promise<void>((resolve) => doc.on("end", resolve));
  doc.font("Helvetica").fontSize(12);
  draw(doc);
  doc.end();
  await done;
  return new Uint8Array(Buffer.concat(chunks));
}

/** A file written object by object: `objects[i]` is object i + 1. `trailer` adds entries; `prev` chains an update. */
function classic(objects: (string | null)[], { base = "", trailer = "", prev = -1, header = "%PDF-1.0\n%\u00e2\u00e3\u00cf\u00d3\n", shift = 0 } = {}): string {
  let body = base === "" ? header : base;
  const offsets: [number, number][] = [];
  objects.forEach((object, i) => {
    if (object === null) return;
    offsets.push([i + 1, Buffer.byteLength(body, "latin1")]);
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const start = Buffer.byteLength(body, "latin1");
  const rows = offsets.map(([id, at]) => `${id} 1\n${String(at + shift).padStart(10, "0")} 00000 n \n`);
  const table = base === "" ? `0 ${objects.length + 1}\n0000000000 65535 f \n${rows.map((row) => row.slice(row.indexOf("\n") + 1)).join("")}` : rows.join("");
  const size = objects.length + 1;
  return `${body}xref\n${table}trailer\n<< /Size ${size} /Root 1 0 R${prev >= 0 ? ` /Prev ${prev}` : ""}${trailer} >>\nstartxref\n${start + shift}\n%%EOF\n`;
}

const stream = (content: string): string => `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`;
const page = (contents: number, size = "0 0 612 792"): string => `<< /Type /Page /Parent 2 0 R /MediaBox [${size}] /Resources << /Font << /F1 4 0 R >> >> /Contents ${contents} 0 R >>`;
const words = (text: string, y = 720): string => `BT /F1 12 Tf 72 ${y} Td (${text}) Tj ET`;
const HAND = [
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  page(5),
  "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  stream(words(TEXT)),
];

/** One cross-reference stream row for `/W [1 4 2]`. */
const row = (type: number, field: number, last: number): Buffer =>
  Buffer.from([type, (field >>> 24) & 255, (field >>> 16) & 255, (field >>> 8) & 255, field & 255, (last >>> 8) & 255, last & 255]);

/** HAND as PDF 1.5 writes it: objects 1 to 4 in a compressed object stream (6), indexed by a compressed
 * cross-reference stream (7) instead of a table. */
function objectStreams(): string {
  const inner = HAND.slice(0, 4);
  let data = "";
  const index: string[] = [];
  for (const [i, object] of inner.entries()) {
    index.push(`${i + 1} ${data.length}`);
    data += `${object}\n`;
  }
  const head = `${index.join(" ")}\n`;
  const packed = deflateSync(Buffer.from(head + data, "latin1")).toString("latin1");
  let body = "%PDF-1.5\n%\u00e2\u00e3\u00cf\u00d3\n";
  const at5 = body.length;
  body += `5 0 obj\n${HAND[4]}\nendobj\n`;
  const at6 = body.length;
  body += `6 0 obj\n<< /Type /ObjStm /N 4 /First ${head.length} /Filter /FlateDecode /Length ${packed.length} >>\nstream\n${packed}\nendstream\nendobj\n`;
  const at7 = body.length;
  const rows = Buffer.concat([row(0, 0, 65535), ...inner.map((_, i) => row(2, 6, i)), row(1, at5, 0), row(1, at6, 0), row(1, at7, 0)]);
  const xref = deflateSync(rows).toString("latin1");
  body += `7 0 obj\n<< /Type /XRef /Size 8 /W [1 4 2] /Root 1 0 R /Filter /FlateDecode /Length ${xref.length} >>\nstream\n${xref}\nendstream\nendobj\n`;
  return `${body}startxref\n${at7}\n%%EOF\n`;
}

/** Ghostscript's pdfwrite over `input` with `args`; base-14 fonts stay unembedded. */
function ghostscript(input: Uint8Array, args: string[]): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), "omz-pdf-corpus-"));
  try {
    writeFileSync(join(dir, "in.pdf"), input);
    execFileSync("gs", ["-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=pdfwrite", "-dEmbedAllFonts=false", ...args, "-o", "out.pdf", "in.pdf"], { cwd: dir, timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
    return new Uint8Array(readFileSync(join(dir, "out.pdf")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const files: Record<string, Uint8Array | string> = {};

files["classic-1.0.pdf"] = classic(HAND);

const base = classic(HAND);
const baseXref = Number(/startxref\n(\d+)/.exec(base)?.[1]);
// The update adds a second, smaller page and replaces the page tree.
files["incremental-update.pdf"] = classic([null, "<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>", null, null, null, page(7, "0 0 420 595"), stream(words("A page added by an incremental update.", 540))], {
  base,
  prev: baseXref,
});

// Every offset in the table and startxref point 7 bytes too far: readers rebuild the table by scanning.
files["damaged-xref.pdf"] = classic(HAND, { shift: 7 });

files["pdfkit-plain-1.3.pdf"] = await pdfkit({ pdfVersion: "1.3", compress: false }, (doc) => {
  doc.text(TEXT, 72, 72);
  doc.addPage({ size: "A5", layout: "landscape" }).text("A landscape A5 page.", 72, 72);
  doc.addPage({ size: "A4" }).text("An A4 page shown rotated by 90 degrees.", 72, 72);
  doc.page.dictionary.data.Rotate = 90;
});

files["pdfkit-annots-form.pdf"] = await pdfkit({ pdfVersion: "1.7" }, (doc) => {
  doc.text(TEXT, 72, 72);
  doc.note(400, 72, 20, 20, "A note from Ada Example");
  doc.link(72, 100, 160, 14, "https://example.com/");
  doc.text("example.com", 72, 100);
  doc.highlight(72, 72, 300, 14);
  doc.underline(72, 130, 200, 14);
  doc.initForm();
  doc.formText("name", 72, 180, 200, 20, { value: "Ada Example" });
  doc.formCheckbox("agree", 72, 220, 14, 14);
  doc.addPage().text("Second page.", 72, 72);
});

files["pdfkit-rc4-128.pdf"] = await pdfkit({ pdfVersion: "1.4", ownerPassword: "owner-example", permissions: { printing: "highResolution" } }, (doc) => {
  doc.text(TEXT, 72, 72);
  doc.addPage().text("Second page, RC4 128-bit encryption, empty user password.", 72, 72);
});

files["pdfkit-aes-128.pdf"] = await pdfkit({ pdfVersion: "1.6", ownerPassword: "owner-example", permissions: { annotating: true } }, (doc) => {
  doc.text(TEXT, 72, 72);
});

files["pdfkit-aes-256.pdf"] = await pdfkit({ pdfVersion: "1.7ext3", ownerPassword: "owner-example", permissions: { annotating: true, printing: "lowResolution" } }, (doc) => {
  doc.text(TEXT, 72, 72);
  doc.note(400, 72, 20, 20, "An encrypted note");
});

files["pdfkit-long-60-pages.pdf"] = await pdfkit({ pdfVersion: "1.7" }, (doc) => {
  for (let n = 1; n <= 60; n += 1) {
    if (n > 1) doc.addPage();
    doc.text(`Page ${n}. ${TEXT}`, 72, 72);
  }
});

const js = new jsPDF({ unit: "pt", format: "a4", putOnlyUsedFonts: true, encryption: { userPassword: "", ownerPassword: "owner-example", userPermissions: ["print", "annot-forms"] } });
js.setProperties({ title: INFO.Title, author: INFO.Author, subject: INFO.Subject });
js.setCreationDate(DATE);
js.setFileId("00112233445566778899aabbccddeeff");
js.text(TEXT, 72, 72);
js.createAnnotation({ type: "text", title: "Ada Example", bounds: { x: 400, y: 72, w: 20, h: 20 }, contents: "A jsPDF note", open: false });
js.addPage("a5", "landscape");
js.text("A landscape A5 page, RC4 40-bit encryption.", 72, 72);
files["jspdf-rc4-40.pdf"] = new Uint8Array(js.output("arraybuffer"));

const annotated = files["pdfkit-annots-form.pdf"] as Uint8Array;
files["objstm-xrefstream-1.5.pdf"] = objectStreams();
files["gs-rewritten-1.7.pdf"] = ghostscript(annotated, ["-dCompatibilityLevel=1.7"]);
files["gs-linearized-1.4.pdf"] = ghostscript(files["pdfkit-plain-1.3.pdf"] as Uint8Array, ["-dCompatibilityLevel=1.4", "-dFastWebView=true"]);

mkdirSync(OUT, { recursive: true });
for (const [name, bytes] of Object.entries(files)) {
  writeFileSync(join(OUT, name), typeof bytes === "string" ? Buffer.from(bytes, "latin1") : bytes);
  console.log(`${name}\t${typeof bytes === "string" ? Buffer.byteLength(bytes, "latin1") : bytes.length}`);
}
