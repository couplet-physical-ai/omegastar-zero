// The agent write-back path: read as markdown with ids, edit one block, write the whole page back. Untouched
// blocks, including every shape the markdown dialect documents as lossy, must not change in Yjs at all.
import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import {
  type Doc,
  FRAGMENT,
  HtmlOpts,
  MarkdownOpts,
  type Node,
  fromHtmlOnto,
  fromMarkdown,
  fromMarkdownOnto,
  readY,
  toHtml,
  toMarkdownWith,
  validate,
  writeY,
} from "../index.ts";
import type { Json } from "../index.ts";
import * as json from "../json.ts";

function text(t: string): Json {
  return { type: "text", text: t };
}

function p(id: string, content: Json): Json {
  return { type: "paragraph", attrs: { blockId: id }, content };
}

/** One block per documented lossy shape, plus the paragraph the agent edits. */
function page(): Json {
  const bold = { type: "text", text: " bold edges ", marks: [{ type: "bold" }] };
  const hard = { type: "hardBreak", marks: [{ type: "italic" }] };
  const mention = { type: "mention", attrs: { email: "ana@example.com", label: "" } };
  const date = { type: "date", attrs: { date: "2026-11-13" }, marks: [{ type: "code" }] };
  const cell = (id: string, t: string): Json => ({ type: "tableCell", content: [p(id, [text(t)])] });
  return {
    type: "doc",
    content: [
      p("editme0001", [text("Ship on Friday")]),
      p("lossbold01", [text("a"), bold, text("b")]),
      p("losshard01", [text("line one"), hard, text("line two")]),
      p("lossatom01", [text("hi "), mention, text(" on "), date]),
      {
        type: "codeBlock",
        attrs: { blockId: "lossmerm01", language: "mermaid" },
        content: [text("graph TD\n  A --> B")],
      },
      { type: "codeBlock", attrs: { blockId: "lossmath01", language: "math" }, content: [text("x^2")] },
      p("lossonly01", [{ type: "hardBreak" }]),
      p("lossnl0001", [text("soft\nnewline")]),
      {
        type: "table",
        attrs: { blockId: "losstbl001" },
        content: [{ type: "tableRow", content: [cell("cellid0001", "A"), cell("cellid0002", "B")] }],
      },
      p("tailpara01", [text("end")]),
    ],
  };
}

/** Rust `replacen(from, to, 1)` (no `$` patterns). */
function replacen(s: string, from: string, to: string): string {
  const i = s.indexOf(from);
  return i < 0 ? s : s.slice(0, i) + to + s.slice(i + from.length);
}

/** serde_json of a node or document (sorted keys, `50` and `50.0` apart): equal exactly when Rust's `==` holds. */
function j(d: Doc | Node | readonly Node[] | undefined): string | undefined {
  if (d === undefined) return undefined;
  if (Array.isArray(d)) return json.stringify(d.map((n: Node) => n.toJSON()));
  return json.stringify((d as Doc | Node).toJSON());
}

function withIds(): MarkdownOpts {
  return { ...MarkdownOpts.default(), blockIds: true };
}

/** yrs `format!("{:?}", branch.id())`: the type's item id. Only compared with itself. */
function yid(t: Y.AbstractType<any>): string {
  // oxlint-disable-next-line no-underscore-dangle -- yjs internal: the type's own item id is only reachable through _item
  const item = t._item;
  return item === null ? "root" : `<${item.id.client}#${item.id.clock}>`;
}

function load(): [Y.Doc, Y.XmlFragment, Doc] {
  const doc = validate(page());
  const y = new Y.Doc();
  const frag = y.getXmlFragment(FRAGMENT);
  y.transact(() => writeY(frag, doc));
  const read = readY(frag);
  return [y, frag, read];
}

/** Every Yjs item under each top-level element: element and text ids, in order. */
function items(frag: Y.XmlFragment): string[][] {
  const out: string[][] = [];
  for (const child of frag.toArray()) {
    const ids: string[] = [];
    collect(child, ids);
    out.push(ids);
  }
  return out;
}

