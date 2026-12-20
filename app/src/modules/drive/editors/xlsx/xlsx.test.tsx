// @vitest-environment jsdom
// The spreadsheet editor through the frame's contract: seeding the room, export, CSV, the OMZ toolbar, read-only,
// and two editors on two Y.Docs joined in-process.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { XlsxEditorElement } from "@christophervr/xlsx-react-viewer";
import { type Workbook, createEditSession, createWorkbook, styleAt } from "ooxml-core/xlsx";
import { isSharedWorkbookEmpty, writeSharedWorkbook } from "ooxml-core/xlsx/collab";
import { defineXlsxEditor } from "ooxml-ui/xlsx";
import { loadWorkbook, saveWorkbook } from "ooxml-core/xlsx/load";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";

import type { DriveItem } from "../../types";
import type { OfficeEditorApi, ToolbarAction } from "../shared/types";
import { XLSX_MIME, blankFile } from "./blank";
import { roomIdFor } from "./collab";
import { csvDialect, csvText, csvWorkbook } from "./csv";
import XlsxEditor from "./index";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const item = (name: string): DriveItem => ({
  id: `item-${name}`,
  drive_id: "drive-1",
  parent_id: null,
  name,
  path: `/${name}`,
  kind: "file",
  size: 1,
  mime_type: null,
  etag: "e1",
  modified_at: null,
  modified_by: null,
  can_edit: true,
  can_share: true,
  can_delete: true,
  shared: false,
  has_preview: false,
  handover: null,
});

/** A workbook made here: three sheets, formulas across them, a percent format and a merged range. */
async function sampleBook(): Promise<Uint8Array> {
  const workbook = createWorkbook();
  const edit = createEditSession(workbook);
  edit.setCellInput(0, 0, 0, "2");
  edit.setCellInput(0, 0, 1, "=A1*3");
  edit.setCellInput(0, 1, 0, "0.25");
  edit.applyStyle(0, [{ start: { row: 1, col: 0 }, end: { row: 1, col: 0 } }], { numFmt: "0%" });
  edit.setCellInput(0, 3, 0, "Heading");
  edit.merge(0, { start: { row: 3, col: 0 }, end: { row: 3, col: 2 } }, "center");
  edit.addSheet("Totals");
  edit.setCellInput(1, 0, 0, "=Sheet1!B1+1");
  edit.addSheet("Notes");
  edit.setCellInput(2, 0, 0, "Plain words");
  return saveWorkbook(workbook, "xlsx");
}

const cell = (workbook: Workbook, sheet: number, row: number, col: number) => workbook.sheets[sheet]?.rows.get(row)?.get(col);

interface Mounted {
  host: HTMLDivElement;
  root: Root;
  /** Renders again with other props (the frame turning the file read-only, or the room syncing). */
  rerender: (props: { readOnly: boolean; synced?: boolean }) => Promise<void>;
  api: () => OfficeEditorApi;
  toolbar: () => readonly ToolbarAction[];
  element: () => XlsxEditorElement;
  seeded: () => number;
  changes: () => number;
}

const mounted: Mounted[] = [];

afterEach(async () => {
  for (const one of mounted.splice(0)) {
    await act(async () => one.root.unmount());
    one.host.remove();
  }
  vi.useRealTimers();
});

/** What the room relay does for awareness: every change of one side reaches the other. */
function relay(from: Awareness, to: Awareness): void {
  from.on("update", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
    if (origin !== "relay") applyAwarenessUpdate(to, encodeAwarenessUpdate(from, [...added, ...updated, ...removed]), "relay");
  });
}

function frameAwareness(doc: Y.Doc, name: string): Awareness {
  const awareness = new Awareness(doc);
  awareness.setLocalStateField("user", { id: name.toLowerCase().replace(/\W/g, "-"), name, color: "#4675bd" });
  return awareness;
}

