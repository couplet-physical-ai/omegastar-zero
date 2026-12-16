// Shared by the no-map tests (noMap, noMap.many): a page of hostile tables, loaded or arriving from a peer.
import { act, render } from "@testing-library/react";
import { expect } from "vitest";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import type { Editor } from "@tiptap/core";
import DocEditorImpl from "../../DocEditorImpl";
import type { DocServices } from "../../../types";

const services = { openLink: () => {} } as unknown as DocServices;
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
export const tick = () => act(async () => new Promise((r) => setTimeout(r, 0)));
export const MB = 1024 * 1024;

export type J = { type: string; attrs?: Record<string, unknown>; content?: J[]; text?: string };
export const p = (t: string, id: string): J => ({ type: "paragraph", attrs: { blockId: id }, content: t ? [{ type: "text", text: t }] : [] });
export const cell = (colspan: number): J => ({ type: "tableCell", attrs: { colspan }, content: [{ type: "paragraph" }] });
export const rows = (n: number, cells: (r: number) => J[]): J[] => Array.from({ length: n }, (_, r) => ({ type: "tableRow", content: cells(r) }));
export const table = (id: string, content: J[]): J => ({ type: "table", attrs: { blockId: id }, content });
export const page = (...tables: J[]): J => ({ type: "doc", content: [p("start", "pstart0001"), ...tables, p("end", "pend000001")] });

/** The same JSON as Yjs elements, for a peer to insert. */
export function toY(n: J): Y.XmlElement | Y.XmlText {
  if (n.type === "text") return new Y.XmlText(n.text);
  const el = new Y.XmlElement(n.type);
  for (const [k, v] of Object.entries(n.attrs ?? {})) el.setAttribute(k, v as string);
  el.insert(0, (n.content ?? []).map(toY));
  return el;
}

/** Stored as a peer wrote it (raw attrs, a colspan of 10^8 too): built as Yjs elements, not through the schema. */
export async function mount(json: J) {
  const ydoc = new Y.Doc();
  ydoc.getXmlFragment("default").insert(0, (json.content ?? []).map(toY) as Y.XmlElement[]);
  const awareness = new Awareness(ydoc);
  const r = render(<DocEditorImpl ydoc={ydoc} awareness={awareness} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />);
  for (let i = 0; i < 5; i += 1) await tick();
  const editor = (r.container.querySelector(".ProseMirror") as HTMLElement & { editor: Editor }).editor;
  /** Awareness keeps an interval (and so its doc) alive until destroyed: each case lets its big doc go. */
  const close = () => (r.unmount(), awareness.destroy(), ydoc.destroy());
  return { r, ydoc, editor, close };
}
export type M = Awaited<ReturnType<typeof mount>>;

/** A peer's update adding `tables` after the first paragraph (the peer doc is let go before it is applied). */
function peerUpdate(ydoc: Y.Doc, tables: J[]): Uint8Array {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
  peer.getXmlFragment("default").insert(1, tables.map(toY) as Y.XmlElement[]);
  const update = Y.encodeStateAsUpdate(peer, Y.encodeStateVector(ydoc));
  peer.destroy();
  return update;
}

/** A peer (an older client: no guard, no cap) adds `tables` in one update. */
export async function fromPeer(m: M, tables: J[]) {
  const update = peerUpdate(m.ydoc, tables);
  act(() => Y.applyUpdate(m.ydoc, update));
  for (let i = 0; i < 3; i += 1) await tick();
}

export const heap = () => process.memoryUsage().heapUsed;
/** Heap growth since `before`, printed for the gate log, checked against `mb`. */
export function grew(before: number, mb: number, what: string) {
  const d = heap() - before;
  console.info(`heap growth ${what}: ${Math.round(d / MB)} MB (bound ${mb} MB)`);
  expect(d).toBeLessThan(mb * MB);
}
export const wrapperOf = (m: M, id: string) => m.r.container.querySelector(`.tableWrapper[data-block-id="${id}"]`) as HTMLElement;
/** Typing at the end of the last paragraph still lands, in the doc and in Yjs. */
export function editableOutside(m: M) {
  act(() => void m.editor.commands.setTextSelection(m.editor.state.doc.content.size - 1));
  act(() => void m.editor.commands.insertContent(" typed"));
  expect(m.editor.state.doc.lastChild!.textContent).toBe("end typed");
  expect(m.ydoc.getXmlFragment("default").toString()).toContain("end typed");
}


export const opens = [
  ["loaded", (t: J[]) => mount(page(...t))],
  [
    "arriving from a peer",
    async (t: J[]) => {
      const m = await mount(page());
      await fromPeer(m, t);
      return m;
    },
  ],
] as const;
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
