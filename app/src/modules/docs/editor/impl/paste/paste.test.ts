// @vitest-environment jsdom
import "../../testing/setup";
import { describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import { DOMParser as PMParser, type Node } from "@tiptap/pm/model";
import { buildExtensions } from "../extensions";
import { cleanPastedHtml, colorToken } from "./clean";
import { markdownToHtml } from "./markdown";
import { looksLikeMarkdown } from "./detect";
import { linkifySegments } from "./linkify";
import { pastePlan, textToParagraphs } from "./index";

const schema = getSchema(buildExtensions());
const parse = (html: string): Node => {
  const el = document.createElement("div");
  el.innerHTML = cleanPastedHtml(html);
  return PMParser.fromSchema(schema).parse(el);
};
const types = (doc: Node) => doc.content.content.map((n) => n.type.name);
const clip = (data: Record<string, string>) => ({ types: Object.keys(data), getData: (t: string) => data[t] ?? "" });

describe("pasted HTML is cleaned to the schema", () => {
  it("Google Docs: drops the font-weight:normal wrapper, style runs become marks", () => {
    const doc = parse('<b style="font-weight:normal" id="docs-internal-guid-1"><p><span style="font-weight:700">Bold</span> <span style="font-style:italic;color:#000000">it</span></p></b>');
    const p = doc.firstChild!;
    expect(p.type.name).toBe("paragraph");
    expect(p.child(0).marks.map((m) => m.type.name)).toEqual(["bold"]);
    expect(p.child(2).marks.map((m) => m.type.name)).toEqual(["italic"]);
  });

  it("Google Docs: flat lists with aria-level become nested lists", () => {
    const doc = parse('<ul><li aria-level="1"><p>a</p></li><li aria-level="2"><p>b</p></li><li aria-level="1"><p>c</p></li></ul>');
    const list = doc.firstChild!;
    expect(list.type.name).toBe("bulletList");
    expect(list.childCount).toBe(2);
    expect(list.child(0).child(1).type.name).toBe("bulletList");
  });

  it("Word: mso-list paragraphs become an ordered list", () => {
    const html = '<p class=MsoListParagraph style="mso-list:l0 level1 lfo1"><span style="mso-list:Ignore">1.</span>one</p><p class=MsoListParagraph style="mso-list:l0 level1 lfo1"><span style="mso-list:Ignore">2.</span>two</p>';
    const doc = parse(html);
    expect(types(doc)).toEqual(["orderedList"]);
    expect(doc.firstChild!.childCount).toBe(2);
  });

  it("Confluence: panels, status lozenges and task lists map to our nodes", () => {
    const doc = parse(
      '<div class="confluence-information-macro confluence-information-macro-tip"><div class="confluence-information-macro-body"><p>Tip!</p></div></div>' +
        '<p><span class="status-macro aui-lozenge aui-lozenge-success">DONE</span></p>' +
        '<ul class="inline-task-list"><li class="checked">ship</li><li>test</li></ul>',
    );
    expect(types(doc)).toEqual(["panel", "paragraph", "taskList"]);
    expect(doc.child(0).attrs.kind).toBe("tip");
    expect(doc.child(1).firstChild!.type.name).toBe("status");
    expect(doc.child(1).firstChild!.attrs).toMatchObject({ text: "DONE", tone: "success" });
    expect(doc.child(2).child(0).attrs.checked).toBe(true);
    expect(doc.child(2).child(1).attrs.checked).toBe(false);
  });

  it("drops scripts, event handlers and unsafe link schemes", () => {
    const out = cleanPastedHtml('<p onclick="x()">a<script>alert(1)</script><a href="javascript:alert(1)">b</a><img src="x" onerror="y"></p>');
    expect(out).not.toMatch(/script|onclick|onerror|javascript/);
  });

  it("trims a URL as docmodel's readers do (ASCII whitespace + U+00A0, surrounding only), then the one URL rule", () => {
    const href = (h: string) => /href="([^"]*)"/.exec(cleanPastedHtml(`<p><a href="${h}">x</a></p>`))?.[1] ?? null;
    expect(href("https://example.com/x&nbsp;")).toBe("https://example.com/x");
    expect(href("&nbsp; https://example.com/x\n")).toBe("https://example.com/x");
    expect(href("https://example.com/x&#x2003;")).toBeNull();
    expect(href("https://user@example.com/x")).toBeNull();
    expect(href("https://example.com/@user?u=a@b.c")).toBe("https://example.com/@user?u=a@b.c");
    const img = (src: string) => cleanPastedHtml(`<p><img src="${src}"></p>`).includes("data-src");
    expect([img("https://example.com/a.png&nbsp;"), img("https://user@example.com/a.png"), img("http://example.com/a.png")]).toEqual([true, false, false]);
  });

  it("maps colours to content tokens, greys to none", () => {
    expect(colorToken("rgb(220, 38, 38)")).toBe("red");
    expect(colorToken("#1a73e8")).toBe("blue");
    expect(colorToken("#333333")).toBeNull();
    const doc = parse('<table><tr><td style="background-color:#d9ead3">x</td></tr></table>');
    expect(doc.firstChild!.firstChild!.firstChild!.attrs.background).toBe("green");
  });
});

