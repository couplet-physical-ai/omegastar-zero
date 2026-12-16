// @vitest-environment jsdom
// Code colour, compared deterministically (the parity test compares the rest): once the highlighter settles, the live
// DOM's colour runs equal the highlighter's own spans; DocStatic paints the same text, uncoloured; only scope classes.
import "../../../testing/setup";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import type { Editor, JSONContent } from "@tiptap/core";
import DocEditorImpl from "../../DocEditorImpl";
import { DocStatic } from "../../../DocStatic";
import { COLOUR_CLASSES, highlightSettled, kickHighlighting } from "./codeHighlight";
import { canonicalLanguage } from "./languages";
import type { DocServices } from "../../../types";

const code = (id: string, language: string, text: string): JSONContent => ({ type: "codeBlock", attrs: { blockId: id, language }, content: [{ type: "text", text }] });
const HTML = `<style>p { color: red }</style><script>let a = "<b>" + 1;</script><p class="x" onclick="f()">hi &amp; bye</p>`;
const DOC = {
  type: "doc",
  content: [
    code("c1aaaaaaaa", "rust", 'fn main() {\n    println!("hi {}", 1 + 2); // done\n}'),
    code("c2aaaaaaaa", "html", HTML),
    code("c3aaaaaaaa", "constructor", "class A extends B { constructor() {} }"),
    code("c4aaaaaaaa", "__proto__", "let x = 1;"),
    code("c5aaaaaaaa", 'x" onmouseover="alert(1)', "let y = 2;"),
  ],
};
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const services = { openLink: () => {} } as unknown as DocServices;

type Run = [text: string, cls: string];
/** Text of a code element as runs of equal class (the classes of the spans around each text node). */
function runs(codeEl: Element): Run[] {
  const out: Run[] = [];
  const walker = document.createTreeWalker(codeEl, NodeFilter.SHOW_TEXT);
  for (let t = walker.nextNode(); t; t = walker.nextNode()) {
    const cls: string[] = [];
    for (let e = t.parentElement; e && e !== codeEl; e = e.parentElement) if (e.tagName === "SPAN" && e.className) cls.unshift(e.className);
    push(out, t.textContent ?? "", cls.join(" "));
  }
  return out;
}
function push(out: Run[], text: string, cls: string) {
  const last = out.at(-1);
  if (last && last[1] === cls) last[0] += text;
  else if (text) out.push([text, cls]);
}
/** The highlighter's own spans for `text`, filtered to the scope classes, as the same runs. */
function expected(spans: { from: number; to: number; cls: string }[], text: string): Run[] {
  const out: Run[] = [];
  let at = 0;
  for (const s of spans) {
    push(out, text.slice(at, s.from), "");
    push(out, text.slice(s.from, s.to), s.cls.split(" ").filter((c) => COLOUR_CLASSES.has(c)).join(" "));
    at = s.to;
  }
  push(out, text.slice(at), "");
  return out;
}
const codeOf = (root: Element, id: string) => root.querySelector(`[data-block-id="${id}"] code`)!;
const colour = (root: Element) => [...root.querySelectorAll("code span")];
const classesUnder = (root: Element) => colour(root).flatMap((e) => [...e.classList]);

afterEach(cleanup);

describe("code colour", { timeout: 60000 }, () => {
  it("live colour, once the highlighter settles, is the highlighter's own spans; DocStatic has the same text", async () => {
    const s = render(<DocStatic doc={DOC} width="narrow" services={services} />);
    const staticRoot = s.container.querySelector(".ProseMirror")!;
    const Y = await import("yjs");
    const { prosemirrorJSONToYXmlFragment } = await import("@tiptap/y-tiptap");
    const { Awareness } = await import("y-protocols/awareness");
    const { pmSchema } = await import("../../../../schema/pm");
    const ydoc = new Y.Doc();
    const valid = { ...DOC, content: DOC.content.map((c, i) => (i === 4 ? code("c5aaaaaaaa", "rust", "let y = 2;") : c)) };
    prosemirrorJSONToYXmlFragment(pmSchema(), valid, ydoc.getXmlFragment("default"));
    (ydoc.getXmlFragment("default").get(4) as InstanceType<typeof Y.XmlElement>).setAttribute("language", 'x" onmouseover="alert(1)');
    const l = render(<DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />);
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    const pm = l.container.querySelector(".ProseMirror") as HTMLElement & { editor: Editor };
    kickHighlighting(pm.editor.view);
    await act(() => highlightSettled(pm.editor.view));

    const hl = await import("./hljs");
    for (const [id, lang] of [["c1aaaaaaaa", "rust"], ["c2aaaaaaaa", "html"]]) {
      const text = codeOf(staticRoot, id!).textContent!;
      expect(runs(codeOf(staticRoot, id!)), "DocStatic paints no colour").toEqual([[text, ""]]);
      const live = runs(codeOf(pm, id!));
      expect(live.map((r) => r[0]).join("")).toBe(text);
      expect(live.filter((r) => r[1]).length, `${lang} is coloured`).toBeGreaterThan(3);
      expect(live).toEqual(expected(hl.spans(lang!, text), text));
    }
    for (const id of ["c3aaaaaaaa", "c4aaaaaaaa", "c5aaaaaaaa"]) {
      expect(runs(codeOf(pm, id)), id).toEqual([[codeOf(staticRoot, id).textContent!, ""]]);
    }
    expect(["constructor", "__proto__", "toString"].map(canonicalLanguage).filter((lang) => !!lang && hl.hasGrammar(lang))).toEqual([]);
    expect(classesUnder(pm).filter((c) => !COLOUR_CLASSES.has(c))).toEqual([]);
    expect(colour(pm).filter((e) => [...e.attributes].some((a) => a.name !== "class"))).toEqual([]);
  });

  it("the class vocabulary covers every scope the bundled grammars can emit", () => {
    const src = readFileSync(resolve(__dirname, "hljs.ts"), "utf8");
    const req = createRequire(resolve(__dirname, "hljs.ts"));
    const hljs = req("highlight.js/lib/core");
    for (const m of src.matchAll(/import\("(highlight\.js\/lib\/languages\/[\w-]+)"\)/g)) hljs.registerLanguage(m[1], req(m[1]!));
    const scopes = new Set<string>();
    const seen = new Set<object>();
    const walk = (mode: Record<string, unknown> | undefined) => {
      if (!mode || typeof mode !== "object" || seen.has(mode)) return;
      seen.add(mode);
      for (const k of ["scope", "className", "beginScope", "endScope"]) for (const v of mode[k] && typeof mode[k] === "object" ? Object.values(mode[k] as object) : [mode[k]]) if (typeof v === "string") scopes.add(v);
      const kw = mode.keywords;
      if (kw && typeof kw === "object" && !Array.isArray(kw)) for (const k of Object.keys(kw)) if (k !== "$pattern") scopes.add(k);
      for (const c of [...((mode.contains as never[]) ?? []), ...((mode.variants as never[]) ?? []), mode.starts]) walk(c as never);
    };
    for (const name of hljs.listLanguages()) walk(hljs.getLanguage(name));
    const classes = [...scopes].filter((sc) => sc && !sc.startsWith("_")).flatMap((sc) => sc.split(".").map((d, i) => (i ? d + "_".repeat(i) : `hljs-${d}`)));
    expect(scopes.size).toBeGreaterThan(30);
    expect([...new Set(classes)].filter((c) => !COLOUR_CLASSES.has(c))).toEqual([]);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
