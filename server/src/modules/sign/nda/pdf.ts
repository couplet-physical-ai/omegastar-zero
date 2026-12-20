// NDA wording to a PDF, with pdfmake (MIT). The blocks become pdfmake's document definition. The signature
// block becomes the publisher's signature table with a box for each field a signer fills in. pdfmake's
// layout tells where each box landed, so the engine's fields sit exactly on them.
//
// pdfmake is loaded on the first render, never at server start. It is pdfmake's own bundled build
// (`pdfmake/build/pdfmake.js`, with its fonts in `vfs_fonts.js`). pdfmake's Node entry reads data files
// of its dependencies (linebreak's and unicode-properties' tries, pdfkit's font metrics) from disk next
// to their sources. A `bun build --compile` binary does not carry those files. The bundled build has them inside it
// and reads fonts from its own in-memory file system.

import type { PdfMake } from "pdfmake/build/pdfmake.js";

import type { Block, Inline } from "./body.ts";
import type { Run } from "./starters.ts";
import type { NdaKind } from "./starters.ts";

/** US Letter, in points: both starters are US Letter. */
export const PAGE = { width: 612, height: 792 } as const;
export const MARGIN = { left: 54, top: 54, right: 54, bottom: 64 } as const;
const CELL_PAD = 4;

/** A field a signer fills in, in the engine's words. */
export type SignerField = "signature" | "name" | "title" | "email" | "date";

/** The rows of the signature table, with the publisher's labels, and what each signer fills in on them. */
export const SIGNATURE_ROWS: readonly { label: string; note: string | null; field: SignerField | "company" }[] = [
  { label: "Signature", note: null, field: "signature" },
  { label: "Print Name", note: null, field: "name" },
  { label: "Title", note: null, field: "title" },
  { label: "Company", note: null, field: "company" },
  { label: "Notice Address", note: "Use either email or postal address", field: "email" },
  { label: "Date", note: null, field: "date" },
];

/** The signature table's column headings, as the publishers print them. */
export function partyHeadings(kind: NdaKind): string[] {
  return kind === "mnda" ? ["PARTY 1", "PARTY 2"] : ["RECIPIENT"];
}

/** The signature table's label column and each party's column, inside their padding, in points. */
const LABEL_WIDTH = 102;
const PARTY_WIDTH = 183;

const BOX_HEIGHT: Record<SignerField, number> = { signature: 30, name: 14, title: 14, email: 14, date: 14 };

/** One party's column in the signature table. */
export interface Party {
  heading: string;
  /** Printed in the Company row. */
  company: string;
}

/** Where a signer's field landed: page from 1, the rest in percent of the page from its top left corner. */
export interface Placed {
  /** The party's column, from 0. */
  party: number;
  field: SignerField;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RenderInput {
  title: string;
  kind: NdaKind;
  /** The wording with every field filled in. */
  blocks: readonly Block[];
  parties: readonly Party[];
  /** The attribution line of a starter-derived document, or null. */
  footer: readonly Run[] | null;
}

export interface Rendered {
  pdf: Uint8Array;
  pages: number;
  fields: Placed[];
}

let loading: Promise<PdfMake> | null = null;

const blank = (n: number) => Array.from({ length: n }, () => ({ text: "" }));

/** pdfmake, loaded and set up once, on first use. */
function pdfmake(): Promise<PdfMake> {
  loading ??= (async () => {
    const [{ default: made }, { default: vfs }] = await Promise.all([
      import("pdfmake/build/pdfmake.js"),
      import("pdfmake/build/vfs_fonts.js"),
    ]);
    // The Roboto fonts pdfmake ships go into its in-memory file system, under the names its fonts default to.
    made.addVirtualFileSystem(vfs);
    made.setFonts({
      Roboto: {
        normal: "Roboto-Regular.ttf",
        bold: "Roboto-Medium.ttf",
        italics: "Roboto-Italic.ttf",
        bolditalics: "Roboto-MediumItalic.ttf",
      },
    });
    // The wording never loads anything: no images, no remote or local files. The bundled build has no setter
    // for the local policy (its files are only the in-memory ones); the field is the one the Node build's setter sets.
    made.setUrlAccessPolicy(() => false);
    made.localAccessPolicy = () => false;
    return made;
  })();
  loading.catch(() => (loading = null));
  return loading;
}

type Node = Record<string, unknown>;

function runs(content: readonly Inline[]): Node[] {
  const out: Node[] = [];
  for (const item of content) {
    if (item.kind === "br") {
      out.push({ text: "\n" });
      continue;
    }
    // Fields are filled in before rendering; one left over prints as its key.
    const text = item.kind === "text" ? item.text : `[${item.key}]`;
    const run: Node = { text };
    if (item.marks.bold) run["bold"] = true;
    if (item.marks.italic) run["italics"] = true;
    if (item.marks.underline || item.marks.href !== null) run["decoration"] = "underline";
    if (item.marks.href !== null) run["link"] = item.marks.href;
    out.push(run);
  }
  return out.length > 0 ? out : [{ text: " " }];
}

const HEADING: Record<"h1" | "h2" | "h3", Node> = {
  h1: { fontSize: 16, bold: true, alignment: "center", margin: [0, 0, 0, 12] },
  h2: { fontSize: 13, bold: true, margin: [0, 6, 0, 8] },
  h3: { fontSize: 11, bold: true, margin: [0, 4, 0, 6] },
};

class Builder {
  readonly parties: readonly Party[];
  readonly kind: NdaKind;

