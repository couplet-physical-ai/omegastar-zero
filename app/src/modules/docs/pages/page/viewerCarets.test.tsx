// @vitest-environment jsdom
// A view-level reader (no editor) sees other people's carets and selections: awareness cursors (Yjs relative
// positions) mapped onto the static DOM, labelled and coloured as in the editor, redrawn on real changes only.

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import { DocStatic } from "../../editor/static";
import { LiveStatic } from "./LiveStatic";
import { caretOf, domPoint, placeOf } from "./viewerCarets";
import { releaseAllLiveDocs } from "../../data/liveDoc";
import { inkOn } from "../../editor/impl/carets";
import { ROOM_COLORS, viewColors } from "../../editor/impl/roomView";
import type { DocEditorApi } from "../../shell/editorApi";

function para(id: string, ...parts: (string | Y.XmlElement)[]): Y.XmlElement {
  const el = new Y.XmlElement("paragraph");
  el.setAttribute("blockId", id);
  el.insert(0, parts.map((p) => (typeof p === "string" ? new Y.XmlText(p) : p)));
  return el;
}

function mention(): Y.XmlElement {
  const m = new Y.XmlElement("mention");
  m.setAttribute("id", "0190a000-0000-7000-8000-0000000004dd");
  m.setAttribute("label", "Grace");
  return m;
}

/** "Hello " @Grace " world" | "Second line" | an empty paragraph. */
function page() {
  const d = new Y.Doc();
  d.getXmlFragment("default").insert(0, [para("p1aaaaaa", "Hello ", mention(), " world"), para("p2aaaaaa", "Second line"), para("p3aaaaaa")]);
  const p1 = d.getXmlFragment("default").get(0) as Y.XmlElement;
  const p2 = d.getXmlFragment("default").get(1) as Y.XmlElement;
  const p3 = d.getXmlFragment("default").get(2) as Y.XmlElement;
  return { d, p1, p2, p3 };
}

const rel = (t: Y.AbstractType<any>, i: number) => Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(t, i));
// Real DOMRects (sides are getters, as in a browser), so code that copies a rect's fields the wrong way fails here.
const box = (left: number, top: number, width: number, height = 18) => new DOMRect(left, top, width, height);

let rects: { clientRects?: unknown; bounding?: unknown };
beforeEach(() => {
  rects = { clientRects: Range.prototype.getClientRects, bounding: Range.prototype.getBoundingClientRect };
  Range.prototype.getClientRects = function (this: Range) {
    // A caret's box moves with its offset, so "the same place" is checkable.
    return (this.collapsed ? [box(30 + 7 * this.startOffset, 40, 0)] : [box(30, 40, 50), box(0, 58, 20)]) as unknown as DOMRectList;
  };
  Range.prototype.getBoundingClientRect = () => box(30, 40, 0);
});
afterEach(() => {
  Range.prototype.getClientRects = rects.clientRects as Range["getClientRects"];
  Range.prototype.getBoundingClientRect = rects.bounding as Range["getBoundingClientRect"];
  cleanup();
  releaseAllLiveDocs();
});

const frame = () => act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));

/** Another window in the room: its awareness state reaches `aw` as an update. */
function peer(aw: Awareness, state: Record<string, unknown>) {
  const theirs = new Awareness(new Y.Doc());
  for (const [k, v] of Object.entries(state)) theirs.setLocalStateField(k, v);
  const send = () => applyAwarenessUpdate(aw, encodeAwarenessUpdate(theirs, [theirs.clientID]), "room");
  act(send);
  return {
    client: theirs.clientID,
    set(k: string, v: unknown) {
      theirs.setLocalStateField(k, v);
      act(send);
    },
    leave: () => act(() => removeAwarenessStates(aw, [theirs.clientID], "room")),
  };
}

