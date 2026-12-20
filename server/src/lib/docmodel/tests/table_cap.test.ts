// The `MAX_TABLE_CELLS` cap applies to writes; new or grown tables cannot exceed it.
// Existing over-cap tables remain intact. Reads report them, and exports include every cell.
import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import {
  type Applied,
  BlockOp,
  type Doc,
  FRAGMENT,
  HtmlOpts,
  MAX_TABLE_CELLS,
  type Node,
  OpError,
  SchemaError,
  SchemaErrorCode,
  applyOps,
  checkTables,
  readFull,
  readY,
  toHtml,
  toMarkdown,
  validate,
  writeY,
} from "../index.ts";
import * as json from "../json.ts";
import type { Json, JsonObject } from "../json.ts";

function para(id: string, text: string): JsonObject {
  return { type: "paragraph", attrs: { blockId: id }, content: [{ type: "text", text }] };
}

function doc(blocks: Json[]): Doc {
  return validate({ type: "doc", content: blocks });
}

function page(d: Doc): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const frag = y.getXmlFragment(FRAGMENT);
  y.transact(() => writeY(frag, d));
  return [y, frag];
}

/** `Option<&Node> == Option<&Node>`. */
function optNodeEq(a: Node | undefined, b: Node | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.eq(b);
}

function bytesEq(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
}

/** `check_tables(next, stored)`: `undefined` for `Ok(())`, the `SchemaError` for `Err`; anything else propagates. */
function tables(next: Doc, stored: Doc | undefined): SchemaError | undefined {
  try {
    checkTables(next, stored);
    return undefined;
  } catch (e) {
    if (e instanceof SchemaError) return e;
    throw e;
  }
}

/** `vec![row; n]` of rows (each a fresh copy). */
function repeatRows(n: number, row: Json[]): Json[][] {
  return Array.from({ length: n }, () => row.map((c) => json.clone(c)));
}

/** `vec![v.clone(); n]`. */
function repeat<T extends Json>(n: number, v: T): T[] {
  return Array.from({ length: n }, () => json.clone(v));
}

function table(id: string, rows: Json[][]): JsonObject {
  return { type: "table", attrs: { blockId: id }, content: rows.map((r) => ({ type: "tableRow", content: r })) };
}

function textCell(text: string): JsonObject {
  return { type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text }] }] };
}

function cell(colspan: number, rowspan: number): JsonObject {
  const attrs = { colspan, rowspan };
  return { type: "tableCell", attrs, content: [{ type: "paragraph" }] };
}

function count(hay: string, needle: string): number {
  return hay.split(needle).length - 1;
}

