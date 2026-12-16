// @vitest-environment jsdom
// Host services are outside content too: what people search, page titles, previews, includes and child pages
// return becomes attrs (the schema guard) or text (React), never markup, a style, a handler or a third-party fetch.
import "../testing/setup";
import { afterEach, describe, expect, it } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import type { Editor } from "@tiptap/core";
import DocEditorImpl from "./DocEditorImpl";
import { DocStatic } from "../DocStatic";
import { pmSchema } from "../../schema/pm";
import { markAttrs, nodeAttrs } from "../../schema/check";
import { insertAt } from "./features/inline/suggest";
import { Avatar } from "./features/inline/Avatar";
import { fetches, LEAK, positioned, thirdParty } from "../static/hostile";
import type { DocServices } from "../types";

const MARKUP = `<img src="https://evil.example/m.png" onerror="alert(1)"><script>alert(1)</script>`;
const PAGE = "0198a8f2-0000-7000-8000-a00000000001";
const services = {
  openLink() {},
  openPage() {},
  linkToBlock: (id: string) => `#b-${id}`,
  resolvePage: async () => ({ title: MARKUP, space: MARKUP, icon: "javascript:alert(1)" }),
  unfurl: async () => ({ title: MARKUP, description: MARKUP, image: "https://evil.example/i.png", favicon: "javascript:x", site: MARKUP, url: "javascript:x" }),
  searchPages: async () => [{ id: PAGE, title: MARKUP, space: MARKUP, icon: MARKUP }],
  searchPeople: async () => [{ id: "u1", name: MARKUP, email: "a@b.example", avatar: "http://evil.example/a.png" }],
  getPage: async () => ({ title: MARKUP, doc: { type: "doc", content: [{ type: "paragraph", attrs: { textAlign: "left; position:fixed" }, content: [{ type: "text", text: "inner" }] }] } }),
  childPages: async () => [{ id: PAGE, title: MARKUP, icon: MARKUP, children: [] }],
  resolveEntity: async () => ({ title: MARKUP, subtitle: MARKUP }),
} as unknown as DocServices;

let cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.forEach((f) => f());
  cleanup = [];
});
const wait = (ms: number) => act(async () => new Promise((r) => setTimeout(r, ms)));

/** Nothing a service said became an element, an attribute, a style or a fetch. */
function harmless(root: HTMLElement) {
  const handlers = [...root.querySelectorAll("*")].flatMap((el) => [...el.attributes].filter((a) => /^on/i.test(a.name)).map((a) => `${el.tagName}[${a.name}]`));
  return { injected: root.querySelectorAll("img[onerror], script").length, handlers, fetches: thirdParty(fetches(root)), positioned: positioned(root), leak: LEAK.test(root.textContent ?? "") };
}
const HARMLESS = { injected: 0, handlers: [], fetches: [], positioned: [], leak: false };

const DOC = {
  type: "doc",
  content: [
    { type: "paragraph", attrs: { blockId: "p1aaaaaaaa" }, content: [{ type: "text", text: "see " }, { type: "pageLink", attrs: { pageId: PAGE, targetBlockId: null } }, { type: "text", text: " " }, { type: "mention", attrs: { id: "u1", email: "a@b.example", label: MARKUP } }] },
    { type: "linkCard", attrs: { blockId: "c1aaaaaaaa", url: "https://ok.example/x" } },
    { type: "include", attrs: { blockId: "i1aaaaaaaa", pageId: PAGE, targetBlockId: null } },
    { type: "childPages", attrs: { blockId: "k1aaaaaaaa", pageId: null, depth: 2 } },
  ],
};

