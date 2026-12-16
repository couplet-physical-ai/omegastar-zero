// @vitest-environment jsdom
// Our keymaps decide on `key`, never keyCode alone: a "." with a navigation keyCode (IME, remote desktop, Copper's
// slow typing sends 46) reaches none of them; only ProseMirror's own captureKeyDown reads 46 as Delete.
import "../testing/setup";
import { afterEach, describe, expect, it } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import type { Editor } from "@tiptap/core";
import DocEditorImpl from "./DocEditorImpl";
import { pmSchema } from "../../schema/pm";
import type { DocServices } from "../types";

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
let cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.forEach((f) => f());
  cleanup = [];
});

const dot = (keyCode: number) => {
  const e = new KeyboardEvent("keydown", { key: ".", bubbles: true, cancelable: true });
  Object.defineProperty(e, "keyCode", { value: keyCode });
  Object.defineProperty(e, "which", { value: keyCode });
  return e;
};

describe("a '.' keydown is decided by key, not keyCode", () => {
  it("no editor keymap or plugin handles key '.' whatever its keyCode", async () => {
    const ydoc = new Y.Doc();
    const start = { type: "doc", content: [{ type: "paragraph", attrs: { blockId: "p1aaaaaaaa" }, content: [{ type: "text", text: "ab" }] }] };
    prosemirrorJSONToYXmlFragment(pmSchema(), start, ydoc.getXmlFragment("default"));
    const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
    const props = { ydoc, awareness: new Awareness(ydoc), pageId: "p", readOnly: false, visible: true, synced: true, user, width: "narrow" as const, services: { openLink: () => {} } as unknown as DocServices, toolbarEl: null, onMounted: () => {} };
    const r = render(<DocEditorImpl {...props} />);
    cleanup.push(() => r.unmount());
    await flush();
    const editor = (r.container.querySelector(".ProseMirror") as unknown as { editor: Editor }).editor;
    editor.commands.setTextSelection(2);
    const handled: string[] = [];
    for (const code of [46, 190, 0]) {
      for (const p of editor.view.state.plugins) {
        const h = p.props.handleKeyDown;
        if (h && h.call(p, editor.view, dot(code))) handled.push(`${code}:${(p as unknown as { key: string }).key}`);
      }
    }
    expect(handled).toEqual([]);
    expect(editor.state.doc.textContent).toBe("ab");
  });
});
