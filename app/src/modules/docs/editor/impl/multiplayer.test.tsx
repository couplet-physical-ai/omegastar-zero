// @vitest-environment jsdom
// The room beyond carets: a peer's selection in their colour shows their name on hover; jumpTo and follow keep a
// peer's caret in view until this person types, clicks or presses Esc; "<name> is commenting" rides awareness only.
import "../testing/setup";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";
import * as Y from "yjs";
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import type { Editor } from "@tiptap/core";
import DocEditorImpl from "./DocEditorImpl";
import { dropCaretWhenHidden, HIDDEN_CARET_MS } from "./multiplayer";
import { pmSchema } from "../../schema/pm";
import type { DocEditorApi, DocServices } from "../types";

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await act(async () => new Promise((r) => setTimeout(r, 20)));
};
const start = { type: "doc", content: [{ type: "paragraph", attrs: { blockId: "p1aaaaaaaa" }, content: [{ type: "text", text: "one two three" }] }] };
const services = { openLink: () => {} } as unknown as DocServices;

let cleanup: (() => void)[] = [];
const scrolled: Element[] = [];
/** The page's scrollTop writes (jsdom lays nothing out: a scroller's position is only what code sets). */
const pageScroll: number[] = [];
beforeEach(() => {
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this);
  };
  let top = 0;
  Object.defineProperty(document, "scrollingElement", { configurable: true, get: () => document.documentElement });
  Object.defineProperty(document.documentElement, "scrollTop", { configurable: true, get: () => top, set: (v: number) => {
      top = v;
      pageScroll.push(v);
    } });
});
afterEach(() => {
  cleanup.toReversed().forEach((f) => f());
  cleanup = [];
  scrolled.length = 0;
  pageScroll.length = 0;
});

type Opened = { ydoc: Y.Doc; awareness: Awareness; editor: Editor; root: HTMLElement; api: DocEditorApi; unmount(): void };

async function open(name: string, ydoc: Y.Doc, extra: Record<string, unknown> = {}): Promise<Opened> {
  const awareness = new Awareness(ydoc);
  let api: DocEditorApi | null = null;
  const user = { id: `0198a4c2-5b7e-7d3f-9a1b-00000000000${name.length}`, name, email: `${name}@example.com`, color: "#d9480f" };
  const props = { ydoc, awareness, pageId: "p", readOnly: false, visible: true, synced: true, user, width: "narrow" as const, services, toolbarEl: null, onMounted: () => {}, onReady: (a: DocEditorApi) => void (api = a), ...extra };
  const r = render(<DocEditorImpl {...props} />);
  const unmount = () => (r.unmount(), awareness.destroy());
  cleanup.push(unmount);
  await flush();
  const editor = (r.container.querySelector(".ProseMirror") as unknown as { editor: Editor }).editor;
  return { ydoc, awareness, editor, root: r.container, api: api!, unmount };
}

const relay = (from: Awareness, to: Awareness) =>
  from.on("update", ({ added, updated, removed }: Record<string, number[]>, origin: unknown) => {
    if (origin !== "relay") applyAwarenessUpdate(to, encodeAwarenessUpdate(from, [...added!, ...updated!, ...removed!]), "relay");
  });

/** Two people on one page: B's doc starts as A's, and each awareness reaches the other. */
async function pair(extraB: Record<string, unknown> = {}) {
  const docA = new Y.Doc();
  prosemirrorJSONToYXmlFragment(pmSchema(), start, docA.getXmlFragment("default"));
  const docB = new Y.Doc();
  Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));
  const a = await open("Ada", docA);
  const b = await open("Bo", docB, extraB);
  relay(a.awareness, b.awareness);
  relay(b.awareness, a.awareness);
  applyAwarenessUpdate(b.awareness, encodeAwarenessUpdate(a.awareness, [a.awareness.clientID]), "relay");
  applyAwarenessUpdate(a.awareness, encodeAwarenessUpdate(b.awareness, [b.awareness.clientID]), "relay");
  await flush();
  return { a, b };
}

/** The style a background colour at 20% alpha reads back as (jsdom normalises it). */
function bg(color: string): string {
  const probe = document.createElement("span");
  probe.style.backgroundColor = `${color}33`;
  return `background-color: ${probe.style.backgroundColor};`;
}
const select = (o: Opened, from: number, to: number) => act(() => void o.editor.chain().focus().setTextSelection({ from, to }).run());

const colorOf = (o: Opened) => (o.awareness.getLocalState()!.user as { color: string }).color;

