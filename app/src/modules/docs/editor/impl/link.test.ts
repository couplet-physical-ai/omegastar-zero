// @vitest-environment jsdom
import "../testing/setup";
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { buildExtensions } from "./extensions";
import cases from "../../../../../../contract/docs/schema/url-cases.json";

const editors: Editor[] = [];
afterEach(() => editors.splice(0).forEach((e) => e.destroy()));
const make = () => {
  const e = new Editor({ element: document.createElement("div"), extensions: buildExtensions(), content: "<p></p>" });
  editors.push(e);
  return e;
};
const type = (e: Editor, text: string) => {
  for (const ch of text) e.view.dispatch(e.state.tr.insertText(ch));
};
const links = (e: Editor) => {
  const out: string[] = [];
  e.state.doc.descendants((n) => {
    const l = n.marks.find((m) => m.type.name === "link");
    if (n.isText && l) out.push(`${n.text}→${l.attrs.href}`);
  });
  return out;
};

describe("link mark (own autolink, explicit-scheme rule)", () => {
  it("links a typed http(s) URL on the following space, keeping sentence punctuation out", () => {
    const e = make();
    type(e, "see https://example.com/a. ");
    expect(links(e)).toEqual(["https://example.com/a→https://example.com/a"]);
  });
  it("links inside () or [] but never a bare domain or a javascript: URL", () => {
    const e = make();
    type(e, "(https://x.example/y) example.com javascript:alert(1) ");
    expect(links(e)).toEqual(["https://x.example/y→https://x.example/y"]);
  });
  it("does not link inside inline code", () => {
    const e = make();
    e.commands.setMark("code");
    type(e, "https://example.com/c ");
    expect(links(e)).toEqual([]);
  });
  it("pasting one URL over a selection links the selection", () => {
    const e = make();
    type(e, "the docs");
    e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, 5, 9)));
    e.view.pasteText("https://docs.example.com/x");
    expect(links(e)).toEqual(["docs→https://docs.example.com/x"]);
  });
  it("parses only allowed hrefs from HTML", () => {
    const e = make();
    e.commands.setContent('<p><a href="https://ok.example/">ok</a> <a href="javascript:alert(1)">bad</a></p>');
    expect(links(e)).toEqual(["ok→https://ok.example/"]);
  });
});

// docs-qa's attack list lives in schema/url-cases.json (docmodel runs it too): every refused link case is tried
// typed, pasted, autolinked and set programmatically.
const LINK_CASES = (cases as { value: string; relative: boolean; schemes: string[]; allowed: boolean }[]).filter((c) => c.relative && c.schemes.includes("mailto"));
const HOSTILE = LINK_CASES.filter((c) => !c.allowed).map((c) => c.value);
// oxlint-disable-next-line eslint/no-control-regex -- control characters are what it looks for
const FORBIDDEN = /[\u0000-\u0020\u007f-\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;

// One editor per test, reset per case: building the full extension set for each of ~50 cases timed out under load.
const fresh = (e: Editor) => (e.commands.setContent("<p></p>"), e);

describe("only schema/url.ts decides what is a link", () => {
  it("refuses every hostile href set programmatically (setMark), and keeps the text", () => {
    const ed = make();
    for (const href of HOSTILE) {
      const e = fresh(ed);
      type(e, "click");
      e.view.dispatch(e.state.tr.addMark(1, 6, e.schema.marks.link!.create({ href })));
      expect(links(e), href).toEqual([]);
      expect(e.state.doc.textContent).toBe("click");
      expect(e.view.dom.querySelector("a")).toBeNull();
    }
  });
  it("refuses them from pasted or set HTML, and from insertContent JSON", () => {
    const e = make();
    for (const href of HOSTILE) {
      e.commands.setContent(`<p><a href="${href.replace(/"/g, "&quot;")}">x</a></p>`);
      e.commands.insertContent({ type: "text", text: "y", marks: [{ type: "link", attrs: { href } }] });
      // The HTML parser turns NUL into U+FFFD: "https://a.example/\ufffdx" is then an ordinary https URL.
      expect(links(e).filter((l) => !(href.includes("\u0000") && l.includes("\ufffd"))), href).toEqual([]);
    }
  });
  it("never autolinks them when typed (a value with a space would be two words, so those are left out)", () => {
    const ed = make();
    for (const href of HOSTILE.filter((h) => !FORBIDDEN.test(h))) {
      const e = fresh(ed);
      e.view.dispatch(e.state.tr.insertText(`${href} `));
      expect(links(e), href).toEqual([]);
    }
  });
  it("keeps an IDN look-alike exactly as typed: the href is the visible text", () => {
    const e = make();
    type(e, "https://ехоwatt.com/login ");
    expect(links(e)).toEqual(["https://ехоwatt.com/login→https://ехоwatt.com/login"]);
  });
  it("keeps every allowed case as set", () => {
    const ed = make();
    for (const { value: href } of LINK_CASES.filter((c) => c.allowed)) {
      const e = fresh(ed);
      type(e, "x");
      e.view.dispatch(e.state.tr.addMark(1, 2, e.schema.marks.link!.create({ href })));
      expect(links(e), href).toEqual([`x→${href}`]);
    }
  });
});
