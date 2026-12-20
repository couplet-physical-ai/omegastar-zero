import { describe, expect, test } from "bun:test";

import { OmzError, f64, jsonText, parseJson, sortKeys } from "../../../../core/index.ts";
import { People } from "../../../../lib/docmodel/index.ts";
import type { Json } from "../../../../lib/docmodel/index.ts";
import { addresses, markdown, parse } from "./body.ts";

const BO = "01930000-0000-7000-8000-0000000000b0";

function refused(sent: Json): string {
  try {
    parse(sent, People.default());
  } catch (error) {
    if (error instanceof OmzError) {
      return error.body().error.message;
    }
    throw error;
  }
  throw new Error("the body was accepted");
}

function accepted(sent: Json): boolean {
  try {
    parse(sent, People.default());
    return true;
  } catch {
    return false;
  }
}

function size(text: string): number {
  const body = parse(text, People.default());
  return Buffer.byteLength(jsonText(body.json), "utf8");
}

function mention(attrs: Json): Json {
  return {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "hi " }, { type: "mention", attrs }] }],
  };
}

describe("comment bodies", () => {
  test("markdown bodies keep their text and mentions", () => {
    const sent = `Can you check this, @[Bo Li](person:${BO})?`;
    const body = parse(sent, People.default());
    expect(body.people).toEqual([BO]);
    expect(body.text.includes("Can you check this")).toBe(true);
    const back = markdown(body.json);
    expect(back.includes(`@[Bo Li](person:${BO})`)).toBe(true);
    expect(markdown({ type: "nope" })).toBe("");
    expect(markdown(3)).toBe("");
  });

  test("json bodies are validated and held to the comment subset", () => {
    const doc = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "hi", marks: [{ type: "bold" }] }] }],
    };
    expect(parse(doc, People.default()).text.trim()).toBe("hi");
    expect(
      refused({
        type: "doc",
        content: [{ type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "x" }] }],
      }).includes("`heading` is not allowed in a comment at /content/0"),
    ).toBe(true);
    const marked = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "hi", marks: [{ type: "highlight" }] }] }],
    };
    expect(refused(marked).includes("the `highlight` mark is not allowed")).toBe(true);
    expect(refused({ type: "nonsense" }).includes(" at ")).toBe(true);
    expect(refused(7).includes("Markdown text or a ProseMirror doc")).toBe(true);
    expect(refused("   ").includes("needs some text")).toBe(true);
    expect(refused("# Title").includes("`heading`")).toBe(true);
    expect(refused("word ".repeat(13_200)).includes("at most 64 KiB")).toBe(true);
    expect(accepted("word ".repeat(6_400))).toBe(true);
    const edge = "x".repeat(65_536 - (size("x") - 1));
    expect(size(edge)).toBe(65_536);
  });

  test("addresses become ids and never stay", () => {
    const byAddress = mention({ id: null, email: "Bo@Example.org", label: "Bo" });
    expect(addresses(byAddress)).toEqual(["bo@example.org"]);
    expect(addresses(3)).toEqual([]);
    const people = People.default();
    people.ids.set("bo@example.org", BO);
    people.known.add("bo@example.org");
    const body = parse(byAddress, people);
    expect(body.people).toEqual([BO]);
    expect(JSON.stringify(body.json).includes("example.org")).toBe(false);
    const unknown = parse(byAddress, People.default());
    expect(unknown.people).toEqual([]);
    expect(JSON.stringify(unknown.json).includes("example.org")).toBe(false);
    const withId = parse(mention({ id: BO, email: "bo@example.org", label: "Bo" }), people);
    expect(JSON.stringify(withId.json).includes("example.org")).toBe(false);
  });

  // Not in the Rust: a stored or sent float (`1.0`, core `F64`) is read as serde reads it and kept as `1.0`.
  test("float attrs keep their serde text", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "orderedList",
          attrs: { start: f64(1) },
          content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "one" }] }] }],
        },
      ],
    };
    const body = parse(doc as never, People.default());
    expect(body.text.trim()).toBe("one");
    expect(jsonText(body.json)).toContain('"start":1.0,');
    // The stored body as the database gives it back (jsonb through parseJson): 1.0 is an F64.
    const stored = parseJson(jsonText(body.json)) as Json;
    expect(markdown(stored)).toBe("1. one\n");
    expect(jsonText(stored)).toBe(jsonText(sortKeys(body.json)));
  });
});
