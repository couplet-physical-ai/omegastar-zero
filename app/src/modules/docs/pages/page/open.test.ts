// @vitest-environment jsdom
// Opening a page: what starts at the open and what waits on what, against the in-memory server with every chunk
// held behind a latch. No sleeps: each step waits on a promise the test resolves.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { paths } from "../../data/client";
import { FakeDocsServer } from "../../data/fake";
import { releaseAllLiveDocs } from "../../data/liveDoc";
import { cache, docs, setDocsTransport } from "../../data/store";
import type { SocketHandlers } from "../../data/transport";
import { warmOnPress } from "../../shell/sidebar/tree/prefetch";
import { bodyHolds, bodyReady, followAddress, loadedAt, openingPage, openPage, resetOpens, warmPage } from "./open";

/** A promise the test resolves. */
function latch<T = void>() {
  let open!: (v: T) => void;
  const done = new Promise<T>((r) => (open = r));
  return { done, open };
}

const chunks = vi.hoisted(() => ({ asked: [] as string[], layer: null as null | { done: Promise<unknown>; open(v: unknown): void }, saveData: false }));
vi.mock("../../shell/editorApi", async (orig) => ({
  ...(await orig<object>()),
  loadStatic: vi.fn(() => (chunks.asked.push("static"), new Promise(() => {}))),
  // The editor's entry and its Tiptap chunk behind it.
  preloadEditor: vi.fn(() => void chunks.asked.push("editor")),
  saveData: () => chunks.saveData,
}));
vi.mock("./liveLayer", async (orig) => ({
  ...(await orig<object>()),
  loadLiveLayer: vi.fn(() => (chunks.asked.push("live"), chunks.layer!.done)),
}));
// The page view's chunk, which a hover warms: a stand-in, so the test loads nothing big.
vi.mock("./DocsPage", () => ({ default: () => null }));

let s: FakeDocsServer;
let pageId: string;
let sockets: string[];

/** Holds the GETs of `path` until `open()`; counts the ones asked. */
function holdReads(path: string) {
  const gate = latch();
  const reads = { asked: [] as string[], open: () => gate.open() };
  const answer = s.request.bind(s) as (...a: Parameters<FakeDocsServer["request"]>) => Promise<unknown>;
  s.request = (async (...a: Parameters<FakeDocsServer["request"]>) => {
    if (a[0] !== "GET" || !a[1].startsWith(path)) return answer(...a);
    reads.asked.push(a[1]);
    await gate.done;
    return answer(...a);
  }) as FakeDocsServer["request"];
  return reads;
}

/** Lets every settled promise run its callbacks (the fake answers on microtasks). */
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const visitReads = () => s.calls.filter((c) => c === `GET /pages/${pageId}`);

beforeEach(async () => {
  chunks.asked = [];
  chunks.layer = latch<unknown>();
  chunks.saveData = false;
  s = new FakeDocsServer();
  s.addSpace("ENG", "Engineering", "edit");
  pageId = s.addPage("ENG", "Pump spec").id;
  sockets = [];
  const socket = s.socket;
  s.socket = (id: string, h: SocketHandlers) => (sockets.push(id), socket(id, h));
  setDocsTransport(s);
  // The person is known (the sidebar reads /me as Docs opens).
  await cache.fetch(paths.me(), () => docs().get(paths.me()));
  s.calls = [];
});
afterEach(() => {
  resetOpens();
  releaseAllLiveDocs();
  setDocsTransport(null);
});

