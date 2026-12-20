import { describe, expect, test } from "bun:test";
import { parse } from "../dom.ts";
import { nodeToJson } from "../../model.ts";
import type { JsonObject } from "../../json.ts";
import { read } from "./mod.ts";

/** The raw read (before repair) as JSON, and its notes. */
function raw(html: string): [JsonObject[], string[]] {
  const [blocks, notes] = read(parse(html));
  return [blocks.map(nodeToJson), notes];
}

const para = (t: string): JsonObject => ({ type: "paragraph", content: [{ type: "text", text: t }] });

describe("html read", () => {
  test("marks nest, a refused link keeps its text and is noted", () => {
    const [b, notes] = raw('<p>a <b>b <i>c</i></b> <a href="javascript:x">d</a> <a href="https://e.com">e</a></p>');
    expect(b).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "a " },
          { type: "text", text: "b ", marks: [{ type: "bold" }] },
          { type: "text", text: "c", marks: [{ type: "bold" }, { type: "italic" }] },
          { type: "text", text: " " },
          { type: "text", text: "d" },
          { type: "text", text: " " },
          { type: "text", text: "e", marks: [{ type: "link", attrs: { href: "https://e.com" } }] },
        ],
      },
    ]);
    expect(notes).toEqual(["link javascript:: a scheme that is not allowed"]);
  });

  test("leading checkboxes make a task list", () => {
    const [b] = raw("<ul><li><input type=checkbox checked> done</li><li><input type=CheckBox>open</li></ul>");
    expect(b).toEqual([
      {
        type: "taskList",
        content: [
          { type: "taskItem", attrs: { checked: true }, content: [{ type: "paragraph", content: [{ type: "text", text: "done" }] }] },
          { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text: "open" }] }] },
        ],
      },
    ]);
  });

  test("Word list paragraphs group into nested lists", () => {
    const [b] = raw(
      '<p class=MsoListParagraph style="mso-list:l0 level1 lfo1"><span style="mso-list:Ignore">1.</span>one</p>' +
        '<p class=MsoListParagraph style="mso-list:l0 level2 lfo1"><span style="mso-list:Ignore">o</span>two</p>',
    );
    expect(b).toEqual([
      {
        type: "orderedList",
        content: [
          {
            type: "listItem",
            content: [para("one"), { type: "bulletList", content: [{ type: "listItem", content: [para("two")] }] }],
          },
        ],
      },
    ]);
  });

  test("colgroup widths size foreign table cells", () => {
    const [b] = raw('<table><colgroup><col width=100><col style="width: 50.4px"></colgroup><tr><td>a</td><td>b</td></tr></table>');
    const row = (b[0]?.content as JsonObject[] | undefined)?.[0] as JsonObject;
    expect((row.content as JsonObject[]).map((c) => c.attrs)).toEqual([{ colwidth: [100] }, { colwidth: [50] }]);
  });

  test("code keeps its text; markers read as nothing outside code", () => {
    const [code] = raw('<pre class="language-rust">\nfn main() {}<br class="ProseMirror-trailingBreak"></pre>');
    expect(code).toEqual([{ type: "codeBlock", attrs: { language: "rust" }, content: [{ type: "text", text: "fn main() {}" }] }]);
    const [p] = raw('<p>x<span class="os-unknown">u</span><code><span class="os-cut">c</span></code></p>');
    expect(p).toEqual([
      { type: "paragraph", content: [{ type: "text", text: "x" }, { type: "text", text: "c", marks: [{ type: "code" }] }] },
    ]);
  });

  test("a refused image source leaves its alt text", () => {
    const [b, notes] = raw('<img src="javascript:x" alt="Alt">');
    expect(b).toEqual([{ type: "paragraph", content: [{ type: "text", text: "Alt" }] }]);
    expect(notes).toEqual(["image javascript:: a scheme that is not allowed"]);
  });

  test("deep nesting stays within the depth limit and time", () => {
    const start = performance.now();
    const [b] = raw("<blockquote>".repeat(5000) + "x" + "<ul><li>".repeat(5000) + "y");
    let depth = 1;
    let node: JsonObject | undefined = b[0];
    while (node !== undefined) {
      depth++;
      node = (node.content as JsonObject[] | undefined)?.[0];
    }
    expect(depth).toBeLessThanOrEqual(48 + 1);
    expect(performance.now() - start).toBeLessThan(3000);
  });
});
