// docs-qa page shapes: every text run ends in a space, and one third are marked over it. Includes lists, tables,
// panels, expands and columns. `lossyDoc` is the round 0 page.
import type { Json } from "../../index.ts";
import { Rng } from "../docgen/mod.ts";

const WORDS = ["alpha", "bravo", "charlie", "delta", "echo", "golf", "kilo", "tango"] as const;
const MARKS = ["bold", "italic", "underline", "strike", "code"] as const;
/** (weight, levels the block needs below it, kind), as docs-qa weighs them. */
const BLOCKS: readonly (readonly [number, number, string])[] = [
  [30, 1, "paragraph"],
  [8, 1, "heading"],
  [4, 1, "codeBlock"],
  [3, 0, "horizontalRule"],
  [10, 3, "bulletList"],
  [6, 3, "orderedList"],
  [6, 3, "taskList"],
  [8, 4, "table"],
  [8, 2, "blockquote"],
  [6, 2, "panel"],
  [4, 2, "expand"],
];
const MAX_DEPTH = 12;

/** A docs-qa style page for `seed` (top blocks at depth 2, columns in two pages of five). */
export function doc(seed: bigint): Json {
  const g = new Qa(new Rng(seed));
  const blocks = g.blocks(2, 2, 5);
  if (g.r.chance(40)) {
    const at = g.r.below(blocks.length + 1);
    const cols = g.columns();
    blocks.splice(at, 0, cols);
  }
  return { type: "doc", content: blocks };
}

class Qa {
  n = 0;

  constructor(public r: Rng) {}

  id(): string {
    this.n += 1;
    return `qa${String(this.n).padStart(5, "0")}x`;
  }

  run(): Json {
    this.n += 1;
    const a = this.r.pick(WORDS);
    const b = this.r.pick(WORDS);
    const text = `${a} ${b} tq${this.n} `;
    if (this.r.chance(70)) return { type: "text", text };
    return { type: "text", text, marks: [{ type: this.r.pick(MARKS) }] };
  }

  inline(): Json[] {
    const out: Json[] = [];
    const n = this.r.below(3);
    for (let i = 0; i <= n; i++) out.push(this.run());
    return out;
  }

  para(): Json {
    const blockId = this.id();
    return { type: "paragraph", attrs: { blockId }, content: this.inline() };
  }

  blocks(d: number, lo: number, hi: number): Json[] {
    const out: Json[] = [];
    const n = lo + this.r.below(hi - lo + 1);
    for (let i = 0; i < n; i++) out.push(this.block(d));
    return out;
  }

  block(d: number): Json {
    const fits = BLOCKS.filter((b) => d + b[1] < MAX_DEPTH);
    let k = this.r.below(fits.reduce((s, b) => s + b[0], 0));
    for (const b of fits) {
      if (k < b[0]) return this.build(b[2], d);
      k -= b[0];
    }
    return this.para();
  }

  build(kind: string, d: number): Json {
    switch (kind) {
      case "paragraph":
        return this.para();
      case "heading": {
        const level = 1 + this.r.below(3);
        const blockId = this.id();
        return { type: "heading", attrs: { blockId, level }, content: this.inline() };
      }
      case "codeBlock": {
        const w = this.r.pick(WORDS);
        const text = `let ${w} = ${this.r.below(100)};`;
        const blockId = this.id();
        return { type: kind, attrs: { blockId }, content: [{ type: "text", text }] };
      }
      case "horizontalRule":
        return { type: kind, attrs: { blockId: this.id() } };
      case "bulletList":
      case "orderedList":
        return this.list(kind, "listItem", d);
      case "taskList":
        return this.list(kind, "taskItem", d);
      case "table":
        return this.table(d);
      default: {
        const content = this.blocks(d + 1, 1, 3);
        return { type: kind, attrs: { blockId: this.id() }, content };
      }
    }
  }

  item(kind: string, d: number): Json {
    const content: Json[] = [this.para()];
    if (this.r.chance(45) && d + 3 < MAX_DEPTH) content.push(...this.blocks(d + 1, 1, 2));
    const attrs: { [k: string]: Json } = { blockId: this.id() };
    if (kind === "taskItem") attrs.checked = this.r.chance(50);
    return { type: kind, attrs, content };
  }

  list(kind: string, item: string, d: number): Json {
    const items: Json[] = [];
    const n = this.r.below(3);
    for (let i = 0; i <= n; i++) items.push(this.item(item, d + 1));
    return { type: kind, attrs: { blockId: this.id() }, content: items };
  }

