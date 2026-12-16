// @vitest-environment jsdom
// No outside content skips a cleaner. Three gates, one rule set: insertClean (sealed values only: paste, drop, the
// host API), ProseMirror's clipboard parse (transformPastedHTML), and spreadsheet tables (tables/clipboard.ts).
import "../../testing/setup";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import DocEditorImpl from "../DocEditorImpl";
import { pmSchema } from "../../../schema/pm";
import { linkAllowed } from "../../../schema/url";
import { markAttrs, nodeAttrs } from "../../../schema/check";
import type { DocServices } from "../../types";
import { loadKit } from "./lazy";
import { insertClean, seal } from "./insert";
import { makeApi } from "../api";
import { loadClipboard } from "../features/tables/paste";
import { pickItem } from "../features/slash/run";
import type { SlashItem } from "../features/slash/catalog";

const gate = vi.hoisted(() => ({ early: false }));
vi.mock("./lazy", async (importOriginal) => {
  const m = await importOriginal<typeof import("./lazy")>();
  return { ...m, kitReady: () => (gate.early ? null : m.kitReady()) };
});

const ROOT = join(__dirname, "..", "..");
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return f === "dev" ? [] : sources(p);
    return /\.tsx?$/.test(f) && !/\.test\.tsx?$|testkit/.test(f) ? [p] : [];
  });
}
/** Every source line that matches, as "path: code". */
const callers = (re: RegExp) =>
  sources(ROOT).flatMap((p) => readFileSync(p, "utf8").split("\n").filter((l) => re.test(l) && !/^\s*(\/\/|\*|\/\*)/.test(l)).map(() => relative(ROOT, p)));

