// @vitest-environment jsdom

// A first open runs in stages with a yield to the browser between them.
// The stages are the element's mount, the read, the first paint and the calculation.
// The grid shows the saved values first.
// It shows the calculated ones next and stays read-only until then.
// A tap made while the open waits at a stage boundary selects its cell once the editor is usable.
// The browser's scheduler is a stand-in: the test holds each boundary and lets the next task run.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { XlsxEditorElement } from "@christophervr/xlsx-react-viewer";
import { createEditSession, createWorkbook, getValue } from "ooxml-core/xlsx";
import { loadWorkbook, saveWorkbook } from "ooxml-core/xlsx/load";
import { defineXlsxEditor } from "ooxml-ui/xlsx";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";

import type { DriveItem } from "../../types";
import XlsxEditor from "./index";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ITEM: DriveItem = {
  id: "item-stages",
  drive_id: "drive-1",
  parent_id: null,
  name: "stages.xlsx",
  path: "/stages.xlsx",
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

const WIDTH = 390;
const HEIGHT = 700;

/** A point inside B7 of the phone-sized grid (row headers, column headers and default sizes). */
const B7 = { x: 150, y: 140 };

beforeAll(() => {
  for (const name of ["clientWidth", "offsetWidth"]) Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: () => WIDTH });
  for (const name of ["clientHeight", "offsetHeight"]) Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: () => HEIGHT });
  Element.prototype.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 0, width: WIDTH, height: HEIGHT });
  defineXlsxEditor();
});

/** A workbook that asks for a full calculation on open, saved with B1 = 0 where its formula gives 6. */
async function staleBook(): Promise<Uint8Array> {
  const workbook = createWorkbook();
  const edit = createEditSession(workbook);
  edit.setCellInput(0, 0, 0, "2");
  edit.setCellInput(0, 0, 1, "=A1*3");
  const saved = await loadWorkbook(new Uint8Array(await saveWorkbook(workbook, "xlsx")));
  saved.fullCalcOnLoad = true;
  const b1 = saved.sheets[0]?.rows.get(0)?.get(1);
  if (!b1) throw new Error("B1 is missing");
  b1.value = 0;
  return new Uint8Array(await saveWorkbook(saved, "xlsx"));
}

/** The browser's `scheduler.yield`, held: each call waits until the test lets the next task run. */
interface HeldScheduler {
  /** Resolves when the open has yielded `count` times in all. */
  yielded(count: number): Promise<void>;
  /** Lets the oldest waiting yield go on. */
  release(): void;
  /** How many yields are waiting. */
  waiting(): number;
}

function holdScheduler(): HeldScheduler {
  const waiting: (() => void)[] = [];
  let total = 0;
  const watchers: { count: number; done: () => void }[] = [];
  const told = () => {
    for (const watcher of watchers.splice(0)) {
      if (total >= watcher.count) watcher.done();
      else watchers.push(watcher);
    }
  };
  (globalThis as { scheduler?: unknown }).scheduler = {
    yield: () =>
      new Promise<void>((resolve) => {
        waiting.push(resolve);
        total += 1;
        told();
      }),
  };
  return {
    yielded: (count) => new Promise<void>((done) => (total >= count ? done() : watchers.push({ count, done }))),
    release: () => waiting.shift()?.(),
    waiting: () => waiting.length,
  };
}

/** A promise the test resolves by hand. */
function latch(): { promise: Promise<void>; open(): void } {
  const held = { open: () => undefined as void };
  const promise = new Promise<void>((resolve) => (held.open = resolve));
  return { promise, open: () => held.open() };
}

const value = (element: XlsxEditorElement, row: number, col: number): unknown => {
  const sheet = element.workbook?.sheets[0];
  return sheet ? getValue(sheet, row, col) : undefined;
};

/** Every event in the order the element fired it, with B1's value when it fired. */
function record(element: XlsxEditorElement): string[] {
  const seen: string[] = [];
  for (const name of ["workbook-change", "workbook-load"]) element.addEventListener(name, () => seen.push(`${name}:${String(value(element, 0, 1))}`));
  return seen;
}

/** The element's own ribbon, once it is in the element. */
const ribbon = (element: HTMLElement) => element.shadowRoot?.querySelector(".xve-ribbon") ?? null;

const cleanups: (() => Promise<void> | void)[] = [];

beforeEach(() => {
  delete (globalThis as { scheduler?: unknown }).scheduler;
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  delete (globalThis as { scheduler?: unknown }).scheduler;
});

/** Renders the editor on a synced room it seeds; `nowUsable` resolves when it says it is usable. */
async function openEditor(bytes: Uint8Array) {
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  awareness.setLocalStateField("user", { id: "ada", name: "Ada Example", color: "#4675bd" });
  const host = document.createElement("div");
  document.body.append(host);
  const root: Root = createRoot(host);
  cleanups.push(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  let usable = false;
  const nowUsable = latch();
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
        usable={() => {
          usable = true;
          nowUsable.open();
        }}
        readOnly={false}
        compact
        setApi={() => undefined}
        setToolbar={() => undefined}
        onChange={() => undefined}
      />,
    ),
  );
  return {
    nowUsable,
    usable: () => usable,
    element: () => host.querySelector("xlsx-editor") as unknown as XlsxEditorElement | null,
  };
}

