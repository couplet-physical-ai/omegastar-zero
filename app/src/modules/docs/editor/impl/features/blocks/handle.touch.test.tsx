// @vitest-environment jsdom
// Touch screens have no hover: a tap into a block shows its handle and a tap on the grip opens the block menu.
import "../../../testing/setup";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import type { EditorView } from "@tiptap/pm/view";
import DocEditorImpl from "../../DocEditorImpl";
import { pmSchema } from "../../../../schema/pm";
import type { DocServices } from "../../../types";

const doc = { type: "doc", content: [{ type: "paragraph", attrs: { blockId: "p1aaaaaaaa" }, content: [{ type: "text", text: "hello" }] }] };
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const wait = (ms: number) => act(async () => new Promise((r) => setTimeout(r, ms)));
async function until(ok: () => boolean, ms = 8000) {
  for (const end = Date.now() + ms; !ok() && Date.now() < end; ) await wait(25);
  return ok();
}
function touch(type: string, target: EventTarget) {
  const e = new MouseEvent(type, { bubbles: true, button: 0, clientX: 120, clientY: 12 });
  Object.defineProperty(e, "pointerType", { value: "touch" });
  act(() => void target.dispatchEvent(e));
}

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
  view.dom.getBoundingClientRect = () => new DOMRect(0, 0, 800, 400);
  view.posAtCoords = () => ({ pos: 3, inside: 0, affinity: 0 });
  return view;
}

describe("block handle on touch", { timeout: 30000 }, () => {
  beforeAll(async () => void (await import("./Handle")), 30000);

  it("a tap shows the handle, the finger lifting keeps it, and tapping the grip opens the block menu", async () => {
    const view = await mount();
    const p = view.dom.querySelector("p")!;
    touch("pointermove", p);
    await wait(50);
    expect(document.querySelector(".os-blk-handle")).toBeNull();
    let tries = 0;
    const shown = await until(() => {
      if (tries++ % 8 === 0) touch("pointerup", p);
      return !!document.querySelector(".os-blk-handle");
    });
    expect(shown).toBe(true);
    touch("pointerleave", document.querySelector(".os-doc") ?? p);
    await wait(50);
    const grip = document.querySelector<HTMLButtonElement>(".os-blk-grip");
    expect(grip).not.toBeNull();
    act(() => grip!.click());
    expect(await until(() => !!document.querySelector(".os-blk-menu"))).toBe(true);
  });
});
