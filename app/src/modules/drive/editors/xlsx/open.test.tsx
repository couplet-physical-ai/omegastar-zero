// @vitest-environment jsdom
// A spreadsheet opened through Drive's file view, with the real editor and frame, over a stand-in room server.
// The element's own empty state never shows on a cold open.
// It never shows on a reopen within the room's grace either, nor on a reopen from this window's copy of the room.
// The open's User Timing marks split the time of a cold open of a sheet with 50,000 merged ranges.
// Every wait is a latch (the transport, the room's socket, the element's own events, the DOM), never a timer.
import "fake-indexeddb/auto";

import { readFileSync } from "node:fs";

import type { XlsxEditorElement } from "@christophervr/xlsx-react-viewer";
import { type CellRange, type Workbook, createWorkbook, internStyle, putCell, styleAt } from "ooxml-core/xlsx";
import { writeSharedWorkbook } from "ooxml-core/xlsx/collab";
import { loadWorkbook, saveWorkbook } from "ooxml-core/xlsx/load";
import { defineXlsxEditor } from "ooxml-ui/xlsx";
import { IDBFactory } from "fake-indexeddb";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { IndexeddbPersistence } from "y-indexeddb";
import * as Y from "yjs";

import { useTransport } from "../../../../api/client";
import type { SocketHandlers } from "../../../../live/socket";
import { RouterProvider } from "../../../../shell/router";
import { SessionProvider } from "../../../../shell/session";
import { ToastProvider } from "../../../../ui";
import DrivePage from "../../index";
import { DriveMock, ME_ID } from "../../mock";
import { paths } from "../../routes";
import { fileRooms, roomIdOf, setFileSocket } from "../shared/room";
import { FakeRelay, serveRooms } from "../shared/testing";
import { holdRoom } from "../shared/useFileRoom";

// React schedules its own renders here: each step waits on a latch.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;

const ME = { id: ME_ID, email: "robin@example.org", name: "Robin Park", roles: ["admin"], permissions: [] as string[], photo_url: null };
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

interface Latch {
  promise: Promise<void>;
  open(): void;
}
function latch(): Latch {
  const held: { open?: () => void } = {};
  const promise = new Promise<void>((resolve) => (held.open = resolve));
  return { promise, open: () => held.open?.() };
}

/** The element on the page, if any. */
const element = () => document.querySelector<XlsxEditorElement & HTMLElement>("xlsx-editor");

/** Resolves once `check` holds, looked at on every change of the page or of the element's own tree. */
function when(check: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const watched = new Set<Node>();
    const observer = new MutationObserver(() => look());
    const watch = (target: Node) => {
      watched.add(target);
      observer.observe(target, { subtree: true, childList: true, characterData: true, attributes: true });
    };
    const look = () => {
      const shadow = element()?.shadowRoot;
      if (shadow && !watched.has(shadow)) watch(shadow);
      if (!check()) return;
      observer.disconnect();
      resolve();
    };
    watch(document.body);
    look();
  });
}

/** The rules of the shipped CSS that hide an element (tests load no CSS, so the files are read as they ship). */
function hidingRules(): CSSStyleRule[] {
  const rules: CSSStyleRule[] = [];
  for (const file of ["./xlsx.css", "../shared/frame.css"]) {
    const style = document.createElement("style");
    style.textContent = readFileSync(new URL(file, import.meta.url), "utf8");
    document.head.append(style);
    for (const rule of style.sheet?.cssRules ?? []) {
      if (rule instanceof CSSStyleRule && (rule.style.visibility === "hidden" || rule.style.display === "none")) rules.push(rule);
    }
    style.remove();
  }
  return rules;
}

/** Whether a node is hidden by its own `hidden` or by a hiding rule on it or on any ancestor, across the shadow root. */
function hidden(node: Element, rules: readonly CSSStyleRule[]): boolean {
  for (let at: Element | null = node; at; at = at.parentElement ?? ((at.getRootNode() as ShadowRoot).host ?? null)) {
    if ((at as HTMLElement).hidden || rules.some((rule) => at?.matches(rule.selectorText))) return true;
  }
  return false;
}