describe("xlsx first open in stages", () => {
  it("reads, paints the saved values and calculates in three tasks, in that order", async () => {
    const bytes = await staleBook();
    const held = holdScheduler();
    const element = document.createElement("xlsx-editor") as unknown as XlsxEditorElement & HTMLElement;
    document.body.append(element);
    cleanups.push(() => element.remove());
    const seen = record(element);
    let loaded = false;
    const load = element.load(bytes, "stages.xlsx").then(() => (loaded = true));

    // The read is done and the open waits for the next task: nothing is shown yet.
    await Promise.race([held.yielded(1), load]);
    expect(held.waiting()).toBe(1);
    expect(seen).toEqual([]);
    expect(element.workbook).toBeFalsy();

    // The first paint shows the saved value, and the calculation waits for a task of its own.
    held.release();
    await Promise.race([held.yielded(2), load]);
    expect(held.waiting()).toBe(1);
    expect(seen).toEqual(["workbook-change:0"]);
    expect(value(element, 0, 1)).toBe(0);
    expect(loaded).toBe(false);

    // The calculation gives the formula's value, and the open ends.
    held.release();
    await load;
    expect(value(element, 0, 1)).toBe(6);
    expect(seen).toEqual(["workbook-change:0", "workbook-load:6"]);
    expect(held.waiting()).toBe(0);
  });

  it("adds a hidden ribbon in a task after the element's mount, and a shown one at once", async () => {
    const held = holdScheduler();
    const hidden = document.createElement("xlsx-editor") as unknown as XlsxEditorElement & HTMLElement;
    hidden.showToolbar = false;
    document.body.append(hidden);
    cleanups.push(() => hidden.remove());

    // The mount is done and the hidden ribbon waits for the next task.
    expect(held.waiting()).toBe(1);
    expect(hidden.shadowRoot).not.toBeNull();
    expect(ribbon(hidden)).toBeNull();
    held.release();
    await Promise.resolve();
    expect(ribbon(hidden)?.isConnected).toBe(true);

    const shown = document.createElement("xlsx-editor") as unknown as XlsxEditorElement & HTMLElement;
    document.body.append(shown);
    cleanups.push(() => shown.remove());
    expect(ribbon(shown)?.isConnected).toBe(true);
    expect(held.waiting()).toBe(0);
  });

  it("paints the grid first with the workbook, not empty at the element's mount", async () => {
    const bytes = await staleBook();
    const held = holdScheduler();
    const element = document.createElement("xlsx-editor") as unknown as XlsxEditorElement & HTMLElement;
    document.body.append(element);
    cleanups.push(() => element.remove());
    const headers = () => [...(element.shadowRoot?.querySelectorAll(".xg-hbox") ?? [])].map((box) => box.textContent).join("");

    // The mount is done, and the empty view covers a grid that is not painted.
    expect(element.shadowRoot?.querySelector(".xg-view")).not.toBeNull();
    expect(held.waiting()).toBe(0);
    expect(headers()).toBe("");

    // The read is done and waits for the next task: the grid is still not painted.
    const load = element.load(bytes, "stages.xlsx");
    await Promise.race([held.yielded(1), load]);
    expect(headers()).toBe("");

    // The first paint shows the workbook.
    held.release();
    await Promise.race([held.yielded(2), load]);
    expect(value(element, 0, 1)).toBe(0);
    expect(headers()).not.toBe("");
    held.release();
    await load;
  });

  it("mounts the element in a task after the one that rendered the editor", async () => {
    const held = holdScheduler();
    const opened = await openEditor(await staleBook());
    expect(held.waiting()).toBe(1);
    expect(opened.element()).toBeNull();
    await act(async () => held.release());
    expect(opened.element()).not.toBeNull();
  });

  it("selects a cell tapped while the open waits for its calculation, once the editor is usable", async () => {
    const held = holdScheduler();
    const opened = await openEditor(await staleBook());

    // Held between the first paint and the calculation: the grid shows the file, and the editor is not usable yet.
    // The yields are the mount, the hidden ribbon, the read and the paint.
    for (const count of [1, 2, 3, 4]) {
      await act(async () => {
        await Promise.race([held.yielded(count), opened.nowUsable.promise]);
        if (count < 4) held.release();
      });
    }
    expect(opened.usable()).toBe(false);
    expect(held.waiting()).toBe(1);
    const element = opened.element();
    if (!element) throw new Error("the editor is not mounted");
    expect(value(element, 0, 1)).toBe(0);
    const grid = element.shadowRoot?.querySelector<HTMLElement>(".xg-view");
    if (!grid) throw new Error("the grid is not shown");
    const at = { bubbles: true, composed: true, cancelable: true, clientX: B7.x, clientY: B7.y, pointerId: 3, pointerType: "touch", isPrimary: true, button: 0 };
    grid.dispatchEvent(new PointerEvent("pointerdown", { ...at, buttons: 1 }));
    grid.dispatchEvent(new PointerEvent("pointerup", { ...at, buttons: 0 }));

    // The calculation ends, the editor becomes usable, and the tapped cell is the selection.
    await act(async () => {
      held.release();
      await opened.nowUsable.promise;
    });
    expect(value(element, 0, 1)).toBe(6);
    expect(element.readOnly).toBe(false);
    expect(element.getToolbarProps().selection).toBe("B7");
  });
});
