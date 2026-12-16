// Test helpers (jsdom only, never imported by app code): a real editor and key-by-key typing through handleTextInput.
import { Editor, Extension, type AnyExtension, type JSONContent } from "@tiptap/core";
import type * as Y from "yjs";
import { buildExtensions } from "../../extensions";
import { suggestStore } from "../../suggest";
import type { OsCommand } from "../commands";
import { loadSlashMenu, slashExtensions } from ".";
import type { RecentStore } from "./rank";

/** The menu chunk is lazy in the app; tests load it up front so the first "/" has items. */
await loadSlashMenu();


export const memoryRecent = (ids: string[] = []): RecentStore & { ids: string[] } => {
  const store = {
    ids,
    get: () => [...store.ids],
    push(id: string) {
      store.ids = [id, ...store.ids.filter((x) => x !== id)].slice(0, 6);
    },
  };
  return store;
};

/** Registers no-op feature commands that record their calls, as the other features' extensions will. */
export function fakeCommands(names: OsCommand[], calls: unknown[][]): AnyExtension {
  return Extension.create({
    name: "fakeOsCommands",
    addCommands() {
      const out: Record<string, unknown> = {};
      for (const n of names) out[n] = (...args: unknown[]) => () => (calls.push([n, ...args]), true);
      return out as never;
    },
  });
}

export interface TestEditorOptions {
  content?: JSONContent;
  extra?: AnyExtension[];
  recent?: RecentStore;
  readOnly?: () => boolean;
  ydoc?: Y.Doc;
}

export function makeEditor(o: TestEditorOptions = {}): Editor {
  const slash = slashExtensions({ readOnly: o.readOnly ?? (() => false) }, o.recent ?? memoryRecent());
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: buildExtensions({ ydoc: o.ydoc, extra: [...slash, ...(o.extra ?? [])] }),
    content: o.ydoc ? undefined : (o.content ?? { type: "doc", content: [{ type: "paragraph" }] }),
  });
  if (o.ydoc && o.content) editor.commands.setContent(o.content);
  return editor;
}

/** Types like a user: each character goes through handleTextInput (input rules, the slash tracker). */
export function typeText(editor: Editor, text: string): void {
  for (const ch of text) {
    const view = editor.view;
    const { from, to } = view.state.selection;
    const deflt = () => view.state.tr.insertText(ch, from, to);
    if (!view.someProp("handleTextInput", (f) => f(view, from, to, ch, deflt))) view.dispatch(deflt());
  }
}

/** Presses a key through ProseMirror's keydown handling (the suggestion's Enter, Escape, arrows). */
export function press(editor: Editor, key: string): boolean {
  const view = editor.view;
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  return !!view.someProp("handleKeyDown", (f) => f(view, event));
}

/** Lets the suggestion plugin's async item fetch settle. */
export const settle = () => new Promise((r) => setTimeout(r, 0));

export const slashOpen = () => suggestStore.get()?.name === "slash";
export const slashState = () => suggestStore.get();

export const textOf = (editor: Editor) => editor.state.doc.textContent;