/**
 * Watches the page for the element's empty state on screen: its empty line not hidden, and nothing hiding the element.
 * It looks after every change of the page or of the element's tree, so at every state the page could paint.
 * `seen` holds whether the workbook was in, for each look that found the empty state shown.
 */
function watchEmptyState() {
  const rules = hidingRules();
  const seen: { workbook: boolean }[] = [];
  let looks = 0;
  const watched = new Set<Node>();
  const observer = new MutationObserver(() => {
    const shown = element();
    const shadow = shown?.shadowRoot;
    if (shadow && !watched.has(shadow)) {
      watched.add(shadow);
      observer.observe(shadow, { subtree: true, childList: true, attributes: true });
    }
    const empty = shadow?.querySelector(".xve-empty");
    if (!shown || !empty) return;
    looks += 1;
    if (!hidden(empty, rules)) seen.push({ workbook: shown.workbook !== null });
  });
  observer.observe(document.body, { subtree: true, childList: true, attributes: true });
  return { seen, looks: () => looks, stop: () => observer.disconnect() };
}

/**
 * One sheet in the shape of a workbook with many merged ranges: every row holds two styled empty cells, merged,
 * alternating between A:B and B:C.
 */
async function manyMerges(rows: number): Promise<Uint8Array> {
  const workbook: Workbook = createWorkbook();
  const sheet = workbook.sheets[0];
  if (!sheet) throw new Error("no sheet");
  const base = styleAt(workbook, undefined);
  const styles = [internStyle(workbook, { ...base, numFmt: "0.00" }), internStyle(workbook, { ...base, numFmt: "0%" })];
  const merges: CellRange[] = [];
  for (let row = 0; row < rows; row += 1) {
    const col = row % 2;
    const styleId = styles[Math.floor(row / 10) % 2];
    putCell(sheet, row, col, { value: null, styleId });
    putCell(sheet, row, col + 1, { value: null, styleId });
    merges.push({ start: { row, col }, end: { row, col: col + 1 } });
  }
  sheet.merges = merges;
  return saveWorkbook(workbook, "xlsx");
}

/** The room the server builds from the file: its whole state, as one update. */
async function roomOf(bytes: Uint8Array): Promise<Uint8Array> {
  const doc = new Y.Doc();
  writeSharedWorkbook(doc, await loadWorkbook(bytes));
  return Y.encodeStateAsUpdate(doc);
}

let mock: DriveMock;
let relay: FakeRelay;
let root: Root | null = null;
/** Holds every frame the room's socket would deliver until it opens. */
let roomGate: Latch;
let loads: Promise<void>[];

