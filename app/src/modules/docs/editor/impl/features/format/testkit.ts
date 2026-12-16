// Test-only helpers: a real Tiptap editor (optionally on a Y.Doc) with the format feature's extension.
import { Editor } from "@tiptap/core";
import * as Y from "yjs";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { buildExtensions } from "../../extensions";
import { pmSchema } from "../../../../schema/pm";
import type { DocServices } from "../../../types";
import type { FeatureCtx } from "../types";
import { formatExtension, formatStorage } from "./extension";

export type Json = Record<string, unknown>;

export const text = (t: string, marks?: Json[]): Json => (marks ? { type: "text", text: t, marks } : { type: "text", text: t });
export const link = (t: string, href: string): Json => text(t, [{ type: "link", attrs: { href } }]);
export const para = (...content: Json[]): Json => ({ type: "paragraph", content });
export const doc = (...content: Json[]): Json => ({ type: "doc", content });

export interface MakeOptions {
  content?: Json;
  ydoc?: Y.Doc;
  services?: Partial<DocServices>;
  readOnly?: boolean;
}

export function makeEditor(o: MakeOptions = {}) {
  const ui = { openFind() {}, openShortcuts() {}, openLink: () => false };
  const services = { openLink() {}, openPage() {}, unfurl: async () => null, searchPages: async () => [], ...o.services } as unknown as DocServices;
  const ctx: FeatureCtx = { services, pageId: "p", user: { id: "u", name: "U", email: "u@example.com", color: "#ff6363" }, readOnly: () => !!o.readOnly, ui };
  if (o.ydoc && o.content) prosemirrorJSONToYXmlFragment(pmSchema(), o.content, o.ydoc.getXmlFragment("default"));
  const element = document.createElement("div");
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    extensions: buildExtensions({ ydoc: o.ydoc, extra: [formatExtension(ctx)] }),
    content: o.ydoc ? undefined : o.content,
    editable: !o.readOnly,
  });
  return { editor, ctx, storage: formatStorage(editor), destroy: () => (editor.destroy(), element.remove()) };
}

export const flush = () => new Promise((r) => setTimeout(r, 0));

/** The marks of the first text node with `t` in it. */
export function marksOf(editor: Editor, t: string): Json[] {
  let out: Json[] = [];
  editor.state.doc.descendants((n) => {
    if (n.isText && n.text?.includes(t)) out = n.marks.map((m) => m.toJSON() as Json);
    return true;
  });
  return out;
}

/** A keydown on the editor; true when something handled it (preventDefault). */
export function key(editor: Editor, k: string, mods: { ctrl?: boolean; shift?: boolean; alt?: boolean } = {}): boolean {
  const e = new KeyboardEvent("keydown", { key: k, ctrlKey: !!mods.ctrl, shiftKey: !!mods.shift, altKey: !!mods.alt, bubbles: true, cancelable: true });
  editor.view.dom.dispatchEvent(e);
  return e.defaultPrevented;
}