describe("multiplayer", () => {
  it("each of the two holds its own room colour; a peer's selection is in their colour and hovering it shows their name", async () => {
    const { a, b } = await pair();
    const colorA = (a.awareness.getLocalState()!.user as { color: string }).color;
    expect(colorA).not.toBe((b.awareness.getLocalState()!.user as { color: string }).color);
    select(a, 1, 4);
    await flush();
    const sel = b.root.querySelector<HTMLElement>(`.os-remote-selection[data-client="${a.awareness.clientID}"]`)!;
    expect(sel.getAttribute("style")).toBe(bg(colorA));
    const caret = b.root.querySelector(`.os-caret[data-client="${a.awareness.clientID}"]`)!;
    fireEvent.mouseOver(sel);
    expect(caret.hasAttribute("data-hover")).toBe(true);
    fireEvent.mouseOut(sel);
    expect(caret.hasAttribute("data-hover")).toBe(false);
  });

  it("focus leaving the editor keeps the caret for others where it was, dimmed and unlabelled; it goes when they leave", async () => {
    const { a, b } = await pair();
    select(a, 1, 5);
    await flush();
    const caret = () => b.root.querySelector<HTMLElement>(`.os-caret[data-client="${a.awareness.clientID}"]`);
    const at = () => b.editor.view.posAtDOM(caret()!, 0);
    const before = at();
    expect([caret()!.hasAttribute("data-dim"), caret()!.hasAttribute("data-active")]).toEqual([false, true]);
    const outside = document.body.appendChild(document.createElement("button"));
    cleanup.push(() => outside.remove());
    act(() => outside.focus());
    fireEvent.focusOut(a.editor.view.dom, { relatedTarget: outside });
    await flush();
    expect([a.editor.view.hasFocus(), a.awareness.getLocalState()!.cursor]).toEqual([false, null]);
    expect([at(), caret()!.hasAttribute("data-dim"), b.root.querySelector(`.os-remote-selection[data-client="${a.awareness.clientID}"]`)]).toEqual([before, true, null]);
    select(a, 9, 9);
    await flush();
    expect(caret()!.hasAttribute("data-dim")).toBe(false);
    act(() => a.unmount());
    await flush();
    expect(caret()).toBeNull();
  });

  it("a window hidden for a minute drops its caret and last selection; back sooner, nothing is dropped", () => {
    vi.useFakeTimers();
    try {
      const aw = new Awareness(new Y.Doc());
      aw.setLocalState({ cursor: { anchor: { tname: "default" }, head: { tname: "default" } }, lastSelection: { default: { focused: false } } });
      let stop = dropCaretWhenHidden(aw, false);
      vi.advanceTimersByTime(HIDDEN_CARET_MS - 1);
      stop();
      stop = dropCaretWhenHidden(aw, true);
      vi.advanceTimersByTime(HIDDEN_CARET_MS * 2);
      expect(aw.getLocalState()!.cursor).not.toBeNull();
      stop();
      stop = dropCaretWhenHidden(aw, false);
      vi.advanceTimersByTime(HIDDEN_CARET_MS);
      expect([aw.getLocalState()!.cursor, aw.getLocalState()!.lastSelection]).toEqual([null, null]);
      stop();
      aw.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("real timers: an editor opened hidden starts the minute and its unmount clears it (the teardown check sees no timer)", async () => {
    const doc = new Y.Doc();
    prosemirrorJSONToYXmlFragment(pmSchema(), start, doc.getXmlFragment("default"));
    const a = await open("Ada", doc, { visible: false });
    expect(a.awareness.getLocalState()).not.toBeNull();
    a.unmount();
  });

  it("jumpTo scrolls to a peer's caret; false for a client without one", async () => {
    const { a, b } = await pair();
    select(a, 5, 5);
    await flush();
    expect(b.api.jumpTo(a.awareness.clientID)).toBe(true);
    expect(scrolled).toEqual([b.root.querySelector(`.os-caret[data-client="${a.awareness.clientID}"]`)]);
    expect(b.api.jumpTo(424242)).toBe(false);
  });

  it("follow keeps the peer's caret in view as it moves, and stops on Esc, a keystroke or click here, or the peer leaving", async () => {
    const changes: (number | null)[] = [];
    const { a, b } = await pair({ onFollowChange: (c: number | null) => changes.push(c) });
    const peer = a.awareness.clientID;
    select(a, 2, 2);
    await flush();
    const offscreen = () => {
      const caret = b.root.querySelector(`.os-caret[data-client="${peer}"]`) as HTMLElement;
      caret.getBoundingClientRect = () => ({ top: 5000, bottom: 5020 }) as DOMRect;
    };
    for (const stop of [() => fireEvent.keyDown(window, { key: "Escape" }), () => fireEvent.keyDown(b.editor.view.dom, { key: "x" }), () => fireEvent.pointerDown(b.editor.view.dom)]) {
      act(() => b.api.follow(peer));
      select(a, 6, 6);
      await flush();
      offscreen();
      pageScroll.length = 0;
      select(a, 8, 8);
      await flush();
      expect(pageScroll.length).toBeGreaterThan(0);
      act(() => void stop());
      pageScroll.length = 0;
      select(a, 3, 3);
      await flush();
      expect(pageScroll).toEqual([]);
    }
    act(() => b.api.follow(peer));
    act(() => a.unmount());
    await flush();
    expect(changes).toEqual([peer, null, peer, null, peer, null, peer, null]);
  });

  it("follow keeps the caret a fifth of the view from either edge: no scroll inside the band; leaving it, a third down", async () => {
    const { a, b } = await pair();
    const peer = a.awareness.clientID;
    select(a, 2, 2);
    await flush();
    let at = 300;
    const h = window.innerHeight;
    const caret = b.root.querySelector(`.os-caret[data-client="${peer}"]`) as HTMLElement;
    caret.getBoundingClientRect = () => ({ top: at - document.documentElement.scrollTop, bottom: at + 20 - document.documentElement.scrollTop }) as DOMRect;
    act(() => b.api.follow(peer));
    const move = async (to: number, pos: number) => {
      at = to;
      select(a, pos, pos);
      await flush();
    };
    pageScroll.length = 0;
    for (const [to, pos] of [[340, 3], [400, 4], [h * 0.8 - 21, 5]]) await move(to!, pos!);
    expect(pageScroll).toEqual([]);
    await move(758, 6);
    expect(pageScroll).toEqual([758 - h / 3]);
    const top = caret.getBoundingClientRect().top;
    expect([Math.round(top), top >= h / 5 && top + 20 <= h - h / 5]).toEqual([Math.round(h / 3), true]);
    await move(800, 7);
    expect(pageScroll).toHaveLength(1);
    act(() => b.api.follow(null));
  });

  it("'<name> is commenting': the range in their colour while the composer is open, gone when it closes or they leave", async () => {
    const sent: unknown[] = [];
    const { a, b } = await pair();
    select(a, 5, 8);
    act(() => a.api.setCommenting(true));
    await flush();
    const color = (a.awareness.getLocalState()!.user as { color: string }).color;
    const range = b.root.querySelector<HTMLElement>(".os-commenting")!;
    expect([range.textContent, range.getAttribute("style")]).toEqual(["two", bg(color)]);
    expect(b.root.querySelector(".os-commenting-label")!.textContent).toBe("Ada is commenting");
    expect(a.ydoc.getXmlFragment("default").toString()).not.toContain("commenting");
    act(() => a.api.setCommenting(false));
    await flush();
    expect(b.root.querySelector(".os-commenting, .os-commenting-label")).toBeNull();
    act(() => a.api.setCommenting(true));
    await flush();
    expect(b.root.querySelector(".os-commenting-label")).not.toBeNull();
    act(() => a.unmount());
    await flush();
    expect([b.root.querySelector(".os-commenting, .os-commenting-label"), sent]).toEqual([null, []]);
  });

  it("an agent holds a colour slot of its own and its labels say so: '<name> (agent)', '<name> (agent) is commenting'", async () => {
    const { a, b } = await pair();
    act(() => a.awareness.setLocalStateField("agent", { id: "0198a4c2-0000-7000-8000-00000000a9e7", name: "Scribe" }));
    select(a, 5, 8);
    act(() => a.api.setCommenting(true));
    await flush();
    expect(colorOf(a)).not.toBe(colorOf(b));
    const caret = b.root.querySelector(`.os-caret[data-client="${a.awareness.clientID}"]`) as HTMLElement;
    expect([caret.querySelector(".os-caret-label")!.textContent, b.root.querySelector(".os-commenting-label")!.textContent]).toEqual(["Scribe (agent)", "Scribe (agent) is commenting"]);
  });

  it("starting a comment from the editor publishes the range; nothing is published without a selection", async () => {
    const docA = new Y.Doc();
    prosemirrorJSONToYXmlFragment(pmSchema(), start, docA.getXmlFragment("default"));
    const sel = vi.fn();
    const a = await open("Ada", docA, { onCommentSelection: sel });
    act(() => a.api.setCommenting(true));
    expect(a.awareness.getLocalState()!.commenting ?? null).toBeNull();
    select(a, 5, 8);
    document.getSelection()!.selectAllChildren(a.editor.view.dom.querySelector("p")!);
    fireEvent.keyDown(a.editor.view.dom, { key: "µ", code: "KeyM", ctrlKey: true, altKey: true });
    expect([sel.mock.calls.length, a.awareness.getLocalState()!.commenting != null]).toEqual([1, true]);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
