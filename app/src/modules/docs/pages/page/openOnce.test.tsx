// @vitest-environment jsdom
// A page's open paints its static copy once.
// The static copy stays one element from its first paint until the live editor is on screen.
// Its blocks are built once, and a fresh read replaces an older disk copy before the doc syncs.
// The real editor entry runs here; its Tiptap chunk is a stub that comes on screen when the test says.
// Every wait is a latch the test opens.

import { act, cleanup, render, waitFor } from "@testing-library/react";
import { Profiler } from "react";
import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { paths } from "../../data/client";
import { FakeDocsServer } from "../../data/fake";
import { releaseAllLiveDocs } from "../../data/liveDoc";
import { cache, docs, setDocsTransport } from "../../data/store";
import type { SocketHandlers } from "../../data/transport";
import type { Page } from "../../data/types";
import { setDocsOwner } from "../../host/docsHost";
import { bigDoc } from "../../editor/dev/bigDoc";
import { newBlockId } from "../../schema/spec";
import { viewProps } from "../home/viewTesting";
import DocsPage from "./DocsPage";
import { resetOpens } from "./open";

const seen = vi.hoisted(() => ({
  /** The stub editor's onMounted: the live editor has painted. */
  mounted: null as null | (() => void),
  /** Top-level blocks the page has: renderBlocks calls on a doc that long are full static renders. */
  blocks: -1,
  fullRenders: 0,
  /** DocStatic mounts of the page (embedded pages left out). */
  staticMounts: 0,
  disk: new Map<string, unknown>(),
}));

// The Tiptap chunk: builds nothing, paints when the test calls seen.mounted.
vi.mock("../../editor/impl/DocEditorImpl", async () => {
  const { createElement } = await import("react");
  return {
    default: (p: { onMounted(): void }) => {
      // oxlint-disable-next-line react/immutability -- the test reads the last callback it was given
      seen.mounted = p.onMounted;
      return createElement("div", { className: "os-doc" }, createElement("div", { className: "tiptap ProseMirror os-doc-body", contentEditable: true, suppressContentEditableWarning: true }));
    },
    fragmentProblem: () => null,
    inlineHighlights: () => [],
  };
});

// DocStatic as it is, counting its mounts.
vi.mock("../../editor/DocStatic", async (orig) => {
  const real = await orig<typeof import("../../editor/DocStatic")>();
  const { createElement, memo, useLayoutEffect } = await import("react");
  const DocStatic = memo(function Counted(p: Parameters<typeof real.DocStatic>[0]) {
    // oxlint-disable-next-line react/exhaustive-effect-dependencies, react-hooks/exhaustive-deps -- counts the mount only
    useLayoutEffect(() => void (p.className?.includes("os-doc--embedded") || seen.staticMounts++), []);
    return createElement(real.DocStatic, p);
  });
  return { ...real, DocStatic };
});

vi.mock("../../editor/static/render", async (orig) => {
  const real = await orig<typeof import("../../editor/static/render")>();
  return {
    ...real,
    renderBlocks: (...a: Parameters<typeof real.renderBlocks>) => {
      if ((a[0] as { content?: unknown[] }).content?.length === seen.blocks) seen.fullRenders++;
      return real.renderBlocks(...a);
    },
  };
});

// The disk copy: an in-memory store (jsdom has no IndexedDB).
vi.mock("../../data/kv", () => ({
  setKvOwner: () => {},
  kvGet: async (key: string) => structuredClone(seen.disk.get(key)),
  kvSet: async (key: string, v: unknown) => void seen.disk.set(key, v),
  kvDel: async (key: string) => void seen.disk.delete(key),
  kvClear: async () => seen.disk.clear(),
  kvDropPerson: async () => seen.disk.clear(),
}));

