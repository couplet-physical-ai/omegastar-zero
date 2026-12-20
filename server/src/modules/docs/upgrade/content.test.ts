import { describe, expect, test } from "bun:test";

import { F64, jsonText, parseJson } from "../../../core/index.ts";
import { fromMarkdown, json as serde, mentions, Node, toMarkdown, toText } from "../../../lib/docmodel/index.ts";
import {
  allText,
  atNames,
  commentMarkdown,
  emptyRefs,
  nodeFromValue,
  page,
  type Person,
  type Refs,
  rewrite,
  UNREADABLE,
  v1Attachment,
  type Value,
} from "./content.ts";

const ANA = "0193a1b2-0000-7000-8000-0000000000a1";

/** `Uuid::from_u128(n)`. */
function fromU128(n: number): string {
  const hex = n.toString(16).padStart(32, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** `value[a][b]…` as serde_json's `Index`. */
function at(value: Value | undefined, ...path: (string | number)[]): Value {
  let current: Value | undefined = value;
  for (const step of path) {
    if (typeof step === "number") {
      current = Array.isArray(current) ? current[step] : undefined;
    } else {
      current =
        serde.isObject(current) && Object.hasOwn(current, step)
          ? current[step]
          : undefined;
    }
  }
  return current ?? null;
}

function names(text: string): [number, number, string][] {
  return atNames(text).map(([r, n]) => [r.start, r.end, n]);
}

function people(): Refs {
  const ana: Person = { id: ANA, name: "Ana Diaz" };
  const bo: Person = { id: fromU128(0xb0), name: " " };
  return {
    files: new Map(),
    names: new Map([
      ["ana", { ...ana }],
      ["ana@example.org", ana],
      ["bo", bo],
    ]),
  };
}

describe("upgrade::content", () => {
  test("a person link becomes a mention node", () => {
    const v: Value = {
      type: "paragraph",
      content: [
        { type: "text", text: "hi " },
        { type: "text", text: "@Ana Diaz", marks: [{ type: "link", attrs: { href: `person:${ANA}` } }] },
        { type: "text", text: "x", marks: [{ type: "link", attrs: { href: "person:nope" } }] },
        { type: "text", text: "y", marks: [{ type: "bold" }] },
      ],
    };
    const out = rewrite(v, emptyRefs());
    expect(at(out, "content", 1)).toEqual({ type: "mention", attrs: { id: ANA, label: "Ana Diaz" } });
    expect(at(out, "content", 2, "type")).toBe("text");
    expect(at(out, "content", 3, "type")).toBe("text");
    const bare = rewrite(
      { type: "text", text: "@", marks: [{ type: "link", attrs: { href: `person:${ANA}` } }] },
      emptyRefs(),
    );
    expect(bare).toEqual({ type: "mention", attrs: { id: ANA } });
    const notALink: Value = { type: "text", text: "a", marks: [{ type: "italic", attrs: { href: `person:${ANA}` } }] };
    expect(rewrite(notALink, emptyRefs())).toEqual(notALink);
    const web: Value = {
      type: "text",
      text: "a",
      marks: [
        {
          type: "link",
          attrs: { href: "https://example.org", target: "_blank", rel: "noopener", class: null, title: "t" },
        },
      ],
    };
    expect(at(rewrite(web, emptyRefs()), "marks")).toEqual([{ type: "link", attrs: { href: "https://example.org" } }]);
    const bareLink: Value = { type: "text", text: "a", marks: [{ type: "link" }] };
    expect(rewrite(bareLink, emptyRefs())).toEqual(bareLink);
  });

  test("attachment images point at their file and links at the content route", () => {
    const att = fromU128(0xe1);
    const file = fromU128(0xf1);
    const files: Refs = { ...emptyRefs(), files: new Map([[att, file]]) };
    const v: Value = {
      type: "doc",
      content: [
        { type: "image", attrs: { src: `/api/v1/docs/attachments/${att}`, alt: null, title: "a.png" } },
        { type: "image", attrs: { src: `/api/v1/docs/attachments/${att}`, alt: "kept" } },
        { type: "image", attrs: { src: `/api/v1/docs/attachments/${fromU128(9)}` } },
        { type: "image", attrs: { src: "https://example.org/a.png", title: 7, height: 20, width: 30 } },
        { type: "image" },
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "file",
              marks: [{ type: "link", attrs: { href: `/api/v1/docs/attachments/${att}` } }, { type: "bold" }],
            },
          ],
        },
      ],
    };
    const out = rewrite(v, files);
    const first = at(out, "content", 0, "attrs");
    expect(at(first, "src")).toBeNull();
    expect(Object.hasOwn(first as object, "src")).toBe(true);
    expect(at(first, "attachmentId")).toBe(att);
    expect(at(first, "blobId")).toBe(file);
    expect(at(first, "alt")).toBe("a.png");
    expect(at(out, "content", 1, "attrs", "alt")).toBe("kept");
    expect(at(out, "content", 2)).toEqual(at(v, "content", 2));
    expect(at(out, "content", 3)).toEqual({ type: "image", attrs: { src: "https://example.org/a.png", width: 30 } });
    expect(at(out, "content", 4)).toEqual(at(v, "content", 4));
    const marks = at(out, "content", 5, "content", 0, "marks");
    expect(at(marks, 0, "attrs", "href")).toBe(`/api/v1/docs/attachments/${att}/content`);
    expect(at(marks, 1)).toEqual({ type: "bold" });
  });

  test("only whole v1 attachment paths name an attachment", () => {
    const id = fromU128(0xe1);
    expect(v1Attachment(`/api/v1/docs/attachments/${id}`)).toBe(id);
    expect(v1Attachment(`/api/v1/docs/attachments/${id}/content`)).toBeNull();
    expect(v1Attachment(`https://x/api/v1/docs/attachments/${id}`)).toBeNull();
  });

  test("every v1 node kind survives with block ids", () => {
    const v: Value = {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Title" }] },
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "b",
              marks: [{ type: "bold" }, { type: "italic" }, { type: "strike" }, { type: "underline" }],
            },
            { type: "hardBreak" },
            { type: "text", text: "c", marks: [{ type: "code" }] },
            {
              type: "text",
              text: "l",
              marks: [{ type: "link", attrs: { href: "https://example.org", target: "_blank" } }],
            },
          ],
        },
        {
          type: "bulletList",
          content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "one" }] }] }],
        },
        {
          type: "orderedList",
          attrs: { start: 3 },
          content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "two" }] }] }],
        },
        {
          type: "taskList",
          content: [
            {
              type: "taskItem",
              attrs: { checked: true },
              content: [{ type: "paragraph", content: [{ type: "text", text: "done" }] }],
            },
          ],
        },
        { type: "blockquote", content: [{ type: "paragraph", content: [{ type: "text", text: "quoted" }] }] },
        { type: "codeBlock", attrs: { language: "rust" }, content: [{ type: "text", text: "fn main() {}" }] },
        { type: "horizontalRule" },
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  attrs: { colspan: 1, rowspan: 1, colwidth: null },
                  content: [{ type: "paragraph", content: [{ type: "text", text: "h" }] }],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  attrs: { colspan: 1, rowspan: 1, colwidth: null },
                  content: [{ type: "paragraph", content: [{ type: "text", text: "cell" }] }],
                },
              ],
            },
          ],
        },
        { type: "image", attrs: { src: "https://example.org/a.png", alt: "pic", title: "t" } },
      ],
    };
    const out = page(v, emptyRefs(), "");
    expect(out.damaged).toBe(0);
    const kinds = out.doc.blocks().map((b) => b.type);
    expect(kinds).toEqual([
      "heading",
      "paragraph",
      "bulletList",
      "orderedList",
      "taskList",
      "blockquote",
      "codeBlock",
      "horizontalRule",
      "table",
      "image",
    ]);
    expect(out.doc.blocks().every((b) => Node.blockId(b) !== undefined)).toBe(true);
    const text = toText(out.doc);
    for (const word of ["Title", "one", "two", "done", "quoted", "fn main() {}", "cell"]) {
      expect(text).toContain(word);
    }
    const md = toMarkdown(out.doc);
    expect(md).toContain("- [x] done");
    expect(md).toContain("**");
  });

  test("blocks outside the schema are counted and unreadable ones kept as text", () => {
    const v: Value = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "fine" }] },
        { type: "youtube", attrs: { src: "x" }, content: [{ type: "text", text: "odd" }] },
        "just a string",
        { content: [{ text: "no type" }] },
      ],
    };
    const out = page(v, emptyRefs(), "");
    expect(out.damaged).toBe(3);
    const panels = out.doc.blocks().filter((b) => b.type === "panel");
    expect(panels.length).toBe(2);
    const text = toText(out.doc);
    expect(text.includes("fine") && text.includes("just a string") && text.includes("no type")).toBe(true);
    expect(text).toContain(UNREADABLE);
  });

  test("a body that is no document becomes one panel of its text", () => {
    for (const v of ["text", { type: "doc", content: "x" }, null] as Value[]) {
      const out = page(v, emptyRefs(), "line one\n\n  line two  ");
      expect(out.damaged).toBe(1);
      const blocks = out.doc.blocks();
      expect(blocks.length).toBe(1);
      const panel = blocks[0] as Node;
      expect(panel.type).toBe("panel");
      expect(panel.attrs.kind).toBe("warning");
      const lines = panel.content.map((n) => Node.plainText(n));
      expect(lines).toEqual([UNREADABLE, "line one", "line two"]);
    }
    const empty = page({ type: "doc" }, emptyRefs(), "ignored");
    expect(empty.damaged).toBe(0);
    expect(toText(empty.doc).trim()).toBe("");
    expect(empty.doc.blocks().length).toBe(1);
  });

  test("text is collected from text and content only", () => {
    const v: Value = {
      type: "x",
      attrs: { src: "no" },
      text: "a",
      content: [{ text: "b" }, "c", 1, null, true, [{ text: "d" }]],
    };
    expect(allText(v)).toBe("a\nb\nc\nd");
  });

  test("comment link mentions take the mention form", () => {
    const id = ANA;
    expect(
      commentMarkdown(`hi [@Ana D](person:${id}), see [@x](https://e) and [@](person:${id}) [@Bo](person:no)`),
    ).toBe(`hi @[Ana D](person:${id}), see [@x](https://e) and [@](person:${id}) [@Bo](person:no)`);
    expect(commentMarkdown("no mentions [@")).toBe("no mentions [@");
    expect(commentMarkdown(`é[@Ü](person:${id})!`)).toBe(`é@[Ü](person:${id})!`);
    expect(commentMarkdown(`[@a]b](person:${id})`)).toBe(`[@a]b](person:${id})`);
    expect(commentMarkdown(`[@a\nb](person:${id})`)).toBe(`[@a\nb](person:${id})`);
    expect(commentMarkdown(`[@a](person:${id}`)).toBe(`[@a](person:${id}`);
  });

  test("mentions read back from markdown and rewritten nodes", () => {
    const id = ANA;
    const doc = fromMarkdown(commentMarkdown(`ping [@Ana](person:${id}) [@Ana](person:${id})`));
    expect(mentions(doc)).toEqual([id]);
    const v: Value = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "@Ana", marks: [{ type: "link", attrs: { href: `person:${id}` } }] }],
        },
      ],
    };
    const out = page(v, emptyRefs(), "");
    expect(out.damaged).toBe(0);
    expect(mentions(out.doc)).toEqual([id]);
    expect(toMarkdown(out.doc)).toContain(`@[Ana](person:${id})`);
  });

  test("at names are found where v1 found them", () => {
    expect(names("ping @mara and @Carl.")).toEqual([
      [5, 10, "mara"],
      [15, 20, "carl"],
    ]);
    expect(names("(@mara@example.com)")).toEqual([[1, 18, "mara@example.com"]]);
    expect(names("mail ada@example.com or @ or @@x")).toEqual([[30, 32, "x"]]);
    expect(names("@ada_l-b+c%")).toEqual([[0, 11, "ada_l-b+c%"]]);
    expect(names("end @x@.")).toEqual([[4, 6, "x"]]);
    expect(names("é@ü @Ünï")).toEqual([[6, 12, "ünï"]]);
    expect(names("@a.@b")).toEqual([[0, 5, "a.@b"]]);
    expect(names("")).toEqual([]);
  });

  test("known at names become mentions in plain text only", () => {
    const bo = fromU128(0xb0);
    const v: Value = {
      type: "paragraph",
      content: [
        { type: "text", text: "hi @ana, @Bo and @zed", marks: [{ type: "bold" }] },
        { type: "text", text: "@ana@example.org" },
        { type: "text", text: "@ana", marks: [{ type: "code" }] },
        { type: "text", text: "@ana", marks: [{ type: "link", attrs: { href: "https://e" } }] },
        { type: "text", text: "no one @zed" },
        { type: "hardBreak" },
      ],
    };
    const out = rewrite(v, people());
    expect(at(out, "content")).toEqual([
      { type: "text", text: "hi ", marks: [{ type: "bold" }] },
      { type: "mention", attrs: { id: ANA, label: "Ana Diaz" } },
      { type: "text", text: ", ", marks: [{ type: "bold" }] },
      { type: "mention", attrs: { id: bo, label: "Bo" } },
      { type: "text", text: " and @zed", marks: [{ type: "bold" }] },
      { type: "mention", attrs: { id: ANA, label: "Ana Diaz" } },
      { type: "text", text: "@ana", marks: [{ type: "code" }] },
      { type: "text", text: "@ana", marks: [{ type: "link", attrs: { href: "https://e" } }] },
      { type: "text", text: "no one @zed" },
      { type: "hardBreak" },
    ]);
    const doc = page({ type: "doc", content: [v] }, people(), "");
    expect(doc.damaged).toBe(0);
    expect(mentions(doc.doc).length).toBe(2);
    expect(rewrite({ type: "text" }, people())).toEqual({ type: "text" });
  });
});

