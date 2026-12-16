// "Copy table as CSV" for a table past the display floor: every row, built CSV_SLICE fields per task so the tab
// never freezes, with Cancel. Lazy; it imports nothing (a static import would split the static chunk).

/** One table read cell by cell: JSON in DocStatic (jsonGrid), ProseMirror nodes in the editor (impl/bigTable). */
export interface Grid {
  rows: number;
  cells(r: number): number;
  cell(r: number, c: number): CsvCell;
}
export interface CsvCell {
  text: string;
  colspan: number;
  rowspan: number;
}

/** Fields built per task: the work between two yields, whatever the table's size. */
export const CSV_SLICE = 5000;

/** A spreadsheet may read these as a formula: = + - @ (or their full-width forms) after any leading whitespace (an
 * import may trim it), or a leading tab or CR. */
const FORMULA = /^(?:[\t\r]|\s*[=+\-@\uff1d\uff0b\uff0d\uff20])/;

/** One RFC 4180 field; a field that may read as a formula gets a ' first, so a spreadsheet shows text. The ' is in
 * the CSV only: the page's text is never changed. */
export function csvField(text: string): string {
  const t = FORMULA.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

/** The text of an inline atom (leafText in the editor, so both CSVs read the same). */
export function atomText(type: string, a: Record<string, unknown> | null | undefined): string {
  if (type === "hardBreak") return "\n";
  const v = type === "mention" ? `@${(typeof a?.label === "string" && a.label) || "someone"}` : (a?.label ?? a?.text ?? a?.char ?? a?.latex ?? a?.date);
  return typeof v === "string" ? v : "";
}

type J = { type?: string; text?: string; attrs?: Record<string, unknown>; content?: J[] };
const kids = (n: J | null | undefined): J[] => (Array.isArray(n?.content) ? n.content : []);
const span = (v: unknown, max: number) => (Number.isInteger(v) && (v as number) > 1 ? Math.min(v as number, max) : 1);

function nodeText(n: J, textblocks: ReadonlySet<string>): string {
  if (n.type === "text") return typeof n.text === "string" ? n.text : "";
  return Array.isArray(n.content) || textblocks.has(n.type ?? "") ? "" : atomText(n.type ?? "", n.attrs);
}

/** A cell's text as ProseMirror's textBetween(0, size, "\n", leafText) reads it: one line per textblock. */
function cellText(cell: J | undefined, textblocks: ReadonlySet<string>): string {
  let text = "";
  let first = true;
  const stack: J[] = kids(cell).slice().toReversed();
  while (stack.length) {
    const n = stack.pop();
    if (!n || typeof n !== "object") continue;
    if (textblocks.has(n.type ?? "")) {
      if (!first) text += "\n";
      first = false;
    }
    text += nodeText(n, textblocks);
    for (let k = kids(n), i = k.length - 1; i >= 0; i -= 1) stack.push(k[i]!);
  }
  return text;
}

/** A cell with its spans bounded as schema.json bounds them (a peer's raw value may be anything). */
export const csvCell = (text: string, a: Record<string, unknown> | null | undefined): CsvCell => ({ text, colspan: span(a?.colspan, 1000), rowspan: span(a?.rowspan, 65534) });

/** DocStatic's table JSON as a grid; `textblocks` comes from the caller (this module imports nothing). */
export function jsonGrid(table: unknown, textblocks: ReadonlySet<string>): Grid {
  const rows = kids(table as J);
  return {
    rows: rows.length,
    cells: (r) => kids(rows[r]).length,
    cell: (r, c) => {
      const n = kids(rows[r])[c];
      return csvCell(cellText(n, textblocks), n?.attrs);
    },
  };
}

export interface Job {
  r: number;
  c: number;
  cells: number;
  row: string[];
  /** Rows each column stays covered by a rowspan from above. */
  carry: number[];
  lines: string[];
  /** Finished text, one string per slice. */
  parts: string[];
}
export const newJob = (): Job => ({ r: 0, c: 0, cells: 0, row: [], carry: [], lines: [], parts: [] });

/** Empty fields for the columns a cell above still covers, from the row's current end. */
function covered(j: Job): number {
  let n = 0;
  for (let at = j.row.length; (j.carry[at] ?? 0) > 0; at += 1, n += 1) {
    j.carry[at]! -= 1;
    j.row.push("");
  }
  return n;
}

function addCell(g: Grid, j: Job): number {
  const n = covered(j);
  const cell = g.cell(j.r, j.c);
  const at = j.row.length;
  j.row.push(csvField(cell.text));
  for (let k = 1; k < cell.colspan; k += 1) j.row.push("");
  for (let k = 0; k < cell.colspan; k += 1) j.carry[at + k] = cell.rowspan - 1;
  j.c += 1;
  j.cells += 1;
  return n + cell.colspan;
}

function endRow(j: Job): number {
  const n = covered(j);
  j.lines.push(j.row.join(","));
  j.row = [];
  j.r += 1;
  j.c = 0;
  return n + 1;
}

/** Adds at most about `budget` fields (never more than `budget` cells); true once every row is in. */
export function csvSlice(g: Grid, j: Job, budget = CSV_SLICE): boolean {
  let left = budget;
  while (j.r < g.rows && left > 0) left -= j.c < g.cells(j.r) ? addCell(g, j) : endRow(j);
  if (j.lines.length) j.parts.push(`${j.lines.join("\r\n")}\r\n`);
  j.lines = [];
  return j.r >= g.rows;
}

type Stop = { cancelled: boolean };

/** The whole CSV, one slice per task (setTimeout: rAF stalls in a background tab); stops once its note has left
 * the page (the table's view is gone). */
function build(g: Grid, stop: Stop, alive: () => boolean): Promise<Job> {
  const j = newJob();
  return new Promise((done, fail) => {
    const tick = () => {
      if (stop.cancelled || !alive()) return fail(new Error("cancelled"));
      if (csvSlice(g, j)) return done(j);
      setTimeout(tick, 0);
    };
    tick();
  });
}

/** Called inside the click: a ClipboardItem whose text is still being built (Safari's way), else writeText. */
function write(job: Promise<Job>): Promise<void> {
  const clip = typeof navigator === "undefined" ? undefined : navigator.clipboard;
  if (!clip) return Promise.reject(new Error("no clipboard"));
  const text = () => job.then((j) => j.parts.join(""));
  if (typeof ClipboardItem !== "function" || !clip.write) return text().then((t) => clip.writeText(t));
  const item = new ClipboardItem({ "text/plain": job.then((j) => new Blob(j.parts, { type: "text/plain" })) });
  return clip.write([item]).catch(() => text().then((t) => clip.writeText(t)));
}

function download(parts: string[]): void {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(parts, { type: "text/csv" }));
  a.download = "table.csv";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function button(label: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "os-include-link";
  b.textContent = label;
  b.addEventListener("click", onClick);
  return b;
}

const num = (n: number) => n.toLocaleString("en-US");
const running = new WeakSet<Element>();

/** One copy from a note (render.tsx's `note`): Copy steps aside for Cancel, the status says how it ended. */
class Run {
  readonly stop: Stop = { cancelled: false };
  readonly cancel = button("Cancel", () => (this.stop.cancelled = true));
  constructor(
    readonly note: HTMLElement,
    readonly copy: HTMLButtonElement,
    readonly status: Element,
  ) {}

  start(g: Grid): void {
    const job = build(g, this.stop, () => this.note.isConnected);
    const moveFocus = document.activeElement === this.copy;
    this.copy.style.display = "none";
    this.status.textContent = "Copying\u2026";
    this.status.after(this.cancel);
    if (moveFocus) this.cancel.focus();
    write(job).then(
      () => job.then((j) => this.end(`Copied ${num(j.cells)} cells`)),
      () => (this.stop.cancelled ? this.end("Copy cancelled") : job.then((j) => this.failed(j), () => this.end("Copy cancelled"))),
    );
  }

  /** The clipboard said no (no permission, no gesture left): the same text as a file, on a fresh click. */
  private failed(j: Job): void {
    this.end("Couldn't copy the table");
    const save = button("Download CSV", () => {
      download(j.parts);
      save.remove();
    });
    save.classList.add("os-tbl-save");
    this.status.after(save);
  }

  private end(text: string): void {
    const refocus = document.activeElement === this.cancel;
    this.cancel.remove();
    this.copy.style.display = "";
    this.status.textContent = text;
    running.delete(this.note);
    if (refocus) this.copy.focus();
  }
}

/** Copies table `g` as CSV, driven from its note: the first button is Copy, `.os-tbl-status` the live region. */
export function copyTable(note: HTMLElement, g: Grid): void {
  const copy = note.querySelector("button");
  const status = note.querySelector(".os-tbl-status");
  if (!copy || !status || running.has(note)) return;
  running.add(note);
  note.querySelector(".os-tbl-save")?.remove();
  new Run(note, copy, status).start(g);
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
