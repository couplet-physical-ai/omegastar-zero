// @vitest-environment jsdom
// A mention's id is a person's uuid, stored lower-case, or absent (API.md §8): whatever path makes the node (paste,
// the `@` picker, the insert API), a uuid of any case is lower-cased and stays linked; anything else reads as no id,
// with the label kept, and paints as a plain grey name that says it notifies nobody. No mention the editor builds
// keeps an address (stripOnWrite, API.md §8): input may carry one, the node never does.
import "../../../testing/setup";
import { describe, expect, it } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import DocEditorImpl from "../../DocEditorImpl";
import { pmSchema } from "../../../../schema/pm";
import type { DocServices } from "../../../types";
import { personItem } from "./suggest";
import { yFragmentToJSON } from "../../../../schema/yjson";
import { DocStatic } from "../../../DocStatic";
import { NOT_LINKED } from "../../../mentionText";
import { loadKit } from "../../paste/lazy";

const UUID = "0198a4c2-5b7e-7d3f-9a1b-2c3d4e5f6a7b";
const services = { openLink: () => {} } as unknown as DocServices;
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const tick = () => act(async () => new Promise((r) => setTimeout(r, 0)));
function emptyDoc() {
  const ydoc = new Y.Doc();
  prosemirrorJSONToYXmlFragment(pmSchema(), { type: "doc", content: [{ type: "paragraph", attrs: { blockId: "p1aaaaaaaa" } }] }, ydoc.getXmlFragment("default"));
  return ydoc;
}

async function mount(ydoc = emptyDoc(), readOnly = false) {
  const awareness = new Awareness(ydoc);
  const r = render(<DocEditorImpl ydoc={ydoc} awareness={awareness} pageId="p" readOnly={readOnly} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />);
  for (let i = 0; i < 5; i += 1) await tick();
  await loadKit();
  const editor = (r.container.querySelector(".ProseMirror") as HTMLElement & { editor: Editor }).editor;
  return { r, ydoc, editor, close: () => (r.unmount(), awareness.destroy()) };
}

const mentions = (e: Editor) => {
  const out: PMNode["attrs"][] = [];
  e.state.doc.descendants((n) => void (n.type.name === "mention" && out.push(n.attrs)));
  return out;
};
/** A mention as our own clipboard writes it (data-pm-slice: data attrs kept, a page can fake it) or a foreign page. */
const span = (id: string | null, ours = true) =>
  `<p${ours ? ' data-pm-slice="1 1 []"' : ""}><span data-type="mention"${id === null ? "" : ` data-id="${id}"`} data-email="ana@example.com" data-label="Ana">@Ana</span></p>`;

async function clip(editor: Editor, type: "paste" | "drop", html: string) {
  const e = new Event(type, { bubbles: true, cancelable: true });
  const data: Record<string, string> = { "text/html": html, "text/plain": "@Ana" };
  const dt = { types: Object.keys(data), getData: (t: string) => data[t] ?? "", files: [], items: [] };
  Object.defineProperty(e, type === "paste" ? "clipboardData" : "dataTransfer", { value: dt });
  Object.assign(e, { clientX: 5, clientY: 5 });
  editor.view.posAtCoords = () => ({ pos: 1, inside: -1, affinity: 0 });
  await act(async () => void editor.view.dom.dispatchEvent(e));
  await tick();
}
const paste = (editor: Editor, html: string) => clip(editor, "paste", html);
const drop = (editor: Editor, html: string) => clip(editor, "drop", html);
const empty = (e: Editor) => act(() => void e.commands.setContent({ type: "doc", content: [{ type: "paragraph" }] }));