// TS-only: the parts of serde_json the port has to reproduce by hand.
describe("upgrade::content serde", () => {
  test("stored whole-number floats stay floats through the rewrite and the conversion", () => {
    const stored = parseJson(
      '{"type":"doc","content":[{"type":"heading","attrs":{"level":2.0},"content":[{"type":"text","text":"T"}]},' +
        '{"type":"image","attrs":{"src":"https://example.org/a.png","width":30.0,"height":1.0,"title":"t"}},' +
        '{"type":"paragraph","content":[{"type":"text","text":"x"}, 1.0]}]}',
    ) as Value;
    const rewritten = rewrite(stored, emptyRefs());
    expect(at(rewritten, "content", 0, "attrs", "level")).toBeInstanceOf(F64);
    expect(jsonText(at(rewritten, "content", 1))).toBe(
      '{"attrs":{"alt":"t","src":"https://example.org/a.png","width":30.0},"type":"image"}',
    );
    expect(jsonText(at(rewritten, "content", 2, "content"))).toBe('[{"text":"x","type":"text"},1.0]');
    expect(allText(stored)).toBe("T\nx");
    const out = page(stored, emptyRefs(), "");
    const heading = out.doc.blocks()[0];
    expect(heading?.type).toBe("heading");
    expect(jsonText(heading?.attrs.level)).toBe("2.0");
    expect(jsonText(out.doc.toJson())).toContain('"level":2.0');
  });

  test("rewritten objects keep serde_json map order", () => {
    const att = fromU128(0xe1);
    const file = fromU128(0xf1);
    const refs: Refs = { ...emptyRefs(), files: new Map([[att, file]]) };
    const out = rewrite(
      { type: "image", attrs: { src: `/api/v1/docs/attachments/${att}`, title: "a.png", alt: null } },
      refs,
    );
    expect(jsonText(out)).toBe(
      `{"attrs":{"alt":"a.png","attachmentId":"${att}","blobId":"${file}","src":null},"type":"image"}`,
    );
    const linked = rewrite(
      { type: "text", text: "@Ana", marks: [{ type: "link", attrs: { href: `person:${ANA}` } }] },
      emptyRefs(),
    );
    expect(jsonText(linked)).toBe(`{"attrs":{"id":"${ANA}","label":"Ana"},"type":"mention"}`);
    const named = rewrite(
      { type: "paragraph", content: [{ type: "text", text: "hi @ana", marks: [{ type: "bold" }] }] },
      { ...emptyRefs(), names: new Map([["ana", { id: ANA, name: "Ana Diaz" }]]) },
    );
    expect(jsonText(named)).toBe(
      `{"content":[{"marks":[{"type":"bold"}],"text":"hi ","type":"text"},` +
        `{"attrs":{"id":"${ANA}","label":"Ana Diaz"},"type":"mention"}],"type":"paragraph"}`,
    );
  });

  test("a node reads as serde reads the Node struct: defaults when missing, null only for text", () => {
    // Missing `attrs`, `content`, `marks` and `text` take their defaults; `type` is required.
    expect(nodeFromValue({ type: "paragraph" })?.toJSON()).toEqual({ type: "paragraph" });
    expect(nodeFromValue({ attrs: {} })).toBeNull();
    // `text` is an `Option`: null is None. The other fields are not: null is an error.
    expect(nodeFromValue({ type: "text", text: null })?.text).toBeUndefined();
    expect(nodeFromValue({ type: "p", attrs: null })).toBeNull();
    expect(nodeFromValue({ type: "p", content: null })).toBeNull();
    expect(nodeFromValue({ type: "p", marks: null })).toBeNull();
    expect(nodeFromValue({ type: null })).toBeNull();
    // Present values; unknown keys are ignored.
    const full = nodeFromValue({
      type: "text",
      text: "a",
      marks: [{ type: "bold", attrs: { x: 1 } }],
      extra: true,
    });
    expect(full?.toJSON()).toEqual({ type: "text", text: "a", marks: [{ type: "bold", attrs: { x: 1 } }] });
    // A struct also reads from a sequence in field order, but not from an empty or a too long one.
    expect(nodeFromValue(["paragraph", { a: 1 }])?.toJSON()).toEqual({ type: "paragraph", attrs: { a: 1 } });
    expect(nodeFromValue([])).toBeNull();
    expect(nodeFromValue(["p", {}, [], [], null, 1])).toBeNull();
    // A whole-number float is a number, never an object.
    expect(nodeFromValue(parseJson("1.0") as Value)).toBeNull();
    expect(jsonText(nodeFromValue(parseJson('{"type":"p","attrs":{"w":1.0}}') as Value)?.attrs)).toBe('{"w":1.0}');
  });
});
