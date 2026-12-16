// @vitest-environment jsdom
// "Copy table as CSV": RFC 4180 fields, the spreadsheet-formula guard, merged cells kept in place, and a copy of
// any size built CSV_SLICE fields per task (bounded work between yields, counted in cells, not wall time).
import "./testing/setup";
import { afterEach, describe, expect, it, vi } from "vitest";
import { copyTable, CSV_SLICE, csvField, csvSlice, jsonGrid, newJob, type Grid } from "./tableCsv";
import { TEXTBLOCKS } from "./textblocks";
import { liveLifetimes } from "./testing/timers";

describe("csvField", () => {
  it("quotes only what RFC 4180 needs and doubles quotes", () => {
    expect(["plain", "a,b", 'say "hi"', "two\nlines", "cr\rhere", "a=b"].map(csvField)).toEqual(["plain", '"a,b"', '"say ""hi"""', '"two\nlines"', '"cr\rhere"', "a=b"]);
  });

  it("puts a ' before a leading = + - @ tab or CR, so a spreadsheet shows text", () => {
    expect(["=SUM(A1)", "+1", "-2", "@cmd", "\tx", "\rx", "=a,b"].map(csvField)).toEqual(["'=SUM(A1)", "'+1", "'-2", "'@cmd", "'\tx", "\"'\rx\"", "\"'=a,b\""]);
  });

  it("also after leading spaces (an import may trim them) and for the full-width = + - @; not mid-text", () => {
    const risky = ["  =SUM(A1)", " +1", "\u00a0-2", "\u3000@cmd", "\ufeff=x", "\uff1d1+1", "\uff0b1", "\uff0d1", "\uff20x", " \uff1dx"];
    expect(risky.map(csvField)).toEqual(risky.map((t) => `'${t}`));
    expect(["a =b", " x", "x-1", "e@mail", ""].map(csvField)).toEqual(["a =b", " x", "x-1", "e@mail", ""]);
  });
});

const p = (...content: object[]) => ({ type: "paragraph", content });
const t = (text: string) => ({ type: "text", text });
const cell = (attrs: object, ...blocks: object[]) => ({ type: "tableCell", attrs, content: blocks.length ? blocks : [p()] });
const csvOf = (g: Grid) => {
  const j = newJob();
  while (!csvSlice(g, j));
  return j.parts.join("");
};

const row = (attrs: Record<string, unknown>) => ({ type: "tableRow", content: [cell({}, p({ type: "mention", attrs }))] });

describe("jsonGrid", () => {
  it("keeps merged cells in their columns and reads cells as the editor does (a leading @ is guarded too)", () => {
    const table = {
      type: "table",
      content: [
        { type: "tableRow", content: [cell({ rowspan: 2 }, p(t("A"))), cell({ colspan: 2 }, p(t("B")))] },
        { type: "tableRow", content: [cell({}, p(t("C"))), cell({}, p(t("D")))] },
        {
          type: "tableRow",
          content: [
            cell({}, p(t("one")), p(t("two"))),
            cell({}, p(t("x"), { type: "hardBreak" }, t("y"))),
            cell({}, p({ type: "mention", attrs: { label: "Ann" } }, t(" "), { type: "status", attrs: { text: "Done" } })),
          ],
        },
      ],
    };
    expect(csvOf(jsonGrid(table, TEXTBLOCKS))).toBe('A,B,\r\n,C,D\r\n"one\ntwo","x\ny",\'@Ann Done\r\n');
  });

  it("a mention exports its label, never an address older content holds (none: \"@someone\")", () => {
    const table = { type: "table", content: [row({ label: null, email: "grace@example.com" }), row({ label: "", email: "grace@example.com" }), row({ label: "Grace" })] };
    expect(csvOf(jsonGrid(table, TEXTBLOCKS))).toBe("'@someone\r\n'@someone\r\n'@Grace\r\n");
  });
});

/** 1,234,567 cells (1,234 rows of 1,000 and one of 567), counting every cell read. */
function bigGrid() {
  const reads = { n: 0 };
  const g: Grid = {
    rows: 1235,
    cells: (r) => (r < 1234 ? 1000 : 567),
    cell: (r, c) => {
      reads.n += 1;
      return { text: r === 0 && c === 0 ? "=first" : "x", colspan: 1, rowspan: 1 };
    },
  };
  return { g, reads };
}

describe("csvSlice", () => {
  it("reads at most CSV_SLICE cells per slice, however large the table", () => {
    const { g, reads } = bigGrid();
    const j = newJob();
    let slices = 0;
    for (let done = false; !done; slices += 1) {
      const before = reads.n;
      done = csvSlice(g, j);
      expect(reads.n - before).toBeLessThanOrEqual(CSV_SLICE);
    }
    expect(reads.n).toBe(1_234_567);
    expect(slices).toBeGreaterThanOrEqual(Math.ceil(1_234_567 / CSV_SLICE));
  });
});

