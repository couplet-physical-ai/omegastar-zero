// Test helpers for the recover tests: two live editors on two Y.Docs that exchange updates only when told to.
import { afterEach } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { TextSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import DocEditorImpl from "../../DocEditorImpl";
import { pmSchema } from "../../../../schema/pm";
import { yFragmentToJSON } from "../../../../schema/yjson";
import type { DocServices } from "../../../types";
import { storeOf } from "./store";

const NET = "net";
const userOf = (id: string) => ({ id, name: id.toUpperCase(), email: `${id}@example.com`, color: "#ff6363" });
let pages = 0;
export type J = Record<string, unknown>;

export const p = (text: string, id: string): J => ({ type: "paragraph", attrs: { blockId: id }, content: text ? [{ type: "text", text }] : [] });
const cell = (text: string, id: string, type: string): J => ({ type, content: [p(text, id)] });
/** A table whose cell paragraphs have the given ids, row by row; the first row is the header. */
export const table = (id: string, rows: string[][], ids: string[]): J => ({
  type: "table",
  attrs: { blockId: id },
  content: rows.map((r, i) => ({ type: "tableRow", content: r.map((t, j) => cell(t, ids[i * r.length + j]!, i ? "tableCell" : "tableHeader")) })),
});

export const flush = async () => {
  for (let i = 0; i < 4; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
/** Lets queued microtasks (the recovery check) run. */
const micro = () => act(async () => {});

const editorOf = (container: HTMLElement): Editor => (container.querySelector(".ProseMirror") as unknown as { editor: Editor }).editor;

/** Editors a test left mounted go before the next test: their idle timers must not fire after the file ends. */
const mounted = new Set<{ unmount: () => void }>();
afterEach(() => [...mounted].forEach((r) => r.unmount()));

/** One person's editor on a page; each pair or group gets a fresh page, each client its own person. */
export function mountAs(ydoc: Y.Doc, person: string, page: string) {
  const r = render(<DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId={page} readOnly={false} visible synced user={userOf(person)} width="narrow" services={{ openLink: () => {} } as unknown as DocServices} toolbarEl={null} onMounted={() => {}} />);
  const unmount = r.unmount;
  mounted.add(r);
  r.unmount = () => void (mounted.delete(r) && unmount());
  return r;
}

export const editorIn = (container: HTMLElement): Editor => editorOf(container);

/** Two editors on two docs; `own` counts the updates each side wrote itself. */
export function pair(start: J) {
  const a = new Y.Doc();
  prosemirrorJSONToYXmlFragment(pmSchema(), start as never, a.getXmlFragment("default"));
  const b = new Y.Doc();
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a), NET);
  const own = { a: 0, b: 0 };
  a.on("update", (_u: Uint8Array, origin: unknown) => void (origin !== NET && (own.a += 1)));
  b.on("update", (_u: Uint8Array, origin: unknown) => void (origin !== NET && (own.b += 1)));
  const page = `p${(pages += 1)}`;
  const ra = mountAs(a, "a", page);
  const rb = mountAs(b, "b", page);
  return { a, b, own, page, ea: () => editorOf(ra.container), eb: () => editorOf(rb.container), unmount: () => [ra, rb].forEach((r) => r.unmount()) };
}

/** Clients 10, 20, 30.. on one doc (fixed ids: Yjs orders two inserts at one gap by client id). */
export function group(start: J, n: number) {
  const ys = Array.from({ length: n }, (_, i) => Object.assign(new Y.Doc(), { clientID: 10 * (i + 1) }));
  prosemirrorJSONToYXmlFragment(pmSchema(), start as never, ys[0]!.getXmlFragment("default"));
  for (const y of ys.slice(1)) Y.applyUpdate(y, Y.encodeStateAsUpdate(ys[0]!), NET);
  const page = `p${(pages += 1)}`;
  const rs = ys.map((y, i) => mountAs(y, `c${i}`, page));
  return { ys, eds: rs.map((r) => () => editorOf(r.container)), unmount: () => rs.forEach((r) => r.unmount()) };
}

/** A server-side write of the whole page (an agent edit, a template): same blockIds, every Y item new; `edit` changes
 * the text it writes (an agent rephrasing), else it writes the same text. */
export function rewrite(y: Y.Doc, edit: (doc: J) => J = (d) => d) {
  const frag = y.getXmlFragment("default");
  const doc = edit(yFragmentToJSON(frag) as unknown as J);
  act(() =>
    y.transact(() => {
      frag.delete(0, frag.length);
      prosemirrorJSONToYXmlFragment(pmSchema(), doc as never, frag);
    }),
  );
}

export const send = (from: Y.Doc, to: Y.Doc) => act(() => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), NET));
const same = (a: Y.Doc, b: Y.Doc) => Buffer.from(Y.encodeStateVector(a)).equals(Buffer.from(Y.encodeStateVector(b)));

/** Every client sends to every other until all agree (recovery writes travel too). */
export async function settleAll(ys: Y.Doc[]) {
  for (let i = 0; i < 12; i += 1) {
    for (const a of ys) for (const b of ys) if (a !== b) send(a, b);
    await micro();
    if (ys.every((y) => same(y, ys[0]!))) return;
  }
  throw new Error("did not settle");
}

/** Exchanges updates until neither side has anything new (recovery writes travel too). */
export async function settle(a: Y.Doc, b: Y.Doc) {
  for (let i = 0; i < 8; i += 1) {
    send(a, b);
    send(b, a);
    await micro();
    if (same(a, b)) return;
  }
  throw new Error("did not settle");
}

export function block(ed: Editor, id: string): { pos: number; node: PMNode } | null {
  let out: { pos: number; node: PMNode } | null = null;
  ed.state.doc.descendants((node, pos) => {
    if (!out && node.isTextblock && node.attrs.blockId === id) out = { pos, node };
    return !out && !node.isTextblock;
  });
  return out;
}

export const textOf = (ed: Editor, id: string) => block(ed, id)?.node.textContent ?? null;
const caretAt = (ed: Editor, pos: number) => act(() => void ed.view.dispatch(ed.state.tr.setSelection(TextSelection.create(ed.state.doc, pos))));
export const caretIn = (ed: Editor, id: string, off: number) => caretAt(ed, block(ed, id)!.pos + 1 + off);
export const caretEnd = (ed: Editor, id: string) => caretIn(ed, id, block(ed, id)!.node.content.size);
export const caretBlock = (ed: Editor) => ed.state.selection.$head.parent.attrs.blockId as string | null;
/** One transaction per character, like keys. */
export const type = (ed: Editor, s: string) => {
  for (const ch of s) act(() => void ed.view.dispatch(ed.state.tr.insertText(ch)));
};
export const notices = (ed: Editor) => (storeOf(ed)?.items ?? []).map((n) => n.text);
/** The notices recovery flagged as doubt (the block may hold the text already). */
export const doubts = (ed: Editor) => (storeOf(ed)?.items ?? []).filter((n) => n.doubt).map((n) => n.text);
export const json = (ed: Editor) => JSON.stringify(ed.getJSON());

export function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