async function mount(options: { name: string; bytes: Uint8Array; doc?: Y.Doc; awareness?: Awareness; seeder?: boolean; readOnly?: boolean; compact?: boolean; synced?: boolean }): Promise<Mounted> {
  const doc = options.doc ?? new Y.Doc();
  const awareness = options.awareness ?? frameAwareness(doc, "Ada Example");
  const host = document.createElement("div");
  host.style.height = "600px";
  document.body.append(host);
  const root = createRoot(host);
  let api: OfficeEditorApi | null = null;
  let toolbar: readonly ToolbarAction[] = [];
  let seeded = 0;
  let changes = 0;
  const render = (readOnly: boolean, synced = options.synced) =>
    root.render(
      <XlsxEditor
        item={item(options.name)}
        bytes={options.bytes}
        doc={doc}
        awareness={awareness}
        synced={synced}
        seeder={options.seeder ?? true}
        seeded={() => (seeded += 1)}
        readOnly={readOnly}
        compact={options.compact ?? false}
        setApi={(next) => (api = next)}
        setToolbar={(next) => (toolbar = next)}
        onChange={() => (changes += 1)}
      />,
    );
  await act(async () => render(options.readOnly ?? false));
  const one: Mounted = {
    host,
    root,
    rerender: async ({ readOnly, synced }) => act(async () => render(readOnly, synced)),
    api: () => {
      if (!api) throw new Error("no api");
      return api;
    },
    toolbar: () => toolbar,
    element: () => host.querySelector("xlsx-editor") as unknown as XlsxEditorElement,
    seeded: () => seeded,
    changes: () => changes,
  };
  mounted.push(one);
  return one;
}

async function until(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 25)));
  }
}

function action(list: readonly ToolbarAction[], id: string): ToolbarAction {
  for (const one of list) {
    if (one.id === id) return one;
    const inner = one.menu?.find((entry) => entry.id === id);
    if (inner) return inner;
  }
  throw new Error(`no toolbar action ${id}`);
}

