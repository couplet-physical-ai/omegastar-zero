// @vitest-environment jsdom
// The write lock (schema mismatch or view level) holds below React: no local path writes the shared doc while it is
// on, and a re-render never lifts it. An unknown element must survive every attempt (y-tiptap left it out of the
// ProseMirror doc, so any local write would diff it away).
import "../testing/setup";
import { afterEach, describe, expect, it } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import type { Editor } from "@tiptap/core";
import type { Transaction } from "@tiptap/pm/state";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import DocEditorImpl from "./DocEditorImpl";
import { pmSchema } from "../../schema/pm";
import type { DocServices } from "../types";

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const PEER = "peer";
const start = {
  type: "doc",
  content: [
    { type: "paragraph", attrs: { blockId: "p1aaaaaaaa" }, content: [{ type: "text", text: "one" }] },
    { type: "paragraph", attrs: { blockId: "p2aaaaaaaa" }, content: [{ type: "text", text: "two" }] },
  ],
};

let cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.forEach((f) => f());
  cleanup = [];
});

function mount(readOnly = false) {
  const ydoc = new Y.Doc();
  prosemirrorJSONToYXmlFragment(pmSchema(), start, ydoc.getXmlFragment("default"));
  const errors: string[] = [];
  const props = { ydoc, awareness: new Awareness(ydoc), pageId: "p", readOnly, visible: true, synced: true, user, width: "narrow" as const, services: { openLink: () => {} } as unknown as DocServices, toolbarEl: null, onMounted: () => {}, onSchemaMismatch: (e: Error) => errors.push(e.message) };
  const r = render(<DocEditorImpl {...props} />);
  cleanup.push(() => r.unmount());
  const editor = () => (r.container.querySelector(".ProseMirror") as unknown as { editor: Editor }).editor;
  let own = 0;
  ydoc.on("update", (_u: Uint8Array, origin: unknown) => void (origin !== PEER && (own += 1)));
  return { ydoc, r, props, errors, editor, writes: () => own };
}

/** A newer client writes an element this schema does not know. */
function injectUnknown(ydoc: Y.Doc) {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
  const el = new Y.XmlElement("futureWidget");
  el.setAttribute("blockId", "fw1aaaaaaa");
  peer.getXmlFragment("default").insert(1, [el]);
  act(() => Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(ydoc)), PEER));
}
const names = (ydoc: Y.Doc) => ydoc.getXmlFragment("default").toArray().map((x) => (x as Y.XmlElement).nodeName);

