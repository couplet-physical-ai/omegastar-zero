// @vitest-environment jsdom
// url-cases.json `rendered_href`: a stored link href reaches every rendered output as exactly that value (escaped
// for its context, never re-encoded), or as text only when the link rule refuses it at render (null).
import "../testing/setup";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import type { Editor } from "@tiptap/core";
import DocEditorImpl from "./DocEditorImpl";
import { DocStatic } from "../DocStatic";
import type { DocServices } from "../types";
import cases from "../../../../../../contract/docs/schema/url-cases.json";

type Row = { value: string; rendered_href?: string | null; note: string };
const rows = (cases as Row[]).filter((c) => c.rendered_href !== undefined);
const label = (i: number) => `L${i}x`;
const ANCHOR_ATTRS = new Set(["href", "target", "rel", "class", "title", "data-thread"]);
const services = { openLink() {}, openPage() {}, resolvePage: async () => null, unfurl: async () => null, searchPages: async () => [] } as unknown as DocServices;

/** For each row: the anchor's href as an HTML parser reads it (null = no link), and any attribute it should not have. */
function readLinks(root: ParentNode) {
  return rows.map((_, i) => {
    const text = [...root.querySelectorAll("p")].find((p) => p.textContent === label(i));
    const a = text?.querySelector("a");
    return { found: !!text, href: a?.hasAttribute("href") ? a.getAttribute("href") : null, extra: a ? [...a.attributes].map((x) => x.name).filter((n) => !ANCHOR_ATTRS.has(n)) : [] };
  });
}
const expected = () => rows.map((r) => ({ found: true, href: r.rendered_href ?? null, extra: [] }));

/** The document as a peer (or any server write) leaves it in Yjs: the raw stored href, no sanitizer on the way. */
function peerDoc(): Y.Doc {
  const ydoc = new Y.Doc();
  const frag = ydoc.getXmlFragment("default");
  ydoc.transact(() => {
    rows.forEach((r, i) => {
      const p = new Y.XmlElement("paragraph");
      p.setAttribute("blockId", `lr${String(i).padStart(8, "0")}`);
      const t = new Y.XmlText();
      p.insert(0, [t]);
      frag.insert(frag.length, [p]);
      t.insert(0, label(i), { link: { href: r.value } });
    });
  });
  return ydoc;
}
const json = () => ({
  type: "doc",
  content: rows.map((r, i) => ({ type: "paragraph", attrs: { blockId: `lr${String(i).padStart(8, "0")}` }, content: [{ type: "text", text: label(i), marks: [{ type: "link", attrs: { href: r.value } }] }] })),
});

const wait = (ms: number) => act(async () => new Promise((r) => setTimeout(r, ms)));
let editor: Editor;
let host: HTMLElement;
let unmount: () => void;
beforeAll(async () => {
  const ydoc = peerDoc();
  const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
  const r = render(<DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />);
  unmount = () => r.unmount();
  for (let i = 0; i < 200 && !r.container.querySelector<HTMLElement & { editor?: Editor }>(".ProseMirror")?.editor; i += 1) await wait(20);
  host = r.container.querySelector(".ProseMirror") as HTMLElement;
  editor = (host as unknown as { editor: Editor }).editor;
});
afterAll(() => unmount());

describe("stored hrefs render as stored, or as text", () => {
  it("has the rows (every link-rule row, plus escaping rows)", () => expect(rows.length).toBeGreaterThanOrEqual(100));

  it("DocStatic", () => {
    const r = render(<DocStatic doc={json()} width="narrow" services={services} pageId="p" />);
    expect(readLinks(r.container)).toEqual(expected());
    r.unmount();
  });

  it("the live editor, from a peer's raw Yjs", () => expect(readLinks(host)).toEqual(expected()));

  it("the editor's serialized HTML (getHTML: clipboard and export), read back by an HTML parser", () => {
    const parsed = new DOMParser().parseFromString(editor.getHTML(), "text/html");
    expect(readLinks(parsed.body)).toEqual(expected());
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
