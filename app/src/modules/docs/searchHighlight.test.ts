import { describe, expect, it } from "vitest";
import { highlightParts } from "./searchHighlight";

describe("search result highlighting", () => {
  it("highlights literal query terms case-insensitively and removes server marker tags", () => {
    expect(highlightParts("<b>Tree</b> moves and tree pages", "tree pages")).toEqual([
      { text: "Tree", match: true },
      { text: " moves and ", match: false },
      { text: "tree", match: true },
      { text: " ", match: false },
      { text: "pages", match: true },
    ]);
  });

  it("treats punctuation in the query as literal text", () => {
    expect(highlightParts("Use C++ notes", "C++")).toEqual([
      { text: "Use ", match: false },
      { text: "C++", match: true },
      { text: " notes", match: false },
    ]);
  });

  it("returns the original text when no query terms are present", () => {
    expect(highlightParts("Nothing matched", "   ")).toEqual([{ text: "Nothing matched", match: false }]);
  });
});