describe("write lock", () => {
  it("schema mismatch: no path writes while locked, even after re-renders", async () => {
    const m = mount();
    await flush();
    const ed = m.editor();
    ed.commands.focus("end");
    ed.view.dispatch(ed.state.tr.insertText("!"));
    await flush();
    injectUnknown(m.ydoc);
    await flush();
    expect(m.errors[0]).toBe("Unknown node type: futureWidget");
    const before = m.writes();
    const applied: { docChanged: boolean; ysync: boolean; scroll: boolean }[] = [];
    const record = ({ transaction: tr }: { transaction: Transaction }) =>
      applied.push({ docChanged: tr.docChanged, ysync: !!(tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean } | undefined)?.isChangeOrigin, scroll: tr.scrolledIntoView });

    // A plain re-render keeps the editor; a placeholder change rebuilds it (a fresh instance must lock too).
    m.r.rerender(<DocEditorImpl {...m.props} comments={[]} />);
    await flush();
    expect(m.editor()).toBe(ed);
    expect(ed.isEditable).toBe(false);
    m.r.rerender(<DocEditorImpl {...m.props} comments={[]} placeholder="rebuilt" />);
    await flush();
    const ed2 = m.editor();
    ed2.on("transaction", record);
    expect(m.r.container.querySelector(".ProseMirror")!.getAttribute("contenteditable")).toBe("false");
    expect(ed2.isEditable).toBe(false);

    // Focus scrolls the selection into view a frame later (the transaction jsdom used to throw on).
    act(() => void ed2.commands.focus("end"));
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    const attempts: [string, () => void][] = [
      ["typing", () => ed2.view.dispatch(ed2.state.tr.insertText("x", 2))],
      ["toolbar command", () => void ed2.commands.insertContentAt(2, "y")],
      ["paste", () => ed2.view.pasteHTML("<p>pasted <b>html</b></p>")],
      ["drop", () => {
        const e = new Event("drop", { bubbles: true, cancelable: true });
        Object.assign(e, { clientX: 1, clientY: 1, dataTransfer: { types: ["text/html"], getData: (t: string) => (t === "text/html" ? "<p>dropped</p>" : ""), files: [] } });
        ed2.view.dom.dispatchEvent(e);
      }],
      ["undo", () => void ed2.commands.undo()],
      ["Mod-z", () => void ed2.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, metaKey: true, bubbles: true }))],
      ["redo", () => void ed2.commands.redo()],
      ["set content", () => void ed2.commands.setContent("<p>replaced</p>")],
    ];
    for (const [what, attempt] of attempts) {
      act(attempt);
      await flush();
      expect(names(m.ydoc), what).toEqual(["paragraph", "futureWidget", "paragraph"]);
      expect(m.writes() - before, what).toBe(0);
    }
    expect(m.ydoc.getXmlFragment("default").toJSON()).toContain("two!");
    // What did pass while locked: selection/scroll-only transactions and y-sync's own, never a local doc change.
    expect(applied.filter((t) => t.docChanged && !t.ysync)).toEqual([]);
    expect(applied.some((t) => t.scroll && !t.docChanged)).toBe(true);
  });

  it("schema mismatch: a peer's edits made during the lock are never reverted when the element goes away", async () => {
    const m = mount();
    await flush();
    injectUnknown(m.ydoc);
    await flush();
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(m.ydoc));
    const two = peer.getXmlFragment("default").get(2) as Y.XmlElement;
    (two.get(0) as Y.XmlText).insert(3, " (peer edit)");
    peer.getXmlFragment("default").delete(1, 1);
    act(() => Y.applyUpdate(m.ydoc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(m.ydoc)), PEER));
    await flush();
    m.r.rerender(<DocEditorImpl {...m.props} comments={[]} />);
    await flush();
    const ed = m.editor();
    act(() => {
      ed.commands.focus("end");
      ed.view.dispatch(ed.state.tr.insertText("typed"));
    });
    await flush();
    expect(m.ydoc.getXmlFragment("default").toJSON()).toContain("two (peer edit)");
    expect(m.writes()).toBe(0);
  });

  it("view level: a re-render never makes the editor editable, not for a frame", async () => {
    const m = mount(true);
    await flush();
    const pm = m.r.container.querySelector(".ProseMirror")!;
    const seen: (string | null)[] = [];
    const mo = new MutationObserver(() => seen.push(pm.getAttribute("contenteditable")));
    mo.observe(pm, { attributes: true, attributeFilter: ["contenteditable"] });
    for (let i = 0; i < 5; i += 1) m.r.rerender(<DocEditorImpl {...m.props} placeholder={`p${i}`} />);
    await flush();
    mo.disconnect();
    expect(seen.filter((v) => v !== "false")).toEqual([]);
    expect(pm.getAttribute("contenteditable")).toBe("false");
    const ed = m.editor();
    act(() => ed.view.dispatch(ed.state.tr.insertText("x", 2)));
    act(() => {
      ed.commands.setTextSelection({ from: 1, to: 4 });
      ed.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, metaKey: true, bubbles: true }));
    });
    await flush();
    expect(m.writes()).toBe(0);
    expect(m.ydoc.getXmlFragment("default").toJSON()).not.toContain("<bold>");
  });

  it("edit → view → edit (4409 both ways): locked meanwhile, and the person's own undo history comes back", async () => {
    const m = mount(false);
    await flush();
    const ed0 = m.editor();
    act(() => {
      ed0.commands.focus("end");
      ed0.view.dispatch(ed0.state.tr.insertText(" mine"));
    });
    await flush();
    const own = m.writes();
    m.r.rerender(<DocEditorImpl {...m.props} readOnly />);
    await flush();
    act(() => void ed0.commands.undo());
    act(() => void ed0.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, metaKey: true, bubbles: true })));
    await flush();
    expect(m.writes()).toBe(own);
    m.r.rerender(<DocEditorImpl {...m.props} readOnly={false} />);
    await flush();
    act(() => void ed0.commands.undo());
    await flush();
    expect(m.ydoc.getXmlFragment("default").toJSON()).not.toContain("mine");
    expect(m.writes()).toBe(own + 1);
  });

  it("edit → view (a 4409 downgrade): locks at once; view → edit unlocks", async () => {
    const m = mount(false);
    await flush();
    m.r.rerender(<DocEditorImpl {...m.props} readOnly />);
    await flush();
    const ed = m.editor();
    act(() => ed.view.dispatch(ed.state.tr.insertText("x", 2)));
    await flush();
    expect(m.writes()).toBe(0);
    m.r.rerender(<DocEditorImpl {...m.props} readOnly={false} />);
    await flush();
    act(() => ed.view.dispatch(ed.state.tr.insertText("x", 2)));
    await flush();
    expect(m.writes()).toBeGreaterThan(0);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