describe("markdown and plain text", () => {
  it("detects markdown and keeps 2 * 3 * 4 as plain text", () => {
    expect(looksLikeMarkdown("- a\n- b")).toBe(true);
    expect(looksLikeMarkdown("use **bold**")).toBe(true);
    expect(looksLikeMarkdown("2 * 3 * 4")).toBe(false);
  });

  it("parses headings, task lists, code with language, alerts; raw HTML stays text", () => {
    const doc = parse(markdownToHtml("# Title\n\n- [x] done\n- [ ] todo\n\n```rust\nfn main() {}\n```\n\n> [!WARNING]\n> careful\n\n<b>raw</b>"));
    expect(types(doc)).toEqual(["heading", "taskList", "codeBlock", "panel", "paragraph"]);
    expect(doc.child(1).child(0).attrs.checked).toBe(true);
    expect(doc.child(2).attrs.language).toBe("rust");
    expect(doc.child(3).attrs.kind).toBe("warning");
    expect(doc.child(4).textContent).toBe("<b>raw</b>");
  });

  it("keeps lines: each non-empty line is its own paragraph, blank lines only separate, URLs link", () => {
    const paras = textToParagraphs("a\nb https://x.example/z.\n\nc");
    expect(paras.map((p) => p.content!.map((n) => n.text).join(""))).toEqual(["a", "b https://x.example/z.", "c"]);
    expect(paras[1]!.content!.map((n) => n.type)).toEqual(["text", "text", "text"]);
    expect(paras[1]!.content![1]!.marks![0]!.attrs!.href).toBe("https://x.example/z");
    expect(textToParagraphs("Agenda\r\nBudget review\n \nHiring\n").length).toBe(3);
  });

  it("underscores are plain text: never markdown evidence, never intraword emphasis", () => {
    expect([looksLikeMarkdown("Edit __init__.py and __main__.py"), looksLikeMarkdown("my _private_ value")]).toEqual([false, false]);
    const doc = parse(markdownToHtml("- Edit __init__.py\n- see x.__dict__ and my_long_name\n- **bold** and _it_"));
    expect(doc.textContent).toBe("Edit __init__.pysee x.__dict__ and my_long_namebold and it");
    const marked = (i: number) => doc.firstChild!.child(i).firstChild!.content.content.filter((n) => n.marks.length).map((n) => n.text);
    expect([marked(0), marked(1), marked(2)]).toEqual([[], [], ["bold", "it"]]);
  });

  it("linkify leaves punctuation and glued schemes alone", () => {
    expect(linkifySegments("see (https://a.b/c_(d)).").map((s) => s.text)).toEqual(["see (", "https://a.b/c_(d)", ")."]);
    expect(linkifySegments("foohttps://a.b").every((s) => s.kind === "text")).toBe(true);
  });

  it("plans: our slices and files go to defaults, VS Code becomes code", () => {
    expect(pastePlan(clip({ "text/html": '<p data-pm-slice="1 1 []">x</p>', "text/plain": "x" }))).toBeNull();
    expect(pastePlan(clip({ Files: "", "text/plain": "" }))).toBeNull();
    expect(pastePlan(clip({ "text/plain": "https://a.b/c" }))).toBeNull();
    expect(pastePlan(clip({ "text/plain": "a\nb", "vscode-editor-data": '{"mode":"rust"}' }))).toEqual({ kind: "code", text: "a\nb", language: "rust" });
    expect(pastePlan(clip({ "text/plain": "- a\n- b", "text/html": '<div style="white-space:pre"><span>- a</span></div>' }))?.kind).toBe("markdown");
    expect(pastePlan(clip({ "text/plain": "one line" }))).toBeNull();
  });
});
