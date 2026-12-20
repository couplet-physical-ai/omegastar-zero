// @vitest-environment jsdom

// Opening a spreadsheet shows the file's first view until the workbook is in.
// Closing it stops everything it started. A read still under way is never shown or laid out.
// The room is never joined or applied again. No timer, observer or listener of the editor stays behind.
// The clock is fake from before the open, so every timer the editor starts is counted. Nothing here sleeps.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { XlsxEditorElement } from "@christophervr/xlsx-react-viewer";
import { createEditSession, createWorkbook } from "ooxml-core/xlsx";
import { writeSharedWorkbook } from "ooxml-core/xlsx/collab";
import { loadWorkbook, saveWorkbook } from "ooxml-core/xlsx/load";
import { defineXlsxEditor } from "ooxml-ui/xlsx";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";

import type { DriveItem } from "../../types";
import XlsxEditor from "./index";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ITEM: DriveItem = {
  id: "item-book",
  drive_id: "drive-1",
  parent_id: null,
  name: "book.xlsx",
  path: "/book.xlsx",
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

/** A workbook with a formula, a merge and a second sheet. */
async function sampleBook(): Promise<Uint8Array> {
  const workbook = createWorkbook();
  const edit = createEditSession(workbook);
  edit.setCellInput(0, 0, 0, "2");
  edit.setCellInput(0, 0, 1, "=A1*3");
  edit.merge(0, { start: { row: 2, col: 0 }, end: { row: 2, col: 2 } }, "center");
  edit.addSheet("Totals");
  edit.setCellInput(1, 0, 0, "=Sheet1!B1+1");
  return saveWorkbook(workbook, "xlsx");
}

/** The room as the server fills it from `bytes`, with A1 set to `a1`. */
async function fill(doc: Y.Doc, bytes: Uint8Array, a1: string): Promise<void> {
  const workbook = await loadWorkbook(bytes);
  createEditSession(workbook).setCellInput(0, 0, 0, a1);
  writeSharedWorkbook(doc, workbook);
}

/** A Yjs doc's or awareness's listeners by event name (lib0's Observable keeps them there). */
const observers = (of: object) => Reflect.get(of, "_observers") as Map<string, Set<unknown>>;
/** How many observers a shared type has (`_eH`) or deep observers (`_dEH`). */
const handlers = (of: object, key: string) => (Reflect.get(of, key) as { l: unknown[] }).l.length;

/**
 * Every listener on the room's doc and its shared types, and on the frame's awareness.
 * Yjs's Awareness keeps a `destroy` listener on the doc it was made on (y-protocols never removes it).
 * That listener only runs when the frame destroys the doc, so it is left out.
 */
function listeners(doc: Y.Doc, awareness: Awareness): Record<string, number> {
  const count: Record<string, number> = {};
  const add = (key: string, n: number) => {
    if (n) count[key] = (count[key] ?? 0) + n;
  };
  for (const [name, set] of observers(doc)) if (name !== "destroy") add(`doc:${name}`, set.size);
  for (const [name, type] of doc.share) add(`type:${name}`, handlers(type, "_eH") + handlers(type, "_dEH"));
  for (const [name, set] of observers(awareness)) add(`awareness:${name}`, set.size);
  return count;
}

/** The element's own edit session (protected in its types): it prepares formulas in idle time and applies the room. */
interface EditWork {
  prepareCalculation(...args: never[]): unknown;
  applyExternal(...args: never[]): unknown;
}

/** Spies on the work a shown workbook keeps doing; a closed editor does none of it. */
function watchWork(element: XlsxEditorElement) {
  const session = (element as unknown as { core: { session?: EditWork } }).core.session;
  if (!session) throw new Error("no edit session");
  return { prepare: vi.spyOn(session, "prepareCalculation"), apply: vi.spyOn(session, "applyExternal") };
}

/** A task of its own, which the fake clock does not hold: the browser's `scheduler.yield` here. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.addEventListener(
      "message",
      () => {
        channel.port1.close();
        resolve();
      },
      { once: true },
    );
    channel.port1.start();
    channel.port2.postMessage(undefined);
  });
}

/** Yields made while the editor opens: each waits until the test lets it go. */
const heldYields: (() => void)[] = [];
let holding = false;

/** The browser's `scheduler.yield`: the next task, or a wait while the editor opens. */
function yieldTask(): Promise<void> {
  return holding ? new Promise((resolve) => heldYields.push(resolve)) : nextTask();
}

/** Ends the open: each yield it held goes on in a task of its own. */
function letGo(): void {
  holding = false;
  for (const go of heldYields.splice(0)) void nextTask().then(go);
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
  /** Events the element fired after `watch` started. */
  events: string[];
  watch(): void;
  /** Renders again as the frame would once the room has synced. */
  sync(): void;
  /** Resolves when the editor joins the room (it says it is usable then). */
  joining: Promise<void>;
}

let loads: MockInstance<XlsxEditorElement["load"]>;
let started: Promise<void>[];
/** When set, the file's read starts only once it resolves. */
let readsWait: Promise<void> | null;
let doc: Y.Doc;
let awareness: Awareness;
let opened: Opened | null;

beforeEach(() => {
  defineXlsxEditor();
  const element = customElements.get("xlsx-editor") as unknown as { prototype: XlsxEditorElement };
  const original = element.prototype.load;
  started = [];
  readsWait = null;
  // The file's read, passed through: the test holds its promise to know when the read is over.
  loads = vi.spyOn(element.prototype, "load").mockImplementation(function (this: XlsxEditorElement, ...args) {
    const read = readsWait ? readsWait.then(() => original.apply(this, args)) : original.apply(this, args);
    started.push(read);
    return read;
  });
  doc = new Y.Doc();
  awareness = new Awareness(doc);
  awareness.setLocalStateField("user", { id: "ada", name: "Ada Example", color: "#4675bd" });
  opened = null;
  (globalThis as { scheduler?: unknown }).scheduler = { yield: yieldTask };
  holding = false;
  heldYields.length = 0;
  // From here every timer, interval and frame callback is the test's to count.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame"] });
});

afterEach(async () => {
  if (opened) act(() => opened?.root.unmount());
  opened?.host.remove();
  vi.useRealTimers();
  delete (globalThis as { scheduler?: unknown }).scheduler;
  loads.mockRestore();
  awareness.destroy();
  doc.destroy();
});

/**
 * Opens the editor: its effects have run and the file's read has started, nothing more.
 * The element mounts in a task after the render; the read's own yields wait until the open is done.
 */
async function open(bytes: Uint8Array, options: { synced: boolean }): Promise<Opened> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const join = latch();
  const render = (synced: boolean) =>
    root.render(
      <XlsxEditor
        item={ITEM}
        bytes={bytes}
        doc={doc}
        awareness={awareness}
        synced={synced}
        seeder={false}
        seeded={() => undefined}
        usable={join.open}
        readOnly={false}
        compact={false}
        setApi={() => undefined}
        setToolbar={() => undefined}
        onChange={() => undefined}
      />,
    );
  holding = true;
  act(() => render(options.synced));
  await act(async () => {
    heldYields.shift()?.();
    await Promise.resolve();
  });
  const element = host.querySelector("xlsx-editor") as unknown as XlsxEditorElement;
  const events: string[] = [];
  const one: Opened = {
    root,
    host,
    element,
    events,
    watch: () => {
      for (const name of ["workbook-load", "workbook-change", "collaboration-change"]) element.addEventListener(name, () => events.push(name));
    },
    sync: () => act(() => render(true)),
    joining: join.promise,
  };
  opened = one;
  letGo();
  return one;
}

