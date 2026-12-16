// @vitest-environment jsdom
// Highlighting starts on an idle timer after first paint: if the editor goes first (unmounted, or destroyed under a
// still-mounted overlay), the timer neither dispatches nor throws; kickHighlighting leaves a destroyed view alone.
import "../../../testing/setup";
import { afterEach, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { Editor } from "@tiptap/core";
import { EditorView } from "@tiptap/pm/view";
import DocEditorImpl from "../../DocEditorImpl";
import { pmSchema } from "../../../../schema/pm";
import { buildExtensions } from "../../extensions";
import { RichCommands } from "./commands";
import { CodeHighlight, codeHighlightKey, kickHighlighting } from "./codeHighlight";
import { RichOverlay } from "./Overlay";
import type { FeatureCtx } from "../types";
import type { DocServices } from "../../../types";

const DOC = { type: "doc", content: [{ type: "codeBlock", attrs: { blockId: "c1aaaaaaaa", language: "rust" }, content: [{ type: "text", text: "fn a" }] }] };
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const services = { openLink: () => {} } as unknown as DocServices;
const wait = (ms: number) => act(async () => new Promise((r) => setTimeout(r, ms)));

function mount() {
  const ydoc = new Y.Doc();
  prosemirrorJSONToYXmlFragment(pmSchema(), DOC, ydoc.getXmlFragment("default"));
  return render(<DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />);
}
/** Dispatches of the kick (views made after this: ProseMirror binds dispatch per view), and errors a timer threw. */
function watch() {
  const kicks: unknown[] = [];
  const dispatch = EditorView.prototype.dispatch;
  vi.spyOn(EditorView.prototype, "dispatch").mockImplementation(function (this: EditorView, tr) {
    if (tr.getMeta(codeHighlightKey)?.kick) kicks.push(tr);
    return dispatch.call(this, tr);
  });
  const errors: unknown[] = [];
  const onError = (e: unknown) => void errors.push(e);
  process.on("uncaughtException", onError);
  return { kicks, errors, done: () => void process.off("uncaughtException", onError) };
}

afterEach(() => vi.restoreAllMocks());

it("unmounted inside the delay: no kick, no error", async () => {
  const w = watch();
  const r = mount();
  r.unmount();
  await wait(600);
  w.done();
  expect([w.kicks.length, w.errors]).toEqual([0, []]);
});

// Passes without the guards too: a destroyed Tiptap editor's `view` is an inert stand-in. Kept as the app-level check.
it("the editor destroyed under a still-mounted overlay: the timer finds it gone, no kick and no error", async () => {
  const w = watch();
  const ed = new Editor({ element: document.createElement("div"), extensions: buildExtensions({ extra: [RichCommands, CodeHighlight] }), content: DOC });
  const ctx = { readOnly: () => false, ui: {} } as unknown as FeatureCtx;
  const r = render(<RichOverlay editor={ed} ctx={ctx} visible toolbarSlot={null} />);
  act(() => ed.destroy());
  await wait(600);
  w.done();
  expect([w.kicks.length, w.errors.map(String)]).toEqual([0, []]);
  r.unmount();
});

it("kickHighlighting on a destroyed view returns without dispatching", () => {
  const ed = new Editor({ element: document.createElement("div"), extensions: buildExtensions({ extra: [RichCommands, CodeHighlight] }), content: DOC });
  const view = ed.view;
  ed.destroy();
  const dispatch = vi.spyOn(view, "dispatch");
  expect(() => kickHighlighting(view)).not.toThrow();
  expect(dispatch).not.toHaveBeenCalled();
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