  constructor(input: RenderInput) {
    this.parties = input.parties;
    this.kind = input.kind;
  }

  blocks(blocks: readonly Block[], tight: boolean): Node[] {
    const out: Node[] = [];
    let breakNext = false;
    for (const block of blocks) {
      if (block.kind === "pagebreak") {
        breakNext = out.length > 0;
        continue;
      }
      const node = this.block(block, tight);
      if (breakNext) {
        node["pageBreak"] = "before";
        breakNext = false;
      }
      out.push(node);
    }
    if (tight) {
      const last = out.at(-1);
      if (last !== undefined && last["margin"] !== undefined) last["margin"] = [0, 0, 0, 0];
    }
    return out;
  }

  block(block: Exclude<Block, { kind: "pagebreak" }>, tight: boolean): Node {
    const gap = tight ? 3 : 7;
    switch (block.kind) {
      case "p":
        return { text: runs(block.content), margin: [0, 0, 0, gap] };
      case "h1":
      case "h2":
      case "h3":
        return { text: runs(block.content), ...HEADING[block.kind] };
      case "ul":
      case "ol":
        return {
          [block.kind]: block.items.map((item) => {
            const inner = this.blocks(item, true);
            return { stack: inner, margin: [0, 0, 0, 4] };
          }),
          margin: [0, 0, 0, gap],
        };
      case "table":
        return this.table(block.rows, gap);
      case "signatures":
        return this.signatures();
    }
  }

  table(rows: Extract<Block, { kind: "table" }>["rows"], gap: number): Node {
    const columns = Math.max(1, ...rows.map((row) => row.reduce((n, cell) => n + cell.colspan, 0)));
    const body = rows.map((row) => {
      const cells: Node[] = [];
      for (const cell of row) {
        const stack = this.blocks(cell.content, true);
        const node: Node = { stack, ...(cell.header ? { bold: true } : {}) };
        if (cell.colspan > 1) node["colSpan"] = cell.colspan;
        cells.push(node);
        for (let n = 1; n < cell.colspan; n += 1) cells.push({});
      }
      while (cells.length < columns) cells.push({ text: "" });
      return cells;
    });
    const widths = columns === 2 ? ["32%", "*"] : Array.from({ length: columns }, () => "*");
    return {
      table: { widths, body: body.length > 0 ? body : [[{ text: "" }]] },
      layout: { hLineWidth: () => 0.5, vLineWidth: () => 0.5, hLineColor: () => "#777777", vLineColor: () => "#777777" },
      margin: [0, 0, 0, gap],
    };
  }

