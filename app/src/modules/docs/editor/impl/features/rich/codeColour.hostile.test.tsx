// @vitest-environment jsdom
// A highlighter whose spans carry hostile classes (the lazy module replaced): the live DOM keeps only scope classes.
import "../../../testing/setup";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import type { Editor } from "@tiptap/core";
import DocEditorImpl from "../../DocEditorImpl";
import { pmSchema } from "../../../../schema/pm";
import { COLOUR_CLASSES, highlightSettled, kickHighlighting } from "./codeHighlight";
import type { DocServices } from "../../../types";

vi.mock("./hljs", () => ({
  isReady: () => true,
  hasGrammar: () => true,
  ensure: async () => true,
  spans: () => [
    { from: 0, to: 2, cls: "hljs-keyword evil os-doc--full" },
    { from: 3, to: 5, cls: 'onmouseover=alert(1) hljs-string" style="position:fixed' },
    { from: 6, to: 8, cls: "javascript constructor __proto__ hljs-__proto__ hljs-title class_" },
  ],
}));

afterEach(cleanup);

it("an injected highlighter's hostile classes never reach the DOM; only scope classes do", async () => {
  const ydoc = new Y.Doc();
  const doc = { type: "doc", content: [{ type: "codeBlock", attrs: { blockId: "c1aaaaaaaa", language: "rust" }, content: [{ type: "text", text: "fn ab cd ef" }] }] };
  prosemirrorJSONToYXmlFragment(pmSchema(), doc, ydoc.getXmlFragment("default"));
  const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
  const services = { openLink: () => {} } as unknown as DocServices;
  const l = render(<DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />);
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  const pm = l.container.querySelector(".ProseMirror") as HTMLElement & { editor: Editor };
  kickHighlighting(pm.editor.view);
  await act(() => highlightSettled(pm.editor.view));
  const spans = [...pm.querySelectorAll("code span")].map((e) => [e.textContent, e.className]);
  expect(spans).toEqual([["fn", "hljs-keyword"], ["cd", "hljs-title class_"]]);
  const colour = [...pm.querySelectorAll("code span")];
  expect(colour.flatMap((e) => [...e.classList]).filter((c) => !COLOUR_CLASSES.has(c))).toEqual([]);
  expect(colour.filter((e) => [...e.attributes].some((a) => a.name !== "class"))).toEqual([]);
});
