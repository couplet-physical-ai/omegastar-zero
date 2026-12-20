// @vitest-environment jsdom

// On touch input a tap selects a cell without focusing the element's typing field, so a phone raises no keyboard.
// A double tap starts the cell's edit, with the field focused, so the keyboard opens then.
// A mouse press focuses the field as before, so typing starts an edit.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { XlsxEditorElement } from "@christophervr/xlsx-react-viewer";
import { createEditSession, createWorkbook, getValue } from "ooxml-core/xlsx";
import { saveWorkbook } from "ooxml-core/xlsx/load";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";

import type { DriveItem } from "../../types";
import XlsxEditor from "./index";
import { outsideAct } from "./outsideAct";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ITEM: DriveItem = {
  id: "item-taps",
  drive_id: "drive-1",
  parent_id: null,
  name: "taps.xlsx",
  path: "/taps.xlsx",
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
};

/** A phone-sized page: jsdom lays nothing out, so every box is this size. */
const WIDTH = 390;
const HEIGHT = 700;

beforeAll(() => {
  for (const name of ["clientWidth", "offsetWidth"]) Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: () => WIDTH });
  for (const name of ["clientHeight", "offsetHeight"]) Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: () => HEIGHT });
  Element.prototype.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 0, width: WIDTH, height: HEIGHT });
});

async function book(): Promise<Uint8Array> {
  const workbook = createWorkbook();
  const edit = createEditSession(workbook);
  edit.setCellInput(0, 0, 0, "Name");
  edit.setCellInput(0, 4, 1, "Ada");
  return saveWorkbook(workbook, "xlsx");
}

/** A promise the test resolves by hand. */
function latch(): { promise: Promise<void>; open(): void } {
  const held = { open: () => undefined as void };
  const promise = new Promise<void>((resolve) => (held.open = resolve));
  return { promise, open: () => held.open() };
}

interface Opened {
  root: Root;
  host: HTMLDivElement;
  element: XlsxEditorElement;
  /** How many times the editor gave the frame a toolbar. */
  builds: () => number;
}

const opened: Opened[] = [];

afterEach(async () => {
  for (const one of opened.splice(0)) {
    await act(async () => one.root.unmount());
    one.host.remove();
  }
});

/** Opens the editor on a synced room it seeds, and resolves once the toolbar shows the workbook. */
async function open(): Promise<Opened> {
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  awareness.setLocalStateField("user", { id: "ada", name: "Ada Example", color: "#4675bd" });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const shown = latch();
  let builds = 0;
  const bytes = await book();
  await act(async () =>
    root.render(
      <XlsxEditor
        item={ITEM}
        bytes={bytes}
        doc={doc}
        awareness={awareness}
        synced
        seeder
        seeded={() => undefined}
        readOnly={false}
        compact
        setApi={() => undefined}
        setToolbar={(next) => {
          builds += 1;
          if (next.length) shown.open();
        }}
        onChange={() => undefined}
      />,
    ),
  );
  await outsideAct(shown.promise);
  const one = { root, host, element: host.querySelector("xlsx-editor") as unknown as XlsxEditorElement, builds: () => builds };
  opened.push(one);
  return one;
}

const grid = (element: XlsxEditorElement) => element.shadowRoot?.querySelector<HTMLElement>(".xg-view") as HTMLElement;
const field = (element: XlsxEditorElement) => element.shadowRoot?.querySelector<HTMLTextAreaElement>(".xg-sink-input") as HTMLTextAreaElement;
const focused = (element: XlsxEditorElement) => element.shadowRoot?.activeElement ?? null;

/** A press and release at one point of the grid, as a finger or a mouse makes it. */
function tap(element: XlsxEditorElement, pointerType: "touch" | "mouse", x: number, y: number): void {
  const at = { bubbles: true, composed: true, cancelable: true, clientX: x, clientY: y, pointerId: 3, pointerType, isPrimary: true, button: 0 };
  const target = grid(element);
  target.dispatchEvent(new PointerEvent("pointerdown", { ...at, buttons: 1 }));
  target.dispatchEvent(new PointerEvent("pointerup", { ...at, buttons: 0 }));
}

/** A finger's double tap: two taps, then the browser's double click at the same point. */
function doubleTap(element: XlsxEditorElement, x: number, y: number): void {
  tap(element, "touch", x, y);
  tap(element, "touch", x, y);
  grid(element).dispatchEvent(new MouseEvent("dblclick", { bubbles: true, composed: true, cancelable: true, clientX: x, clientY: y, button: 0, detail: 2 }));
}

/** A key pressed while the typing field has the focus. */
function key(element: XlsxEditorElement, name: string): void {
  field(element).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, composed: true, cancelable: true, key: name }));
}

/** Text typed into the focused field, as a keyboard's input event gives it. */
function type(element: XlsxEditorElement, text: string): void {
  field(element).value = text;
  field(element).dispatchEvent(new Event("input", { bubbles: true }));
}

/** A paste of plain text into the typing field (jsdom has no ClipboardEvent: the event carries a stand-in). */
function paste(element: XlsxEditorElement, text: string): void {
  const event = new Event("paste", { bubbles: true, composed: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { getData: (kind: string) => (kind === "text/plain" ? text : "") } });
  field(element).dispatchEvent(event);
}