/** The note render.tsx paints under a table: text, Copy, the status live region. */
function note(): HTMLElement {
  const box = document.createElement("div");
  box.className = "os-include-notice os-tbl-more";
  box.innerHTML = '<span>1 more row not shown</span><button type="button" class="os-include-link">Copy table as CSV</button><span class="os-tbl-status" role="status"></span>';
  document.body.append(box);
  return box;
}
const status = (n: HTMLElement) => n.querySelector(".os-tbl-status")!.textContent;
const buttonNamed = (n: HTMLElement, name: string) => [...n.querySelectorAll("button")].find((b) => b.textContent === name)!;
const buttons = (n: HTMLElement) => [...n.querySelectorAll("button")].filter((b) => b.style.display !== "none").map((b) => b.textContent);

function clipboard(write: (t: string) => Promise<void>) {
  const writeText = vi.fn(write);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  return writeText;
}

describe("copyTable", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("yields between slices of CSV_SLICE cells, offers Cancel while it runs, then says how many cells it copied", async () => {
    vi.useFakeTimers();
    const writeText = clipboard(async () => {});
    const { g, reads } = bigGrid();
    const n = note();
    copyTable(n, g);
    const first = reads.n;
    expect(first).toBeGreaterThan(0.9 * CSV_SLICE);
    expect(first).toBeLessThanOrEqual(CSV_SLICE);
    expect(status(n)).toBe("Copying\u2026");
    expect(buttons(n)).toEqual(["Cancel"]);
    await vi.advanceTimersToNextTimerAsync();
    expect(reads.n).toBeGreaterThan(first);
    expect(reads.n - first).toBeLessThanOrEqual(CSV_SLICE);
    await vi.runAllTimersAsync();
    expect(status(n)).toBe("Copied 1,234,567 cells");
    expect(buttons(n)).toEqual(["Copy table as CSV"]);
    const text = writeText.mock.calls[0]![0];
    const lines = text.split("\r\n");
    expect(lines).toHaveLength(1236);
    expect(lines[0]!.startsWith("'=first,x,x")).toBe(true);
    expect(lines[1234]!.split(",")).toHaveLength(567);
  });

  it("stops on Cancel and writes nothing", async () => {
    vi.useFakeTimers();
    const writeText = clipboard(async () => {});
    const { g, reads } = bigGrid();
    const n = note();
    copyTable(n, g);
    buttonNamed(n, "Cancel").click();
    await vi.runAllTimersAsync();
    expect(status(n)).toBe("Copy cancelled");
    expect(buttons(n)).toEqual(["Copy table as CSV"]);
    expect(reads.n).toBeLessThanOrEqual(CSV_SLICE);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("real timers: the note leaves the page mid-copy (its view is gone): slicing stops, nothing is written or left live", async () => {
    const writeText = clipboard(async () => {});
    const { g, reads } = bigGrid();
    const n = note();
    copyTable(n, g);
    await new Promise((r) => setTimeout(r, 20));
    n.remove();
    await new Promise((r) => setTimeout(r, 20));
    const after = reads.n;
    await new Promise((r) => setTimeout(r, 60));
    expect([reads.n, writeText.mock.calls.length]).toEqual([after, 0]);
    expect(after).toBeLessThan(1_234_567);
    expect(liveLifetimes().filter((l) => l.includes("tableCsv"))).toEqual([]);
  });

  it("real timers: Download CSV offers the file and revokes its URL a second later", async () => {
    clipboard(async () => Promise.reject(new Error("denied")));
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: () => "blob:csv", revokeObjectURL: revoke });
    const n = note();
    copyTable(n, { rows: 1, cells: () => 1, cell: () => ({ text: "a", colspan: 1, rowspan: 1 }) });
    await vi.waitFor(() => expect(buttons(n)).toContain("Download CSV"));
    buttonNamed(n, "Download CSV").click();
    expect(liveLifetimes().filter((l) => l.includes("tableCsv"))).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 1100));
    expect(revoke).toHaveBeenCalledWith("blob:csv");
    expect(liveLifetimes().filter((l) => l.includes("tableCsv"))).toEqual([]);
  });

  it("offers the same text as a download when the clipboard refuses", async () => {
    clipboard(async () => Promise.reject(new Error("denied")));
    const n = note();
    copyTable(n, { rows: 1, cells: () => 1, cell: () => ({ text: "a", colspan: 1, rowspan: 1 }) });
    await vi.waitFor(() => expect(status(n)).toBe("Couldn't copy the table"));
    expect(buttons(n)).toEqual(["Copy table as CSV", "Download CSV"]);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
