// Each `rendered_href` in `url-cases.json` renders as the stored href, or as text when null.
// HTML tokenization and CommonMark parsing read it back without other anchor attributes.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as Y from "yjs";
import { Options, Parser } from "../cmark/mod.ts";
import { FRAGMENT, HtmlOpts, readY, renderHtml, toHtml, toMarkdown } from "../index.ts";
import * as json from "../json.ts";
import type { JsonObject } from "../json.ts";
import { tokenize } from "./canonical_html/mod.ts";

const CASES = readFileSync(new URL("../../../../../contract/docs/schema/url-cases.json", import.meta.url), "utf8");

interface Case {
  value: string;
  note: string;
}

/** Each link-rule row with its `rendered_href` (`undefined`: renders as text only). */
function rows(): [Case, string | undefined][] {
  const all = json.asArray(json.parse(CASES));
  if (all === undefined) throw new Error("url-cases.json: not an array");
  const out: [Case, string | undefined][] = [];
  for (const raw of all) {
    const c = raw as JsonObject;
    const value = json.asStr(json.get(c, "value"));
    const note = json.asStr(json.get(c, "note"));
    if (value === undefined || note === undefined) throw new Error("url-cases.json: value and note are strings");
    if (!json.has(c, "rendered_href")) continue;
    const r = json.get(c, "rendered_href");
    if (r !== null && typeof r !== "string") throw new Error("url-cases.json: rendered_href is a string or null");
    out.push([{ value, note }, r ?? undefined]);
  }
  expect(out.length, "url-cases.json: rendered_href rows changed; check the new ones here").toBe(108);
  return out;
}

/** A peer's page: one paragraph whose text "x" carries a link with `href` exactly as given. */
function peerPage(href: string): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const frag = y.getXmlFragment(FRAGMENT);
  y.transact(() => {
    const p = new Y.XmlElement("paragraph");
    frag.insert(frag.length, [p]);
    const t = new Y.XmlText();
    p.insert(p.length, [t]);
    t.insert(0, "x", { link: { href } });
  });
  return [y, frag];
}

/** Every `<a>` start tag's attributes, as an HTML tokenizer reads them (entities decoded). */
function anchors(html: string): [string, string][][] {
  const out: [string, string][][] = [];
  tokenize(html, {
    onStartTag(tag) {
      if (tag.tagName === "a") out.push(tag.attrs.map((a) => [a.name, a.value]));
    },
  });
  return out;
}

function hrefsOf(c: Case, html: string): string[] {
  const out: string[] = [];
  for (const a of anchors(html)) {
    const names = a.map(([n]) => n);
    expect(
      names.every((n) => ["href", "rel", "target"].includes(n)),
      `${c.note}: anchor attrs ${JSON.stringify(names)}`,
    ).toBe(true);
    for (const [n, v] of a) if (n === "href") out.push(v);
  }
  return out;
}

function markdownDests(md: string): string[] {
  const opts = Options.ENABLE_TABLES | Options.ENABLE_TASKLISTS | Options.ENABLE_STRIKETHROUGH | Options.ENABLE_GFM;
  const out: string[] = [];
  for (const e of Parser.newExt(md, opts)) {
    if (e.kind === "Start" && e.tag.kind === "Link") out.push(e.tag.destUrl);
  }
  return out;
}

describe("url_rendered", () => {
  test("every_rendered_href_row_renders_exactly", () => {
    for (const [c, w] of rows()) {
      const [, frag] = peerPage(c.value);
      const doc = readY(frag);
      const want = w === undefined ? [] : [w];
      const html = toHtml(doc, HtmlOpts.default());
      expect(hrefsOf(c, html), `toHtml: ${c.note} (${JSON.stringify(c.value)})`).toEqual(want);
      const live = renderHtml(frag, HtmlOpts.default());
      expect(hrefsOf(c, live), `renderHtml: ${c.note} (${JSON.stringify(c.value)})`).toEqual(want);
      expect(doc.root().plainText(), `${c.note}: the words stay`).toBe("x");
      const md = toMarkdown(doc);
      expect(markdownDests(md), `toMarkdown → CommonMark: ${c.note} (${JSON.stringify(c.value)})\n${md}`).toEqual(want);
    }
  });
});
