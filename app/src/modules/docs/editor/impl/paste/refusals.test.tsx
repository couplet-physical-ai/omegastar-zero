// @vitest-environment jsdom
// Never silent: one refused item in a paste (a scheme, an attribute or a node clean.ts refuses) costs only itself.
// Every class, on the three paths: HTML with the kit loaded, HTML before it loaded, and markdown text.
import "../../testing/setup";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import type { Editor } from "@tiptap/core";
import DocEditorImpl from "../DocEditorImpl";
import { pmSchema } from "../../../schema/pm";
import type { DocServices } from "../../types";
import { loadKit } from "./lazy";
import { linkAllowed } from "../../../schema/url";
import { makeApi } from "../api";

const gate = vi.hoisted(() => ({ early: false }));
vi.mock("./lazy", async (importOriginal) => {
  const m = await importOriginal<typeof import("./lazy")>();
  return { ...m, kitReady: () => (gate.early ? null : m.kitReady()) };
});

/** [name, refused item, words of it that must survive]. Links and wrappers keep their words; dropped nodes don't. */
type Case = [string, string, string[]];
const LONG = `https://h.example.com/${"x".repeat(2100)}`;
const SCHEMES: Case[] = [
  ...["javascript:alert(1)", "data:text/html,x", "vbscript:x", "file:///etc/passwd", "https://u:pw@h.example.com/", "//evil.example.com/x", LONG].map(
    (href, i): Case => [`link ${href.slice(0, 24)}`, `<a href="${href}">linkword${i}</a>`, [`linkword${i}`]],
  ),
  ["named anchor", `<a name="top">anchorword</a>`, ["anchorword"]],
  ...["http://h.example.com/a.png", "file:///C:/a.png", "cid:image001.png", "blob:https://x/1", "data:text/plain,hi"].map((src): Case => [`img ${src.slice(0, 20)}`, `<img src="${src}" alt="pic">`, []]),
];
const ATTRS: Case[] = [
  ["style and url()", `<span style="position:fixed;background:url(https://e.example/x)">styledword</span>`, ["styledword"]],
  ["on* and class", `<em onclick="x()" class="evil" id="i">emword</em>`, ["emword"]],
  ["unknown data-*", `<span data-evil="1" data-type="nope">dataword</span>`, ["dataword"]],
  ["huge colspan", `</p><table><tr><td colspan="99999">cellword</td></tr></table><p>`, ["cellword"]],
  ["code class", `<code class="language-x&quot; onload">codeword</code>`, ["codeword"]],
];
/** Not reader text: these go WHOLE, contents included ("gone" must never reach the document). */
const DROPPED = ["script", "style", "iframe", "object", "svg", "math", "canvas", "video", "audio", "select", "noscript", "template", "title", "xml"];
const HIDDEN: Case[] = [
  ["hidden attribute", `<span hidden>gone</span>`, []],
  ["display:none", `<span style="display: none">gone</span>`, []],
  ["visibility:hidden", `<div style="color:red;visibility:hidden">gone</div>`, []],
  ["Word mso-hide:all", `<span style='mso-hide:all'>gone</span>`, []],
  ["aria-hidden clipboard helper", `<span aria-hidden="true">gone</span>`, []],
  ["svg foreign text", `<svg><text>gone</text><foreignObject><p>gone</p></foreignObject></svg>`, []],
  ["math foreign text", `<math><mi>gone</mi></math>`, []],
  ["object fallback", `<object data="https://e.example/x"><p>gone</p></object>`, []],
  ["iframe srcdoc", `<iframe srcdoc="<p>gone</p>">gone</iframe>`, []],
  ["head, title, meta", `<head><title>gone</title><meta name="gone" content="gone"></head>`, []],
  ["noscript fallback", `<noscript><span>gone</span> gone</noscript>`, []],
  ["template content", `<template><p>gone</p></template>`, []],
];
const NODES: Case[] = [
  ...DROPPED.map((t): Case => [`<${t}>`, `<${t}>gone</${t}>`, []]),
  ...HIDDEN,
  ["<embed>", `<embed src="https://e.example/x">`, []],
  ["<input>", `<input value="gone">`, []],
  ...["button", "textarea", "label", "font", "span", "div", "section", "x-widget"].map((t): Case => [`<${t}> keeps words`, `<${t}>${t}word</${t}>`, [`${t}word`]]),
  ["comment", `<!-- gone -->`, []],
  ["word o:p", `<o:p></o:p>`, []],
];
const CASES = [...SCHEMES, ...ATTRS, ...NODES];

let editor: Editor;
let unmount: () => void;
const wait = (ms: number) => act(async () => new Promise((r) => setTimeout(r, ms)));
beforeAll(async () => {
  await loadKit();
  const ydoc = new Y.Doc();
  prosemirrorJSONToYXmlFragment(pmSchema(), { type: "doc", content: [{ type: "paragraph", attrs: { blockId: "p0aaaaaaaa" } }] }, ydoc.getXmlFragment("default"));
  const services = { openLink() {}, searchPages: async () => [], unfurl: async () => null } as unknown as DocServices;
  const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
  const r = render(<DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />);
  unmount = () => r.unmount();
  for (let i = 0; i < 200 && !r.container.querySelector<HTMLElement & { editor?: Editor }>(".ProseMirror")?.editor; i += 1) await wait(20);
  editor = (r.container.querySelector(".ProseMirror") as unknown as { editor: Editor }).editor;
});
afterAll(() => unmount());

