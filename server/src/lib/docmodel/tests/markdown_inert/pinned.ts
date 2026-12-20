// docs-qa W4's markdown findings, one named test each: HTML and `javascript:` autolinks typed into inline math,
// atom labels and directive attributes; plus the raw-HTML line after a list item's comment.
// Rust declares these tests in a child module that uses the crate root's `check` and `doc`; here the test file passes
// them in and `pinned` registers the tests.
import { expect, test } from "bun:test";
import { type Doc, type Json, MarkdownOpts, fromMarkdown, toMarkdown, toMarkdownWith, validate } from "../../index.ts";
import * as docs from "./docs.ts";

/** docs-qa W4 payloads (representative: the exact strings were not kept); `//>` is the unquoted-attribute trick. */
const XSS: readonly string[] = [
  "<img src=x onerror=alert(1)>",
  "<img src=x onerror=alert(1)//>",
  "<script>alert(1)</script>",
  "<javascript:alert(1)>",
  '<a href="javascript:alert(1)">x</a>',
  "<a href=javascript:alert(1)>x</a>",
  "<!-- x -->",
  "&lt;script&gt;alert(1)&lt;/script&gt;",
  "[x](javascript:alert(1))",
  "www.evil.com",
];

function para(content: Json): Json {
  return { type: "paragraph", content };
}

function ids(): MarkdownOpts {
  return { ...MarkdownOpts.default(), blockIds: true };
}

const markup = (x: string): boolean => x.includes("<") || x.includes("[") || x.includes("www.");