describe("viewer carets: positions", () => {
  it("a cursor end names its textblock and place (characters and inline nodes count 1); garbage is nothing", () => {
    const { d, p1, p2, p3 } = page();
    expect(placeOf(d, rel(p1.get(0) as Y.XmlText, 3))).toEqual({ blockId: "p1aaaaaa", offset: 3 });
    expect(placeOf(d, rel(p1.get(2) as Y.XmlText, 2))).toEqual({ blockId: "p1aaaaaa", offset: 9 });
    expect(placeOf(d, rel(p1, 2))).toEqual({ blockId: "p1aaaaaa", offset: 7 });
    expect(placeOf(d, rel(p2.get(0) as Y.XmlText, 11))).toEqual({ blockId: "p2aaaaaa", offset: 11 });
    expect(placeOf(d, rel(p3, 0))).toEqual({ blockId: "p3aaaaaa", offset: 0 });
    expect(placeOf(d, rel(d.getXmlFragment("default"), 1))).toBeNull();
    expect(placeOf(d, { nonsense: true })).toBeNull();
    expect(placeOf(d, null)).toBeNull();
  });

  it("a place maps onto the static DOM: text by characters, a mention chip as one, past the end at the end", () => {
    const { d } = page();
    render(<LiveStatic Static={DocStatic} ydoc={d} synced visible initial={null} base={{ width: "narrow" }} />);
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
    const at = (blockId: string, offset: number) => {
      const p = domPoint(document, { blockId, offset })!;
      return [p[0].nodeType === Node.TEXT_NODE ? p[0].textContent : (p[0] as Element).tagName, p[1]];
    };
    expect(at("p1aaaaaa", 3)).toEqual(["Hello ", 3]);
    expect(at("p1aaaaaa", 6)).toEqual(["Hello ", 6]);
    expect(at("p1aaaaaa", 7)).toEqual([" world", 0]);
    expect(at("p1aaaaaa", 9)).toEqual([" world", 2]);
    expect(at("p2aaaaaa", 99)).toEqual(["P", 1]);
    expect(at("p3aaaaaa", 0)[0]).toBe("P");
    expect(domPoint(document, { blockId: "gone0000", offset: 0 })).toBeNull();
  });
});