  table(d: number): Json {
    const rows = 1 + this.r.below(3);
    const cols = 1 + this.r.below(3);
    const cell = (g: Qa): Json => {
      const content = g.r.chance(35) ? g.blocks(d + 3, 1, 2) : [g.para()];
      return { type: "tableCell", content };
    };
    const out: Json[] = [];
    for (let i = 0; i < rows; i++) {
      const cells: Json[] = [];
      for (let j = 0; j < cols; j++) cells.push(cell(this));
      out.push({ type: "tableRow", content: cells });
    }
    return { type: "table", attrs: { blockId: this.id() }, content: out };
  }

  columns(): Json {
    const cols: Json[] = [];
    const n = 2 + this.r.below(2);
    for (let i = 0; i < n; i++) cols.push({ type: "column", content: this.blocks(4, 1, 2) });
    return { type: "columns", attrs: { blockId: this.id() }, content: cols };
  }
}

function t(text: string): Json {
  return { type: "text", text };
}

function node(kind: string, id: string, content: Json[]): Json {
  return { type: kind, attrs: { blockId: id }, content };
}

function lp(id: string, content: Json[]): Json {
  return node("paragraph", id, content);
}

const task = (id: string, p: Json): Json => ({
  type: "taskItem",
  attrs: { blockId: id, checked: true },
  content: [p],
});

const cell = (p: Json): Json => ({ type: "tableCell", content: [p] });

function lossyLists(): Json[] {
  const nested = node("bulletList", "lsnest001", [
    node("listItem", "lsnest002", [lp("lsnest003", [t("tokls3 nested item")])]),
  ]);
  const item = node("listItem", "lslist002", [lp("lslist003", [t("tokls1 outer item")]), nested]);
  const inner = node("listItem", "lscell005", [lp("lscell006", [t("tokls7 in cell list")])]);
  const cellList: Json = {
    type: "tableCell",
    content: [lp("lscell003", [t("tokls6 cell head")]), node("bulletList", "lscell004", [inner])],
  };
  const row: Json = { type: "tableRow", content: [cell(lp("lscell001", [t("tokls5 plain cell")])), cellList] };
  return [
    node("bulletList", "lslist001", [item]),
    node("taskList", "lstask001", [task("lstask002", lp("lstask003", [t("tokls4 done task")]))]),
    node("table", "lstabl001", [row]),
  ];
}

const col = (p: Json): Json => ({ type: "column", content: [p] });

function lossyContainers(): Json[] {
  const panel = node("panel", "lspanl002", [lp("lspanl003", [t("tokls9 panel in column")])]);
  const code = node("codeBlock", "lspanl005", [t("a\n  b")]);
  return [
    node("panel", "lspanl001", [lp("lspanl004", [t("tokls8 panel text")]), code]),
    node("columns", "lscols001", [col(panel), col(lp("lscols002", [t("tokls10 second column")]))]),
    node("blockquote", "lsquot001", [
      lp("lsquot002", [t("tokls11 quoted")]),
      node("codeBlock", "lsquot003", [t("fn x() {}")]),
    ]),
  ];
}

/**
 * docs-qa's round 0 page: shapes markdown/HTML read back lossily (edge-space marks, breaks, diagram, math, atoms,
 * cells holding lists) next to plain blocks; textblocks carry tokens `tokls0`..`tokls16`.
 */
export function lossyDoc(): Json {
  const mention: Json = { type: "mention", attrs: { email: "ana@example.com", label: "Ana" } };
  const date: Json = { type: "date", attrs: { date: "2026-11-13" } };
  const bold: Json = { type: "text", text: " bold ", marks: [{ type: "bold" }] };
  const blocks: Json[] = [
    node("heading", "lshead001", [t("tokls0 Title")]),
    lp("lsedge001", [t("tokls12 see"), bold, t("here")]),
    lp("lsbrk0001", [t("tokls13 line one"), { type: "hardBreak" }, t("line two")]),
    lp("lsatom001", [t("tokls14 ping "), mention, t(" on "), date]),
    node("diagram", "lsdiag001", [t("graph TD\n  A-->B")]),
    node("mathBlock", "lsmath001", [t("x^2 + y^2")]),
    lp("lsplain01", [t("tokls15 plain paragraph words")]),
  ];
  blocks.push(...lossyLists());
  blocks.push(...lossyContainers());
  blocks.push(lp("lsplain02", [t("tokls16 last paragraph")]));
  return { type: "doc", content: blocks };
}
