// @vitest-environment jsdom
// Our own clipboard (data-pm-slice) goes through the cleaner too (a page can fake the marker), so copy → paste inside
// a page and between two pages must still keep everything the schema allows; only blockIds are new.
import "../../testing/setup";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import type { Editor } from "@tiptap/core";
import { AllSelection, TextSelection } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import DocEditorImpl from "../DocEditorImpl";
import { pmSchema } from "../../../schema/pm";
import type { DocServices } from "../../types";
import { loadKit } from "./lazy";
import { loadClipboard } from "../features/tables/paste";
import everyNode from "../../../../../../../contract/docs/schema/fixtures/every-node.json";

const wait = (ms: number) => act(async () => new Promise((r) => setTimeout(r, ms)));
const services = { openLink() {}, searchPages: async () => [], unfurl: async () => null, resolvePage: async () => null } as unknown as DocServices;
const mounted: (() => void)[] = [];

async function mount(doc: unknown): Promise<Editor> {
  const ydoc = new Y.Doc();
  prosemirrorJSONToYXmlFragment(pmSchema(), doc, ydoc.getXmlFragment("default"));
  const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
  const r = render(<DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />);
  mounted.push(() => r.unmount());
  for (let i = 0; i < 200 && !r.container.querySelector<HTMLElement & { editor?: Editor }>(".ProseMirror")?.editor; i += 1) await wait(20);
  return (r.container.querySelector(".ProseMirror") as unknown as { editor: Editor }).editor;
}

/** What a copy of `editor`'s whole document puts on the clipboard (ProseMirror's own serializer). */
function copyAll(editor: Editor): Record<string, string> {
  const { state } = editor;
  const { dom, text } = editor.view.serializeForClipboard(new AllSelection(state.doc).content());
  return { "text/html": dom.innerHTML, "text/plain": text };
}

async function paste(editor: Editor, data: Record<string, string>) {
  const e = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(e, "clipboardData", { value: { types: Object.keys(data), getData: (t: string) => data[t] ?? "", files: [], items: [] } });
  await act(async () => void editor.view.dom.dispatchEvent(e));
  await wait(50);
}

/** The document minus blockIds (the only attr a paste may change), as JSON. */
function shape(n: PMNode): unknown {
  const j = n.toJSON() as { attrs?: Record<string, unknown>; content?: unknown[] };
  const strip = (x: { attrs?: Record<string, unknown>; content?: typeof x[] }): unknown => ({
    ...x,
    ...(x.attrs ? { attrs: Object.fromEntries(Object.entries(x.attrs).filter(([k]) => k !== "blockId")) } : {}),
    ...(x.content ? { content: x.content.map(strip) } : {}),
  });
  return strip(j as never);
}
const ids = (doc: PMNode) => {
  const out: string[] = [];
  doc.descendants((n) => void (typeof n.attrs.blockId === "string" && out.push(n.attrs.blockId)));
  return out;
};
const blocks = (doc: PMNode) => doc.content.content;

let source: Editor;
beforeAll(async () => {
  await Promise.all([loadKit(), loadClipboard()]);
  source = await mount(everyNode);
});
afterAll(() => mounted.forEach((u) => u()));

describe("copy → paste of our own content keeps everything the schema allows", () => {
  it("the fixture covers every node and mark", () => {
    const seen = new Set<string>();
    source.state.doc.descendants((n) => void (seen.add(n.type.name), n.marks.forEach((m) => seen.add(m.type.name))));
    const schema = source.schema;
    const all = [...Object.keys(schema.nodes), ...Object.keys(schema.marks)].filter((t) => !["doc", "text"].includes(t));
    expect(all.filter((t) => !seen.has(t))).toEqual([]);
  });

  it("between two pages: the same blocks, attrs and marks; every blockId new and unique", async () => {
    const target = await mount({ type: "doc", content: [{ type: "paragraph", attrs: { blockId: "t0aaaaaaaa" } }] });
    target.view.dispatch(target.state.tr.setSelection(TextSelection.create(target.state.doc, 1)));
    await paste(target, copyAll(source));
    const want = blocks(source.state.doc).map(shape);
    const got = blocks(target.state.doc).map(shape);
    expect(got).toEqual(want);
    const fresh = ids(target.state.doc);
    expect(new Set(fresh).size).toBe(fresh.length);
    expect(fresh.filter((id) => ids(source.state.doc).includes(id))).toEqual([]);
  });

  it("inside the same page: the copy lands after the original, identical but for new blockIds", async () => {
    const editor = await mount(everyNode);
    const before = blocks(editor.state.doc).map(shape);
    const data = copyAll(editor);
    const end = editor.state.doc.content.size;
    editor.view.dispatch(editor.state.tr.insert(end, editor.schema.nodes.paragraph!.create()));
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, end + 1)));
    await paste(editor, data);
    const after = blocks(editor.state.doc).map(shape);
    expect(after).toEqual([...before, ...before]);
    const all = ids(editor.state.doc);
    expect(new Set(all).size).toBe(all.length);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