function close(one: Opened): void {
  act(() => one.root.unmount());
  opened = null;
  one.host.remove();
}

/**
 * Lets the file's read finish, then runs once every timer that was due at the close.
 * A closed editor arms nothing new, so none is left after that.
 */
async function settle(): Promise<void> {
  await act(async () => {
    await Promise.all(started.map((read) => read.catch(() => undefined)));
  });
  await act(async () => {
    vi.runOnlyPendingTimers();
    await Promise.resolve();
  });
}

describe("closing a spreadsheet", () => {
  it("closed while the file is read: the read is never shown, the room is never joined, and nothing stays behind", async () => {
    const bytes = await sampleBook();
    await fill(doc, bytes, "42");
    const before = listeners(doc, awareness);

    const one = await open(bytes, { synced: true });
    expect(loads).toHaveBeenCalledTimes(1);
    expect(started).toHaveLength(1);
    one.watch();
    close(one);
    await settle();

    // The read finished after the close and went nowhere: no workbook shown, laid out or joined.
    expect(one.events).toEqual([]);
    expect(one.element.workbook).toBeNull();
    expect(one.element.loading).toBe(false);
    expect(one.element.collaboration).toBeNull();
    expect(loads).toHaveBeenCalledTimes(1);
    expect(listeners(doc, awareness)).toEqual(before);
    expect(awareness.getLocalState()?.presence ?? null).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closed while it waits to join the room: the room filled after the close never reaches it, and nothing stays behind", async () => {
    const bytes = await sampleBook();
    const before = listeners(doc, awareness);

    // The room has synced but the server has not filled it yet: the editor shows the file and waits for the room.
    const one = await open(bytes, { synced: true });
    await act(async () => {
      await started[0];
    });
    expect(one.element.workbook?.sheets).toHaveLength(2);
    one.watch();
    const work = watchWork(one.element);
    close(one);

    // The server fills the room, then someone edits it.
    await fill(doc, bytes, "42");
    await settle();

    expect(one.events).toEqual([]);
    expect(work.prepare).not.toHaveBeenCalled();
    expect(work.apply).not.toHaveBeenCalled();
    expect(one.element.collaboration).toBeNull();
    expect(loads).toHaveBeenCalledTimes(1);
    expect(listeners(doc, awareness)).toEqual(before);
    expect(awareness.getLocalState()?.presence ?? null).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closed once it joined: later room changes are never applied to it, and nothing stays behind", async () => {
    const bytes = await sampleBook();
    await fill(doc, bytes, "42");
    const before = listeners(doc, awareness);

    const one = await open(bytes, { synced: false });
    await act(async () => {
      await started[0];
    });
    // The join: the editor hands the room to the element, which binds it and takes its A1 with one change.
    const applied = new Promise((resolve) => one.element.addEventListener("workbook-change", resolve, { once: true }));
    one.sync();
    await act(async () => {
      await one.joining;
    });
    await act(async () => {
      await applied;
    });
    expect(one.element.workbook?.sheets[0]?.rows.get(0)?.get(0)?.value).toBe(42);
    expect(one.element.collaboration).not.toBeNull();
    one.watch();
    const work = watchWork(one.element);
    close(one);

    // Someone edits the room after the close.
    await fill(doc, bytes, "77");
    await settle();

    expect(one.events.filter((name) => name !== "collaboration-change")).toEqual([]);
    expect(work.prepare).not.toHaveBeenCalled();
    expect(work.apply).not.toHaveBeenCalled();
    expect(one.element.collaboration).toBeNull();
    expect(loads).toHaveBeenCalledTimes(1);
    expect(listeners(doc, awareness)).toEqual(before);
    expect(awareness.getLocalState()?.presence ?? null).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});

/** The file's first view, shown while the workbook is not in yet. */
const firstView = (one: Opened) => one.host.querySelector("[data-first-view]");
/** Whether the editor shows the workbook. */
const shown = (one: Opened) => one.host.querySelector(".xlsx-editor")?.getAttribute("data-shown");
/** Whether the grid, with the element's own empty state, is kept hidden. */
const gridWaits = (one: Opened) => one.host.querySelector(".xlsx-editor__grid")?.classList.contains("xlsx-editor__grid--waiting");

describe("opening a spreadsheet", () => {
  it("shows the file's first view, never the element's empty state, until the workbook is in", async () => {
    const bytes = await sampleBook();
    await fill(doc, bytes, "42");

    // The room has synced and the read is under way: the first view covers the grid, which stays hidden.
    const one = await open(bytes, { synced: true });
    expect(one.element.workbook).toBeNull();
    expect(firstView(one)).not.toBeNull();
    expect(shown(one)).toBe("false");
    expect(gridWaits(one)).toBe(true);

    await act(async () => {
      await started[0];
    });
    expect(one.element.workbook?.sheets).toHaveLength(2);
    expect(firstView(one)).toBeNull();
    expect(shown(one)).toBe("true");
    expect(gridWaits(one)).toBe(false);
  });

  it("a file that cannot be read leaves the first view for the error", async () => {
    const broken = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 6, 7, 8]);
    const reading = latch();
    readsWait = reading.promise;
    const one = await open(broken, { synced: true });
    expect(firstView(one)).not.toBeNull();

    await act(async () => {
      reading.open();
      await started[0]?.catch(() => undefined);
    });
    expect(one.element.workbook).toBeNull();
    expect(firstView(one)).toBeNull();
    expect(one.host.querySelector('[data-note="error"]')).not.toBeNull();
  });
});