describe("a mention's id", () => {
  it("paste: a uuid of any case is kept lower-case; person:<uuid>, an email, a placeholder or none store no id", async () => {
    const m = await mount();
    const cases: [string | null, string | null][] = [[UUID, UUID], [UUID.toUpperCase(), UUID], [`person:${UUID}`, null], ["ana@example.com", null], ["cfref-12", null], [null, null]];
    for (const [id, stored] of cases) {
      empty(m.editor);
      await paste(m.editor, span(id));
      expect(mentions(m.editor)).toEqual([{ id: stored, email: null, label: "Ana" }]);
    }
    empty(m.editor);
    await paste(m.editor, span(UUID, false));
    expect(mentions(m.editor).map((a) => a.id)).toEqual([null]);
    m.close();
  });

  it.each(["paste", "drop"] as const)("%s of an id-only mention from another page keeps it a mention, id only", async (how) => {
    const a = await mount();
    act(() => void a.editor.commands.osInsertMention({ id: UUID, label: "Ana" }));
    const { dom } = a.editor.view.serializeForClipboard(a.editor.state.doc.slice(0, a.editor.state.doc.content.size));
    a.close();
    const b = await mount();
    if (how === "paste") await paste(b.editor, dom.innerHTML);
    else await drop(b.editor, dom.innerHTML);
    expect(mentions(b.editor)).toEqual([{ id: UUID, email: null, label: "Ana" }]);
    b.close();
  });

  it("the @ picker with an empty PersonHit id, and the insert API with none or person:<uuid>, store no id", async () => {
    const m = await mount();
    act(() => personItem({ id: "", email: "ana@example.com", name: "Ana" }).run(m.editor, { from: 1, to: 1 }));
    act(() => void m.editor.commands.osInsertMention({ email: "bo@example.com", label: "Bo" }));
    act(() => void m.editor.commands.osInsertMention({ id: `person:${UUID}`, email: "cy@example.com", label: "Cy" }));
    act(() => personItem({ id: UUID.toUpperCase(), email: "di@example.com", name: "Di" }).run(m.editor, { from: 1, to: 1 }));
    act(() => void m.editor.commands.osInsertMention({ id: UUID, email: "ed@example.com", label: "Ed" }));
    expect(mentions(m.editor).map((a) => [a.label, a.id, a.email]).toSorted()).toEqual([
      ["Ana", null, null],
      ["Bo", null, null],
      ["Cy", null, null],
      ["Di", UUID, null],
      ["Ed", UUID, null],
    ]);
    expect(m.ydoc.getXmlFragment("default").toString()).toContain(`id="${UUID}"`);
    expect(m.ydoc.getXmlFragment("default").toString()).not.toContain("@example.com");
    act(() => void m.editor.commands.insertContent({ type: "mention", attrs: { email: "fay@example.com", label: "Fay" } }));
    act(() => void m.editor.commands.insertContent('<span data-type="mention" data-email="gus@example.com" data-label="Gus">@Gus</span>'));
    expect(mentions(m.editor).filter((a) => a.label === "Fay" || a.label === "Gus").map((a) => a.email)).toEqual([null, null]);
    expect(m.ydoc.getXmlFragment("default").toString()).not.toContain("@example.com");
    m.close();
  });

  it("an id-less mention paints as a plain grey name that says it notifies nobody; a linked one does not", async () => {
    const m = await mount();
    act(() => void m.editor.commands.osInsertMention({ email: "bo@example.com", label: "Bo" }));
    act(() => void m.editor.commands.osInsertMention({ id: UUID, email: "di@example.com", label: "Di" }));
    await tick();
    const [bo, di] = [...m.r.container.querySelectorAll(".ProseMirror .os-mention")] as HTMLElement[];
    expect([bo!.classList.contains("os-mention-none"), bo!.title, bo!.textContent]).toEqual([true, NOT_LINKED, "@Bo"]);
    expect([di!.classList.contains("os-mention-none"), di!.title, di!.textContent]).toEqual([false, "", "@Di"]);
    m.close();
  });

  it.each([
    ["an editor", false],
    ["a read-only viewer", true],
  ])("id-only, both, and upper/mixed-case ids another client left in Yjs: mentions, lower-case, nothing written back: %s", async (_who, readOnly) => {
    const ydoc = new Y.Doc();
    const para = new Y.XmlElement("paragraph");
    para.setAttribute("blockId", "p1aaaaaaaa");
    const stored: Record<string, string>[] = [
      { id: UUID.toUpperCase(), label: "P0" },
      { id: "0198A4C2-5b7e-7D3F-9a1b-2C3D4E5F6A7B", label: "P1" },
      { id: UUID, label: "P2" },
      { id: UUID, email: "old.name@example.com", label: "P3" },
    ];
    const raw = stored.map((attrs) => {
      const el = new Y.XmlElement("mention");
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      return el;
    });
    para.insert(0, raw);
    ydoc.getXmlFragment("default").insert(0, [para]);
    const before = Y.encodeStateVector(ydoc);
    const m = await mount(ydoc, readOnly);
    const want: Record<string, unknown>[] = [0, 1, 2].map((i) => ({ id: UUID, email: null, label: `P${i}` }));
    expect(mentions(m.editor)).toEqual([...want, { id: UUID, email: null, label: "P3" }]);
    expect(JSON.stringify(yFragmentToJSON(ydoc.getXmlFragment("default")))).not.toContain("old.name");
    const chips = [...m.r.container.querySelectorAll(".ProseMirror .os-mention")];
    expect(chips.map((c) => [c.textContent, c.classList.contains("os-mention-none")])).toEqual(["@P0", "@P1", "@P2", "@P3"].map((t) => [t, false]));
    expect(m.r.container.innerHTML).not.toContain("old.name");
    expect(JSON.stringify(m.editor.getJSON())).not.toMatch(/[A-F]{2}/);
    const json = yFragmentToJSON(ydoc.getXmlFragment("default")) as { content: { content: { attrs: { id: string } }[] }[] };
    expect(json.content[0]!.content.map((n) => n.attrs.id)).toEqual([UUID, UUID, UUID, UUID]);
    const { dom } = m.editor.view.serializeForClipboard(m.editor.state.doc.slice(0, m.editor.state.doc.content.size));
    expect([dom.innerHTML.match(/data-id="[^"]*"/g), /[A-F]{8}/.test(m.r.container.innerHTML)]).toEqual([Array(4).fill(`data-id="${UUID}"`), false]);
    act(() => void m.editor.commands.setTextSelection(2));
    await tick();
    expect(Y.encodeStateVector(ydoc)).toEqual(before);
    expect((ydoc.getXmlFragment("default").get(0) as Y.XmlElement).toArray().map((e) => (e as Y.XmlElement).getAttribute("id"))).toEqual(raw.map((e) => e.getAttribute("id")));
    m.close();
  });

  it("an address older content holds in Yjs never reaches the page: not the live chip, not the JSON, not DocStatic", async () => {
    const ydoc = new Y.Doc();
    const para = new Y.XmlElement("paragraph");
    para.setAttribute("blockId", "p1aaaaaaaa");
    const el = new Y.XmlElement("mention");
    el.setAttribute("email", "secret.person@example.com");
    para.insert(0, [el]);
    ydoc.getXmlFragment("default").insert(0, [para]);
    const m = await mount(ydoc, true);
    const json = yFragmentToJSON(ydoc.getXmlFragment("default"));
    const s = render(<DocStatic doc={json} width="narrow" />);
    const legacy = render(<DocStatic doc={{ type: "doc", content: [{ type: "paragraph", content: [{ type: "mention", attrs: { email: "secret.person@example.com" } }] }] }} width="narrow" />);
    for (const html of [m.r.container.innerHTML, JSON.stringify(json), s.container.innerHTML, legacy.container.innerHTML]) expect(html).not.toContain("secret");
    expect(m.r.container.querySelector(".os-mention")!.textContent).toBe("@someone");
    s.unmount();
    legacy.unmount();
    m.close();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