function collect(n: Y.XmlElement | Y.XmlText | Y.XmlHook, ids: string[]): void {
  if (n instanceof Y.XmlElement) {
    ids.push(yid(n));
    for (const c of n.toArray()) collect(c, ids);
  } else if (n instanceof Y.XmlText) {
    ids.push(`${yid(n)}${JSON.stringify(n.toString())}`);
  }
}

function write(y: Y.Doc, frag: Y.XmlFragment, d: Doc): void {
  y.transact(() => writeY(frag, d));
}

const cell = (id: string, t: string): Json => ({ type: "tableCell", content: [p(id, [text(t)])] });

const head = (id: string, t: string): Json => ({ type: "tableHeader", content: [p(id, [text(t)])] });

const tail = (v: string[] | undefined, k: string): string[] => {
  const xs = v ?? [];
  const i = xs.findIndex((s) => s.includes(k));
  return i < 0 ? [] : xs.slice(i);
};

const item = (id: string, pid: string, c: Json): Json => ({
  type: "listItem",
  attrs: { blockId: id },
  content: [p(pid, c)],
});

describe("tests", () => {
  test("lossy_shapes_are_lossy_through_plain_markdown", () => {
    const [, , doc] = load();
    const md = toMarkdownWith(doc, withIds());
    expect(fromMarkdown(md).eq(doc), "the fixture must exercise real lossy cases").toBe(false);
  });

  test("agent_write_back_touches_only_the_edited_block", () => {
    const [y, frag, doc] = load();
    const before = items(frag);
    const md = toMarkdownWith(doc, withIds());
    const edited = replacen(md, "Ship on Friday", "Ship on Monday");
    expect(edited).not.toBe(md);
    const next = fromMarkdownOnto(doc, edited);
    validate(next.toJson());
    write(y, frag, next);
    const after = items(frag);
    expect(after.length).toBe(before.length);
    expect(after[0], "the edited paragraph changed").not.toEqual(before[0]);
    expect(after.slice(1), "every untouched block keeps all of its Yjs items and text").toEqual(before.slice(1));
    const read = readY(frag);
    expect(j(read.blocks().slice(1))).toEqual(j(doc.blocks().slice(1)));
    expect(read.blocks()[0]?.plainText()).toBe("Ship on Monday");
  });

  test("unchanged_markdown_is_a_no_op", () => {
    const [y, frag, doc] = load();
    const md = toMarkdownWith(doc, withIds());
    const sv = Y.encodeStateVector(y);
    write(y, frag, fromMarkdownOnto(doc, md));
    expect(Y.encodeStateVector(y), "writing back what was read changes nothing").toEqual(sv);
  });

  test("edited_lossy_block_is_rewritten_and_others_kept", () => {
    const [, , doc] = load();
    const md = toMarkdownWith(doc, withIds());
    const next = fromMarkdownOnto(doc, replacen(md, "line two", "line 2"));
    expect(next.findBlock("losshard01")?.plainText().includes("line 2") ?? false).toBe(true);
    for (const id of [
      "lossbold01",
      "lossatom01",
      "lossmerm01",
      "lossmath01",
      "lossonly01",
      "lossnl0001",
      "losstbl001",
    ]) {
      expect(j(next.findBlock(id)), `${id} untouched`).toEqual(j(doc.findBlock(id)));
    }
  });

  test("nested_edits_keep_sibling_items_and_cells", () => {
    const bold = { type: "text", text: " edge ", marks: [{ type: "bold" }] };
    const cellJson = (id: string, t: string): Json => ({ type: "tableCell", content: [p(id, [text(t)])] });
    const doc0 = validate({
      type: "doc",
      content: [
        {
          type: "bulletList",
          attrs: { blockId: "list000001" },
          content: [
            item("item000001", "ipara00001", [text("first")]),
            item("item000002", "ipara00002", [text("x"), bold, text("y")]),
          ],
        },
        {
          type: "table",
          attrs: { blockId: "table00001" },
          content: [{ type: "tableRow", content: [cellJson("cellp00001", "Alpha"), cellJson("cellp00002", "Beta")] }],
        },
      ],
    });
    const y = new Y.Doc();
    const frag = y.getXmlFragment(FRAGMENT);
    write(y, frag, doc0);
    const doc = readY(frag);
    const md = toMarkdownWith(doc, withIds());
    const edited = replacen(replacen(md, "first", "1st"), "Alpha", "Alef");
    const next = fromMarkdownOnto(doc, edited);
    expect(j(next.findBlock("item000002")), "untouched item keeps its bold edges").toEqual(
      j(doc.findBlock("item000002")),
    );
    expect(j(next.findBlock("cellp00002")), "untouched cell keeps its paragraph").toEqual(
      j(doc.findBlock("cellp00002")),
    );
    expect(next.findBlock("cellp00001")?.plainText(), "edited cell keeps its id").toBe("Alef");
    const before = items(frag);
    write(y, frag, next);
    const after = items(frag);
    expect(tail(after[1], "Beta")).toEqual(tail(before[1], "Beta"));
    expect((after[0] ?? []).filter((s) => s.includes("edge")).length).toBe(1);
    expect(j(readY(frag))).toEqual(j(next));
  });

  test("pipe_table_cells_keep_their_paragraphs", () => {
    const doc = validate({
      type: "doc",
      content: [
        {
          type: "table",
          attrs: { blockId: "table00001" },
          content: [
            { type: "tableRow", content: [head("headp00001", "Name"), head("headp00002", "Value")] },
            { type: "tableRow", content: [cell("cellp00001", "Alpha"), cell("cellp00002", "Beta")] },
          ],
        },
      ],
    });
    const md = toMarkdownWith(doc, withIds());
    expect(md.includes("| Name"), `a simple table is a pipe table: ${md}`).toBe(true);
    const next = fromMarkdownOnto(doc, replacen(md, "Alpha", "Alef"));
    for (const id of ["headp00001", "headp00002", "cellp00002"]) {
      expect(j(next.findBlock(id)), `${id} untouched`).toEqual(j(doc.findBlock(id)));
    }
    expect(next.findBlock("cellp00001")?.plainText(), "edited cell keeps its id").toBe("Alef");
  });

  test("a_block_cannot_take_another_blocks_identity", () => {
    const [, , doc] = load();
    const md = toMarkdownWith(doc, withIds());
    const stolen = `<!-- b:tailpara01 -->\nimpostor\n\n${md}`;
    const next = fromMarkdownOnto(doc, stolen);
    validate(next.toJson());
    const holders = next
      .blocks()
      .filter((b) => b.blockId() === "tailpara01")
      .map((b) => b.plainText());
    expect(holders, "the original block keeps its id, the pasted one gets a fresh id").toEqual(["end"]);
    expect(j(next.findBlock("tailpara01"))).toEqual(j(doc.findBlock("tailpara01")));
  });

  test("html_write_back_touches_only_the_edited_block", () => {
    const [y, frag, doc] = load();
    const before = items(frag);
    const html = toHtml(doc, HtmlOpts.default());
    const edited = replacen(html, "Ship on Friday", "Ship on Monday");
    expect(edited).not.toBe(html);
    const sv = Y.encodeStateVector(y);
    write(y, frag, fromHtmlOnto(doc, html));
    expect(Y.encodeStateVector(y), "writing back the HTML that was read changes nothing").toEqual(sv);
    const next = fromHtmlOnto(doc, edited);
    validate(next.toJson());
    write(y, frag, next);
    const after = items(frag);
    expect(after[0], "the edited paragraph changed").not.toEqual(before[0]);
    expect(after.slice(1), "every untouched block keeps all of its Yjs items and text").toEqual(before.slice(1));
    expect(readY(frag).blocks()[0]?.plainText()).toBe("Ship on Monday");
  });

  test("html_block_cannot_take_another_blocks_identity", () => {
    const [, , doc] = load();
    const html = toHtml(doc, HtmlOpts.default());
    const stolen = `<p data-block-id="tailpara01">impostor</p>${html}`;
    const next = fromHtmlOnto(doc, stolen);
    validate(next.toJson());
    const holders = next
      .blocks()
      .filter((b) => b.blockId() === "tailpara01")
      .map((b) => b.plainText());
    expect(holders, "the original block keeps its id, the pasted one gets a fresh id").toEqual(["end"]);
    expect(j(next.findBlock("tailpara01"))).toEqual(j(doc.findBlock("tailpara01")));
  });
});