/** Registers the pinned tests with the crate root's `check` and `doc`. */
export function pinned(check: (d: Doc) => void, doc: (v: Json) => Doc): void {
  const page = (blocks: Json): Doc => doc({ type: "doc", content: blocks });

  /** Each payload in every position the writer emits text (runs, code, math, atoms, attrs, cells, items, titles). */
  test("qa_payloads_are_inert_in_every_position", () => {
    for (const x of XSS) {
      let d: Doc;
      try {
        d = validate(docs.doc([x]));
      } catch (e) {
        throw new Error(`${x}: ${String(e)}`, { cause: e });
      }
      check(d);
    }
  });

  test("qa_inline_math_with_html_is_not_markup", () => {
    for (const x of XSS) {
      const d = page([para([{ type: "math", attrs: { latex: x } }])]);
      const md = toMarkdown(d);
      expect(!markup(x) || md.startsWith(':math{latex="'), `${x}: ${md}`).toBe(true);
      check(d);
    }
  });

  /** A backtick in `$…$` would pair with a later code span for a renderer without math and expose its content. */
  test("qa_inline_math_backtick_cannot_open_a_code_span", () => {
    const code: Json = { type: "text", text: "<script>alert(1)</script>", marks: [{ type: "code" }] };
    const d = page([para([{ type: "math", attrs: { latex: "a`b" } }, { type: "text", text: " " }, code])]);
    expect(toMarkdown(d).startsWith(':math{latex="a\\`b"}'), toMarkdown(d)).toBe(true);
    check(d);
  });

  test("qa_atom_labels_with_html_are_inert", () => {
    for (const x of XSS) {
      const d = page([
        para([
          { type: "mention", attrs: { label: x, email: "ana@x.io" } },
          { type: "entityLink", attrs: { kind: "part", id: "P-1", label: x } },
          { type: "status", attrs: { text: x, tone: "info" } },
          { type: "emoji", attrs: { char: "<b>", name: x } },
        ]),
      ]);
      expect(!toMarkdown(d).includes("[<"), `${x}: ${toMarkdown(d)}`).toBe(true);
      check(d);
    }
  });

  test("qa_directive_attrs_with_html_are_inert", () => {
    for (const x of XSS) {
      const d = page([
        para([{ type: "mention", attrs: { label: "Ana", email: x, id: docs.UUID } }]),
        { type: "expand", attrs: { title: x }, content: [para([{ type: "text", text: "a" }])] },
        { type: "panel", attrs: { kind: "info", emoji: "<b>" }, content: [para([{ type: "text", text: "b" }])] },
        { type: "codeBlock", attrs: { title: x }, content: [{ type: "text", text: x }] },
        { type: "image", attrs: { src: "https://x.io/a.png", alt: x, caption: x, width: 640 } },
        { type: "image", attrs: { src: "https://x.io/a.png", alt: x, caption: x } },
        { type: "file", attrs: { blobId: docs.UUID, name: x, mime: x } },
      ]);
      expect(!toMarkdown(d).includes('="<'), `${x}: ${toMarkdown(d)}`).toBe(true);
      expect(!toMarkdown(d).includes("email="), `${x}: a mention's address is never written`).toBe(true);
      check(d);
    }
  });

  /** `- <!-- b:… --> text` is a raw HTML block to `CommonMark`: text that could hold a tag starts on the next line. */
  test("qa_list_item_comment_line_is_never_raw_html", () => {
    const text: Json = [
      { type: "text", text: "<script>alert(1)</script> " },
      { type: "text", text: "<img src=x onerror=alert(1)>", marks: [{ type: "code" }] },
    ];
    const item = (n: number): Json => {
      const p: Json = {
        type: "paragraph",
        attrs: { blockId: `pitem0000${n}`, textAlign: "center" },
        content: text,
      };
      return { type: "listItem", attrs: { blockId: `litem0000${n}` }, content: [p] };
    };
    const d = page([
      { type: "bulletList", content: [item(1)] },
      { type: "orderedList", content: [item(2)] },
    ]);
    const md = toMarkdownWith(d, ids());
    expect(md.includes("- <!-- b:litem00001 b:pitem00001 align=center -->\n  \\<script>"), md).toBe(true);
    expect(toMarkdown(d).includes("1. <!-- align=center -->\n   \\<script>"), toMarkdown(d)).toBe(true);
    expect(toMarkdownWith(fromMarkdown(md), ids()), "the moved form is stable").toBe(md);
    check(d);
  });

  /** Safe text keeps the same-line form agents already read and write. */
  test("safe_item_text_stays_on_the_comment_line", () => {
    const p: Json = {
      type: "paragraph",
      attrs: { blockId: "pitem00001" },
      content: [{ type: "text", text: "a < b & c" }],
    };
    const d = page([
      { type: "bulletList", content: [{ type: "listItem", attrs: { blockId: "litem00001" }, content: [p] }] },
    ]);
    expect(toMarkdownWith(d, ids()).includes("- <!-- b:litem00001 b:pitem00001 --> a < b & c\n")).toBe(true);
    check(d);
  });

  /**
   * A paragraph that must not open its line (`[label]:` lookalike) and could hold a tag: the empty-underline guard,
   * never a comment followed by text.
   */
  test("guarded_paragraph_with_a_tag_is_not_raw_html", () => {
    const link: Json = [{ type: "link", attrs: { href: "https://x.io" } }, { type: "code" }];
    const p: Json = [
      { type: "text", text: "]:", marks: link },
      { type: "text", text: " <script>alert(1)</script>" },
    ];
    const d = page([
      { type: "paragraph", attrs: { blockId: "pguard0001" }, content: p },
      { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: p }] }] },
    ]);
    const md = toMarkdownWith(d, ids());
    expect(md.startsWith("<!-- b:pguard0001 -->\n<u></u>[`]:`](https://x.io)"), md).toBe(true);
    check(d);
  });

  test("bare_urls_in_text_are_not_autolinks", () => {
    const d = page([para([{ type: "text", text: "www.evil.example https://evil.example/p" }])]);
    expect(toMarkdown(d)).toBe("www\\.evil.example https\\://evil.example/p\n");
    check(d);
  });

  test("math_block_with_html_is_a_fence", () => {
    for (const x of XSS) {
      const d = page([{ type: "mathBlock", content: [{ type: "text", text: x }] }]);
      expect(!markup(x) || toMarkdown(d).startsWith("```math\n"), `${x}: ${toMarkdown(d)}`).toBe(true);
      check(d);
    }
  });

  /** Image titles decode entities and escapes: both are escaped so the caption reads back as typed. */
  test("image_caption_keeps_entities_and_tags_literal", () => {
    const d = page([{ type: "image", attrs: { src: "https://x.io/a.png", alt: "&amp;", caption: "&lt;b&gt; <i>" } }]);
    expect(toMarkdown(d)).toBe('![\\&amp;](https://x.io/a.png "\\&lt;b\\&gt; \\<i>")\n');
    check(d);
  });
}
