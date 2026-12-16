import { describe, expect, it } from "vitest";

import { documentMentions, type InlineChild, mentionNodes, mentionSpanAt, personHref, personOfHref } from "./mentions";

const inline = (size: number, href?: string, bold = false): InlineChild => ({
  nodeSize: size,
  marks: [...(bold ? [{ type: { name: "bold" }, attrs: {} }] : []), ...(href ? [{ type: { name: "link" }, attrs: { href } }] : [])],
});

const link = (id: string) => ({ type: "text", text: "@x", marks: [{ type: "bold" }, { type: "link", attrs: { href: personHref(id) } }] });

describe("rich text mentions", () => {
  it("links the name to person:<id> and leaves the space after it plain", () => {
    expect(mentionNodes({ id: "p-1", name: " Ada  Lovelace " })).toEqual([
      { type: "text", text: "@Ada Lovelace", marks: [{ type: "link", attrs: { href: "person:p-1" } }] },
      { type: "text", text: " " },
    ]);
  });

  it("reads person links and nothing else", () => {
    expect(personOfHref(personHref("0193a8c4-7b1e"))).toBe("0193a8c4-7b1e");
    expect(personOfHref("https://example.org/person:1")).toBeNull();
    expect(personOfHref("person:")).toBeNull();
    expect(personOfHref("person:a/b")).toBeNull();
  });

  it("lists the people a document mentions once, in reading order", () => {
    const document = {
      type: "doc",
      content: [
        { type: "paragraph", content: [link("b"), { type: "text", text: " and " }, link("a")] },
        { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [link("b"), { type: "text", text: "site", marks: [{ type: "link", attrs: { href: "https://example.org" } }] }] }] }] },
      ],
    };
    expect(documentMentions(document)).toEqual(["b", "a"]);
    expect(documentMentions({ type: "doc" })).toEqual([]);
  });

  it("finds the whole mention under the caret, across marks, and nothing outside one", () => {
    const children = [inline(4), inline(3, "person:a"), inline(5, "person:a", true), inline(1), inline(6, "person:b"), inline(6, "person:a"), inline(2, "https://example.org")];
    expect(mentionSpanAt(children, 3)).toBeNull();
    expect(mentionSpanAt(children, 4)).toEqual({ start: 4, end: 12 });
    expect(mentionSpanAt(children, 11)).toEqual({ start: 4, end: 12 });
    expect(mentionSpanAt(children, 12)).toBeNull();
    expect(mentionSpanAt(children, 13)).toEqual({ start: 13, end: 19 });
    expect(mentionSpanAt(children, 19)).toEqual({ start: 19, end: 25 });
    expect(mentionSpanAt(children, 25)).toBeNull();
    expect(mentionSpanAt(children, -1)).toBeNull();
  });
});