function latch() {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

/** Page JSON, as loose as the tests write it. */
interface Json {
  type: string;
  attrs?: Record<string, unknown>;
  content?: Json[];
  text?: string;
}

/** The page's content as the room holds it (y-prosemirror's shape for text blocks and lists). */
function toY(n: Json): Y.XmlElement | Y.XmlText {
  if (n.type === "text") return new Y.XmlText(n.text ?? "");
  const el = new Y.XmlElement(n.type);
  for (const [k, v] of Object.entries(n.attrs ?? {})) el.setAttribute(k, v as string);
  el.insert(0, (n.content ?? []).map(toY));
  return el;
}

let s: FakeDocsServer;
let pageId: string;
let room: ReturnType<typeof latch>;
let read: ReturnType<typeof latch> | null;

beforeEach(async () => {
  seen.mounted = null;
  seen.blocks = -1;
  seen.fullRenders = 0;
  seen.staticMounts = 0;
  seen.disk.clear();
  room = latch();
  read = null;
  s = new FakeDocsServer();
  s.addSpace("ENG", "Engineering", "edit");
  pageId = s.addPage("ENG", "Pump spec", null, { my_level: "edit" }).id;
  // The room answers once the test opens it.
  const socket = s.socket;
  s.socket = (id: string, h: SocketHandlers) => {
    let real: ReturnType<typeof socket> | null = null;
    let closed = false;
    void room.promise.then(() => void (closed || (real = socket(id, h))));
    return { send: (b: Uint8Array) => real?.send(b), close: () => ((closed = true), real?.close()) };
  };
  // A held page read answers once the test opens it.
  const request = s.request.bind(s);
  s.request = (async (method: string, path: string, body?: unknown) => {
    if (read && method === "GET" && path.startsWith(paths.page(pageId))) await read.promise;
    return request(method as never, path, body);
  }) as typeof s.request;
  setDocsTransport(s);
  setDocsOwner(() => "person-ada");
  await cache.fetch(paths.me(), () => docs().get(paths.me()));
});
afterEach(() => {
  cleanup();
  resetOpens();
  releaseAllLiveDocs();
  setDocsTransport(null);
  setDocsOwner(() => null);
});

/** The page's content, in its JSON and in its room. */
function fill(content: { type: "doc"; content: Json[] }) {
  const p = s.pages.get(pageId)!;
  p.content = content;
  p.doc.getXmlFragment("default").insert(0, content.content.map((n) => toY(n) as Y.XmlElement));
  seen.blocks = content.content.length;
}

/** Counts the static copies the open adds (top-level, not embedded) and their top-level blocks, each element once.
 *  A record is read after the fact: a later one may hold an element an earlier one counted. */
function watchStatic() {
  const copies = new Set<Element>();
  const blocks = new Set<Element>();
  const note = (n: Element) => {
    const found = [n, ...n.querySelectorAll(".os-doc[data-static='true']:not(.os-doc--embedded)")].filter((c) => c.matches(".os-doc[data-static='true']:not(.os-doc--embedded)"));
    for (const c of found) {
      copies.add(c);
      c.querySelectorAll(":scope > div > .os-doc-body > [data-block-id]").forEach((b) => blocks.add(b));
    }
    if (n.matches("[data-block-id]") && n.parentElement?.matches("[data-static='true'] > div > .os-doc-body")) blocks.add(n);
  };
  const watch = new MutationObserver((records) => records.forEach((r) => r.addedNodes.forEach((n) => n instanceof Element && note(n))));
  watch.observe(document.body, { subtree: true, childList: true });
  const count = { get copies() { return copies.size; }, get blocks() { return blocks.size; } };
  return { count, stop: () => (watch.takeRecords().forEach((r) => r.addedNodes.forEach((n) => n instanceof Element && note(n))), watch.disconnect()) };
}

const staticCopy = () => document.querySelector(".os-doc[data-static='true']:not(.os-doc--embedded)");
const pending = () => document.querySelector(".os-doc-pending");
const show = () => render(<DocsPage {...viewProps("docs.page", { ds: "ENG", pg: pageId })} />);

/** The open: first paint, the editor loading under the static copy (synced, hidden), the editor on screen. */
async function openFully(blocks: number) {
  const copy = staticCopy();
  await waitFor(() => expect(staticCopy()?.querySelectorAll(".os-doc-body > [data-block-id]").length).toBe(blocks));
  act(() => room.open());
  await waitFor(() => expect(pending()).toBeTruthy());
  await waitFor(() => expect(seen.mounted).toBeTruthy());
  const loading = staticCopy();
  act(() => seen.mounted!());
  await waitFor(() => expect(pending()).toBeNull());
  return { copy, loading };
}

describe("a page's open paints its static copy once", () => {
  it("one DocStatic from first paint to the editor on screen: the editor loads beside it, nothing remounts", async () => {
    const content = { type: "doc" as const, content: [1, 2, 3].map((i) => ({ type: "paragraph", attrs: { blockId: newBlockId() }, content: [{ type: "text", text: `Block ${i}` }] })) };
    fill(content);
    cache.set(paths.page(pageId), s.page(pageId));
    const w = watchStatic();
    show();
    await waitFor(() => expect(staticCopy()).toBeTruthy());
    const first = staticCopy();
    const { loading } = await openFully(3);
    w.stop();
    expect(loading).toBe(first);
    expect(staticCopy()).toBeNull();
    expect(document.querySelector(".os-doc-live:not(.os-doc-pending) [contenteditable='true']")).toBeTruthy();
    expect(seen.staticMounts).toBe(1);
    expect(w.count.copies).toBe(1);
    expect(w.count.blocks).toBe(3);
  });

  it("bigDoc(4096): one DocStatic and one full static render across the whole open", async () => {
    const big = bigDoc(4096) as { type: "doc"; content: Json[] };
    fill(big);
    cache.set(paths.page(pageId), s.page(pageId));
    let commits = 0;
    render(
      <Profiler id="page" onRender={() => void commits++}>
        <DocsPage {...viewProps("docs.page", { ds: "ENG", pg: pageId })} />
      </Profiler>,
    );
    await waitFor(() => expect(staticCopy()).toBeTruthy());
    const first = staticCopy();
    const { loading } = await openFully(big.content.length);
    console.info(`bigDoc(4096): ${big.content.length} blocks, ${seen.fullRenders} full static renders, ${seen.staticMounts} DocStatic mounts, ${commits} commits`);
    expect(loading).toBe(first);
    expect(seen.fullRenders).toBe(1);
    expect(seen.staticMounts).toBe(1);
  });

  it("the static copy keeps the page JSON once synced; a read with a newer content_rev shows the room's content", async () => {
    const id = newBlockId();
    const para = (text: string) => ({ type: "doc" as const, content: [{ type: "paragraph", attrs: { blockId: id }, content: [{ type: "text", text }] }] });
    fill(para("Room text"));
    s.pages.get(pageId)!.content = para("Page text");
    cache.set(paths.page(pageId), s.page(pageId));
    show();
    await waitFor(() => expect(staticCopy()?.textContent).toBe("Page text"));
    act(() => room.open());
    await waitFor(() => expect(pending()).toBeTruthy());
    // Synced, the editor loading under it: the page JSON stays (nothing converted to say the same).
    expect(staticCopy()?.textContent).toBe("Page text");
    expect(seen.fullRenders).toBe(1);
    act(() => cache.set(paths.page(pageId), { ...s.page(pageId), content_rev: 2, content: para("Newer read") }));
    await waitFor(() => expect(staticCopy()?.textContent).toBe("Room text"));
    act(() => seen.mounted!());
    await waitFor(() => expect(staticCopy()).toBeNull());
  });

  it("a fresh read replaces an older disk copy in the static paint before the doc is synced", async () => {
    const id = newBlockId();
    const para = (text: string) => ({ type: "doc" as const, content: [{ type: "paragraph", attrs: { blockId: id }, content: [{ type: "text", text }] }] });
    fill(para("New text"));
    s.pages.get(pageId)!.rev = 5;
    seen.disk.set(paths.page(pageId), { ...s.page(pageId), content: para("Old text"), content_rev: 4 } satisfies Page);
    read = latch();
    show();
    await waitFor(() => expect(staticCopy()?.textContent).toBe("Old text"));
    await act(async () => read!.open());
    await waitFor(() => expect(cache.peek<Page>(paths.page(pageId))?.content_rev).toBe(5));
    await waitFor(() => expect(staticCopy()?.textContent).toBe("New text"));
    expect(pending()).toBeNull();
    expect(seen.mounted).toBeNull();
  });
  it("a disk copy kept without its body (a large page) shows the loading look, then the body from the read", async () => {
    const id = newBlockId();
    fill({ type: "doc", content: [{ type: "paragraph", attrs: { blockId: id }, content: [{ type: "text", text: "Body text" }] }] });
    const { content: _, ...bodyless } = s.page(pageId);
    seen.disk.set(paths.page(pageId), bodyless);
    read = latch();
    show();
    await waitFor(() => expect(document.querySelector(".os-doc-host .dx-skeleton")).toBeTruthy());
    expect(staticCopy()).toBeNull();
    await act(async () => read!.open());
    await waitFor(() => expect(staticCopy()?.textContent).toBe("Body text"));
    expect(document.querySelector(".dx-skeleton")).toBeNull();
    expect(seen.staticMounts).toBe(1);
  });
  it("a disk copy without its body, and the doc in first: the static copy shows the doc", async () => {
    const id = newBlockId();
    fill({ type: "doc", content: [{ type: "paragraph", attrs: { blockId: id }, content: [{ type: "text", text: "Room text" }] }] });
    const { content: _, ...bodyless } = s.page(pageId);
    seen.disk.set(paths.page(pageId), bodyless);
    read = latch();
    show();
    await waitFor(() => expect(document.querySelector(".os-doc-host .dx-skeleton")).toBeTruthy());
    act(() => room.open());
    await waitFor(() => expect(staticCopy()?.textContent).toBe("Room text"));
    expect(document.querySelector(".dx-skeleton")).toBeNull();
    await act(async () => read!.open());
  });
});
