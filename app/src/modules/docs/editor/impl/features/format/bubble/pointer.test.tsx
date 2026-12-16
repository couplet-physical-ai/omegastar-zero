// @vitest-environment jsdom
// B1: after a mouse selection the pointer rests on the block, so the block handle is up; the bubble must still show.
// Real components: the handle appears from pointer moves, the selection ends with a pointer up.
import "../../../../testing/setup";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import DocEditorImpl from "../../../DocEditorImpl";
import { Popover } from "../../../../ui/Popover";
import { pmSchema } from "../../../../../schema/pm";
import type { DocServices } from "../../../../types";

const doc = {
  type: "doc",
  content: [
    { type: "paragraph", attrs: { blockId: "p1aaaaaaaa" }, content: [{ type: "text", text: "hello brave new world" }] },
    { type: "paragraph", attrs: { blockId: "p2aaaaaaaa" }, content: [{ type: "text", text: "second line" }] },
  ],
};
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const wait = (ms: number) => act(async () => new Promise((r) => setTimeout(r, ms)));
async function until(ok: () => boolean, ms = 12000) {
  for (const end = Date.now() + ms; !ok() && Date.now() < end; ) await wait(25);
  return ok();
}
const pointer = (type: string, target: EventTarget, x = 120, y = 12) =>
  act(() => void target.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y })));

let unmount: (() => void) | null = null;
afterEach(() => {
  unmount?.();
  unmount = null;
});

async function mount() {
  const ydoc = new Y.Doc();
  prosemirrorJSONToYXmlFragment(pmSchema(), doc, ydoc.getXmlFragment("default"));
  const services = { linkToBlock: (id: string) => `https://x/d/p#b-${id}` } as unknown as DocServices;
  const r = render(
    <DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />,
  );
  unmount = () => r.unmount();
  await until(() => !!r.container.querySelector<HTMLElement & { editor?: unknown }>(".ProseMirror")?.editor);
  const view = (r.container.querySelector(".ProseMirror") as unknown as { editor: { view: EditorView } }).editor.view;
  // jsdom has no layout: the page is 800×400 and every point is in the first paragraph.
  view.dom.getBoundingClientRect = () => new DOMRect(0, 0, 800, 400);
  view.posAtCoords = () => ({ pos: 3, inside: 0, affinity: 0 });
  view.hasFocus = () => true;
  return { r, view };
}

/** Moves the pointer over the first block until the (lazy) block handle is up, as after any mouse selection. */
async function handleUp(view: EditorView) {
  const p = view.dom.querySelector("p")!;
  return until(() => {
    pointer("pointermove", p);
    return !!document.querySelector(".os-blk-handle");
  });
}

/** A mouse selection: down, the selection grows, up; the pointer stays on the block. */
async function mouseSelect(view: EditorView, from: number, to: number) {
  pointer("pointerdown", view.dom);
  act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to))));
  pointer("pointermove", view.dom.querySelector("p")!, 200, 12);
  pointer("pointerup", window);
}

describe("selection bubble after a mouse selection", { timeout: 30000 }, () => {
  beforeAll(async () => void (await Promise.all([import("../overlay"), import("../../blocks/Handle")])), 30000);

  it("shows while the pointer rests on the block (block handle up)", async () => {
    const { view } = await mount();
    expect(await handleUp(view)).toBe(true);
    let tick = 0;
    const shown = await until(() => {
      if (tick++ % 40 === 0) void mouseSelect(view, 7, 12);
      return !!document.querySelector(".os-fmt-bubblepop");
    });
    expect(document.querySelector(".os-blk-handle")).not.toBeNull();
    expect(shown).toBe(true);
  });

  it("steps aside only for a popover the reader opened, never for bars", async () => {
    const { r, view } = await mount();
    await mouseSelect(view, 7, 12);
    expect(await until(() => !!document.querySelector(".os-fmt-bubblepop"))).toBe(true);
    const anchor = () => new DOMRect(0, 0, 10, 10);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const bars = render(<Popover open anchor={anchor} bar className="os-tbl-bar">bar</Popover>, { container: host });
    await mouseSelect(view, 7, 13);
    expect(await until(() => !!document.querySelector(".os-fmt-bubblepop"))).toBe(true);
    bars.rerender(<Popover open anchor={anchor} className="os-test-menu">menu</Popover>);
    await mouseSelect(view, 7, 12);
    await wait(150);
    expect(document.querySelector(".os-fmt-bubblepop")).toBeNull();
    bars.unmount();
    host.remove();
    r.unmount();
    unmount = null;
  });
});
