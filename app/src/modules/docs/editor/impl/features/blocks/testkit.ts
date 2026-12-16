// Test helpers (vitest only): a real editor with this feature's extensions, optionally bound to a Y.Doc.
import { Editor } from "@tiptap/core";
import * as Y from "yjs";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { buildExtensions } from "../../extensions";
import { pmSchema } from "../../../../schema/pm";
import type { DocServices } from "../../../types";
import type { FeatureCtx } from "../types";
import { BlockCommands } from "./blockCommands";
import { BlockInputRules } from "./rules";
import { RuleUndo } from "./ruleUndo";
import { BlockKeymap, TabKeymap } from "./keymap";
import { FindReplace } from "./find/plugin";
import { BlockTarget } from "./targetDeco";

export const ctx: FeatureCtx = {
  services: { linkToBlock: (id: string) => `https://docs.example/p#b-${id}` } as unknown as DocServices,
  pageId: "p",
  user: { id: "u", name: "U", email: "u@example.com", color: "#ff6363" },
  readOnly: () => false,
  ui: { openFind() {}, openShortcuts() {}, openLink: () => false },
};

export const tick = () => new Promise((r) => setTimeout(r, 0));

export type Json = Record<string, unknown>;
export const p = (text = "", attrs: Json = {}): Json => ({ type: "paragraph", attrs, content: text ? [{ type: "text", text }] : [] });
export const doc = (...content: Json[]): Json => ({ type: "doc", content });

export async function makeEditor(content: Json = doc(p()), opts: { ydoc?: Y.Doc | true; editable?: boolean } = {}): Promise<{ editor: Editor; ydoc?: Y.Doc }> {
  const ydoc = opts.ydoc === true ? new Y.Doc() : opts.ydoc;
  if (ydoc && !ydoc.getXmlFragment("default").length) prosemirrorJSONToYXmlFragment(pmSchema(), content, ydoc.getXmlFragment("default"));
  const extra = [BlockCommands, BlockInputRules, RuleUndo, BlockKeymap, TabKeymap, FindReplace, BlockTarget];
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: buildExtensions({ ydoc, extra }),
    content: ydoc ? undefined : content,
    editable: opts.editable ?? true,
  });
  await tick();
  await tick();
  return { editor, ydoc };
}

/** Types `text` key by key through handleTextInput (input rules run); "\n" presses Enter. */
export function type(editor: Editor, text: string): void {
  const { view } = editor;
  for (const ch of text) {
    if (ch === "\n") {
      press(editor, "Enter");
      continue;
    }
    const { from, to } = view.state.selection;
    const deflt = () => view.state.tr.insertText(ch, from, to);
    if (!view.someProp("handleTextInput", (f) => f(view, from, to, ch, deflt))) view.dispatch(deflt());
  }
}

/** Dispatches a keydown on the editor; `mods` like "Mod-Shift". Returns true when the editor handled it. */
export function press(editor: Editor, key: string, mods = ""): boolean {
  const has = (m: string) => mods.split("-").includes(m);
  const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ctrlKey: has("Mod") || has("Ctrl"), shiftKey: has("Shift"), altKey: has("Alt") });
  editor.view.dom.dispatchEvent(ev);
  return ev.defaultPrevented;
}

/** The doc as plain JSON without blockIds (for structure assertions). */
export function shape(editor: Editor): unknown {
  const strip = (n: Json): Json => {
    const out: Json = { type: n.type };
    const attrs = { ...(n.attrs as Json | undefined) };
    delete attrs.blockId;
    for (const k of Object.keys(attrs)) if (attrs[k] === null || (k === "indent" && attrs[k] === 0)) delete attrs[k];
    if (Object.keys(attrs).length) out.attrs = attrs;
    if (n.text !== undefined) out.text = n.text;
    if (n.marks) out.marks = (n.marks as Json[]).map((m) => m.type);
    if (n.content) out.content = (n.content as Json[]).map(strip);
    return out;
  };
  return strip(editor.getJSON() as Json);
}

export function blockIds(editor: Editor): string[] {
  const ids: string[] = [];
  editor.state.doc.descendants((n) => {
    if (typeof n.attrs.blockId === "string") ids.push(n.attrs.blockId);
  });
  return ids;
}
