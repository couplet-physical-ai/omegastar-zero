// A refused URL never fails a format read or becomes page text. Links keep their text; images keep their alt text.
// Cards and embeds keep their titles. Otherwise a placeholder names at most the host. Each refusal is counted.
import { describe, expect, test } from "bun:test";
import {
  type Doc,
  HtmlOpts,
  type Node,
  type ReadNotes,
  fromHtmlNoted,
  fromMarkdownNoted,
  toHtml,
  toMarkdown,
  toText,
} from "../index.ts";
import * as json from "../json.ts";
import { trim } from "../rs.ts";

function links(doc: Doc): string[] {
  const out: string[] = [];
  const walk = (n: Node): void => {
    for (const m of n.marks) {
      if (m.type !== "link") continue;
      const h = json.asStr(json.get(m.attrs, "href"));
      if (h !== undefined) out.push(h);
    }
    for (const k of ["src", "url"]) {
      const v = n.attrStr(k);
      if (v !== undefined) out.push(v);
    }
    for (const c of n.content) walk(c);
  };
  walk(doc.root());
  return out;
}

function check(
  format: string,
  input: string,
  [doc, notes]: [Doc, ReadNotes],
  [text, urls, refused]: [string, readonly string[], readonly string[]],
): void {
  expect(trim(toText(doc)), `${format}: ${input}`).toBe(text);
  expect(links(doc), `${format}: ${input}`).toEqual([...urls]);
  expect(notes.refusedUrls, `${format}: ${input}`).toEqual([...refused]);
}

/** `[input, the read's text, its URLs, the ReadNotes entries]`. */
type Case = readonly [string, string, readonly string[], readonly string[]];

const MARKDOWN: readonly Case[] = [
  ["[keep](javascript:x)", "keep", [], ["link javascript:: a scheme that is not allowed"]],
  ["[ok](< https://ok.io/ >)", "ok", ["https://ok.io/"], []],
  ["![alt text](data:image/png;base64,AAAA)", "alt text", [], ["image data:: a scheme that is not allowed"]],
  [
    "![](ftp://files.example/x.png)",
    "Image from files.example (link removed)",
    [],
    ["image ftp://files.example: a scheme that is not allowed"],
  ],
  ['::card{url="javascript:x"}', "Link (removed)", [], ["card javascript:: a scheme that is not allowed"]],
  ['::card{url=" https://ok.io/ "}', "https://ok.io/", ["https://ok.io/"], []],
  [
    '::embed{url="ftp://files.example/x"}',
    "Link to files.example (removed)",
    [],
    ["embed ftp://files.example: a scheme that is not allowed"],
  ],
  ['::image{src="data:x" alt=a}', "a", [], ["image data:: a scheme that is not allowed"]],
];

const HTML: readonly Case[] = [
  ['<p><a href="javascript:x">keep</a></p>', "keep", [], ["link javascript:: a scheme that is not allowed"]],
  ['<p><a href=" https://ok.io/ ">ok</a></p>', "ok", ["https://ok.io/"], []],
  [
    '<img src="data:image/png;base64,AAAA" alt="alt text">',
    "alt text",
    [],
    ["image data:: a scheme that is not allowed"],
  ],
  [
    '<img src="ftp://files.example/x.png">',
    "Image from files.example (link removed)",
    [],
    ["image ftp://files.example: a scheme that is not allowed"],
  ],
  [
    '<a data-type="linkCard" href="ftp://files.example/x">Spec sheet</a>',
    "Spec sheet",
    [],
    ["card ftp://files.example: a scheme that is not allowed"],
  ],
  [
    '<div class="os-linkcard"><a href="ftp://files.example/x"><span class="os-linkcard-title">ftp://files.example/x</span></a></div>',
    "Link to files.example (removed)",
    [],
    ["card ftp://files.example: a scheme that is not allowed"],
  ],
  [
    '<div class="os-embed is-row" data-provider="figma"><div class="os-embed-frame"><div class="os-embed-row"><span class="os-embed-poster-text"><b>Figma</b><span>figma.com</span></span><a class="os-embed-row-open" href="ftp://files.example/x">Open</a></div></div></div>',
    "Figma",
    [],
    ["embed ftp://files.example: a scheme that is not allowed"],
  ],
  [
    '<figure class="os-image" data-src="data:x" data-alt="A plot"><div class="os-image-frame"></div><figcaption>Cap</figcaption></figure>',
    "A plot\nCap",
    [],
    ["image data:: a scheme that is not allowed"],
  ],
];

const SECRET = "https://user:pass@host.example/p?sig=SECRET";

/**
 * Exercise every place a refused URL can appear in each format. Directives beyond Markdown's span limit remain
 * literal text. The 2 MB payload uses image and link forms.
 */
function hostileInputs(url: string): [string, string][] {
  const q = url.replaceAll('"', "&quot;");
  const out: [string, string][] = [["markdown image", `![](<${url}>)`]];
  if (url.length < 4096) {
    out.push(["markdown card", `::card{url="${url}"}`]);
    out.push(["markdown embed", `::embed{url="${url}"}`]);
  }
  out.push(
    ["markdown link", `[kept text](<${url}>)`],
    ["html image", `<img src="${q}">`],
    ["html card", `<a data-type="linkCard" href="${q}"></a>`],
    ["html embed", `<a data-type="embed" href="${q}"></a>`],
    ["html link", `<p><a href="${q}">kept text</a></p>`],
  );
  return out;
}

function read(kind: string, input: string): [Doc, string[]] {
  const [doc, notes] = kind.startsWith("markdown ") ? fromMarkdownNoted(input) : fromHtmlNoted(input);
  return [doc, notes.refusedUrls];
}

describe("tests", () => {
  test("refused_urls_leave_text_and_are_counted", () => {
    for (const [md, text, urls, refused] of MARKDOWN) {
      check("markdown", md, fromMarkdownNoted(md), [text, urls, refused]);
    }
    for (const [html, text, urls, refused] of HTML) {
      check("html", html, fromHtmlNoted(html), [text, urls, refused]);
    }
  });

  test(
    "hostile_refused_urls_never_reach_text_markdown_html_or_notes",
    () => {
      const payload = `data:image/png;base64,${"QUFB".repeat(500_000)}`;
      const spaced = `${SECRET} x`;
      for (const url of [payload, SECRET, spaced]) {
        for (const [kind, input] of hostileInputs(url)) {
          const [doc, notes] = read(kind, input);
          const outputs = [toText(doc), toMarkdown(doc), toHtml(doc, HtmlOpts.default())];
          for (const out of [...outputs, ...notes]) {
            for (const leak of ["QUFBQUFB", "user:pass", "SECRET", "host.example/p", "sig="]) {
              expect(!out.includes(leak), `${kind}: ${leak} leaked into ${out.slice(0, 300)}`).toBe(true);
            }
          }
          expect(notes.every((n) => Array.from(n).length <= 200), `${kind}: ${JSON.stringify(notes)}`).toBe(true);
          expect(notes.length > 0, `${kind}: the refusal is counted`).toBe(true);
        }
      }
    },
    600_000,
  );
});