describe("opening a page", () => {
  it("a page the cache knows: the read, every chunk and the socket start at the open, the socket before the read answers", async () => {
    // A copy from an earlier visit (the disk's, say): shown at once, read again on open.
    cache.set(paths.page(pageId), s.page(pageId));
    cache.invalidate(paths.page(pageId));
    const reads = holdReads(`/pages/${pageId}`);
    openPage(pageId, performance.now());
    // In the same tick: the page read, the static renderer, the live layer, the editor's entry and Tiptap.
    expect(cache.entry(paths.page(pageId))?.inflight).toBeTruthy();
    expect(chunks.asked.toSorted()).toEqual(["editor", "live", "static"]);
    await settle();
    expect(reads.asked).toEqual([`/pages/${pageId}`]);
    expect(sockets).toEqual([]);
    // The live layer arrives while the read is still out: the socket opens from the cached page.
    chunks.layer!.open(await import("./liveLayerImpl"));
    await settle();
    expect(sockets).toEqual([pageId]);
    reads.open();
    await settle();
    expect(sockets).toEqual([pageId]);
    expect(visitReads()).toEqual([`GET /pages/${pageId}`]);
  });

  it("a page the cache doesn't know: the socket opens when the read answers, without waiting for any view", async () => {
    const reads = holdReads(`/pages/${pageId}`);
    openPage(pageId, performance.now());
    expect(chunks.asked.toSorted()).toEqual(["editor", "live", "static"]);
    chunks.layer!.open(await import("./liveLayerImpl"));
    await settle();
    expect(sockets).toEqual([]);
    reads.open();
    await settle();
    expect(sockets).toEqual([pageId]);
    expect(s.visits.map((v) => v.id)).toEqual([pageId]);
  });

  it("a move to a page's address opens it in the same tick and marks when; leaving it ends the open", () => {
    const off = followAddress();
    history.pushState(null, "", `/docs/pages/${pageId}?ds=ENG`);
    dispatchEvent(new PopStateEvent("popstate"));
    expect(openingPage()).toBe(pageId);
    expect(cache.entry(paths.page(pageId))?.inflight).toBeTruthy();
    expect(performance.getEntriesByName(`docs:open:${pageId}`)).toHaveLength(1);
    history.pushState(null, "", "/docs");
    dispatchEvent(new PopStateEvent("popstate"));
    expect(openingPage()).toBeNull();
    off();
  });

  it("the window's first address starts at navigation start; any other start is unknown", () => {
    history.replaceState(null, "", `/docs/pages/${pageId}`);
    const nav = vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ name: `${location.origin}/docs/pages/${pageId}` } as PerformanceEntry]);
    expect(loadedAt()).toBe(0);
    history.replaceState(null, "", "/docs");
    expect(loadedAt()).toBeNull();
    nav.mockRestore();
  });

  it("a reader's open never loads the editor; Save-Data skips it only while the level is unknown", () => {
    cache.set(paths.page(pageId), { ...s.page(pageId), my_level: "view" });
    openPage(pageId, null);
    expect(chunks.asked).not.toContain("editor");
    openPage(null, null);
    cache.set(paths.page(pageId), undefined);
    chunks.saveData = true;
    openPage(pageId, null);
    expect(chunks.asked).not.toContain("editor");
    expect(chunks.asked).toContain("live");
  });

  it("DocBody takes the open's live doc: one socket, and the open lets go of it", async () => {
    cache.set(paths.page(pageId), s.page(pageId));
    chunks.layer!.open(await import("./liveLayerImpl"));
    openPage(pageId, null);
    await settle();
    expect(sockets).toEqual([pageId]);
    const { acquireLiveDoc, heldDoc } = await import("./liveLayerImpl");
    const { liveOptions } = await import("./open");
    const body = acquireLiveDoc(pageId, liveOptions(s.page(pageId), s.me.id));
    const gone = bodyHolds(pageId);
    expect(body.doc).toBe(heldDoc(pageId));
    // Moving on releases nothing DocBody holds: its doc stays while the body shows it.
    openPage(null, null);
    expect(heldDoc(pageId)).toBe(body.doc);
    expect(sockets).toEqual([pageId]);
    body.release();
    gone();
  });
});

describe("warming a page", () => {
  it("a hover warms the read and the code, never a socket or a visit; the open after it counts the visit once", async () => {
    chunks.layer!.open(await import("./liveLayerImpl"));
    warmPage(pageId);
    expect(chunks.asked.toSorted()).toEqual(["editor", "live", "static"]);
    await settle();
    expect(s.calls).toEqual([`GET /pages/${pageId}?visit=false`]);
    expect(sockets).toEqual([]);
    expect(s.visits).toEqual([]);
    // The click: the hover's answer paints, and the open reads the page once more, which counts the visit.
    expect(cache.peek(paths.page(pageId))).toBeTruthy();
    openPage(pageId, performance.now());
    await settle();
    expect(visitReads()).toHaveLength(1);
    expect(s.visits.map((v) => v.id)).toEqual([pageId]);
    // A second hover soon after reads nothing more.
    warmPage(pageId);
    await settle();
    expect(s.calls.filter((c) => c.includes("visit=false"))).toHaveLength(1);
  });

  it("a click while the hover's read is still out: the open waits for it, then counts the visit once", async () => {
    const reads = holdReads(`/pages/${pageId}`);
    warmPage(pageId);
    openPage(pageId, performance.now());
    await settle();
    expect(reads.asked).toEqual([`/pages/${pageId}?visit=false`]);
    reads.open();
    await settle();
    expect(reads.asked).toEqual([`/pages/${pageId}?visit=false`, `/pages/${pageId}`]);
    expect(s.visits.map((v) => v.id)).toEqual([pageId]);
  });

  it("a touch press warms at once; a mouse press leaves it to the hover", async () => {
    warmOnPress(pageId, "mouse");
    await settle();
    expect(s.calls).toEqual([]);
    warmOnPress(pageId, "touch");
    await settle();
    expect(s.calls).toEqual([`GET /pages/${pageId}?visit=false`]);
    expect(sockets).toEqual([]);
  });
});

const measures = () => performance.getEntriesByName("docs:open-to-editable", "measure") as PerformanceMeasure[];

describe("time to editable", () => {

  it("one measure per open, from the click to the body taking input, with the page and whether it is editable", () => {
    performance.clearMeasures();
    const at = performance.now();
    openPage(pageId, at);
    expect(performance.getEntriesByName(`docs:open:${pageId}`)).toHaveLength(1);
    const gone = bodyHolds(pageId);
    bodyReady(pageId, true);
    bodyReady(pageId, true);
    expect(measures()).toHaveLength(1);
    expect(measures()[0]!.startTime).toBe(at);
    expect(measures()[0]!.detail).toEqual({ page: pageId, editable: true });
    expect(performance.getEntriesByName(`docs:editable:${pageId}`)).toHaveLength(1);
    gone();
  });

  it("an open whose start is unknown is not measured", () => {
    performance.clearMeasures();
    openPage(pageId, null);
    bodyReady(pageId, false);
    expect(measures()).toHaveLength(0);
    expect(performance.getEntriesByName(`docs:live:${pageId}`)).toHaveLength(1);
  });
});