describe("one door", () => {
  it("only the gates insert or parse outside content", () => {
    expect([...new Set(callers(/\.(insertContent|insertContentAt|setContent)\(/))].toSorted()).toEqual([
      "impl/features/slash/run.ts", // puts back the "/query" the person typed when a command fails
      "impl/features/tables/Picker.tsx", // the key the person pressed in the size picker
      "impl/paste/insert.ts",
    ]);
    expect([...new Set(callers(/\bseal\(/))].toSorted()).toEqual(["impl/paste/insert.ts", "impl/paste/kit.ts"]);
    expect([...new Set(callers(/transformPastedHTML|clipboardTextParser|transformPasted\b/))]).toEqual(["impl/paste/index.ts"]);
    expect([...new Set(callers(/DOMParser\.fromSchema\(/))]).toEqual(["impl/features/tables/clipboard.ts"]);
  });
});

let editor: Editor;
let unmount: () => void;
const wait = (ms: number) => act(async () => new Promise((r) => setTimeout(r, ms)));
beforeAll(async () => {
  await Promise.all([loadKit(), loadClipboard()]);
  const ydoc = new Y.Doc();
  prosemirrorJSONToYXmlFragment(pmSchema(), { type: "doc", content: [{ type: "paragraph", attrs: { blockId: "p0aaaaaaaa" } }] }, ydoc.getXmlFragment("default"));
  const services = { openLink() {}, searchPages: async () => [], unfurl: async () => null } as unknown as DocServices;
  const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
  const r = render(<DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />);
  unmount = () => r.unmount();
  for (let i = 0; i < 200 && !r.container.querySelector<HTMLElement & { editor?: Editor }>(".ProseMirror")?.editor; i += 1) await wait(20);
  editor = (r.container.querySelector(".ProseMirror") as unknown as { editor: Editor }).editor;
  editor.view.posAtCoords = () => ({ pos: 1, inside: -1, affinity: 0 });
});
afterAll(() => unmount());

const reset = () => {
  editor.commands.setContent({ type: "doc", content: [{ type: "paragraph", attrs: { blockId: "p0aaaaaaaa" } }] });
  editor.commands.setTextSelection(1);
};

const HOSTILE =
  `<p>alpha <span style="position:fixed;background:url(https://e.example/x)" onclick="x()" data-evil="1">beta</span> <a href="javascript:alert(1)">gamma</a>` +
  ` <span hidden>gone</span><span style="display:none">gone</span><script>gone()</script></p>` +
  `<pre data-language="x{}y"><code class="language-x{}y">delta</code></pre><ol start="-5"><li><p>epsilon</p></li></ol>` +
  `<h1 style="text-align:evil">zeta</h1><table><tr><td colspan="99999" style="background:url(https://e.example/y)">eta</td></tr></table>`;

/** What must hold after any outside content: the schema's sanitizer has nothing left to change, no refused link,
 * no non-reader text, no blockId from outside. */
function audit(doc: PMNode) {
  const bad: string[] = [];
  doc.descendants((n) => {
    const fixed = nodeAttrs(n.type.name, n.attrs);
    for (const k of Object.keys(fixed)) if (!Object.is(fixed[k], n.attrs[k])) bad.push(`${n.type.name}.${k}=${JSON.stringify(n.attrs[k])}`);
    for (const m of n.marks) {
      const mf = markAttrs(m.type.name, m.attrs);
      for (const k of Object.keys(mf)) if (!Object.is(mf[k], m.attrs[k])) bad.push(`${m.type.name}.${k}=${JSON.stringify(m.attrs[k])}`);
      if (m.type.name === "link" && !linkAllowed(m.attrs.href)) bad.push(`link ${m.attrs.href}`);
    }
    if (n.attrs.blockId === "dupblock01") bad.push("outside blockId");
    return true;
  });
  if (doc.textContent.includes("gone")) bad.push("non-reader text");
  return bad;
}

async function clip(type: "paste" | "drop", data: Record<string, string>) {
  const e = new Event(type, { bubbles: true, cancelable: true });
  const dt = { types: Object.keys(data), getData: (t: string) => data[t] ?? "", files: [], items: [] };
  Object.defineProperty(e, type === "paste" ? "clipboardData" : "dataTransfer", { value: dt });
  Object.assign(e, { clientX: 5, clientY: 5 });
  await act(async () => void editor.view.dom.dispatchEvent(e));
  for (let i = 0; i < 100 && !editor.state.doc.textContent.includes("alpha"); i += 1) await wait(10);
}

const HOSTILE_JSON = [
  { type: "paragraph", attrs: { blockId: "dupblock01", textAlign: "evil", indent: 99 }, content: [{ type: "text", text: "alpha", marks: [{ type: "link", attrs: { href: "javascript:x" } }, { type: "evilMark" }] }] },
  { type: "heading", attrs: { level: 9, blockId: "dupblock01" }, content: [{ type: "text", text: "beta" }] },
  { type: "codeBlock", attrs: { language: "a b{}" }, content: [{ type: "text", text: "gamma" }] },
  { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", attrs: { colspan: 99999, background: "url(x)" }, content: [{ type: "paragraph", content: [{ type: "text", text: "delta" }] }] }] }] },
  { type: "x-unknown", content: [{ type: "text", text: "epsilon" }] },
];

describe("every entry point that takes outside content is cleaned", () => {
  const cases: [string, () => Promise<unknown>, string[]][] = [
    ["paste HTML (ProseMirror's clipboard parse, kit loaded)", () => clip("paste", { "text/html": HOSTILE, "text/plain": "alpha" }), ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta"]],
    ["paste HTML before the paste kit loaded (insertClean)", async () => ((gate.early = true), await clip("paste", { "text/html": HOSTILE, "text/plain": "alpha" }), (gate.early = false)), ["alpha", "gamma", "delta", "eta"]],
    ["paste of a page's fake ProseMirror slice (data-pm-slice)", () => clip("paste", { "text/html": `<meta charset="utf-8"><div data-pm-slice="0 0 []">${HOSTILE}</div>`, "text/plain": "alpha" }), ["alpha", "beta", "gamma", "delta", "eta"]],
    ["drop HTML from outside (ProseMirror's clipboard parse, kit loaded)", () => clip("drop", { "text/html": HOSTILE, "text/plain": "alpha" }), ["alpha", "gamma", "eta"]],
    ["drop HTML before the paste kit loaded (insertClean)", async () => ((gate.early = true), await clip("drop", { "text/html": HOSTILE }), (gate.early = false)), ["alpha", "gamma", "eta"]],
    // Markdown's raw HTML is the person's own literal text (inert), never markup.
    ["paste markdown text (insertClean)", () => clip("paste", { "text/plain": `alpha [gamma](javascript:x) <span hidden>kept</span>\n\n- **beta**\n\n\`\`\`x{}y\ndelta\n\`\`\`` }), ["alpha", "gamma", "<span hidden>kept</span>", "beta", "delta"]],
    ["paste a spreadsheet table (tables/clipboard.ts)", () => clip("paste", { "text/html": `<table><tr><td>alpha <a href="javascript:x">gamma</a><span style="display:none">gone</span><script>gone</script></td><td colspan="9">beta</td></tr></table>`, "text/plain": "alpha\tbeta" }), ["alpha", "gamma", "beta"]],
    ["host insertContent, markdown", async () => makeApi(editor, { openFind() {}, openShortcuts() {} }).insertContent(`alpha [gamma](javascript:x) <script>kept()</script>\n\n# beta`), ["alpha", "gamma", "<script>kept()</script>", "beta"]],
    ["host insertContent, JSON", async () => makeApi(editor, { openFind() {}, openShortcuts() {} }).insertContent(HOSTILE_JSON, { format: "json" }), ["alpha", "beta", "gamma", "delta", "epsilon"]],
    ["host insertContent, JSON string", async () => makeApi(editor, { openFind() {}, openShortcuts() {} }).insertContent(JSON.stringify(HOSTILE_JSON), { format: "json" }), ["alpha", "beta", "gamma", "delta", "epsilon"]],
    ["host insertContent, text", async () => makeApi(editor, { openFind() {}, openShortcuts() {} }).insertContent(`alpha <a href="javascript:x">gamma</a>`, { format: "text" }), ["alpha", "gamma"]],
  ];
  it.each(cases)("%s", async (_name, run, words) => {
    reset();
    await run();
    await wait(30);
    const text = editor.state.doc.textContent;
    expect({ missing: words.filter((w) => !text.includes(w)), bad: audit(editor.state.doc) }).toEqual({ missing: [], bad: [] });
  });

  it("the attr guard resets, at creation, what the schema refuses (clamp or default), whatever the path", async () => {
    reset();
    makeApi(editor, { openFind() {}, openShortcuts() {} }).insertContent(HOSTILE_JSON, { format: "json" });
    const found: Record<string, unknown> = {};
    editor.state.doc.descendants((n) => {
      if (n.type.name === "heading") found.level = n.attrs.level;
      if (n.type.name === "codeBlock") found.language = n.attrs.language;
      if (n.type.name === "tableCell") found.colspan = n.attrs.colspan;
      return true;
    });
    expect(found).toEqual({ level: nodeAttrs("heading", { level: 9 }).level, language: nodeAttrs("codeBlock", { language: "a b{}" }).language, colspan: nodeAttrs("tableCell", { colspan: 99999 }).colspan });
    expect(found.level).not.toBe(9);
    expect(found.colspan).not.toBe(99999);
  });
});

describe("insertClean takes only sealed values", () => {
  it("refuses a plain or forged value, and a sealed one only once", () => {
    reset();
    const plain = { html: "<p>forged</p>" };
    expect(insertClean(editor, plain as never, { ui: "api" })).toBe(false);
    expect(insertClean(editor, Object.freeze({ ...plain }) as never, { ui: "api" })).toBe(false);
    const ok = seal({ html: "<p>sealed</p>" });
    expect(insertClean(editor, ok, { ui: "api" })).toBe(true);
    expect(insertClean(editor, ok, { ui: "api" })).toBe(false);
    expect([editor.state.doc.textContent.includes("forged"), (editor.state.doc.textContent.match(/sealed/g) ?? []).length]).toEqual([false, 1]);
  });
});

const only = () => {
  const kinds = new Set<string>();
  editor.state.doc.descendants((n) => void (kinds.add(n.type.name), n.marks.forEach((m) => kinds.add(m.type.name))));
  return [...kinds].toSorted();
};
const cell = (text?: string) => ({ type: "tableCell", content: [{ type: "paragraph", content: text ? [{ type: "text", text }] : [] }] });

/** The two exempt callers only ever put back what the person typed, as a text node: never parsed markup. */
describe("the exempt internal callers insert plain text only", () => {
  const MARKUP = `<img src="https://evil.example/x.png" onerror="alert(1)"><a href="javascript:x">y</a>`;

  it("slash: a command that fails puts the typed /query back as text", async () => {
    editor.commands.setContent({ type: "doc", content: [{ type: "table", content: [{ type: "tableRow", content: [cell(`/${MARKUP}`), cell()] }] }] });
    let from = 0;
    editor.state.doc.descendants((n, pos) => void (n.isText && !from && (from = pos)));
    const ok = pickItem(editor, { from, to: from + 1 + MARKUP.length }, { id: "table", cmd: "osInsertTable", args: [{ rows: 2, cols: 2 }] } as unknown as SlashItem);
    expect(ok).toBe(false);
    expect([editor.state.doc.textContent, only()]).toEqual([`/${MARKUP}`, ["paragraph", "table", "tableCell", "tableRow", "text"]]);
  });

  it("table picker: a typed character goes in as that character", async () => {
    reset();
    act(() => void editor.commands.osInsertTable());
    await wait(100);
    const grid = document.querySelector<HTMLElement>(".os-tbl-picker-grid");
    expect(grid).not.toBeNull();
    act(() => void grid!.dispatchEvent(new KeyboardEvent("keydown", { key: "<", bubbles: true, cancelable: true })));
    await wait(30);
    expect([editor.state.doc.textContent, only()]).toEqual(["<", ["paragraph", "text"]]);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
