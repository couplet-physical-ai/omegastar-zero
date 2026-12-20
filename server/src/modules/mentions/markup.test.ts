import { describe, expect, test } from "bun:test";

import {
  linkedPeople,
  markup,
  parse,
  people,
  personOfHref,
  plain,
  withoutLinkedPeople,
  withoutMentions,
} from "./markup.ts";

const ADA = "0193a8c4-7b1e-7c4a-9d2f-5be0c1a2f3d4";
const MARA = "0193a8c4-7b1e-7c4a-9d2f-5be0c1a2f3d5";

type Found = [string, string, string, number, number];

function found(text: string): Found[] {
  return parse(text).map((mention) => [mention.kind, mention.id, mention.label, mention.start, mention.end]);
}

function m(kind: string, id: string, label: string, start: number, end: number): Found {
  return [kind, id, label, start, end];
}

const link = (id: string) => ({
  type: "text",
  text: "@Someone",
  marks: [{ type: "bold" }, { type: "link", attrs: { href: `person:${id}` } }],
});

const utf8Length = (text: string): number => new TextEncoder().encode(text).length;

describe("markup", () => {
  test("reads_both_forms_and_escapes", () => {
    const cases: [string, Found[]][] = [
      ["hi @[Ada](person:a1) there", [m("person", "a1", "Ada", 3, 20)]],
      ["[@Ada L](person:a1)", [m("person", "a1", "Ada L", 0, 19)]],
      [String.raw`@[Plan \[v2\]](doc:d-1)`, [m("doc", "d-1", "Plan [v2]", 0, 23)]],
      [String.raw`@[a\\b](x_y-2:Z9)`, [m("x_y-2", "Z9", String.raw`a\b`, 0, 17)]],
      ["@[@x](person:1)", [m("person", "1", "@x", 0, 15)]],
      ["é @[Ü](person:1)", [m("person", "1", "Ü", 3, 18)]],
      ["@[A](p:1)@[B](p:2)", [m("p", "1", "A", 0, 9), m("p", "2", "B", 9, 18)]],
      ["[x] @[A](p:1)", [m("p", "1", "A", 4, 13)]],
      ["@[x [@y](p:1)", [m("p", "1", "x [@y", 0, 13)]],
      ["[Ada](p:1) [x [@y](p:2)", [m("p", "2", "y", 14, 23)]],
    ];
    for (const [text, expected] of cases) {
      expect(found(text), text).toEqual(expected);
    }
  });

  test("leaves_what_is_not_a_mention", () => {
    for (const text of [
      "@[](person:1)",
      "@[A](Person:1)",
      "@[A](1x:1)",
      "@[A](person:)",
      "@[A](person:a/b)",
      "@[A](person 1)",
      "@[A] (person:1)",
      "@[A\nB](person:1)",
      "@[A\\\nB](person:1)",
      "@[A\\",
      "@[A](person:1",
      "[A](person:1)",
      "@[A]",
      "",
    ]) {
      expect(found(text), JSON.stringify(text)).toEqual([]);
    }
  });

  test("writes_what_it_reads", () => {
    const written = markup("doc", "d-1", "  Plan [v2]\n\\ draft ");
    expect(written).toBe(String.raw`@[Plan [v2\] \\ draft](doc:d-1)`);
    expect(found(written)).toEqual([m("doc", "d-1", String.raw`Plan [v2] \ draft`, 0, utf8Length(written))]);
  });

  test("shows_mentions_as_names", () => {
    expect(plain("ask @[Ada](person:1) or [@Mara](person:2).")).toBe("ask @Ada or @Mara.");
    expect(plain("no mentions")).toBe("no mentions");
    expect(withoutMentions("ask @[Ada](person:1) or [@Mara](person:2).")).toBe("ask  or .");
  });

  test("lists_people_once_and_skips_other_kinds_and_bad_ids", () => {
    const text = `@[A](person:${MARA}) @[B](doc:${ADA}) @[C](person:12) [@D](person:${ADA}) @[E](person:${MARA})`;
    expect(people(text)).toEqual([MARA, ADA]);
  });

  test("reads_person_links", () => {
    expect(personOfHref(` person:${ADA} `)).toBe(ADA);
    expect(personOfHref(`https://example.org/person:${ADA}`)).toBeUndefined();
    expect(personOfHref("person:12")).toBeUndefined();
  });

  test("finds_and_strips_people_linked_in_rich_text", () => {
    const document = {
      type: "doc",
      content: [
        { type: "paragraph", content: [link(MARA), { type: "text", text: " and @carl" }, link(ADA)] },
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    link(MARA),
                    { type: "text", text: "site", marks: [{ type: "link", attrs: { href: "https://example.org" } }] },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    expect(linkedPeople(document)).toEqual([MARA, ADA]);
    const stripped = withoutLinkedPeople(document);
    expect(stripped).toEqual({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: " and @carl" }] },
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    { type: "text", text: "site", marks: [{ type: "link", attrs: { href: "https://example.org" } }] },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    expect(linkedPeople(stripped)).toEqual([]);
  });
});