beforeEach(() => {
  // A new computer's disk for each test: the mock's file ids repeat from test to test.
  globalThis.indexedDB = new IDBFactory();
  defineXlsxEditor();
  const kind = customElements.get("xlsx-editor") as unknown as { prototype: XlsxEditorElement };
  const original = kind.prototype.load;
  loads = [];
  vi.spyOn(kind.prototype, "load").mockImplementation(function (this: XlsxEditorElement, ...args) {
    const read = original.apply(this, args);
    loads.push(read);
    return read;
  });
  mock = new DriveMock({ now: () => Date.parse("2026-12-20T12:00:00Z") });
  relay = new FakeRelay(() => ({ kind: "xlsx", serverFills: true }));
  const rooms = serveRooms(mock, relay);
  const handle = mock.handle.bind(mock);
  mock.handle = async (method, url, headers, body) => (await rooms(method, url)) ?? handle(method, url, headers, body);
  useTransport(mock.transport());
  roomGate = latch();
  const held =
    <A extends unknown[]>(fn: (...args: A) => void) =>
    (...args: A) =>
      void roomGate.promise.then(() => fn(...args));
  setFileSocket((roomId: string, h: SocketHandlers) => relay.socket(roomId, { ...h, open: held(h.open), message: held(h.message), closed: held(h.closed) }));
  window.matchMedia = ((query: string) => ({ matches: query.includes("max-width: 640px"), media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  sessionStorage.clear();
  localStorage.clear();
});

afterEach(() => {
  root?.unmount();
  root = null;
  document.body.innerHTML = "";
  fileRooms.releaseAll();
  setFileSocket(null);
  relay.destroy();
  vi.restoreAllMocks();
});

/** A spreadsheet in My Drive whose room the server has built from it. */
function spreadsheet(name: string, bytes: Uint8Array, room: Uint8Array): string {
  const file = mock.addFile(mock.rootOf(mock.personal), name, XLSX, bytes);
  const roomId = roomIdOf(file.id);
  Y.applyUpdate(relay.room(roomId).doc, room);
  // Built and clean: nothing in it the file lacks.
  relay.saved(roomId, null);
  return file.id;
}

function render(path: string) {
  window.history.replaceState(null, "", path);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  root.render(
    <RouterProvider>
      <ToastProvider>
        <SessionProvider me={ME} onSignOut={async () => undefined}>
          <DrivePage />
        </SessionProvider>
      </ToastProvider>
    </RouterProvider>,
  );
}

function close() {
  root?.unmount();
  root = null;
  document.body.innerHTML = "";
}

/** Resolves when the next copy of a room on this computer has loaded (y-indexeddb says `synced`). */
function copyLoaded(): Promise<void> {
  return new Promise((resolve) => {
    const emit = IndexeddbPersistence.prototype.emit;
    const spy = vi.spyOn(IndexeddbPersistence.prototype, "emit").mockImplementation(function (this: IndexeddbPersistence, name: string, args: unknown[]) {
      emit.call(this, name, args);
      if (name !== "synced") return;
      spy.mockRestore();
      resolve();
    });
  });
}

/** The open's User Timing marks (shared/timing.ts), in ms since the open's start. */
function marks(): Record<string, number> {
  const all = performance.getEntriesByType("mark").filter((one) => one.name.startsWith("drive:"));
  const open = all.find((one) => one.name === "drive:open")?.startTime ?? 0;
  return Object.fromEntries(all.map((one) => [one.name.slice("drive:".length), Math.round(one.startTime - open)]));
}
const tools = () => document.querySelector(".dfr-bar [role='toolbar'] .dfr-tool") !== null;
/** The frame's first view over an editor that opened early: it stays until the room has synced. */
const frameFirstView = () => document.querySelector(".dfr-early > .dfr-first") !== null;

/** Resolves when the element on the page has joined the room: the room's first apply into its workbook is done. */
async function joined(): Promise<XlsxEditorElement> {
  await when(() => element() !== null);
  const shown = element();
  if (!shown) throw new Error("no spreadsheet element");
  await new Promise<void>((resolve) => shown.addEventListener("collaboration-change", () => resolve(), { once: true }));
  return shown;
}

/** A small workbook: values, a formula and a merged range. */
async function smallBook(): Promise<Uint8Array> {
  const workbook = createWorkbook();
  const sheet = workbook.sheets[0];
  if (!sheet) throw new Error("no sheet");
  putCell(sheet, 0, 0, { value: 2 });
  putCell(sheet, 0, 1, { value: 6, formula: "A1*3" });
  putCell(sheet, 2, 0, { value: "Heading" });
  sheet.merges = [{ start: { row: 2, col: 0 }, end: { row: 2, col: 2 } }];
  return saveWorkbook(workbook, "xlsx");
}

describe("a spreadsheet opened from Drive never shows the element's empty state", () => {
  it("on a cold open: the first view stays while the file is read and the room syncs", async () => {
    const bytes = await smallBook();
    const id = spreadsheet("Plan.xlsx", bytes, await roomOf(bytes));
    const watch = watchEmptyState();
    render(paths.item(id));
    // The file is read while the room is held: the toolbar is up and the first view covers the editor.
    await when(() => loads.length > 0);
    await loads[0];
    await when(tools);
    expect(frameFirstView()).toBe(true);
    const bound = joined();
    roomGate.open();
    const shown = await bound;
    watch.stop();
    expect(frameFirstView()).toBe(false);
    expect(shown.workbook?.sheets[0]?.merges).toHaveLength(1);
    expect(watch.looks()).toBeGreaterThan(0);
    expect(watch.seen).toEqual([]);
  });

  it("on a reopen within the room's grace: the editor joins the room it left, without a new socket", async () => {
    const bytes = await smallBook();
    const id = spreadsheet("Plan.xlsx", bytes, await roomOf(bytes));
    roomGate.open();
    render(paths.item(id));
    await joined();
    const sockets = relay.room(roomIdOf(id)).conns.size;
    // Taken as a link or a row starts it (editors.ts), so the room stays within its grace while the file reopens.
    const kept = holdRoom(id, ME_ID, false);
    close();
    const watch = watchEmptyState();
    render(paths.item(id));
    const shown = await joined();
    kept.release();
    watch.stop();
    expect(relay.room(roomIdOf(id)).conns.size).toBe(sockets);
    expect(shown.workbook?.sheets[0]?.merges).toHaveLength(1);
    expect(watch.looks()).toBeGreaterThan(0);
    expect(watch.seen).toEqual([]);
  });

  it("on a reopen from this window's copy of the room, while the server does not answer", async () => {
    const bytes = await smallBook();
    const id = spreadsheet("Plan.xlsx", bytes, await roomOf(bytes));
    const kept = copyLoaded();
    roomGate.open();
    render(paths.item(id));
    await joined();
    // Everything the room holds went to its copy on this computer once the copy has loaded.
    await kept;
    close();
    // The room goes; its copy on this computer stays. The next socket is never answered.
    fileRooms.drop(roomIdOf(id));
    roomGate = latch();
    const watch = watchEmptyState();
    render(paths.item(id));
    const shown = await joined();
    watch.stop();
    expect(shown.workbook?.sheets[0]?.merges).toHaveLength(1);
    expect(watch.looks()).toBeGreaterThan(0);
    expect(watch.seen).toEqual([]);
  });
});

// XLSX_TIMING_FILE names a real workbook to time instead.
// The many-merges file of the phone measurements is not in the repository.
describe("a cold open of a sheet with 50,000 merged ranges", () => {
  const ROWS = 50_000;
  const outside = process.env.XLSX_TIMING_FILE;
  let big: { bytes: Uint8Array; room: Uint8Array; merges: number };
  beforeAll(async () => {
    const bytes = outside ? new Uint8Array(readFileSync(outside)) : await manyMerges(ROWS);
    const merges = outside ? ((await loadWorkbook(bytes)).sheets[0]?.merges.length ?? 0) : ROWS;
    big = { bytes, room: await roomOf(bytes), merges };
  }, 120_000);

  it("reads the file while the room is held, then shows it and joins the room once the room arrives", { timeout: 120_000 }, async () => {
    const id = spreadsheet("Merges.xlsx", big.bytes, big.room);
    // Each step's time, from the open's first mark (drive:open) on.
    const at: Record<string, number> = {};
    const stamp = (name: string) => (at[name] = performance.now());
    render(paths.item(id));
    await when(() => loads.length > 0);
    await loads[0];
    stamp("parsed");
    await when(tools);
    stamp("toolbar");
    expect(frameFirstView()).toBe(true);
    const bound = joined();
    stamp("room");
    roomGate.open();
    await when(() => !frameFirstView());
    stamp("shown");
    const shown = await bound;
    stamp("joined");
    const open = marks();
    const start = performance.getEntriesByName("drive:open", "mark")[0]?.startTime ?? 0;
    const since = (name: string) => Math.round((at[name] ?? 0) - start);
    // From the room's arrival: its sync, the editor's join (usable), the grid shown, the binding's first apply done.
    const fromRoom = {
      synced: (open.synced ?? 0) - since("room"),
      usable: (open.usable ?? 0) - since("room"),
      shown: since("shown") - since("room"),
      joined: since("joined") - since("room"),
    };
    // Printed for the record, never bounded: the machine running it is shared.
    console.info(`[xlsx cold, ${big.room.byteLength} byte room] marks ${JSON.stringify(open)} parsed ${since("parsed")} toolbar ${since("toolbar")} room ${since("room")} | from the room: ${JSON.stringify(fromRoom)}`);
    expect(Object.keys(open).toSorted()).toEqual(["bytes", "code", "first-view", "item", "open", "synced", "usable"]);
    expect(shown.workbook?.sheets[0]?.merges).toHaveLength(big.merges);
  });
});