/** The value of a cell of the first sheet, by its A1 address. */
function cell(element: XlsxEditorElement, address: string): unknown {
  const sheet = element.workbook?.sheets[0];
  if (!sheet) return undefined;
  const col = address.charCodeAt(0) - 65;
  const row = Number(address.slice(1)) - 1;
  return getValue(sheet, row, col);
}

/** A point inside B7 of the phone-sized grid (row headers, column headers and default sizes). */
const B7 = { x: 150, y: 140 };

describe("xlsx on touch", () => {
  it("selects the tapped cell and leaves the typing field without the focus", async () => {
    const { element } = await open();
    await act(async () => tap(element, "touch", B7.x, B7.y));
    expect(element.getToolbarProps().selection).toBe("B7");
    expect(element.getToolbarProps().editing).toBe(false);
    expect(focused(element)).not.toBe(field(element));
  });

  it("starts the cell's edit on a double tap, with the typing field focused for the keyboard", async () => {
    const { element } = await open();
    await act(async () => doubleTap(element, B7.x, B7.y));
    expect(element.getToolbarProps().editing).toBe(true);
    expect(element.getToolbarProps().activeCell).toBe("B7");
    expect(focused(element)).toBe(field(element));
    expect(field(element).inputMode).not.toBe("none");
  });

  it("leaves the field without the focus after a toolbar command pressed by a finger", async () => {
    const { element } = await open();
    await act(async () => tap(element, "touch", B7.x, B7.y));
    const button = document.createElement("button");
    document.body.append(button);
    button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true, pointerType: "touch", pointerId: 4, isPrimary: true }));
    await act(async () => element.focusGrid());
    expect(focused(element)).not.toBe(field(element));
    button.remove();
  });
});

describe("xlsx toolbar on a tap", () => {
  it("is not built again when the tapped cell changes nothing it shows", async () => {
    const { element, builds } = await open();
    await act(async () => tap(element, "touch", B7.x, B7.y));
    const before = builds();
    await act(async () => tap(element, "touch", B7.x + 40, B7.y + 21));
    expect(element.getToolbarProps().selection).toBe("C8");
    expect(builds()).toBe(before);
  });

  it("is built once for a change it shows", async () => {
    const { element, builds } = await open();
    await act(async () => tap(element, "touch", B7.x, B7.y));
    const before = builds();
    await act(async () => element.getToolbarProps().onBold());
    expect(builds()).toBe(before + 1);
  });
});

describe("xlsx with a mouse and keys", () => {
  it("focuses the typing field on a press, so typing starts an edit", async () => {
    const { element } = await open();
    await act(async () => tap(element, "mouse", B7.x, B7.y));
    expect(element.getToolbarProps().selection).toBe("B7");
    expect(focused(element)).toBe(field(element));
    await act(async () => type(element, "4"));
    expect(element.getToolbarProps().editing).toBe(true);
  });

  it("starts an edit with the character typed into a clicked cell, and Enter stores it", async () => {
    const { element } = await open();
    await act(async () => tap(element, "mouse", B7.x, B7.y));
    await act(async () => type(element, "4"));
    expect(element.getToolbarProps().editing).toBe(true);
    expect(element.getToolbarProps().activeCell).toBe("B7");
    await act(async () => key(element, "Enter"));
    expect(element.getToolbarProps().editing).toBe(false);
    expect(cell(element, "B7")).toBe(4);
  });

  it("moves the selection with the arrow keys, and Enter moves down as in Excel", async () => {
    const { element } = await open();
    await act(async () => tap(element, "mouse", B7.x, B7.y));
    await act(async () => key(element, "ArrowDown"));
    expect(element.getToolbarProps().selection).toBe("B8");
    await act(async () => key(element, "ArrowRight"));
    expect(element.getToolbarProps().selection).toBe("C8");
    await act(async () => key(element, "Enter"));
    expect(element.getToolbarProps().selection).toBe("C9");
    expect(element.getToolbarProps().editing).toBe(false);
  });

  it("edits the selected cell on F2, with the typing field focused", async () => {
    const { element } = await open();
    await act(async () => tap(element, "mouse", B7.x, B7.y));
    await act(async () => key(element, "F2"));
    expect(element.getToolbarProps().editing).toBe(true);
    expect(element.getToolbarProps().activeCell).toBe("B7");
    expect(focused(element)).toBe(field(element));
  });

  it("pastes text into the selected cell", async () => {
    const { element } = await open();
    await act(async () => tap(element, "mouse", B7.x, B7.y));
    await act(async () => paste(element, "pasted"));
    expect(cell(element, "B7")).toBe("pasted");
  });

  it("after a touch, a clicked cell takes typed text as before", async () => {
    const { element } = await open();
    await act(async () => tap(element, "touch", B7.x, B7.y));
    await act(async () => tap(element, "mouse", B7.x + 40, B7.y + 21));
    expect(focused(element)).toBe(field(element));
    await act(async () => type(element, "7"));
    await act(async () => key(element, "Enter"));
    expect(cell(element, "C8")).toBe(7);
  });

  it("gives the field the focus again for a key after a touch", async () => {
    const { element } = await open();
    await act(async () => tap(element, "touch", B7.x, B7.y));
    document.body.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Tab" }));
    await act(async () => element.focusGrid());
    expect(focused(element)).toBe(field(element));
  });
});