  /** The publisher's signature table: a label column, then each party, with a box where each field goes. */
  signatures(): Node {
    const mutual = this.parties.length > 1;
    // pdfmake's widths leave out the cells' padding. The publishers leave a blank column between the parties
    // (mutual) or before the recipient (one-way); "*" gives it what is left of the line.
    const widths = mutual ? [LABEL_WIDTH, PARTY_WIDTH, "*", PARTY_WIDTH] : [LABEL_WIDTH, "*", PARTY_WIDTH];
    const columnOf = (party: number) => (mutual ? (party === 0 ? 1 : 3) : 2);
    const width = widths.length;
    const head: Node[] = blank(width);
    this.parties.forEach((party, i) => (head[columnOf(i)] = { text: party.heading, bold: true }));
    const body: Node[][] = [head];
    for (const row of SIGNATURE_ROWS) {
      const label: Node = {
        stack: [{ text: row.label, bold: true }, ...(row.note === null ? [] : [{ text: row.note, bold: true, fontSize: 8 }])],
      };
      const cells: Node[] = [label, ...blank(width - 1)];
      this.parties.forEach((party, i) => {
        if (row.field === "company") {
          cells[columnOf(i)] = { text: party.company };
          return;
        }
        const height = BOX_HEIGHT[row.field];
        // An invisible box the size of the field; its id finds it after layout.
        cells[columnOf(i)] = {
          id: `sign-field:${i}:${row.field}`,
          canvas: [{ type: "rect", x: 0, y: 0, w: PARTY_WIDTH, h: height, lineWidth: 0, lineColor: "#ffffff" }],
        };
      });
      body.push(cells);
    }
    return {
      table: { widths, body, dontBreakRows: true },
      unbreakable: true,
      layout: {
        hLineWidth: (i: number) => (i === 0 ? 0 : 0.5),
        vLineWidth: () => 0,
        hLineColor: () => "#777777",
        paddingLeft: () => CELL_PAD,
        paddingRight: () => CELL_PAD,
        paddingTop: () => 5,
        paddingBottom: () => 5,
      },
      margin: [0, 6, 0, 10],
    };
  }
}

function footer(runsOf: readonly Run[] | null, counted: (count: number) => void) {
  return (page: number, count: number): Node => {
    counted(count);
    return {
    margin: [MARGIN.left, 24, MARGIN.right, 0],
    columns: [
      {
        width: "*",
        fontSize: 7.5,
        color: "#444444",
        text: (runsOf ?? []).map((run) => (run.link === null ? { text: run.text } : { text: run.text, link: run.link, decoration: "underline" })),
      },
      { width: "auto", fontSize: 7.5, color: "#444444", text: `${page} / ${count}` },
    ],
    };
  };
}

interface Position {
  pageNumber: number;
  left: number;
  top: number;
}

const round = (value: number) => Math.round(value * 1000) / 1000;

/** Renders the wording to a PDF, and says where each signer's field landed. */
export async function render(input: RenderInput): Promise<Rendered> {
  const maker = await pdfmake();
  const builder = new Builder(input);
  const seen = new Map<string, Position>();
  let pages = 0;
  const definition = {
    info: { title: input.title },
    pageSize: "LETTER",
    pageMargins: [MARGIN.left, MARGIN.top, MARGIN.right, MARGIN.bottom],
    defaultStyle: { font: "Roboto", fontSize: 10, lineHeight: 1.2 },
    content: builder.blocks(input.blocks, false),
    footer: footer(input.footer, (count) => (pages = count)),
    // pdfmake asks this about every node once its layout is done; the answer is always no page break.
    pageBreakBefore: (node: { id?: string; startPosition?: Position }) => {
      if (typeof node.id === "string" && node.id.startsWith("sign-field:") && node.startPosition !== undefined) {
        seen.set(node.id, node.startPosition);
      }
      return false;
    },
  };
  const pdf = new Uint8Array(await maker.createPdf(definition).getBuffer());
  const fields: Placed[] = [];
  input.parties.forEach((_party, party) => {
    for (const row of SIGNATURE_ROWS) {
      if (row.field === "company") continue;
      const at = seen.get(`sign-field:${party}:${row.field}`);
      if (at === undefined) continue;
      fields.push({
        party,
        field: row.field,
        page: at.pageNumber,
        x: round((at.left / PAGE.width) * 100),
        y: round((at.top / PAGE.height) * 100),
        width: round((PARTY_WIDTH / PAGE.width) * 100),
        height: round((BOX_HEIGHT[row.field] / PAGE.height) * 100),
      });
    }
  });
  return { pdf, pages, fields };
}
