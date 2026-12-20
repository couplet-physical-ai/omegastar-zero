// @vitest-environment happy-dom
//
// Opening a file in its editor does not wait in line: the editor's code, the file's content and the room start
// together. The frame shows the file (its name, the bar and a first view) before any of them is back.
import { act, lazy, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useTransport } from "../../../../api/client";
import type { SocketHandlers } from "../../../../live/socket";
import { RouterProvider } from "../../../../shell/router";
import { SessionProvider } from "../../../../shell/session";
import { ToastProvider } from "../../../../ui";
import { forgetItem, preloadEditor, registerEditor } from "../../editors";
import DrivePage from "../../index";
import { DriveMock, ME_ID } from "../../mock";
import { paths } from "../../routes";
import type { DriveItem } from "../../types";
import { fileRooms, setFileSocket } from "./room";
import { FakeRelay, serveRooms } from "./testing";
import type { OfficeEditorProps } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ME = { id: ME_ID, email: "robin@example.org", name: "Robin Park", roles: ["admin"], permissions: [] as string[], photo_url: null };

interface Gate {
  promise: Promise<void>;
  open(): void;
}
function gate(): Gate {
  const held = { open: () => undefined as void };
  const promise = new Promise<void>((resolve) => (held.open = resolve));
  return { promise, open: () => held.open() };
}

/** What happened, in order, with the time since the open. */
let log: { what: string; at: number }[] = [];
let start = 0;
const note = (what: string) => log.push({ what, at: Date.now() - start });
const order = (what: string) => log.findIndex((entry) => entry.what === what);
const at = (what: string) => log.find((entry) => entry.what === what)?.at ?? Number.NaN;