function isSubset(a: Set<string>, b: Set<string>): boolean {
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

function words(s: string): Set<string> {
  return new Set(s.split(/[^0-9A-Za-z]/).filter((w) => w.startsWith("r") && w.includes("c")));
}

function pipeTable(rows: number, cols: number): string {
  const line = (c: string): string => `|${Array.from({ length: cols }, () => c).join("|")}\n`;
  const md = [line(" h "), line("---")];
  for (let i = 0; i < rows; i++) md.push(line(" c "));
  return md.join("");
}

const ragged = (second: number): JsonObject =>
  table(BIG, [repeat(6_000, cell(1, 1)), repeat(second, cell(1, 1)), []]);

/** The top-level element at `i`: its Yjs id and its XML, to prove a write left it byte for byte as it was. */
function element(frag: Y.XmlFragment, i: number): [string, string] {
  const out = frag.get(i);
  if (out === undefined) throw new Error(`no element ${i}`);
  // oxlint-disable-next-line no-underscore-dangle -- Yjs item ids are exposed as _item.
  const item = out._item;
  const id = item === null ? "root" : `${item.id.client}#${item.id.clock}`;
  if (!(out instanceof Y.XmlElement)) throw new Error(`element ${i} is not an element`);
  return [id, out.toString()];
}

function stateEq(a: [Uint8Array, Uint8Array], b: [Uint8Array, Uint8Array]): boolean {
  return bytesEq(a[0], b[0]) && bytesEq(a[1], b[1]);
}

/** The page's state vector and full update, to prove a refused batch wrote nothing. */
function state(y: Y.Doc): [Uint8Array, Uint8Array] {
  return [Y.encodeStateVector(y), Y.encodeStateAsUpdate(y)];
}

function ops(v: Json[]): BlockOp[] {
  return v.map((o) => BlockOp.fromJson(o));
}

function apply(frag: Y.XmlFragment, v: Json[]): Res {
  const parsed = ops(v);
  try {
    return { ok: true, value: applyOps(frag, parsed) };
  } catch (e) {
    if (e instanceof OpError) return { ok: false, err: e };
    throw e;
  }
}

function refused(next: Doc, stored: Doc | undefined): SchemaError {
  const e = tables(next, stored);
  if (e === undefined) throw new Error("check_tables accepted an over-cap table");
  return e;
}

function fits(t: Json): boolean {
  return tables(doc([t]), undefined) === undefined;
}

function grid(id: string, rows: number, cols: number): JsonObject {
  return table(id, repeatRows(rows, repeat(cols, cell(1, 1))));
}

type Res = { ok: true; value: Applied } | { ok: false; err: OpError };

const BIG = "tablebig1";

/**
 * A 9 091 x 11 table has 100 001 cells, above the client's 100 000-cell display floor.
 * The first four columns contain text. Empty cells use 2 nodes; text cells use 3, so all-text cells fit `MAX_NODES`.
 */
function hugeTable(): [Doc, Set<string>] {
  const texts = new Set<string>();
  const row = (r: number): Json[] =>
    Array.from({ length: 11 }, (_, c) => {
      if (c < 4) {
        texts.add(`r${r}c${c}`);
        return textCell(`r${r}c${c}`);
      }
      return cell(1, 1);
    });
  const rows: Json[][] = Array.from({ length: 9091 }, (_, r) => row(r));
  return [doc([table(BIG, rows)]), texts];
}

function show(r: Res): string {
  return r.ok ? `Ok(${JSON.stringify(r.value)})` : `Err(${JSON.stringify(r.err.variant)})`;
}

function assertTableTooLarge(r: Res, index: number, id: string | undefined): void {
  if (r.ok) throw new Error("the batch applied an over-cap table");
  const e = r.err;
  const v = e.variant;
  if (v.code !== "table_too_large") throw new Error(show(r));
  expect([v.index, v.limit]).toEqual([index, MAX_TABLE_CELLS]);
  if (id !== undefined) expect(v.blockId).toBe(id);
  expect(e.hint()).toContain("split");
  expect(e.toString()).toBe("Tables can have up to 20,000 cells, so nothing was changed.");
  const wire = e.toJSON();
  expect([wire.code, wire.limit]).toEqual(["table_too_large", 20_000]);
}

describe("tests", () => {
  const PARA = "paraone1";
  /** Generous on a loaded box; the measured times are printed. In ms. */
  const SLOW = 5000;
  /** bun's per-test timeout for the heavy cases (the Rust harness has none). */
  const HEAVY = 600_000;

  test("counts_plain_rows_times_columns", () => {
    expect(fits(grid(BIG, 100, 200))).toBe(true);
    expect(fits(grid(BIG, 200, 100))).toBe(true);
    expect(fits(grid(BIG, 3, 6667))).toBe(false);
    expect(fits(grid(BIG, 1, 20_001))).toBe(false);
    expect(MAX_TABLE_CELLS).toBe(20_000);
  });

  test("exactly_the_cap_passes_one_more_cell_is_refused", () => {
    expect(fits(grid(BIG, 1, 20_000))).toBe(true);
    expect(fits(grid(BIG, 1, 20_001))).toBe(false);
    const rows = repeatRows(100, repeat(200, cell(1, 1)));
    expect(fits(table(BIG, json.clone(rows)))).toBe(true);
    rows[99]?.push(cell(1, 1));
    // one longer row widens the whole table: 100 x 201
    expect(fits(table(BIG, rows))).toBe(false);
  });

  test("colspans_count_their_width", () => {
    const row = repeat(20, cell(1000, 1));
    expect(fits(table(BIG, [json.clone(row)]))).toBe(true);
    row.push(cell(1, 1));
    expect(fits(table(BIG, [row]))).toBe(false);
    expect(fits(table(BIG, [repeat(10, cell(1000, 1)), repeat(1000, cell(10, 1))]))).toBe(true);
    const second = repeat(1000, cell(10, 1));
    second.push(cell(1, 1));
    expect(fits(table(BIG, [repeat(10, cell(1000, 1)), second]))).toBe(false);
  });

  test("rowspans_count_only_the_rows_left", () => {
    expect(fits(table(BIG, [repeat(20, cell(1000, 65_534))]))).toBe(true);
    expect(fits(table(BIG, [repeat(10, cell(1000, 65_534)), []]))).toBe(true);
    expect(fits(table(BIG, [repeat(10, cell(1000, 65_534)), [], []]))).toBe(false);
    const spanned = (third: Json[], last: Json[]): JsonObject =>
      table(BIG, [repeat(4, cell(1000, 65_534)), [cell(1000, 1)], third, last]);
    expect(fits(spanned([], []))).toBe(true);
    // 4 rows x 5000 columns
    expect(fits(spanned([cell(1000, 65_534)], []))).toBe(true);
    // 4 rows x 5001 columns
    expect(fits(spanned([], [cell(1000, 1), cell(1, 1)]))).toBe(false);
  });

  test("ragged_rows_count_as_rows_times_the_widest_row", () => {
    expect(fits(ragged(6_666))).toBe(true);
    expect(fits(ragged(6_667))).toBe(false);
  });

  /** Times `f` (a table check, wall time as Rust's `Instant`), prints it and asserts it stays well under `SLOW`. */
  function timed<T>(what: string, f: () => T): T {
    const start = performance.now();
    const out = f();
    const took = performance.now() - start;
    console.error(`table cap count, ${what}: ${took.toFixed(3)}ms`);
    if (!(took < SLOW)) throw new Error(`${what} took ${took.toFixed(3)}ms`);
    return out;
  }

  test(
    "hostile_spans_count_without_overflow_in_bounded_time",
    () => {
      const tall = doc([table(BIG, repeatRows(80_000, [cell(1000, 65_534)]))]);
      const e = timed("new 80k rows x (1000 colspan, 65534 rowspan)", () => refused(tall, undefined));
      expect([e.code, e.limit]).toEqual([SchemaErrorCode.TableTooLarge, MAX_TABLE_CELLS]);
      const same = timed("stored 80k-row hostile table, unchanged (two full counts)", () => tables(tall, tall));
      expect(same).toBeUndefined();
      const wide = doc([table(BIG, [repeat(120_000, cell(1000, 65_534))])]);
      timed("new 1 row x 120k (1000 colspan, 65534 rowspan)", () => refused(wide, undefined));
      const same2 = timed("stored 120k-cell hostile row, unchanged", () => tables(wide, wide));
      expect(same2).toBeUndefined();
      const slots = doc([table(BIG, repeatRows(20_000, [cell(1000, 1)]))]);
      const e2 = timed("new 20k rows x 1 cell of colspan 1000 (20M slots)", () => refused(slots, undefined));
      expect(e2.blockId).toBe(BIG);
      const [, frag] = page(tall);
      const start = performance.now();
      const read = readFull(frag).damage.oversizedTables;
      console.error(`read_full of the 80k-row page, whole read: ${(performance.now() - start).toFixed(3)}ms`);
      expect(read).toEqual([BIG]);
    },
    HEAVY,
  );

  test("new_over_cap_table_is_refused_with_code_limit_and_block_id", () => {
    const stored = doc([para(PARA, "intro")]);
    const next = doc([para(PARA, "intro"), grid(BIG, 3, 6667)]);
    for (const e of [refused(next, undefined), refused(next, stored)]) {
      expect(e.code).toBe(SchemaErrorCode.TableTooLarge);
      expect([e.limit, e.blockId, e.path]).toEqual([20_000, BIG, "/content/1"]);
      expect(e.message).toBe("Tables can have up to 20,000 cells, so nothing was changed.");
      const wire = e.toJSON();
      expect([wire.code, wire.limit, wire.block_id]).toEqual(["table_too_large", 20_000, BIG]);
    }
  });

  test("nested_over_cap_table_is_found_with_its_path", () => {
    const quote = { type: "blockquote", content: [para(PARA, "x"), grid(BIG, 1, 20_001)] };
    const e = refused(doc([para("paratwo2", "a"), quote]), undefined);
    expect([e.path, e.blockId]).toEqual(["/content/1/content/1", BIG]);
    const inner = table("tablesml1", [[{ type: "tableCell", content: [grid(BIG, 2, 10_001)] }]]);
    const e2 = refused(doc([inner]), undefined);
    expect([e2.path, e2.blockId]).toEqual(["/content/0/content/0/content/0/content/0", BIG]);
  });

  test("other_schema_errors_serialize_as_before", () => {
    let e: SchemaError | undefined;
    try {
      validate({ type: "doc", content: [{ type: "nope" }] });
    } catch (err) {
      if (!(err instanceof SchemaError)) throw err;
      e = err;
    }
    if (e === undefined) throw new Error("validated `nope`");
    const wire = e.toJSON();
    expect(new Set(Object.keys(wire))).toEqual(new Set(["code", "message", "path"]));
    expect(e.limit).toBeUndefined();
    expect(e.blockId).toBeUndefined();
  });

  test("stored_over_cap_table_kept_or_shrunk_passes_grown_is_refused", () => {
    const stored = doc([para(PARA, "a"), grid(BIG, 3, 6667)]);
    expect(tables(stored, stored)).toBeUndefined();
    expect(tables(doc([para(PARA, "b"), grid(BIG, 3, 6667)]), stored)).toBeUndefined();
    expect(tables(doc([grid(BIG, 3, 6666)]), stored)).toBeUndefined();
    expect(tables(doc([grid(BIG, 2, 6667)]), stored)).toBeUndefined();
    const grown = refused(doc([para(PARA, "a"), grid(BIG, 3, 6668)]), stored);
    expect([grown.code, grown.blockId]).toEqual([SchemaErrorCode.TableTooLarge, BIG]);
    expect(grown.path).toBe("/content/1");
    const renamed = refused(doc([grid("tableother1", 3, 6667)]), stored);
    expect(renamed.blockId).toBe("tableother1");
    const copied = refused(doc([grid(BIG, 3, 6667), grid(BIG, 3, 6667)]), stored);
    // a copy gets a fresh id and starts from 0
    expect(copied.blockId !== undefined && copied.blockId !== BIG).toBe(true);
    const small = doc([grid(BIG, 10, 10)]);
    expect(tables(doc([grid(BIG, 3, 6667)]), small)).toBeDefined();
  });

  test(
    "unrelated_paragraph_edit_keeps_the_over_cap_table_byte_identical",
    () => {
      const [y, frag] = page(doc([para(PARA, "before"), grid(BIG, 4, 6000)]));
      const stored = readY(frag);
      const j = stored.toJson();
      const content = j.content as JsonObject[];
      (((content[0] as JsonObject).content as JsonObject[])[0] as JsonObject).text = "after";
      const next = validate(j);
      expect(tables(next, stored)).toBeUndefined();
      const was = element(frag, 1);
      y.transact(() => writeY(frag, next));
      expect(element(frag, 1)).toEqual(was);
      const now = readY(frag);
      expect(now.blocks()[0]?.plainText()).toBe("after");
      expect(optNodeEq(now.findBlock(BIG), stored.findBlock(BIG))).toBe(true);
    },
    HEAVY,
  );

  test(
    "ops_inserting_an_over_cap_table_are_refused_and_write_nothing",
    () => {
      const [y, frag] = page(doc([para(PARA, "intro")]));
      const before = state(y);
      const md = pipeTable(10_000, 2);
      assertTableTooLarge(apply(frag, [{ op: "append", markdown: md }]), 0, undefined);
      const blocks: Json[] = [
        { op: "append", markdown: "ok" },
        { op: "insert_after", block_id: PARA, blocks: [grid(BIG, 3, 6667)] },
      ];
      assertTableTooLarge(apply(frag, blocks), 1, BIG);
      expect(stateEq(state(y), before)).toBe(true);
      const ok: Json[] = [{ op: "append", markdown: pipeTable(9_999, 2) }];
      expect(apply(frag, ok).ok).toBe(true);
    },
    HEAVY,
  );

  test(
    "ops_may_keep_or_shrink_a_stored_over_cap_table_never_grow_it",
    () => {
      const [y, frag] = page(doc([para(PARA, "intro"), grid(BIG, 3, 7000)]));
      const was: [[Uint8Array, Uint8Array], [string, string]] = [state(y), element(frag, 1)];
      const grow: Json[] = [{ op: "replace", block_id: BIG, blocks: [grid(BIG, 3, 7001)] }];
      assertTableTooLarge(apply(frag, grow), 0, BIG);
      expect(stateEq(state(y), was[0])).toBe(true);
      expect(element(frag, 1)).toEqual(was[1]);
      const edit: Json[] = [{ op: "replace_text", block_id: PARA, find: "intro", replace: "changed" }];
      expect(apply(frag, edit).ok).toBe(true);
      expect(element(frag, 1)).toEqual(was[1]);
      const shrink: Json[] = [{ op: "replace", block_id: BIG, markdown: pipeTable(10_000, 2) }];
      const r = apply(frag, shrink);
      if (!r.ok) throw new Error(show(r));
      const read = readFull(frag);
      expect(read.damage.oversizedTables).toEqual([BIG]);
    },
    HEAVY,
  );

  test(
    "reads_report_oversized_tables_and_stay_editable",
    () => {
      const small = grid("tablesml1", 10, 10);
      const second = grid("tablebig2", 1, 20_001);
      const [, frag] = page(doc([grid(BIG, 2, 10_001), para(PARA, "middle"), small, second]));
      const read = readFull(frag);
      expect(read.damage.oversizedTables).toEqual([BIG, "tablebig2"]);
      // oversized tables are report-only
      if (!read.damage.isEmpty()) throw new Error(`oversized tables are report-only: ${JSON.stringify(read.damage)}`);
      const wire = read.damage.toJSON();
      expect(wire.oversized_tables).toEqual([BIG, "tablebig2"]);
      const cellPara = read.doc.findBlock(BIG)?.content[0]?.content[0]?.content[0]?.blockId() ?? "";
      const edits: Json[] = [
        { op: "insert_after", block_id: PARA, markdown: "added" },
        { op: "replace_text", block_id: PARA, find: "middle", replace: "centre" },
        { op: "replace", block_id: cellPara, markdown: "in a cell" },
      ];
      const r = apply(frag, edits);
      if (!r.ok) throw new Error(show(r));
      const after = readFull(frag);
      expect(after.damage.oversizedTables).toEqual(read.damage.oversizedTables);
      expect(after.doc.blocks().length).toBe(5);
    },
    HEAVY,
  );

  test(
    "exports_write_every_cell_of_a_100001_cell_table",
    () => {
      const [d, texts] = hugeTable();
      const html = toHtml(d, HtmlOpts.default());
      expect(count(html, "<td") + count(html, "<th")).toBe(100_001);
      expect(isSubset(texts, words(html))).toBe(true);
      const md = toMarkdown(d);
      expect(texts.size).toBe(36_364);
      // to_markdown left cells out
      expect(isSubset(texts, words(md))).toBe(true);
    },
    HEAVY,
  );

  test("slot_counts_agreed_with_docs_editor", () => {
    const colspanRows = (n: number): JsonObject => table(BIG, repeatRows(n, [cell(1000, 1)]));
    // 20 rows x 1000 = 20,000 slots
    expect(fits(colspanRows(20))).toBe(true);
    // 21 rows x 1000 = 21,000 slots
    expect(fits(colspanRows(21))).toBe(false);
    const lastRowSpan = table(BIG, [repeat(10, cell(1000, 1)), repeat(10, cell(1000, 65_534))]);
    // a rowspan on the last row covers only that row: 2 x 10,000
    expect(fits(lastRowSpan)).toBe(true);
    const cut = (rows: number): JsonObject =>
      table(BIG, [[repeat(10, cell(1000, 65_534))], repeatRows(rows - 1, [])].flat());
    // rowspan 65534 cut at the last row: 2 rows x 10,000
    expect(fits(cut(2))).toBe(true);
    // rowspan 65534 cut at the last row: 3 rows x 10,000
    expect(fits(cut(3))).toBe(false);
  });
});
