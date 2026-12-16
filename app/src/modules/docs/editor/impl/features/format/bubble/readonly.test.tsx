// @vitest-environment jsdom
// Comment-level readers (read-only + onCommentSelection) get a bubble with only Comment and Copy link.
import "../../../../testing/setup";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import DocEditorImpl from "../../../DocEditorImpl";
import { pmSchema } from "../../../../../schema/pm";
import type { CommentSelection, DocServices } from "../../../../types";

// Copper screenshots do not paint selections, so the anchor geometry is proven here: the bubble sits on the
// rect of exactly the selected range (posToDOMRect(from, to)), centred above it.
const rects: [number, number][] = [];
vi.mock("@tiptap/core", async (orig) => {
  const real = await orig<typeof import("@tiptap/core")>();
  return {
    ...real,
    posToDOMRect: (_v: unknown, from: number, to: number) => {
      rects.push([from, to]);
      return new DOMRect(300, 400, 120, 20);
    },
  };
});

const doc = { type: "doc", content: [{ type: "paragraph", attrs: { blockId: "p1aaaaaaaa" }, content: [{ type: "text", text: "hello brave new world" }] }] };
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const wait = (ms: number) => act(async () => new Promise((r) => setTimeout(r, ms)));
async function until(ok: () => boolean, ms = 12000) {
  for (const end = Date.now() + ms; !ok() && Date.now() < end; ) await wait(25);
}

async function mount(readOnly: boolean, comment: boolean) {
  const ydoc = new Y.Doc();
  prosemirrorJSONToYXmlFragment(pmSchema(), doc, ydoc.getXmlFragment("default"));
  const sent: CommentSelection[] = [];
  const services = { linkToBlock: (id: string) => `https://x/d/p#b-${id}` } as unknown as DocServices;
  const r = render(
    <DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={readOnly} visible synced user={user} width="narrow" services={services}
      toolbarEl={null} onMounted={() => {}} onCommentSelection={comment ? (s) => void sent.push(s) : undefined} />,
  );
  await until(() => !!r.container.querySelector<HTMLElement & { editor?: unknown }>(".ProseMirror")?.editor);
  const view = (r.container.querySelector(".ProseMirror") as unknown as { editor: { view: EditorView } }).editor.view;
  const select = (a: number, b: number) => act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, a, b))));
  // The bubble's feature chunk loads lazily (seconds on a loaded box); reselect until it is listening.
  let tick = 0;
  await until(() => {
    if (tick++ % 60 === 0) {
      select(1, 1);
      select(7, 12);
    }
    return !!document.querySelector(".os-fmt-bubble button");
  }, comment ? 12000 : 600);
  const bar = document.querySelector<HTMLElement>(".os-fmt-bubble");
  const labels = bar ? [...bar.querySelectorAll("button")].map((b) => b.getAttribute("aria-label")) : null;
  return { r, bar, labels, sent };
}

// Mounts the whole lazy editor: on a loaded box that alone can take seconds.
describe("selection bubble for read-only callers", { timeout: 30000 }, () => {
  beforeAll(async () => void (await import("../overlay")), 30000);

  it("comment level: only Comment and Copy link to block; Comment sends the selection", async () => {
    const { r, bar, labels, sent } = await mount(true, true);
    expect(labels).toEqual(["Comment", "Copy link to block"]);
    act(() => bar!.querySelector<HTMLButtonElement>('button[aria-label="Comment"]')!.click());
    expect(sent.map((s) => s.text)).toEqual(["brave"]);
    r.unmount();
  });

  it("anchors on the selected range's rect, centred above it", async () => {
    rects.length = 0;
    const html = document.documentElement;
    Object.defineProperty(html, "clientWidth", { value: 1200, configurable: true });
    Object.defineProperty(html, "clientHeight", { value: 900, configurable: true });
    const { r, bar } = await mount(true, true);
    expect(rects.at(-1)).toEqual([7, 12]);
    const pop = bar!.closest<HTMLElement>(".os-pop")!;
    const w = pop.getBoundingClientRect().width;
    expect(parseFloat(pop.style.left)).toBeCloseTo(300 + 60 - w / 2, 0);
    expect(parseFloat(pop.style.top)).toBeLessThanOrEqual(400 - 8);
    r.unmount();
    delete (html as unknown as Record<string, unknown>).clientWidth;
    delete (html as unknown as Record<string, unknown>).clientHeight;
  });

  it("Mod-Alt-M starts the comment and dismisses the bubble for that selection (one Escape is left for the composer)", async () => {
    const { r, bar, sent } = await mount(true, true);
    expect(bar).not.toBeNull();
    const text = r.container.querySelector(".ProseMirror p")!.firstChild!;
    getSelection()!.setBaseAndExtent(text, 6, text, 11);
    let escapeClaimed = false;
    const onEsc = (e: KeyboardEvent) => void (e.key === "Escape" && (escapeClaimed = e.defaultPrevented));
    window.addEventListener("keydown", onEsc);
    act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyM", key: "m", ctrlKey: true, metaKey: true, altKey: true, bubbles: true })));
    expect(sent.map((s) => s.text)).toEqual(["brave"]);
    await wait(200);
    expect(document.querySelector(".os-fmt-bubble")).toBeNull();
    act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    window.removeEventListener("keydown", onEsc);
    expect(escapeClaimed).toBe(false);
    r.unmount();
  });

  it("view level (no comment callback): no bubble", async () => {
    const { r, bar } = await mount(true, false);
    expect(bar).toBeNull();
    r.unmount();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