async function paste(data: Record<string, string>) {
  editor.commands.setContent({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x" }] }] });
  editor.commands.setTextSelection(2);
  const e = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(e, "clipboardData", { value: { types: Object.keys(data), getData: (t: string) => data[t] ?? "", files: [], items: [] } });
  await act(async () => void editor.view.dom.dispatchEvent(e));
  for (let i = 0; i < 100 && !editor.state.doc.textContent.includes("bold"); i += 1) await wait(10);
}

/** Everything around the refused item is there, with its formatting and structure. */
function kept(words: string[]) {
  const text = editor.state.doc.textContent.replace(/https?:\/\//g, "");
  const bold: string[] = [];
  const links: string[] = [];
  let list = false;
  editor.state.doc.descendants((n) => {
    if (n.type.name === "bulletList") list = true;
    if (n.isText && n.marks.some((m) => m.type.name === "bold")) bold.push(n.text ?? "");
    n.marks.forEach((m) => m.type.name === "link" && !linkAllowed(m.attrs.href) && links.push(String(m.attrs.href)));
  });
  return { missing: ["alpha", "omega", "bravo", "bold", ...words].filter((w) => !text.includes(w)), bold, list, links, gone: text.includes("gone") };
}

const OK = (words: string[], gone = false) => ({ missing: [], bold: ["bold"], list: true, links: [], gone, words });

describe.each([
  ["HTML, paste kit loaded", false],
  ["HTML, before the paste kit loaded", true],
])("%s", (_, early) => {
  it.each(CASES)("%s", async (_name, item, words) => {
    gate.early = early;
    const html = `<p>alpha ${item} omega</p><ul><li><p>bravo <strong>bold</strong></p></li></ul>`;
    await paste({ "text/html": html, "text/plain": "alpha omega bravo bold" });
    gate.early = false;
    expect(JSON.stringify({ ...kept(words), words })).toBe(JSON.stringify(OK(words)));
  });
});

const MD_SCHEMES: Case[] = ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "https://u:pw@h.example.com/", "//evil.example.com/x"].map(
  (href, i): Case => [`md link ${href.slice(0, 24)}`, `[mdword${i}](${href})`, [`mdword${i}`]],
);
const MD_CASES: Case[] = [...MD_SCHEMES, ["md image http", `![pic](http://h.example.com/a.png)`, []], ...CASES.filter(([, item]) => !item.startsWith("</p>"))];

/** Form controls arrive as the plain text a reader saw, never parsed: a field's text, a list's chosen option. */
describe("form control text is plain text only", () => {
  it.each([false, true])("textarea and option (before the kit loaded: %s)", async (early) => {
    gate.early = early;
    const html = `<p>alpha <textarea><b>typed</b> &lt;i&gt;x</textarea> <select><option>gone</option><option selected><b>chosen</b></option></select> <option><b>lone</b></option> omega</p><ul><li><p>bravo <strong>bold</strong></p></li></ul>`;
    await paste({ "text/html": html, "text/plain": "alpha omega bravo bold" });
    gate.early = false;
    const words = ["<b>typed</b> <i>x", "chosen", "lone"];
    expect(JSON.stringify({ ...kept(words), words })).toBe(JSON.stringify(OK(words)));
  });
});

describe("the text-only fallback (htmlAsText) keeps reader text only", () => {
  it.each([...HIDDEN, ...DROPPED.map((t): Case => [`<${t}>`, `<${t}>gone</${t}>`, []])])("%s", async (_name, item) => {
    const { htmlAsText } = await import("./lazy");
    const out = htmlAsText(`<p>alpha ${item} omega</p>`);
    expect([out.includes("alpha"), out.includes("omega"), out.includes("gone")]).toEqual([true, true, false]);
  });
});

/** Markdown keeps raw HTML as the literal text the person wrote (inert; a URL in it is an ordinary smart link, its
 * label drops the scheme); markdown syntax keeps its words. */
describe("markdown text", () => {
  it.each(MD_CASES)("%s", async (_name, item, words) => {
    await paste({ "text/plain": `alpha ${item} omega\n\n- bravo **bold**` });
    const literal = item.startsWith("<");
    const w = literal ? [item.replace(/https?:\/\//g, "")] : words;
    expect(JSON.stringify({ ...kept(w), words: w })).toBe(JSON.stringify(OK(w, literal && item.includes("gone"))));
  });
});

/** The host's insertContent(markdown) is a paste: the same refusals, the same "loses nothing else". */
describe("host insertContent(markdown)", () => {
  it.each([...MD_SCHEMES, ["md image http", `![pic](http://h.example.com/a.png)`, []] as Case])("%s", async (_name, item, words) => {
    editor.commands.setContent({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x" }] }] });
    editor.commands.setTextSelection(2);
    expect(makeApi(editor, { openFind() {}, openShortcuts() {} }).insertContent(`alpha ${item} omega\n\n- bravo **bold**`)).toBe(true);
    expect(JSON.stringify({ ...kept(words), words })).toBe(JSON.stringify(OK(words)));
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