async function run(editor: Mounted, id: string): Promise<void> {
  await act(async () => {
    action(editor.toolbar(), id).run?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

/** Selects a range; without a sheet name in `ref`, on the sheet shown. */
async function select(editor: Mounted, ref: string): Promise<void> {
  await act(async () => editor.element().select(ref));
}

async function show(editor: Mounted, sheet: number): Promise<void> {
  await act(async () => editor.element().setActiveSheet(sheet));
}

/** Types into the active cell through the editor's own formula bar API. */
async function enter(editor: Mounted, ref: string, text: string): Promise<void> {
  await select(editor, ref);
  await act(async () => {
    expect(editor.element().getToolbarProps().onFormulaChange(text)).toBe(true);
  });
}

async function exported(editor: Mounted): Promise<Blob> {
  let blob: Blob | null = null;
  await act(async () => {
    blob = await editor.api().exportFile();
  });
  return blob as unknown as Blob;
}

/** The seeded editor, showing its first sheet (the sample book was saved with its last sheet active). */
async function ready(editor: Mounted): Promise<void> {
  await until(() => editor.seeded() > 0 && editor.toolbar().length > 0, "the seeded editor");
  await show(editor, 0);
}

describe("xlsx editor", () => {
  it("opens a workbook with formulas and several sheets, seeds the room once, and exports it with both kept", async () => {
    const bytes = await sampleBook();
    const doc = new Y.Doc();
    const editor = await mount({ name: "book.xlsx", bytes, doc });
    await ready(editor);
    expect(editor.seeded()).toBe(1);
    expect(isSharedWorkbookEmpty(doc)).toBe(false);

    const blob = await exported(editor);
    expect(blob.type).toBe(XLSX_MIME);
    const back = await loadWorkbook(new Uint8Array(await blob.arrayBuffer()));
    expect(back.sheets.map((sheet) => sheet.name)).toEqual(["Sheet1", "Totals", "Notes"]);
    expect(cell(back, 0, 0, 1)?.formula).toBe("A1*3");
    expect(cell(back, 1, 0, 0)?.formula).toBe("Sheet1!B1+1");
    expect(cell(back, 1, 0, 0)?.value).toBe(7);
    expect(styleAt(back, cell(back, 0, 1, 0)?.styleId).numFmt).toBe("0%");
    expect(back.sheets[0]?.merges).toEqual([{ start: { row: 3, col: 0 }, end: { row: 3, col: 2 } }]);
  });

  it("saves a .csv back as .csv in its own dialect, and says so when other sheets would be left out", async () => {
    const original = "id,code,dial,name\n1,004,+93,Alpha\n2,020,+376,\"Beta, Gamma\"\n";
    const bytes = new TextEncoder().encode(original);
    const editor = await mount({ name: "codes.csv", bytes });
    await ready(editor);
    const blob = await exported(editor);
    expect(blob.type).toBe("text/csv");
    expect(await blob.text()).toBe(original);
    expect(editor.host.querySelector('[data-note="csv-first-sheet"]')).toBeNull();

    await run(editor, "sheet-add");
    await until(() => editor.element().workbook?.sheets.length === 2, "the second sheet");
    await until(() => editor.host.querySelector('[data-note="csv-first-sheet"]') !== null, "the CSV note");
    expect(await (await exported(editor)).text()).toBe(original);
  });

  it("keeps semicolons, CRLF line ends and a byte order mark in a CSV", () => {
    const original = "\uFEFFa;b\r\n1;0012\r\n";
    const bytes = new TextEncoder().encode(original);
    const dialect = csvDialect(bytes);
    expect(dialect).toEqual({ delimiter: ";", crlf: true, bom: true });
    expect(csvText(csvWorkbook(bytes, "x.csv"), dialect)).toBe(original);
  });

  it("drives the editor from the OMZ toolbar: bold, number format, alignment, merge, rows, sheets, freeze and zoom", async () => {
    const editor = await mount({ name: "book.xlsx", bytes: await sampleBook() });
    await ready(editor);
    const workbook = () => editor.element().workbook as Workbook;
    const style = (row: number, col: number) => styleAt(workbook(), cell(workbook(), 0, row, col)?.styleId);

    await select(editor, "A1");
    expect(action(editor.toolbar(), "bold").active).toBe(false);
    await run(editor, "bold");
    expect(style(0, 0).font.bold).toBe(true);
    await until(() => action(editor.toolbar(), "bold").active === true, "the pressed Bold button");

    await run(editor, "format-percentage");
    expect(style(0, 0).numFmt).toMatch(/%$/);
    await run(editor, "align-center");
    expect(style(0, 0).alignment?.horizontal).toBe("center");

    await select(editor, "A6:B6");
    await run(editor, "merge");
    expect(workbook().sheets[0]?.merges).toContainEqual({ start: { row: 5, col: 0 }, end: { row: 5, col: 1 } });
    await until(() => action(editor.toolbar(), "merge").active === true, "the pressed Merge button");

    await select(editor, "A1");
    await run(editor, "insert-row");
    expect(cell(workbook(), 0, 1, 1)?.formula).toBe("A2*3");
    await run(editor, "delete-row");
    expect(cell(workbook(), 0, 0, 1)?.formula).toBe("A1*3");
    await run(editor, "insert-column");
    expect(cell(workbook(), 0, 0, 2)?.formula).toBe("B1*3");
    await run(editor, "delete-column");

    await run(editor, "sheet-add");
    await until(() => workbook().sheets.length === 4, "the added sheet");
    // After the shown sheet, as the tabs' + button adds one.
    expect(workbook().sheets.map((sheet) => sheet.name)).toEqual(["Sheet1", "Sheet4", "Totals", "Notes"]);
    expect(editor.element().activeSheet).toBe(1);
    await until(() => action(editor.toolbar(), "sheet").label === "Sheet4" && action(editor.toolbar(), "sheet").menu?.length === 7, "the sheet menu");
    await run(editor, "sheet-3");
    expect(editor.element().activeSheet).toBe(3);

    await select(editor, "B3");
    await run(editor, "freeze-selection");
    expect(workbook().sheets[3]?.view.freeze).toMatchObject({ rows: 2, cols: 1 });
    await until(() => action(editor.toolbar(), "freeze").active === true, "the pressed Freeze button");
    await run(editor, "unfreeze");
    expect(workbook().sheets[3]?.view.freeze?.rows ?? 0).toBe(0);

    await run(editor, "zoom-150");
    expect(editor.element().zoom).toBe(150);

    await run(editor, "undo");
    expect(editor.changes()).toBeGreaterThan(0);
  });

  it("renames a sheet through the editor's own small dialog", async () => {
    const editor = await mount({ name: "book.xlsx", bytes: await sampleBook() });
    await ready(editor);
    await run(editor, "sheet-rename");
    const root = editor.element().shadowRoot as ShadowRoot;
    const dialog = () => root.querySelector('office-ui-dialog[data-dialog="rename-sheet"]');
    await until(() => Boolean(dialog()?.querySelector("input.xve-input")), "the rename dialog");
    const input = dialog()?.querySelector<HTMLInputElement>("input.xve-input") as HTMLInputElement;
    expect(input.value).toBe("Sheet1");
    await act(async () => {
      input.value = "Budget";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      dialog()?.querySelector<HTMLButtonElement>(".xve-btn-primary")?.click();
    });
    await until(() => editor.element().workbook?.sheets[0]?.name === "Budget", "the renamed sheet");
    expect(cell(editor.element().workbook as Workbook, 1, 0, 0)?.formula).toBe("Budget!B1+1");
  });

  it("blocks every edit when read-only", async () => {
    const bytes = await sampleBook();
    const editor = await mount({ name: "book.xlsx", bytes, readOnly: true });
    await ready(editor);
    for (const id of ["undo", "bold", "italic", "format", "align", "merge", "rows", "sheet-add", "sheet-rename", "sheet-delete"]) {
      expect(action(editor.toolbar(), id).disabled, id).toBe(true);
    }
    expect(editor.element().readOnly).toBe(true);
    await select(editor, "A1");
    await act(async () => {
      expect(editor.element().getToolbarProps().onFormulaChange("99")).toBe(false);
      await editor.element().getToolbarProps().onBold();
    });
    const workbook = editor.element().workbook as Workbook;
    expect(cell(workbook, 0, 0, 0)?.value).toBe(2);
    expect(styleAt(workbook, cell(workbook, 0, 0, 0)?.styleId).font.bold ?? false).toBe(false);
    expect(editor.changes()).toBe(0);
  });

  it("leaves and rejoins the room quietly when the frame turns the file read-only", async () => {
    const doc = new Y.Doc();
    const editor = await mount({ name: "book.xlsx", bytes: await sampleBook(), doc });
    await ready(editor);
    await editor.rerender({ readOnly: true });
    await until(() => editor.element().readOnly && action(editor.toolbar(), "bold").disabled === true, "the read-only editor");
    // No "connection lost" warning: leaving the room is not losing it.
    expect(editor.element().shadowRoot?.querySelectorAll('.xve-toast[data-kind="warning"], .xve-toast[data-kind="error"]')).toHaveLength(0);
    expect(editor.element().workbook?.sheets).toHaveLength(3);
    expect(editor.seeded()).toBe(1);
  });

  it("converges two editors on two Y.Docs joined in-process, with each other's selection", async () => {
    // The waiting note shows after a quiet spell: the clock jumps over it instead of the test sleeping through it.
    // Timeouts stay fake for the whole test (they also run on with real time), so none set under the fake clock is lost.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const awarenessA = frameAwareness(docA, "Ada Example");
    const awarenessB = frameAwareness(docB, "Grace Example");
    // The relay: every update and awareness change of one side reaches the other.
    docA.on("update", (update: Uint8Array, origin: unknown) => origin !== "relay" && Y.applyUpdate(docB, update, "relay"));
    docB.on("update", (update: Uint8Array, origin: unknown) => origin !== "relay" && Y.applyUpdate(docA, update, "relay"));
    relay(awarenessA, awarenessB);
    relay(awarenessB, awarenessA);
    applyAwarenessUpdate(awarenessB, encodeAwarenessUpdate(awarenessA, [awarenessA.clientID]), "relay");
    applyAwarenessUpdate(awarenessA, encodeAwarenessUpdate(awarenessB, [awarenessB.clientID]), "relay");

    const bytes = await sampleBook();
    // Grace joins first and waits; Ada is the seeder.
    const grace = await mount({ name: "book.xlsx", bytes, doc: docB, awareness: awarenessB, seeder: false });
    // Grace sees the file at once, read-only, and is told she is waiting once it takes a moment.
    await until(() => {
      act(() => vi.advanceTimersByTime(500));
      return grace.host.querySelector('[data-note="waiting"]') !== null;
    }, "the waiting note");
    expect(grace.element().readOnly).toBe(true);
    expect(grace.element().workbook?.sheets).toHaveLength(3);
    const ada = await mount({ name: "book.xlsx", bytes, doc: docA, awareness: awarenessA });
    await ready(ada);
    await until(() => grace.element().workbook?.sheets.length === 3 && grace.host.querySelector('[data-note="waiting"]') === null, "Grace's copy");
    expect(grace.seeded()).toBe(0);
    await show(grace, 0);
    expect(cell(grace.element().workbook as Workbook, 1, 0, 0)?.formula).toBe("Sheet1!B1+1");

    // Ada types a value; Grace writes a formula on it; both see both, calculated.
    await enter(ada, "C1", "5");
    await until(() => cell(grace.element().workbook as Workbook, 0, 0, 2)?.value === 5, "Ada's C1 at Grace");
    const adaChanges = ada.changes();
    await enter(grace, "D1", "=C1*10");
    await until(() => cell(ada.element().workbook as Workbook, 0, 0, 3)?.value === 50, "Grace's D1 at Ada");
    expect(ada.changes()).toBe(adaChanges);
    await enter(ada, "C1", "7");
    await until(() => cell(grace.element().workbook as Workbook, 0, 0, 3)?.value === 70 && cell(ada.element().workbook as Workbook, 0, 0, 3)?.value === 70, "D1 recalculated on both");

    // A structural change: Grace adds a sheet, Ada gets it.
    await run(grace, "sheet-add");
    await until(() => ada.element().workbook?.sheets.length === 4, "Grace's sheet at Ada");

    // Presence: Grace's selection is in Ada's frame awareness, under the library's own field.
    await select(grace, "B2");
    await until(
      () => [...awarenessA.getStates().entries()].some(([id, state]) => id === awarenessB.clientID && (state.presence as { range?: string } | undefined)?.range === "B2"),
      "Grace's selection at Ada",
    );

    const fromAda = await loadWorkbook(new Uint8Array(await (await exported(ada)).arrayBuffer()));
    const fromGrace = await loadWorkbook(new Uint8Array(await (await exported(grace)).arrayBuffer()));
    expect(fromGrace.sheets.map((sheet) => sheet.name)).toEqual(fromAda.sheets.map((sheet) => sheet.name));
    expect(cell(fromGrace, 0, 0, 3)?.formula).toBe("C1*10");
    expect(cell(fromAda, 0, 0, 3)?.value).toBe(70);
  });
});

/** Counts the editor's file parses (`load`), the only place the editor reads the .xlsx bytes. */
function countParses() {
  defineXlsxEditor();
  const element = customElements.get("xlsx-editor") as unknown as { prototype: XlsxEditorElement } | undefined;
  if (!element) throw new Error("no xlsx-editor element");
  return vi.spyOn(element.prototype, "load");
}

describe("opening a spreadsheet beside the room", () => {
  it("parses the file once while the room syncs, then takes the room's copy without parsing again", async () => {
    const parses = countParses();
    const bytes = await sampleBook();
    // The server filled the room from the file, and someone typed 42 in A1 since.
    const doc = new Y.Doc();
    const server = await loadWorkbook(bytes);
    createEditSession(server).setCellInput(0, 0, 0, "42");
    writeSharedWorkbook(doc, server);

    const editor = await mount({ name: "book.xlsx", bytes, doc, seeder: false, synced: false });
    // The parse starts at mount, before the frame says the room synced; the editor does not join yet.
    await until(() => parses.mock.calls.length === 1, "the parse");
    await until(() => (editor.element().workbook?.sheets.length ?? 0) === 3, "the file open");
    expect(editor.element().collaboration).toBeNull();
    expect(editor.element().readOnly).toBe(true);

    await editor.rerender({ readOnly: false, synced: true });
    await until(() => editor.element().collaboration !== null && !editor.element().readOnly, "the join");
    await until(() => cell(editor.element().workbook as Workbook, 0, 0, 0)?.value === 42, "the room's A1");
    expect(parses).toHaveBeenCalledTimes(1);
    expect(editor.seeded()).toBe(0);
    parses.mockRestore();
  });

  it("parses the file once to fill an empty room", async () => {
    const parses = countParses();
    const doc = new Y.Doc();
    const editor = await mount({ name: "book.xlsx", bytes: await sampleBook(), doc, synced: false });
    await until(() => parses.mock.calls.length === 1, "the parse");
    expect(isSharedWorkbookEmpty(doc)).toBe(true);
    await editor.rerender({ readOnly: false, synced: true });
    await until(() => editor.seeded() === 1 && !isSharedWorkbookEmpty(doc), "the filled room");
    expect(parses).toHaveBeenCalledTimes(1);
    parses.mockRestore();
  });
});

describe("blank spreadsheet", () => {
  it("is a valid .xlsx with one empty sheet", async () => {
    const blob = await blankFile();
    expect(blob.type).toBe(XLSX_MIME);
    const workbook = await loadWorkbook(new Uint8Array(await blob.arrayBuffer()));
    expect(workbook.sheets.map((sheet) => sheet.name)).toEqual(["Sheet1"]);
    expect(workbook.sheets[0]?.rows.size).toBe(0);
  });
});

describe("room names", () => {
  it("are what the library accepts", () => {
    expect(roomIdFor("0193f0c2-7a1b-7c3d-8e4f-123456789abc")).toBe("drive-0193f0c2-7a1b-7c3d-8e4f-123456789abc");
    expect(roomIdFor("a/b c")).toBe("drive-a_b_c");
    expect(roomIdFor("x".repeat(300))).toHaveLength(128);
  });
});
