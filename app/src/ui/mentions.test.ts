import { describe, expect, it } from "vitest";

import {
  extractMentions,
  findTrigger,
  insertMention,
  mentionMarkup,
  mentionsToPlainText,
  parseMentions,
  reconcileMentions,
  serializeMentions,
} from "./mentions";

const ADA = "0193a8c4-7b1e-7c4a-9d2f-5be0c1a2f3d4";
const GRACE = "0193a8c4-7b1e-7c4a-9d2f-5be0c1a2f3d5";

describe("mention markup", () => {
  it("writes @[Label](kind:id) and escapes brackets and backslashes in the label", () => {
    expect(mentionMarkup({ kind: "person", id: ADA, label: "Ada Lovelace" })).toBe(`@[Ada Lovelace](person:${ADA})`);
    expect(mentionMarkup({ kind: "doc", id: "d1", label: "Q3 [draft]\\notes" })).toBe("@[Q3 [draft\\]\\\\notes](doc:d1)");
    expect(mentionMarkup({ kind: "person", id: ADA, label: "  Ada\n Lovelace " })).toBe(`@[Ada Lovelace](person:${ADA})`);
  });

  it("parses the text an input shows and where each mention sits", () => {
    const { text, mentions } = parseMentions(`Ask @[Ada Lovelace](person:${ADA}) and @[Grace](person:${GRACE}).`);
    expect(text).toBe("Ask @Ada Lovelace and @Grace.");
    expect(mentions).toEqual([
      { kind: "person", id: ADA, label: "Ada Lovelace", start: 4, end: 17 },
      { kind: "person", id: GRACE, label: "Grace", start: 22, end: 28 },
    ]);
  });

  it("reads the Markdown export form [@Label](kind:id) too", () => {
    expect(parseMentions(`cc [@Ada Lovelace](person:${ADA})`).mentions[0]).toMatchObject({ id: ADA, label: "Ada Lovelace", start: 3 });
  });

  it("round-trips escaped labels", () => {
    const markup = mentionMarkup({ kind: "doc", id: "d1", label: "a]b\\c" });
    const { text, mentions } = parseMentions(`see ${markup}`);
    expect(text).toBe("see @a]b\\c");
    expect(serializeMentions(text, mentions)).toBe(`see ${markup}`);
  });

  it("leaves look-alikes as text", () => {
    for (const text of ["@[Ada](https://example.org)", "@[Ada](person:)", "email@[x](person:1", "@[](person:1)", "[Ada](person:1)"]) {
      expect(parseMentions(text).mentions).toEqual([]);
    }
  });

  it("extracts each mention once, optionally of one kind", () => {
    const markup = `@[Ada](person:${ADA}) @[Plan](doc:d1) @[Ada L.](person:${ADA})`;
    expect(extractMentions(markup)).toEqual([
      { kind: "person", id: ADA, label: "Ada" },
      { kind: "doc", id: "d1", label: "Plan" },
    ]);
    expect(extractMentions(markup, "doc")).toEqual([{ kind: "doc", id: "d1", label: "Plan" }]);
    expect(mentionsToPlainText(markup)).toBe("@Ada @Plan @Ada L.");
  });

  it("drops a mention whose text was changed when serializing", () => {
    const { mentions } = parseMentions(`hi @[Ada](person:${ADA})`);
    expect(serializeMentions("hi @Adx", mentions)).toBe("hi @Adx");
  });
});

describe("reconcileMentions", () => {
  const { text, mentions } = parseMentions(`a @[Ada](person:${ADA}) b @[Grace](person:${GRACE})`);

  it("moves mentions after an edit and keeps those before it", () => {
    const after = `a @Ada bee @Grace`;
    const kept = reconcileMentions(text, after, mentions, 9);
    expect(serializeMentions(after, kept)).toBe(`a @[Ada](person:${ADA}) bee @[Grace](person:${GRACE})`);
  });

  it("turns a mention back into text when an edit lands inside it", () => {
    const after = "a @Adda b @Grace";
    const kept = reconcileMentions(text, after, mentions, 6);
    expect(kept.map((mention) => mention.id)).toEqual([GRACE]);
    expect(serializeMentions(after, kept)).toBe(`a @Adda b @[Grace](person:${GRACE})`);
  });

  it("uses the caret to tell which of two equal characters was typed", () => {
    const before = "a @Ada";
    const placed = parseMentions(`a @[Ada](person:${ADA})`).mentions;
    // an "@" typed just before the mention: the plain diff would put it inside
    expect(reconcileMentions(before, "a @@Ada", placed)).toEqual([]);
    expect(reconcileMentions(before, "a @@Ada", placed, 3)).toEqual([{ ...placed[0], start: 3, end: 7 }]);
    // an "a" typed before the last letter edits the mention; one typed after it does not
    expect(reconcileMentions(before, "a @Adaa", placed, 6)).toEqual([]);
    expect(reconcileMentions(before, "a @Adaa", placed, 7)).toEqual(placed);
  });

  it("keeps everything for an unchanged text", () => {
    expect(reconcileMentions(text, text, mentions)).toEqual(mentions);
  });
});

describe("findTrigger", () => {
  it("finds an @ at the start, after a space or an opening bracket", () => {
    expect(findTrigger("@ad", 3)).toEqual({ start: 0, query: "ad" });
    expect(findTrigger("hi @ada lov", 11)).toEqual({ start: 3, query: "ada lov" });
    expect(findTrigger("(@gr", 4)).toEqual({ start: 1, query: "gr" });
    expect(findTrigger("hi @", 4)).toEqual({ start: 3, query: "" });
  });

  it("ignores emails, two spaces, newlines and long runs", () => {
    expect(findTrigger("ada@example", 11)).toBeNull();
    expect(findTrigger("@ada  x", 7)).toBeNull();
    expect(findTrigger("@ada\nx", 6)).toBeNull();
    expect(findTrigger("@ ada", 5)).toBeNull();
    expect(findTrigger(`@${"a".repeat(41)}`, 42)).toBeNull();
  });

  it("does not trigger inside a mention that is already there", () => {
    const { text, mentions } = parseMentions(`@[Ada](person:${ADA})`);
    expect(findTrigger(text, 3, mentions)).toBeNull();
    expect(findTrigger(`${text} @g`, text.length + 3, mentions)).toEqual({ start: 5, query: "g" });
  });
});

describe("insertMention", () => {
  it("replaces the trigger and query with the mention and a space", () => {
    const text = "hi @ad and @Grace";
    const placed = parseMentions(`hi @ad and @[Grace](person:${GRACE})`).mentions;
    const out = insertMention(text, placed, { start: 3, query: "ad" }, 6, { kind: "person", id: ADA, label: "Ada Lovelace" });
    expect(out.text).toBe("hi @Ada Lovelace and @Grace");
    expect(out.caret).toBe(17);
    expect(serializeMentions(out.text, out.mentions)).toBe(`hi @[Ada Lovelace](person:${ADA}) and @[Grace](person:${GRACE})`);
  });

  it("adds a space at the end of the text", () => {
    const out = insertMention("@a", [], { start: 0, query: "a" }, 2, { kind: "person", id: ADA, label: "Ada" });
    expect(out.text).toBe("@Ada ");
    expect(out.caret).toBe(5);
  });
});