let mock: DriveMock;
let relay: FakeRelay;
let root: Root | null = null;
let baseGate: Gate | null = null;
/** Holds the file's own read (`GET /drive/items/{id}`) while set. */
let itemGate: Gate | null = null;
let baseDelay = 0;
const removals: (() => void)[] = [];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const wait = (ms: number) => act(() => sleep(ms));
async function until<T>(find: () => T | null | undefined | false, what: string, ms = 4000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const found = find();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${document.body.innerHTML.slice(0, 2000)}`);
    await wait(5);
  }
}

function FakeEditor({ bytes, seeder, seeded, setApi }: OfficeEditorProps) {
  useEffect(() => {
    if (seeder) seeded();
    setApi({ exportFile: async () => new Blob([new TextDecoder().decode(bytes)]) });
    return () => setApi(null);
  }, [bytes, seeder, seeded, setApi]);
  return <div data-fake-editor="true">{new TextDecoder().decode(bytes)}</div>;
}

/** An editor whose code arrives when `code` opens (or after `delay`), as a chunk on a slow phone would. */
function slowEditor(code: Gate | null, delay = 0) {
  const load = async () => {
    note("code asked");
    await (code ? code.promise : sleep(delay));
    note("code here");
    return { default: FakeEditor };
  };
  let once: Promise<{ default: typeof FakeEditor }> | null = null;
  const chunk = () => (once ??= load());
  removals.push(registerEditor({ id: "slow-docx", name: "Document", types: [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"], edits: true, component: lazy(chunk), preload: chunk }));
}

/** An editor that opens early: it notes when it starts parsing the bytes, and when the frame lets it join the room. */
function EarlyEditor({ bytes, synced, seeder, seeded, usable, setApi }: OfficeEditorProps) {
  useEffect(() => {
    note(`parse ${new TextDecoder().decode(bytes)}`);
  }, [bytes]);
  useEffect(() => {
    if (!synced) return undefined;
    note("joined");
    if (seeder) seeded();
    usable?.();
    setApi({ exportFile: async () => new Blob([new TextDecoder().decode(bytes)]) });
    return () => setApi(null);
  }, [synced, seeder, seeded, usable, setApi, bytes]);
  return <div data-fake-editor="early" data-synced={String(Boolean(synced))} />;
}

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const earlyChunk = async () => ({ default: EarlyEditor });

/** An early editor whose code arrives when `code` opens, or at once. */
function earlyEditor(code: Gate | null = null) {
  const chunk = code ? () => code.promise.then(earlyChunk) : earlyChunk;
  removals.push(registerEditor({ id: "early-docx", name: "Document", types: [".docx", DOCX], edits: true, opensEarly: true, component: lazy(chunk), preload: chunk }));
}

/** The room's socket, holding every frame from the relay until `room` opens (a slow server open). */
function heldRoom(room: Gate) {
  const held =
    <A extends unknown[]>(fn: (...args: A) => void) =>
    (...args: A) =>
      void room.promise.then(() => fn(...args));
  setFileSocket((roomId: string, h: SocketHandlers) => relay.socket(roomId, { ...h, open: held(h.open), message: held(h.message), closed: held(h.closed) }));
}

const later =
  <A extends unknown[]>(delay: number, fn: (...args: A) => void) =>
  (...args: A) =>
    void setTimeout(() => fn(...args), delay);

/** The room's socket, `delay` ms behind the relay (a slow network). */
function slowRoom(delay: number) {
  setFileSocket((roomId: string, h: SocketHandlers) => relay.socket(roomId, { ...h, open: later(delay, h.open), message: later(delay, h.message), closed: later(delay, h.closed) }));
}

beforeEach(() => {
  log = [];
  baseGate = null;
  itemGate = null;
  baseDelay = 0;
  mock = new DriveMock({ now: () => Date.parse("2026-12-20T12:00:00Z") });
  relay = new FakeRelay();
  const rooms = serveRooms(mock, relay);
  const handle = mock.handle.bind(mock);
  mock.handle = async (method, url, headers, body) => {
    if (url.includes("/live/base")) {
      note("content asked");
      if (baseGate) await baseGate.promise;
      if (baseDelay) await sleep(baseDelay);
      const reply = await rooms(method, url);
      note("content here");
      if (reply) return reply;
    }
    return (await rooms(method, url)) ?? handle(method, url, headers, body);
  };
  const transport = mock.transport();
  useTransport({
    ...transport,
    request: async (method, path, headers, body) => {
      if (method !== "GET" || !/\/api\/v1\/drive\/items\/[^/?]+$/.test(path)) return transport.request(method, path, headers, body);
      note("item asked");
      if (itemGate) await itemGate.promise;
      const reply = await transport.request(method, path, headers, body);
      note("item here");
      return reply;
    },
  });
  setFileSocket((roomId: string, h: SocketHandlers) => {
    note("room asked");
    return relay.socket(roomId, h);
  });
  window.matchMedia = ((query: string) => ({ matches: query.includes("max-width: 640px"), media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  sessionStorage.clear();
  localStorage.clear();
});

afterEach(async () => {
  act(() => root?.unmount());
  root = null;
  await sleep(20);
  document.body.innerHTML = "";
  fileRooms.releaseAll();
  setFileSocket(null);
  while (removals.length) removals.pop()?.();
  while (rows.length) forgetItem(rows.pop() ?? "");
  relay.destroy();
});

/** The open's marks (shared/timing.ts), in the order they were made. */
const names = () =>
  performance
    .getEntriesByType("mark")
    .filter((entry) => entry.name.startsWith("drive:"))
    .map((entry) => entry.name);

/** Ids of files whose row a test pointed at. */
const rows: string[] = [];

/** What the list does when a pointer or a touch reaches a file's row. */
async function pointAtRow(id: string) {
  const shown = (await mock.handle("GET", `/api/v1/drive/items/${encodeURIComponent(id)}`)).body as DriveItem;
  rows.push(id);
  preloadEditor(shown);
}

const idOf = (name: string) => [...mock.items.values()].find((item) => item.name === name)?.id ?? "";

async function openFile(name: string, known?: string) {
  const id = known ?? idOf(name);
  window.history.replaceState(null, "", paths.item(id));
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  start = Date.now();
  await act(async () =>
    root?.render(
      <RouterProvider>
        <ToastProvider>
          <SessionProvider me={ME} onSignOut={async () => undefined}>
            <DrivePage />
          </SessionProvider>
        </ToastProvider>
      </RouterProvider>,
    ),
  );
}

const firstView = () => document.querySelector<HTMLElement>("[data-first-view]");
const editor = () => document.querySelector<HTMLElement>("[data-fake-editor]");

describe("opening a file in its editor", () => {
  it("asks for the editor's code before the file's content is back, and shows the file at once", async () => {
    const code = gate();
    baseGate = gate();
    slowEditor(code);
    await openFile("Proposal draft.docx");
    const view = await until(firstView, "the first view");
    // The name, the bar and a static first view, with nothing back yet.
    expect(document.querySelector(".dfr-bar .dfr-name")?.textContent).toBe("Proposal draft.docx");
    // Drive's picture of its first page, or its name over a plain page while there is none.
    expect(view.textContent?.includes("Proposal draft.docx") || view.querySelector('img[alt="Proposal draft.docx"]')).toBeTruthy();
    expect(view.textContent).toContain("Opening…");
    expect(view.getAttribute("aria-busy")).toBe("true");
    await until(() => order("content asked") >= 0, "the content asked for");
    expect(order("code asked")).toBeGreaterThanOrEqual(0);
    expect(order("content here")).toBe(-1);
    expect(order("code here")).toBe(-1);
    // The content arrives: still the first view until the editor's code is here.
    act(() => baseGate?.open());
    await until(() => order("content here") >= 0, "the content");
    await wait(30);
    expect(firstView()).not.toBeNull();
    expect(editor()).toBeNull();
    act(() => code.open());
    await until(editor, "the editor");
    expect(firstView()).toBeNull();
  });

  it("the editor's parse starts before the room syncs, and it joins the room when the room syncs", async () => {
    earlyEditor();
    const room = gate();
    heldRoom(room);
    await openFile("Proposal draft.docx");
    // The code and the content are in; the room has not answered: the editor parses already, under the first view.
    await until(() => order("content here") >= 0 && log.some((entry) => entry.what.startsWith("parse ")), "the parse");
    const parse = log.find((entry) => entry.what.startsWith("parse "));
    expect(parse?.what.length).toBeGreaterThan("parse ".length);
    expect(order("joined")).toBe(-1);
    expect(editor()?.dataset.synced).toBe("false");
    expect(firstView()).not.toBeNull();
    // The room syncs: the same editor joins it (no second parse) and the first view leaves.
    note("room syncs");
    act(() => room.open());
    await until(() => order("joined") >= 0, "the join");
    await until(() => firstView() === null, "the editor shown");
    expect(order("parse " + (parse?.what.slice("parse ".length) ?? ""))).toBeLessThan(order("room syncs"));
    expect(order("room syncs")).toBeLessThan(order("joined"));
    expect(log.filter((entry) => entry.what.startsWith("parse "))).toHaveLength(1);
    expect(editor()?.dataset.synced).toBe("true");
  });

  it("starts the code, the room and the content before the file's own read is back, for a file its row showed", async () => {
    slowEditor(null, 0);
    itemGate = gate();
    await pointAtRow(idOf("Proposal draft.docx"));
    await openFile("Proposal draft.docx");
    await until(() => order("content asked") >= 0 && order("room asked") >= 0, "the content and the room asked for");
    await until(() => order("code here") >= 0, "the code");
    expect(order("item asked")).toBeGreaterThanOrEqual(0);
    expect(order("item here")).toBe(-1);
    expect(document.querySelector(".dfr-bar .dfr-name")?.textContent).toBe("Proposal draft.docx");
    act(() => itemGate?.open());
    await until(editor, "the editor");
    await until(() => order("item here") >= 0, "the read");
    expect(order("item here")).toBeGreaterThan(order("content asked"));
    expect(order("item here")).toBeGreaterThan(order("room asked"));
  });

  it("takes back a file the server refuses although its row showed it", async () => {
    slowEditor(null, 0);
    const id = idOf("Proposal draft.docx");
    await pointAtRow(id);
    // Gone since its row was seen: the read says so and the frame goes.
    mock.items.delete(id);
    await openFile("Proposal draft.docx", id);
    await until(() => order("item here") >= 0, "the read");
    await until(() => document.querySelector(".dfr") === null && /not there/.test(document.body.textContent ?? ""), "the not-there line");
  });

  it("starts the editor's engine as the file opens, before its code, the content or the room are back", async () => {
    const code = gate();
    const room = gate();
    baseGate = gate();
    heldRoom(room);
    const chunk = async () => {
      note("code asked");
      await code.promise;
      note("code here");
      return { default: FakeEditor };
    };
    removals.push(registerEditor({ id: "warm-docx", name: "Document", types: [".docx", DOCX], edits: true, component: lazy(chunk), preload: chunk, warm: () => note("engine asked") }));
    await openFile("Proposal draft.docx");
    await until(() => order("engine asked") >= 0, "the engine asked for");
    expect(order("code here")).toBe(-1);
    expect(order("content here")).toBe(-1);
    expect(order("joined")).toBe(-1);
    expect(firstView()).not.toBeNull();
    act(() => {
      code.open();
      room.open();
      baseGate?.open();
    });
    await until(editor, "the editor");
    expect(log.filter((entry) => entry.what === "engine asked")).toHaveLength(1);
  });

  it("marks each phase of the open once, in the order it happened, for a timing harness", async () => {
    const code = gate();
    const room = gate();
    baseGate = gate();
    earlyEditor(code);
    heldRoom(room);
    await openFile("Proposal draft.docx");
    const id = idOf("Proposal draft.docx");
    await until(() => names().includes("drive:first-view") && order("content asked") >= 0, "the first view");
    act(() => baseGate?.open());
    await until(() => names().includes("drive:bytes"), "the bytes mark");
    act(() => code.open());
    await until(() => names().includes("drive:code"), "the code mark");
    act(() => room.open());
    await until(() => names().includes("drive:usable"), "the usable mark");
    expect(names()).toEqual(["drive:open", "drive:item", "drive:first-view", "drive:bytes", "drive:code", "drive:synced", "drive:usable"]);
    for (const entry of performance.getEntriesByType("mark").filter((one) => one.name.startsWith("drive:"))) {
      expect((entry as PerformanceMark).detail).toEqual({ item: id });
    }
    expect(performance.getEntriesByName("drive:open-to-usable", "measure")).toHaveLength(1);
  });

  it("does not wait for the room before reading the file's content", async () => {
    slowEditor(null, 0);
    slowRoom(150);
    await openFile("Proposal draft.docx");
    await until(firstView, "the first view");
    await until(() => order("content asked") >= 0, "the content asked for");
    // The room is 150 ms away; the content was asked for long before it answered.
    expect(at("content asked")).toBeLessThan(100);
    await until(editor, "the editor");
  });

  it("loads code, content and room side by side: the editor is there in about the slowest one, not their sum", async () => {
    const each = 150;
    slowEditor(null, each);
    // Each message 50 ms late: the room syncs in two trips, about 100 ms.
    slowRoom(50);
    baseDelay = each;
    await openFile("Proposal draft.docx");
    await until(() => document.querySelector(".dfr-bar .dfr-name"), "the file's bar");
    const painted = Date.now() - start;
    const first = firstView() !== null;
    await until(editor, "the editor");
    const ready = Date.now() - start;
    console.info(`[drive open] bar ${painted} ms (first view: ${first}), editor ${ready} ms (code ${each} ms, content ${each} ms, room ~100 ms)`);
    expect(first).toBe(true);
    expect(painted).toBeLessThan(each);
    // In line (room, then content, then code) it took at least 100 + 150 + 150 ms.
    expect(ready).toBeLessThan(330);
  });
});
