// @vitest-environment jsdom
import "../testing/setup";
import { describe, expect, it } from "vitest";
import { generateHTML, generateJSON } from "@tiptap/core";
import { buildExtensions } from "./extensions";

const atom = (type: string, attrs: Record<string, unknown>) => ({ type, attrs });
const doc = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        atom("mention", { id: "u1", email: "ada@example.com", label: "Ada Lovelace" }),
        { type: "text", text: " " },
        atom("date", { date: "2026-11-13" }),
        { type: "text", text: " " },
        atom("status", { text: "In progress", tone: "info" }),
      ],
    },
  ],
};

describe("inline atoms on the clipboard", () => {
  it("carry readable text for other apps and parse back from attributes only", () => {
    const ext = buildExtensions();
    const html = generateHTML(doc, ext);
    const text = new DOMParser().parseFromString(html, "text/html").body.textContent;
    expect(text).toBe("@Ada Lovelace 2026-11-13 IN PROGRESS");
    const back = generateJSON(html, ext);
    const p = back.content[0].content;
    expect(p.map((n: { type: string }) => n.type)).toEqual(["mention", "text", "date", "text", "status"]);
    expect(p[0].attrs).toMatchObject({ email: "ada@example.com", label: "Ada Lovelace" });
    expect(p[4].attrs).toMatchObject({ text: "In progress", tone: "info" });
  });
});
