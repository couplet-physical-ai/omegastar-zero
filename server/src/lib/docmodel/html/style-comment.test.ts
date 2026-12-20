import { describe, expect, test } from "bun:test";
import { parse as parseHtml } from "./dom.ts";
import { nodeToJson } from "../model.ts";
import type { JsonObject } from "../json.ts";
import { read } from "./read/mod.ts";
import { parse } from "./style.ts";

/** The raw read (before repair) as JSON. */
function raw(html: string): JsonObject[] {
  return read(parseHtml(html))[0].map(nodeToJson);
}

describe("style comments", () => {
  test("a declaration after a CSS comment is read", () => {
    expect(parse("/* note */ font-weight: bold").bold).toBe(true);
    const s = parse("color: red; /* x */ font-style: italic");
    expect(s.italic).toBe(true);
    const both = parse("font-weight: 700; /* a */ font-style: italic /* b */; /* c */ text-decoration: underline");
    expect([both.bold, both.italic, both.underline]).toEqual([true, true, true]);
  });

  test("pasted spans with a comment in their style keep their marks", () => {
    const b = raw(
      '<p><span style="/* note */ font-weight: bold">a</span>' +
        '<span style="color: red; /* x */ font-style: italic">b</span></p>',
    );
    expect(b).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "a", marks: [{ type: "bold" }] },
          { type: "text", text: "b", marks: [{ type: "italic" }] },
        ],
      },
    ]);
  });
});
