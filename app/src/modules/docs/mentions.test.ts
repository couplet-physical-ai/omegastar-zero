import { describe, expect, it } from "vitest";

import { documentMentions, mentionNodes, personHref, personOfHref } from "./mentions";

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
});
