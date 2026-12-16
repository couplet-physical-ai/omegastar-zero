// @vitest-environment jsdom
// A reader of a live doc (docs-app keeps the JSON object of every unchanged top-level block): only changed blocks
// re-render, nothing remounts on an insert above, and view state and the reader's selection survive remote edits.
import "../testing/setup";
import { createElement } from "react";
import { beforeAll, afterEach, describe, expect, it } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";
import { DocStatic } from "../DocStatic";
import { VIEWS } from "../views/registry";
import type { DocServices } from "../types";
import { loadEmbedView } from "../views/media";

type N = { type: string; attrs?: Record<string, unknown>; content?: N[]; text?: string };
const id = (prefix: string, i: number) => `${prefix}${String(i).padStart(8, "0")}`;
const para = (bid: string, text: string): N => ({ type: "paragraph", attrs: { blockId: bid }, content: [{ type: "text", text }] });
const panel = (i: number, text = `panel ${i}`): N => ({ type: "panel", attrs: { blockId: id("pn", i), kind: "info", emoji: null }, content: [para(id("pp", i), text)] });
const flush = async () => {
  for (let i = 0; i < 6; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const services = { openLink: () => {} } as unknown as DocServices;

const original = VIEWS.panel!.View;
afterEach(() => void (VIEWS.panel!.View = original));

/** Counts PanelView renders per blockId. */
function countPanels() {
  const renders = new Map<string, number>();
  const Counting: typeof original = (props) => {
    const bid = String((props.attrs as { blockId: string }).blockId);
    renders.set(bid, (renders.get(bid) ?? 0) + 1);
    return createElement(original, props);
  };
  VIEWS.panel!.View = Counting;
  const total = () => [...renders.values()].reduce((a, b) => a + b, 0);
  return { renders, total };
}

const blocks = (c: HTMLElement) => [...c.querySelector(".os-doc-body")!.children];


// Embeds paint a box-only shell until their lazy chunk is in; these compare the full view.
beforeAll(() => loadEmbedView(), 30000);
describe("keyed static rendering", () => {
  it("an edit to one block of 500 re-renders exactly that block", () => {
    const count = countPanels();
    const doc = { type: "doc", content: Array.from({ length: 500 }, (_, i) => panel(i)) };
    const r = render(<DocStatic doc={doc} width="narrow" services={services} />);
    expect(count.total()).toBe(500);
    const before = blocks(r.container);
    const content = [...doc.content];
    content[250] = panel(250, "edited");
    r.rerender(<DocStatic doc={{ type: "doc", content }} width="narrow" services={services} />);
    expect(count.total()).toBe(501);
    expect(count.renders.get(id("pn", 250))).toBe(2);
    const after = blocks(r.container);
    expect(after.every((el, i) => el === before[i])).toBe(true);
    expect(after[250]!.textContent).toContain("edited");
    r.unmount();
  });

  it("a block inserted at the top remounts none of the 500 below (DOM node identity) and renders no other block", () => {
    const count = countPanels();
    const doc = { type: "doc", content: Array.from({ length: 500 }, (_, i) => panel(i)) };
    const r = render(<DocStatic doc={doc} width="narrow" services={services} />);
    const before = blocks(r.container);
    r.rerender(<DocStatic doc={{ type: "doc", content: [para("newtop0001", "new"), ...doc.content] }} width="narrow" services={services} />);
    const after = blocks(r.container);
    expect(after).toHaveLength(501);
    expect(after.slice(1).every((el, i) => el === before[i])).toBe(true);
    expect(count.total()).toBe(500);
    r.unmount();
  });

  it("a highlight added in block N of 500 re-renders that block only, and remounts nothing", () => {
    const count = countPanels();
    const doc = { type: "doc", content: Array.from({ length: 500 }, (_, i) => panel(i)) };
    const r = render(<DocStatic doc={doc} width="narrow" services={services} highlights={[]} />);
    const before = blocks(r.container);
    const hl = [{ blockId: id("pp", 120), from: 0, to: 5, threadId: "t1" }];
    r.rerender(<DocStatic doc={doc} width="narrow" services={services} highlights={hl} />);
    expect(count.total()).toBe(501);
    expect(count.renders.get(id("pn", 120))).toBe(2);
    expect(blocks(r.container).every((el, i) => el === before[i])).toBe(true);
    expect(r.container.querySelector(".os-comment")?.textContent).toBe("panel");
    r.rerender(<DocStatic doc={doc} width="narrow" services={services} highlights={[...hl]} />);
    expect(count.total()).toBe(501);
    r.unmount();
  });

  it("a loaded embed and an open expand survive a remote edit above them and an edit inside the expand", async () => {
    const top = para("top0000001", "first");
    const expand = (text: string): N => ({ type: "expand", attrs: { blockId: "ex00000001", title: "Details" }, content: [para("exp0000001", text)] });
    const embed: N = { type: "embed", attrs: { blockId: "em00000001", provider: "youtube", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", height: null } };
    const ex = expand("hidden");
    const r = render(<DocStatic doc={{ type: "doc", content: [top, ex, embed] }} width="narrow" services={services} />);
    fireEvent.click(r.container.querySelector(".os-expand-toggle")!);
    fireEvent.click(r.container.querySelector(".os-embed-play")!);
    for (let i = 0; i < 50 && !r.container.querySelector("iframe"); i += 1) await flush();
    const iframe = r.container.querySelector("iframe")!;
    const expandEl = r.container.querySelector(".os-expand")!;
    expect(iframe).not.toBeNull();
    expect(expandEl.classList.contains("is-open")).toBe(true);

    r.rerender(<DocStatic doc={{ type: "doc", content: [para("ins0000001", "remote"), para("top0000001", "first, edited"), ex, embed] }} width="narrow" services={services} />);
    await flush();
    expect(r.container.querySelector("iframe")).toBe(iframe);
    expect(r.container.querySelector(".os-expand")).toBe(expandEl);
    expect(expandEl.classList.contains("is-open")).toBe(true);

    r.rerender(<DocStatic doc={{ type: "doc", content: [para("ins0000001", "remote"), para("top0000001", "first, edited"), expand("hidden, edited"), embed] }} width="narrow" services={services} />);
    await flush();
    expect(r.container.querySelector(".os-expand")).toBe(expandEl);
    expect(expandEl.classList.contains("is-open")).toBe(true);
    expect(expandEl.textContent).toContain("hidden, edited");
    expect(r.container.querySelector("iframe")).toBe(iframe);
    r.unmount();
  });

  it("the reader's text selection in block N survives an insert above", () => {
    const doc = { type: "doc", content: Array.from({ length: 20 }, (_, i) => para(id("sp", i), `paragraph number ${i}`)) };
    const r = render(<DocStatic doc={doc} width="narrow" services={services} />);
    const text = blocks(r.container)[10]!.firstChild!;
    document.getSelection()!.setBaseAndExtent(text, 2, text, 9);
    r.rerender(<DocStatic doc={{ type: "doc", content: [para("above00001", "above"), ...doc.content] }} width="narrow" services={services} />);
    const sel = document.getSelection()!;
    expect(sel.anchorNode).toBe(text);
    expect(text.isConnected).toBe(true);
    expect([sel.anchorOffset, sel.focusOffset, sel.toString()]).toEqual([2, 9, "ragraph"]);
    r.unmount();
  });

  it("duplicate or missing blockIds still render every block (position keys)", () => {
    const doc = { type: "doc", content: [para("dup0000001", "a"), para("dup0000001", "b"), { type: "paragraph", content: [{ type: "text", text: "c" }] }] };
    const r = render(<DocStatic doc={doc} width="narrow" services={services} />);
    expect(blocks(r.container).map((b) => b.textContent)).toEqual(["a", "b", "c"]);
    r.unmount();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
