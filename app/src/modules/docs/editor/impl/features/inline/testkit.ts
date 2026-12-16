// Test helpers (jsdom only, never imported by app code): a real editor with the inline feature, key-by-key typing.
import { Editor, type JSONContent } from "@tiptap/core";
import { buildExtensions } from "../../extensions";
import { suggestStore } from "../../suggest";
import type { FeatureCtx } from "../types";
import type { DocServices } from "../../../types";
import { feature } from ".";

export const PEOPLE = [
  { id: "0198a4c2-5b7e-7d3f-9a1b-2c3d4e5f6a71", name: "Grace Hopper", email: "grace@example.com" },
  { id: "u2", name: "Alan Turing", email: "alan@example.com" },
];

export function testCtx(services: Partial<DocServices> = {}): FeatureCtx {
  return {
    services: {
      searchPeople: async (q: string) => PEOPLE.filter((p) => p.name.toLowerCase().includes(q.toLowerCase())),
      searchPages: async () => [],
      ...services,
    } as DocServices,
    pageId: "p",
    user: { id: "u", name: "U", email: "u@example.com", color: "#ff6363" },
    readOnly: () => false,
    ui: { openFind() {}, openShortcuts() {}, openLink: () => false },
  };
}

export function makeEditor(content?: JSONContent, services?: Partial<DocServices>): Editor {
  return new Editor({
    element: document.createElement("div"),
    extensions: buildExtensions({ extra: feature.extensions!(testCtx(services)) }),
    content: content ?? { type: "doc", content: [{ type: "paragraph" }] },
  });
}

export const para = (...content: JSONContent[]): JSONContent => ({ type: "doc", content: [{ type: "paragraph", content }] });

/** Types like a user: each character goes through handleTextInput (input rules, suggestion triggers). */
export function typeText(editor: Editor, text: string): void {
  for (const ch of text) {
    const view = editor.view;
    const { from, to } = view.state.selection;
    const deflt = () => view.state.tr.insertText(ch, from, to);
    if (!view.someProp("handleTextInput", (f) => f(view, from, to, ch, deflt))) view.dispatch(deflt());
  }
}

export function press(editor: Editor, key: string, init: KeyboardEventInit = {}): boolean {
  const view = editor.view;
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  return !!view.someProp("handleKeyDown", (f) => f(view, event));
}

export const openMenu = (): string | null => suggestStore.get()?.name ?? null;
export const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** The inline nodes of the first paragraph, as `type` or `type:attr`. */
export function inlineTypes(editor: Editor): string[] {
  const out: string[] = [];
  editor.state.doc.firstChild?.forEach((n) => out.push(n.isText ? `text:${n.text}` : n.type.name));
  return out;
}
