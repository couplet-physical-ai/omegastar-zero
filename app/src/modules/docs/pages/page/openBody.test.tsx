// @vitest-environment jsdom
// A page's body through its open.
// The cached copy paints first, then the editor on the live doc the open started.
// A click on the copy before the editor is live puts the caret there once it is.
// Every wait is a latch the test opens.

import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { paths } from "../../data/client";
import { FakeDocsServer } from "../../data/fake";
import { heldDoc, releaseAllLiveDocs } from "../../data/liveDoc";
import { cache, docs, setDocsTransport } from "../../data/store";
import type { SocketHandlers } from "../../data/transport";
import type { Level } from "../../data/types";
import type { DocEditorApi, DocEditorProps } from "../../shell/editorApi";
import { viewProps } from "../home/viewTesting";
import DocsPage from "./DocsPage";
import { openPage, resetOpens } from "./open";

const BLOCKS = (
  <>
    <p data-block-id="b1">Pump spec</p>
    <p data-block-id="b2">Valve rating</p>
  </>
);

// What the person sees, in order: the static copy, the editor built hidden, the editor on screen.
const seen = vi.hoisted(() => ({ log: [] as string[], show: () => {}, editor: null as null | { promise: Promise<unknown>; open(): void }, props: null as unknown }));
const upApi = new Proxy({}, { get: (_, k) => (k === "then" ? undefined : k === "getOutline" ? () => [] : () => null) }) as DocEditorApi;

/** DocEditor's look: its static copy over the editor, which waits hidden (os-doc-pending) until it has painted. */
function SwapEditor(p: DocEditorProps) {
  const [shown, setShown] = useState(false);
  // oxlint-disable-next-line react/immutability -- the test reads the props it was last given
  seen.props = p;
  const ready = p.onReady;
  useEffect(() => {
    seen.log.push("editor built");
    ready?.(upApi);
    seen.show = () => (seen.log.push("editor shown"), setShown(true));
  // oxlint-disable-next-line react/exhaustive-effect-dependencies, react-hooks/exhaustive-deps -- built once, as the editor is
  }, []);
  return (
    <div className="os-doc-host">
      {!shown && (
        <div className="os-doc" data-static="true">
          <div className="tiptap ProseMirror os-doc-body">{BLOCKS}</div>
        </div>
      )}
      <div className={shown ? "os-doc-live" : "os-doc-live os-doc-pending"}>
        <div className="os-doc">
          <div className="tiptap ProseMirror os-doc-body" contentEditable suppressContentEditableWarning tabIndex={0}>
            {BLOCKS}
          </div>
        </div>
      </div>
    </div>
  );
}

function Still() {
  seen.log.push("static");
  return (
    <div className="os-doc" data-static="true">
      <div className="tiptap ProseMirror os-doc-body">{BLOCKS}</div>
    </div>
  );
}

vi.mock("../../shell/editorApi", async (orig) => {
  const real = await orig<object>();
  const mod = { DocEditor: SwapEditor, DocStatic: Still };
  return { ...real, loadStatic: () => Promise.resolve(mod), loadEditor: () => seen.editor!.promise.then(() => mod), preloadEditor: () => {}, saveData: () => false };
});

let s: FakeDocsServer;
let pageId: string;
let sockets: string[];

function latch() {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

beforeEach(async () => {
  performance.clearMarks();
  seen.log = [];
  seen.editor = latch();
  seen.props = null;
  s = new FakeDocsServer();
  s.addSpace("ENG", "Engineering", "edit");
  pageId = s.addPage("ENG", "Pump spec").id;
  sockets = [];
  const socket = s.socket;
  s.socket = (id: string, h: SocketHandlers) => (sockets.push(id), socket(id, h));
  setDocsTransport(s);
  await cache.fetch(paths.me(), () => docs().get(paths.me()));
});
afterEach(() => {
  cleanup();
  resetOpens();
  releaseAllLiveDocs();
  setDocsTransport(null);
  delete (document as { caretPositionFromPoint?: unknown }).caretPositionFromPoint;
});

const show = (level: Level) => {
  s.pages.get(pageId)!.meta.my_level = level;
  return render(<DocsPage {...viewProps("docs.page", { ds: "ENG", pg: pageId })} />);
};

/** The text node of block `id` in the static copy (the click lands there). */
const staticText = (id: string) => document.querySelector(`[data-static='true'] [data-block-id='${id}']`)!.firstChild!;
const liveBody = () => document.querySelector<HTMLElement>(".os-doc-live [contenteditable='true']")!;

/** A click on the static copy at a point the browser resolves to `offset` characters into block `id`. */
function clickStatic(id: string, offset: number) {
  const node = staticText(id);
  (document as { caretPositionFromPoint?: unknown }).caretPositionFromPoint = () => ({ offsetNode: node, offset });
  fireEvent.click(node.parentElement!, { clientX: 40, clientY: 30 });
}

describe("a page's body through its open", () => {
  it("the cached copy paints first, then the editor, on the live doc the open started: one socket", async () => {
    s.pages.get(pageId)!.meta.my_level = "edit";
    cache.set(paths.page(pageId), s.page(pageId));
    openPage(pageId, performance.now());
    await waitFor(() => expect(sockets).toEqual([pageId]));
    show("edit");
    await waitFor(() => expect(seen.log).toContain("static"));
    expect(seen.log).not.toContain("editor built");
    act(() => seen.editor!.open());
    await waitFor(() => expect(seen.log).toContain("editor built"));
    expect(seen.log.indexOf("static")).toBeLessThan(seen.log.indexOf("editor built"));
    expect((seen.props as DocEditorProps).ydoc).toBe(heldDoc(pageId));
    expect(sockets).toEqual([pageId]);
  });

  it("a click on the copy before the editor is live: the caret goes there once the editor is on screen", async () => {
    show("edit");
    await waitFor(() => expect(document.querySelector("[data-static='true']")).toBeTruthy());
    clickStatic("b2", 3);
    act(() => seen.editor!.open());
    await waitFor(() => expect(seen.log).toContain("editor built"));
    // Built but hidden: nothing is focused yet.
    expect(document.activeElement).toBe(document.body);
    act(() => seen.show());
    await waitFor(() => expect(document.activeElement).toBe(liveBody()));
    const sel = document.getSelection()!;
    expect(sel.isCollapsed).toBe(true);
    expect(sel.anchorNode).toBe(liveBody().querySelector("[data-block-id='b2']")!.firstChild);
    expect(sel.anchorOffset).toBe(3);
    expect(performance.getEntriesByName(`docs:editable:${pageId}`)).toHaveLength(1);
  });

  it("no click, no caret: the editor comes on screen without taking focus", async () => {
    show("edit");
    act(() => seen.editor!.open());
    await waitFor(() => expect(seen.log).toContain("editor built"));
    act(() => seen.show());
    await waitFor(() => expect(document.querySelector(".os-doc-pending")).toBeNull());
    await act(async () => {});
    expect(document.activeElement).toBe(document.body);
  });

  it("a commenter's click is not kept: the read-only editor never takes the caret", async () => {
    show("comment");
    await waitFor(() => expect(document.querySelector("[data-static='true']")).toBeTruthy());
    clickStatic("b1", 2);
    act(() => seen.editor!.open());
    await waitFor(() => expect(seen.log).toContain("editor built"));
    act(() => seen.show());
    await waitFor(() => expect(document.querySelector(".os-doc-pending")).toBeNull());
    await act(async () => {});
    expect(document.activeElement).toBe(document.body);
  });
});