describe("hostile host services", () => {
  it("static paint: titles, previews, includes and child pages are text only", async () => {
    const r = render(<DocStatic doc={DOC} width="narrow" services={services} pageId="0198a8f2-0000-7000-8000-a00000000002" />);
    cleanup.push(() => r.unmount());
    await wait(200);
    expect(r.container.textContent).toContain("<img");
    expect(harmless(r.container)).toEqual(HARMLESS);
  });

  it("live editor: a mention and a page link picked from hostile search results hold clean attrs and render as text", async () => {
    const ydoc = new Y.Doc();
    prosemirrorJSONToYXmlFragment(pmSchema(), { type: "doc", content: [{ type: "paragraph", attrs: { blockId: "p1aaaaaaaa" } }] }, ydoc.getXmlFragment("default"));
    const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
    const r = render(<DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />);
    cleanup.push(() => r.unmount());
    for (let i = 0; i < 200 && !r.container.querySelector<HTMLElement & { editor?: Editor }>(".ProseMirror")?.editor; i += 1) await wait(20);
    const editor = (r.container.querySelector(".ProseMirror") as unknown as { editor: Editor }).editor;
    const hostile = { id: { evil: 1 }, email: MARKUP.repeat(50), label: MARKUP.repeat(50), extra: "x" };
    act(() => insertAt(editor, { from: 1, to: 1 }, "mention", hostile, true));
    act(() => insertAt(editor, { from: 1, to: 1 }, "pageLink", { pageId: "javascript:alert(1)", targetBlockId: { x: 1 } }, true));
    act(() => insertAt(editor, { from: 1, to: 1 }, "entityLink", { kind: "constructor", id: MARKUP, label: MARKUP }, true));
    await wait(200);
    const bad: string[] = [];
    editor.state.doc.descendants((n) => {
      const fixed = nodeAttrs(n.type.name, n.attrs);
      for (const k of Object.keys(fixed)) if (!Object.is(fixed[k], n.attrs[k])) bad.push(`${n.type.name}.${k}`);
      for (const m of n.marks) for (const [k, v] of Object.entries(markAttrs(m.type.name, m.attrs))) if (!Object.is(v, m.attrs[k])) bad.push(`${m.type.name}.${k}`);
      return true;
    });
    expect(bad).toEqual([]);
    expect(harmless(r.container)).toEqual(HARMLESS);
  });

  it("an id shaped like another block's id, and a URL the link rule refuses, change nothing", async () => {
    const opened: string[] = [];
    const svc = {
      ...services,
      openLink: (u: string) => void opened.push(u),
      unfurl: async () => ({ title: MARKUP, url: "javascript:alert(1)", image: "javascript:alert(2)", favicon: "data:text/html,x" }),
      resolveEntity: async () => ({ title: MARKUP, subtitle: "javascript:alert(3)" }),
    } as unknown as DocServices;
    const doc = {
      type: "doc",
      content: [
        { type: "paragraph", attrs: { blockId: "p1aaaaaaaa" }, content: [{ type: "mention", attrs: { id: "p1aaaaaaaa", email: "a@b.example", label: MARKUP } }, { type: "pageLink", attrs: { pageId: PAGE, targetBlockId: "p1aaaaaaaa" } }, { type: "entityLink", attrs: { kind: "ticket", id: "p1aaaaaaaa", label: MARKUP } }] },
        { type: "linkCard", attrs: { blockId: "c1aaaaaaaa", url: "https://ok.example/x" } },
      ],
    };
    const r = render(<DocStatic doc={doc} width="narrow" services={svc} pageId="0198a8f2-0000-7000-8000-a00000000003" />);
    cleanup.push(() => r.unmount());
    await wait(200);
    expect(r.container.querySelectorAll('[data-block-id="p1aaaaaaaa"], [id="p1aaaaaaaa"], [id="b-p1aaaaaaaa"]').length).toBe(1);
    for (const a of r.container.querySelectorAll("a")) a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(opened.filter((u) => !u.startsWith("https://ok.example/"))).toEqual([]);
    expect([...r.container.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")).filter((h) => /^(javascript|data):/i.test(h ?? ""))).toEqual([]);
    expect(harmless(r.container)).toEqual(HARMLESS);
  });

  it("an avatar only ever fetches https or a same-origin path", () => {
    const r = render(
      <>
        {["javascript:alert(1)", "http://evil.example/a.png", "data:image/png;base64,AAAA", "//evil.example/a.png", "https://ok.example/a.png", "/api/v1/people/1/photo"].map((src) => (
          <Avatar key={src} name={MARKUP} src={src} />
        ))}
        <Avatar name={{ evil: 1 } as unknown as string} src={null} />
      </>,
    );
    cleanup.push(() => r.unmount());
    expect([...r.container.querySelectorAll("img")].map((i) => i.getAttribute("src"))).toEqual(["https://ok.example/a.png", "/api/v1/people/1/photo"]);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
