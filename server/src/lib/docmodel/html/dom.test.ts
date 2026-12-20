import { describe, expect, test } from "bun:test";
import { ROOT } from "./arena.ts";
import type { Dom } from "./arena.ts";
import { MAX_HTML_ELEMENTS } from "../limits.ts";
import { SchemaError } from "../model.ts";
import { MAX_OPEN, parse } from "./dom.ts";
import { fromHtml } from "./mod.ts";

/** A compact picture of the tree: `name[attr=v](children)`, text as JSON strings. */
function show(dom: Dom, id = ROOT): string {
  const t = dom.text(id);
  if (t !== undefined) return JSON.stringify(t);
  const el = dom.el(id);
  if (el === undefined) return "?";
  const attrs = (el as unknown as { attrs: [string, string][] }).attrs.map(([k, v]) => `${k}=${v}`).join(",");
  const kids = dom.children(id).map((c) => show(dom, c));
  return `${el.name}${attrs.length > 0 ? `[${attrs}]` : ""}(${kids.join(" ")})`;
}

const tree = (html: string): string => show(parse(html));

/** `n` empty spans, then the text `x`. */
const spans = (n: number): string => `${"<span></span>".repeat(n)}x`;

describe("dom", () => {
  test("implied end tags", () => {
    expect(tree("<p>a<div>b</div>c")).toBe('#root(p("a") div("b") "c")');
    expect(tree("<ul><li>a<li>b</ul>")).toBe('#root(ul(li("a") li("b")))');
    expect(tree("<dl><dt>a<dd>b<dt>c</dl>")).toBe('#root(dl(dt("a") dd("b") dt("c")))');
    // parse5 adds the `tbody` HTML5 implies (the reader reads a table with or without it the same).
    expect(tree("<table><tr><td>a<td>b<tr><td>c</table>")).toBe('#root(table(tbody(tr(td("a") td("b")) tr(td("c")))))');
    expect(tree("<h1>a<h2>b")).toBe('#root(h1("a") h2("b"))');
    expect(tree("<p>a<button><p>b</button>c")).toBe('#root(p("ac"))');
    // The implied `tbody` and `tr` (read the same).
    expect(tree("<li>a<table><td><li>b</table>")).toBe('#root(li("a" table(tbody(tr(td(li("b")))))))');
  });

  test("a leading line feed after pre, listing and textarea", () => {
    expect(tree("<pre>\n\nx</pre>")).toBe('#root(pre("\\nx"))');
    expect(tree("<listing>\r\nx</listing>")).toBe('#root(listing("x"))');
    expect(tree("<pre><!---->\nx</pre>")).toBe('#root(pre("\\nx"))');
    expect(tree("<pre>\0\nx</pre>")).toBe('#root(pre("\\nx"))');
    expect(tree("<pre>&#10;x</pre>")).toBe('#root(pre("x"))');
    expect(tree("<pre></b>\nx</pre>")).toBe('#root(pre("\\nx"))');
  });

  test("raw text, RCDATA, script data and plaintext", () => {
    expect(tree("<script>a<b>c</script>d")).toBe('#root("d")');
    expect(tree("<template><script>'</template>'</script>x</template>y")).toBe('#root("y")');
    expect(tree("<svg><style></svg>z</style>w")).toBe('#root("zw")');
    expect(tree("<xmp><b>&amp;</b></xmp>")).toBe('#root(xmp("<b>&amp;</b>"))');
    expect(tree("<textarea><b>&amp;</b></textarea>x")).toBe('#root("x")');
    expect(tree("<plaintext></plaintext><b>")).toBe('#root(plaintext("</plaintext><b>"))');
    expect(tree("<script/>s</script>t")).toBe('#root("t")');
    expect(tree("<xmp>\0</xmp>")).toBe('#root(xmp("\uFFFD"))');
  });

  test("dropped subtrees", () => {
    // release notes: `/>` on a non-void HTML element is ignored (HTML5), so `<template/>` opens a template.
    expect(tree("<template><template/><template></template>a</template>b</template>c")).toBe('#root("c")');
    expect(tree("<select><option>a</select>b")).toBe('#root("b")');
    expect(tree("<svg/>x")).toBe('#root("x")');
  });

  test("tokenizer details", () => {
    expect(tree("\uFEFFa")).toBe('#root("a")');
    expect(tree("\uFEFF\uFEFFa")).toBe('#root("\uFEFFa")');
    expect(tree("a\r\nb\rc")).toBe('#root("a\\nb\\nc")');
    expect(tree("a\0b")).toBe('#root("ab")');
    expect(tree('<a HREF="x" href="y" Data-X=\'&amp;&notit;\'>t</a>')).toBe('#root(a[href=x,data-x=&&notit;]("t"))');
    expect(tree("<a title='&notit=x'>")).toBe("#root(a[title=&notit=x]())");
    expect(tree("<DIV CLASS=a>x</div>")).toBe('#root(div[class=a]("x"))');
    expect(tree("x<!doctype html><![CDATA[y]]><?php z?>")).toBe('#root("x")');
    expect(tree("a<b c")).toBe('#root("a")');
    expect(tree("&lt;&#x80;&#0;&am")).toBe('#root("<\u20AC\uFFFD&am")');
    expect(tree("</br>")).toBe("#root(br())");
    expect(tree("<p>a<meta><link><br>b")).toBe('#root(p("a" br() "b"))');
  });

  test("open elements are capped; deeper start tags unwrap", () => {
    const html = "<div>".repeat(MAX_OPEN + 40) + "x" + "</div>".repeat(MAX_OPEN + 40) + "y";
    const dom = parse(html);
    let id = ROOT;
    let depth = 0;
    for (;;) {
      const kids = dom.children(id).filter((c) => dom.el(c) !== undefined);
      if (kids.length === 0) break;
      id = kids[0] as number;
      depth++;
    }
    expect(depth).toBe(MAX_OPEN - 1);
    expect(dom.children(id).map((c) => dom.text(c))).toEqual(["x"]);
    // The 40 swallowed end tags match the 40 unopened start tags; the rest close the open divs.
    expect(dom.children(ROOT).map((c) => dom.text(c) ?? dom.el(c)?.name)).toEqual(["div", "y"]);
  });

  test(
    "html past the element cap is refused; html at the cap reads in full",
    () => {
      // parse5 adds `html`, `head` and `body`, so the cap leaves room for that many fewer spans.
      const atCap = fromHtml(spans(MAX_HTML_ELEMENTS - 3));
      expect(atCap.blocks().map((b) => [b.type, b.content.map((c) => c.text)])).toEqual([["paragraph", ["x"]]]);
      let refused: unknown;
      try {
        fromHtml(spans(MAX_HTML_ELEMENTS - 2));
      } catch (e) {
        refused = e;
      }
      expect(refused).toBeInstanceOf(SchemaError);
      const err = refused as SchemaError;
      expect([err.code, err.limit, err.path]).toEqual(["too_large", MAX_HTML_ELEMENTS, "/"]);
      // Formatting reconstruction creates elements past the tags written: 300 open `b` reopen in each paragraph.
      const bs = Array.from({ length: 300 }, (_, i) => `<b id=${i}>`).join("");
      expect(() => parse(`<p>${bs}</p>${"<p>x</p>".repeat(4000)}`)).toThrow(SchemaError);
    },
    120_000,
  );

  test("deep nesting stays linear", () => {
    const start = performance.now();
    parse("<div><b>".repeat(100_000) + "x" + "</b></div>".repeat(100_000));
    parse("<ul><li>".repeat(100_000));
    parse("<p>" + "a\0".repeat(500_000));
    expect(performance.now() - start).toBeLessThan(3000);
  });

  test("element view", () => {
    const dom = parse('<p class=" a\tb\nc " id=x>t</p>');
    const p = dom.el(dom.children(ROOT)[0] as number);
    expect(p?.classes()).toEqual(["a", "b", "c"]);
    expect(p?.hasClass("b")).toBe(true);
    expect(p?.hasClass("d")).toBe(false);
    expect(p?.attr("id")).toBe("x");
    expect(p?.attr("title")).toBeUndefined();
    expect(dom.childEls(ROOT).map((e) => e.name)).toEqual(["p"]);
    expect(dom.el(99)).toBeUndefined();
    expect(dom.children(99)).toEqual([]);
  });
});
