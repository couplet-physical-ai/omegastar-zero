// A spreadsheet room's merged ranges, read the way the server's export reads them (readSharedWorkbook, `drive.liveExport`).
// patches/ooxml-core@2.22.0.patch makes that read a sweep; the shipped read checks each merge against every merge kept
// before it. Both keep the same merges, and the app's editors/xlsx/merges.test.ts checks the same on the client.
import { describe, expect, test } from "bun:test";

import { type CellRange, createWorkbook, formatRange, parseRange } from "ooxml-core/xlsx";
import { readSharedWorkbook, sharedWorkbook, writeSharedWorkbook } from "ooxml-core/xlsx/collab";
import * as Y from "yjs";

const meet = (a: CellRange, b: CellRange): boolean =>
  a.start.row <= b.end.row && b.start.row <= a.end.row && a.start.col <= b.end.col && b.start.col <= a.end.col;
const range = (row: number, col: number, rows: number, cols: number): CellRange => ({
  start: { row, col },
  end: { row: row + rows - 1, col: col + cols - 1 },
});

/** A room holding one sheet whose merged ranges are `merges`, as two peers writing at once may leave them. */
function roomWith(merges: CellRange[]): Y.Doc {
  const workbook = createWorkbook();
  const sheet = workbook.sheets[0];
  if (sheet === undefined) throw new Error("no sheet");
  sheet.merges = merges;
  const doc = new Y.Doc();
  writeSharedWorkbook(doc, workbook);
  return doc;
}

/** The rule as ooxml-core 2.22.0 ships it: in sorted order, keep a merge unless it overlaps one kept before. */
function shippedRule(doc: Y.Doc): CellRange[] {
  const sheetMap = [...sharedWorkbook(doc).sheets.values()][0] as Y.Map<unknown>;
  const keys = [...(sheetMap.get("merges") as Y.Map<unknown>).keys()];
  const sorted = keys
    .map(parseRange)
    .filter((one): one is CellRange => one !== undefined)
    .toSorted((a, b) => a.start.row - b.start.row || a.start.col - b.start.col || a.end.row - b.end.row || a.end.col - b.end.col);
  const kept: CellRange[] = [];
  for (const one of sorted) if (!kept.some((other) => meet(other, one))) kept.push(one);
  return kept;
}

/** A fixed sequence of numbers in [0, n), the same on every run. */
function numbers(seed: number): (n: number) => number {
  let state = seed;
  return (n) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state % n;
  };
}

const merged = (doc: Y.Doc): string[] => (readSharedWorkbook(doc).sheets[0]?.merges ?? []).map(formatRange);

describe("merged ranges in a spreadsheet room's export", () => {
  test("keeps exactly the merges the shipped rule keeps, overlaps and ties included", () => {
    const next = numbers(7);
    const merges: CellRange[] = [];
    for (let index = 0; index < 3000; index += 1) merges.push(range(next(400), next(30), 1 + next(4), 1 + next(4)));
    // Nested, touching and equal-start ranges, which the sort order decides between.
    merges.push(range(10, 10, 5, 5), range(10, 10, 2, 2), range(12, 12, 1, 1), range(500, 0, 1, 3), range(500, 3, 1, 3), range(501, 0, 3, 1));
    const doc = roomWith(merges);
    const expected = shippedRule(doc).map(formatRange);
    expect(expected.length).toBeGreaterThan(100);
    expect(expected.length).toBeLessThan(merges.length);
    expect(merged(doc)).toEqual(expected);
  });

  test("reads a sheet with 50,000 merges, all kept, in well under the seconds the shipped rule takes", () => {
    const merges: CellRange[] = [];
    for (let index = 0; index < 50_000; index += 1) merges.push(range(index * 2, index % 7, 2, 2));
    const doc = roomWith(merges);
    const started = performance.now();
    const read = merged(doc);
    const took = performance.now() - started;
    expect(read).toEqual(merges.map(formatRange));
    // The shipped rule needs about 1.25 billion overlap checks here. The sweep reads this sheet in well under a second.
    // A real file with 57,893 merges took 16 to 37 s per export on the loaded devbox, and 0.8 to 1.2 s patched.
    expect(took).toBeLessThan(3000);
  });
});