describe("viewer carets: drawn for a reader", () => {
  it("others' carets and selections, by name and colour; not this window's; a move shows the name; gone when they leave", async () => {
    const { d, p1, p2 } = page();
    const aw = new Awareness(d);
    aw.setLocalStateField("cursor", { anchor: rel(p2.get(0) as Y.XmlText, 0), head: rel(p2.get(0) as Y.XmlText, 2) });
    const ada = peer(aw, { user: { id: "a", name: "Ada Lovelace", color: "#2b8a3e", colorAt: 7 }, cursor: { anchor: rel(p1.get(0) as Y.XmlText, 0), head: rel(p1.get(2) as Y.XmlText, 3) } });
    const bot = peer(aw, { user: { id: "g", name: "Grace", color: "#2b8a3e" }, agent: { id: "x", name: "Scribe" }, cursor: { anchor: rel(p2.get(0) as Y.XmlText, 4), head: rel(p2.get(0) as Y.XmlText, 4) } });
    peer(aw, { user: { id: "r", name: "Reader", color: "#9c36b5" } });
    render(<LiveStatic Static={DocStatic} ydoc={d} synced visible initial={null} base={{ width: "narrow" }} awareness={aw} />);
    await frame();
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
    const carets = () => [...document.querySelectorAll<HTMLElement>(".dx-carets .dx-vcaret")];
    const names = () => carets().map((c) => c.textContent);
    expect(names()).toEqual(["Ada Lovelace", "Scribe (agent)"]);
    expect(carets()[0]!.style.getPropertyValue("--caret")).toBe("#2b8a3e");
    expect(carets()[0]!.style.getPropertyValue("--caret-ink")).toBe(inkOn("#2b8a3e"));
    // The agent claimed no room colour: the room rule from this window's view (as the editor draws it), not its own.
    const view = viewColors(aw.getStates(), aw.clientID).get(bot.client);
    expect(carets()[1]!.style.getPropertyValue("--caret")).toBe(view);
    expect(ROOM_COLORS.filter((c) => c !== "#2b8a3e")).toContain(view);
    // Ada's selection (two line boxes, her colour at 20%); the agent's caret has none.
    const sel = [...document.querySelectorAll<HTMLElement>(".dx-carets .dx-vsel")];
    expect(sel).toHaveLength(2);
    expect(sel[0]!.style.backgroundColor).toBe("rgba(43, 138, 62, 0.2)");
    // Nobody moved since this window came: names stay hidden until someone acts.
    expect(carets().some((c) => c.hasAttribute("data-active"))).toBe(false);
    ada.set("cursor", { anchor: rel(p2.get(0) as Y.XmlText, 1), head: rel(p2.get(0) as Y.XmlText, 1) });
    await frame();
    expect(carets().filter((c) => c.hasAttribute("data-active")).map((c) => c.textContent)).toEqual(["Ada Lovelace"]);
    expect(document.querySelectorAll(".dx-carets .dx-vsel")).toHaveLength(0);
    // An edit above re-places them with the text (the place follows the Y relative position).
    act(() => (p2.get(0) as Y.XmlText).insert(0, ">> "));
    await frame();
    expect(names()).toEqual(["Ada Lovelace", "Scribe (agent)"]);
    bot.leave();
    await frame();
    expect(names()).toEqual(["Ada Lovelace"]);
    ada.set("cursor", null);
    await frame();
    expect(carets()).toHaveLength(0);
  });

  it("an editor that lost focus keeps its caret where it was, dimmed and unlabelled (no selection band); gone only when they leave", async () => {
    const { d, p1 } = page();
    const aw = new Awareness(d);
    const t = p1.get(0) as Y.XmlText;
    const ada = peer(aw, { user: { id: "a", name: "Ada", color: "#2b8a3e" }, cursor: { anchor: rel(t, 1), head: rel(t, 4) } });
    render(<LiveStatic Static={DocStatic} ydoc={d} synced visible initial={null} base={{ width: "narrow" }} awareness={aw} />);
    await frame();
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
    const caret = () => document.querySelector<HTMLElement>(".dx-carets .dx-vcaret");
    const placed = () => `${caret()?.style.left} ${caret()?.style.top}`;
    expect(caret()?.hasAttribute("data-dim")).toBe(false);
    const where = placed();
    expect(where).toBe(`${30 + 7 * 4}px 40px`);
    // y-tiptap on focusout: cursor null, the last selection kept with focused: false.
    ada.set("lastSelection", { default: { anchor: rel(t, 1), head: rel(t, 4), time: Date.now(), focused: false } });
    ada.set("cursor", null);
    await frame();
    expect(caret()?.hasAttribute("data-dim")).toBe(true);
    expect(caret()?.hasAttribute("data-active")).toBe(false);
    expect(caret()?.dataset.client).toBe(String(ada.client));
    expect(placed()).toBe(where);
    expect(document.querySelectorAll(".dx-carets .dx-vsel")).toHaveLength(0);
    expect(caretOf({ lastSelection: { default: { head: rel(t, 4), focused: true } } })).toBeNull();
    // Back in the text: drawn as before.
    ada.set("cursor", { anchor: rel(t, 4), head: rel(t, 4) });
    await frame();
    expect(caret()?.hasAttribute("data-dim")).toBe(false);
    ada.set("cursor", null);
    ada.leave();
    await frame();
    expect(caret()).toBeNull();
  });

  it("a reader jumps to and follows a caret: kept in view as it moves; its own scrolling or the person leaving stops it", async () => {
    const { d, p1, p2 } = page();
    const aw = new Awareness(d);
    const t = p2.get(0) as Y.XmlText;
    const ada = peer(aw, { user: { id: "a", name: "Ada", color: "#2b8a3e", colorAt: 1 }, cursor: { anchor: rel(t, 2), head: rel(t, 2) } });
    let api: DocEditorApi | null = null;
    const follows: (number | null)[] = [];
    render(<LiveStatic Static={DocStatic} ydoc={d} synced visible initial={null} base={{ width: "narrow" }} awareness={aw} onReady={(a) => (api = a)} onFollowChange={(c) => follows.push(c)} />);
    await frame();
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    expect(api!.jumpTo(ada.client)).toBe(true);
    expect(scrolled.mock.contexts.at(-1)).toBe(document.querySelector(`.dx-vcaret[data-client="${ada.client}"]`));
    expect(api!.jumpTo(424242)).toBe(false);
    api!.follow(ada.client);
    expect(follows).toEqual([ada.client]);
    // jsdom lays nothing out (every caret at the top edge, outside the band): each move scrolls the window.
    const root = document.documentElement;
    const moved = vi.fn();
    Object.defineProperty(root, "scrollTop", { configurable: true, get: () => 0, set: moved });
    ada.set("cursor", { anchor: rel(p1.get(0) as Y.XmlText, 1), head: rel(p1.get(0) as Y.XmlText, 1) });
    await frame();
    expect(moved).toHaveBeenCalled();
    // This reader scrolls on its own: following stops (and says so).
    act(() => void window.dispatchEvent(new WheelEvent("wheel")));
    expect(follows).toEqual([ada.client, null]);
    moved.mockClear();
    ada.set("cursor", { anchor: rel(t, 3), head: rel(t, 3) });
    await frame();
    expect(moved).not.toHaveBeenCalled();
    delete (root as unknown as Record<string, unknown>).scrollTop;
    // Following again; they leave: it stops.
    api!.follow(ada.client);
    ada.leave();
    await frame();
    expect(follows).toEqual([ada.client, null, ada.client, null]);
  });

  it("following someone typing down past the fold keeps their caret inside the band (a fifth from each edge), scrolling only when it leaves", async () => {
    // A tiny layout: block i of 100 sits at 30 * i on the page; the window scrolls by documentElement.scrollTop.
    const d = new Y.Doc();
    d.getXmlFragment("default").insert(0, Array.from({ length: 100 }, (_, i) => para(`p${String(i).padStart(7, "0")}`, `Line ${i}`)));
    const at = (i: number) => (d.getXmlFragment("default").get(i) as Y.XmlElement).get(0) as Y.XmlText;
    let scrollTop = 0;
    const scrolls: number[] = [];
    const root = document.documentElement;
    // oxlint-disable-next-line eslint/no-setter-return -- a test stub's setter, as in the Folio source
    Object.defineProperty(root, "scrollTop", { configurable: true, get: () => scrollTop, set: (v: number) => void scrolls.push((scrollTop = v)) });
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
    const blockTop = (n: Node) => {
      const b = (n instanceof Element ? n : n.parentElement)!.closest("[data-block-id]")!;
      return 30 * [...b.parentElement!.children].indexOf(b);
    };
    Range.prototype.getClientRects = function (this: Range) {
      return [new DOMRect(30, blockTop(this.startContainer) - scrollTop, 0, 18)] as unknown as DOMRectList;
    };
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("dx-carets")) return new DOMRect(0, -scrollTop, 600, 0);
      if (this.classList.contains("dx-vcaret")) return new DOMRect(30, parseFloat(this.style.top) - scrollTop, 0, 18);
      return new DOMRect(0, 0, 0, 0);
    });
    Element.prototype.scrollIntoView = () => {};
    const aw = new Awareness(d);
    const cyd = peer(aw, { user: { id: "c", name: "Cyd", color: "#2b8a3e", colorAt: 1 }, cursor: { anchor: rel(at(10), 0), head: rel(at(10), 0) } });
    let api: DocEditorApi | null = null;
    render(<LiveStatic Static={DocStatic} ydoc={d} synced visible initial={null} base={{ width: "narrow" }} awareness={aw} onReady={(a) => (api = a)} />);
    await frame();
    api!.follow(cyd.client);
    const h = innerHeight;
    const onScreen = () => parseFloat(document.querySelector<HTMLElement>(".dx-vcaret")!.style.top) - scrollTop;
    const moveTo = async (i: number) => {
      cyd.set("cursor", { anchor: rel(at(i), 2), head: rel(at(i), 2) });
      await frame();
    };
    // Down past the fold: brought to a third from the top, then left alone while it stays in the band.
    for (const i of [40, 42, 45, 48, 60, 75, 90]) {
      const before = scrolls.length;
      const was = 30 * i - scrollTop;
      await moveTo(i);
      expect(onScreen()).toBeGreaterThanOrEqual(h / 5);
      expect(onScreen() + 18).toBeLessThanOrEqual(h - h / 5);
      const inBand = was >= h / 5 && was + 18 <= h - h / 5;
      expect(scrolls.length - before).toBe(inBand ? 0 : 1);
      if (!inBand) expect(onScreen()).toBeCloseTo(h / 3, 0);
    }
    // Back up above the band: the same third.
    await moveTo(20);
    expect(onScreen()).toBeCloseTo(h / 3, 0);
    rect.mockRestore();
    delete (root as unknown as Record<string, unknown>).scrollTop;
  });

  it("a cursor in text not drawn (a block this reader has not got) draws nothing, and the layer is hidden from readers", async () => {
    const { d } = page();
    const other = page();
    const aw = new Awareness(d);
    peer(aw, { user: { id: "a", name: "Ada", color: "#2b8a3e" }, cursor: { anchor: rel(other.p1, 0), head: rel(other.p1, 0) } });
    render(<LiveStatic Static={DocStatic} ydoc={d} synced visible initial={null} base={{ width: "narrow" }} awareness={aw} />);
    await frame();
    const layer = document.querySelector(".dx-carets")!;
    expect(layer.getAttribute("aria-hidden")).toBe("true");
    expect(layer.children).toHaveLength(0);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
