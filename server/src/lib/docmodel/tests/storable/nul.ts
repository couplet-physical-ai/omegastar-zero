// `validate` and `checkStorable` reject U+0000 with `invalid_character`.
// Readers remove it, the Yjs read counts removals, and ops do not store it.
import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import {
  BlockOp,
  FRAGMENT,
  HtmlOpts,
  OpError,
  SchemaError,
  SchemaErrorCode,
  applyOps,
  checkStorable,
  fromHtml,
  fromHtmlNoted,
  fromMarkdown,
  fromMarkdownNoted,
  readFull,
  renderText,
  toHtml,
  validate,
  validateBlocks,
} from "../../index.ts";
import type { Json } from "../../json.ts";
import { docStorable, storable, storableJson } from "../storable.test.ts";

function doc(content: Json): Json {
  return { type: "doc", content: [content] };
}

function para(inline: Json): Json {
  return { type: "paragraph", attrs: { blockId: "pnul000001" }, content: [inline] };
}

function refusal(f: () => unknown): SchemaError {
  try {
    f();
  } catch (e) {
    if (e instanceof SchemaError) return e;
    throw e;
  }
  throw new Error("accepted");
}

const link = (href: string): Json => ({ type: "text", text: "x", marks: [{ type: "link", attrs: { href } }] });

const op = (v: Json[]): BlockOp[] => v.map((x) => BlockOp.fromJson(x));

/**
 * A paragraph contains `a\0b`.
 * Other cases use NUL in a code-block title and text, a mention label, a link URL and image alt.
 * The page also contains a text run made only of U+0000.
 */
function nulPage(): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const frag = y.getXmlFragment(FRAGMENT);
  y.transact(() => {
    const p = new Y.XmlElement("paragraph");
    frag.push([p]);
    p.setAttribute("blockId", "pnul000001");
    const t = new Y.XmlText("a\u0000b ");
    p.push([t]);
    t.insert(t.length, "linked", { link: { href: "https://a.example/\u0000" } });
    const m = new Y.XmlElement("mention");
    p.push([m]);
    m.setAttribute("email", "ana@x.example");
    m.setAttribute("label", "A\u0000na");
    const c = new Y.XmlElement("codeBlock");
    frag.push([c]);
    c.setAttribute("blockId", "cnul000001");
    c.setAttribute("title", "t\u0000");
    c.push([new Y.XmlText("x\u0000\u0000")]);
    const i = new Y.XmlElement("image");
    frag.push([i]);
    i.setAttribute("blockId", "inul000001");
    i.setAttribute("alt", "\u0000");
    const q = new Y.XmlElement("paragraph");
    frag.push([q]);
    q.setAttribute("blockId", "pnul000002");
    q.push([new Y.XmlText("\u0000")]);
  });
  return [y, frag];
}

describe("storable::nul", () => {
  test("validate_refuses_nul_in_every_string", () => {
    const cases: [Json, string][] = [
      [doc(para({ type: "text", text: "a\u0000b" })), "/content/0/content/0"],
      [doc(para(link("https://a.example/\u0000"))), "/content/0/content/0"],
      [doc(para({ type: "text", text: "x", marks: [{ type: "bo\u0000ld" }] })), "/content/0/content/0"],
      [doc(para({ type: "mention", attrs: { email: "a@b.c", label: "A\u0000" } })), "/content/0/content/0"],
      [doc({ type: "codeBlock", attrs: { title: "t\u0000" } }), "/content/0"],
      [doc({ type: "paragraph", attrs: { blockId: "pnul000001", "x\u0000": 1 } }), "/content/0"],
      [doc({ type: "paragraph", attrs: { textAlign: ["\u0000"] } }), "/content/0"],
      [doc({ type: "para\u0000graph" }), "/content/0"],
      [doc({ type: "paragraph", "extra\u0000": 1 }), "/content/0"],
    ];
    for (const [input, path] of cases) {
      const err = refusal(() => validate(input));
      expect([JSON.stringify(input), err.code, err.path]).toEqual([
        JSON.stringify(input),
        SchemaErrorCode.InvalidCharacter,
        path,
      ]);
      // the message echoes U+0000
      expect(storable(err.message)).toBe(true);
    }
    const e = refusal(() =>
      validateBlocks([{ type: "paragraph", content: [{ type: "text", text: "\u0000" }] }], "/b"),
    );
    expect([e.code, e.path]).toEqual([SchemaErrorCode.InvalidCharacter, "/b/0/content/0"]);
    expect(() =>
      validate(doc(para({ type: "text", text: "a\u0001\u001f\u007f\ufffe\u{10ffff}b" }))),
    ).not.toThrow();
  });

  test("check_storable_refuses_only_nul", () => {
    expect(() =>
      checkStorable("a\u0001\u0008\u001f\u007f\u0085\ufeff\ufffe\uffff\u{10ffff} <script>"),
    ).not.toThrow();
    const err = refusal(() => checkStorable("é\u0000x"));
    expect([err.code, err.path]).toEqual([SchemaErrorCode.InvalidCharacter, "/"]);
    expect(err.message.includes("character 1")).toBe(true);
  });

  test("markdown_and_html_readers_remove_nul", () => {
    const md =
      "# T\u0000itle\n\na\u0000b *c\u0000* [l\u0000](https://a.example/x) `c\u0000`\n\n```r\u0000s\nx\u0000y\n```\n";
    const html =
      '<h1>T\u0000itle</h1><p>a\u0000b &#0; <a href="https://a.example/\u0000">l</a></p><pre>x\u0000</pre>';
    const docs = [fromMarkdown(md), fromMarkdownNoted(md)[0], fromHtml(html), fromHtmlNoted(html)[0]];
    for (const d of docs) {
      docStorable(d);
      expect(storable(toHtml(d, HtmlOpts.default()))).toBe(true);
    }
  });

  test("yjs_read_removes_and_counts_nul", () => {
    const [, frag] = nulPage();
    const read = readFull(frag);
    docStorable(read.doc);
    expect(storable(renderText(frag))).toBe(true);
    const d = read.damage;
    expect([d.nulRemoved, d.attrsReset]).toEqual([7, 1]);
    expect(d.attrFixes.get("pnul000001")).toBe("attr `href` reset");
    expect(d.isEmpty()).toBe(false);
    expect(() => storableJson(d.toJSON())).not.toThrow();
    const c = read.doc.findBlock("cnul000001");
    expect(c === undefined ? undefined : [c.attrs.title, c.plainText()]).toEqual(["t", "x"]);
  });

  test("ops_never_store_nul", () => {
    const [, frag] = nulPage();
    const run = (ops: BlockOp[]) => applyOps(frag, ops);
    const set = op([{ op: "set_attrs", block_id: "cnul000001", attrs: { title: "x\u0000" } }]);
    let err: unknown;
    try {
      run(set);
    } catch (e) {
      err = e;
    }
    expect(err instanceof OpError && err.variant.code === "invalid_content").toBe(true);
    const edit = op([{ op: "replace_text", block_id: "cnul000001", find: "x", replace: "y\u0000z" }]);
    run(edit);
    const add = op([{ op: "append", markdown: "n\u0000ew" }]);
    run(add);
    const kids = frag.toArray().map((c) => c.toString());
    expect([
      kids.every((k) => !k.includes("y\u0000z")) && kids.length > 0 && !(kids[kids.length - 1] as string).includes("\u0000"),
      kids,
    ]).toEqual([true, kids]);
    const read = readFull(frag);
    docStorable(read.doc);
    expect(read.doc.findBlock("cnul000001")?.plainText()).toBe("yz");
  });
});
