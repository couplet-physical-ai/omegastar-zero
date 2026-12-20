// Pages rendered from Yjs with markers (`renderPage`): the editor's placeholder for unknown content (golden
// `unknown-node.canonical.html`), nothing of that content in any format, and a marker where the read stopped.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as Y from "yjs";
import * as json from "../json.ts";
import { trimEnd } from "../rs.ts";
import {
  type Doc,
  FRAGMENT,
  HtmlOpts,
  MarkdownOpts,
  fromHtml,
  fromMarkdown,
  readFull,
  readY,
  renderHtml,
  renderMarkdown,
  renderPage,
  renderText,
  toHtml,
  toMarkdownWith,
  toText,
  validate,
  writeY,
} from "../index.ts";
import type { Json } from "../index.ts";
import { canonical } from "./render/canon.ts";
import { tests as cut } from "./render/cut.ts";
import * as plant from "./render/plant.ts";

function para(id: string, content: Json): Json {
  return { type: "paragraph", attrs: { blockId: id }, content };
}

function contract(name: string): string {
  return readFileSync(new URL(`../../../../../contract/docs/schema/fixtures/${name}`, import.meta.url), "utf8");
}

describe("cut", cut);

function count(s: string, needle: string): number {
  return s.split(needle).length - 1;
}

/** `want` appear in `s` in this order. */
function assertInOrder(s: string, want: readonly string[]): void {
  let at = 0;
  for (const w of want) {
    const i = s.indexOf(w, at);
    if (i < 0) throw new Error(`${JSON.stringify(w)} missing after ${at} in:\n${s}`);
    at = i + w.length;
  }
}

/** Every format of a render read, with and without ids and anchors. */
function outputs(f: Y.XmlFragment): string[] {
  const page = renderPage(f);
  const ids: MarkdownOpts = { ...MarkdownOpts.default(), blockIds: true };
  const anchors: HtmlOpts = { ...HtmlOpts.default(), anchors: true, standalone: true };
  const html = [page.html(HtmlOpts.default()), page.html(anchors)];
  const md = [page.markdown(MarkdownOpts.default()), page.markdown(ids)];
  return [...html, ...md, page.text()];
}

function parse(src: string): Json {
  return json.parse(src);
}

const texts = (d: Doc): string[] => d.blocks().map((b) => b.plainText());

/** Rust `str::lines`. */
function lines(s: string): string[] {
  const out = s.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  if (s.endsWith("\n")) out.pop();
  return out;
}

function text(t: string): Json {
  return { type: "text", text: t };
}

function futureInline(): Json {
  return { type: "futureInline", attrs: { secret: "must-not-leak" } };
}

/** One future block (or inline node) directly in `container`, for every kind of container. */
function inContainer(container: string): Json {
  const future = {
    type: "futureBlock",
    attrs: { blockId: "unk9aaaaaa", secret: "must-not-leak" },
    content: [para("hiddenpara", [text("hidden inner text")])],
  };
  const holder = { type: container, content: [future, futureInline()] };
  return { type: "doc", content: [para("before0001", [text("before")]), holder] };
}

describe("tests", () => {
  const UNKNOWN = contract("unknown-node.json");
  const GOLDEN = contract("unknown-node.canonical.html");
  const EVERY = contract("every-node.json");

  const PLACEHOLDER = "Content this version cannot show";
  const MD_UNKNOWN = "<!-- os-unknown -->";
  const SECRETS = [
    "must-not-leak",
    "hidden inner text",
    "future",
    "unk1aaaaaa",
    "unk2aaaaaa",
    "unk3aaaaaa",
    "unk9aaaaaa",
    "secret",
    "os-render",
    "\u{e000}",
  ];

  function unknownPage(): [Y.Doc, Y.XmlFragment] {
    return plant.page(parse(UNKNOWN));
  }

  function assertNoLeak(out: string): void {
    for (const secret of SECRETS) {
      expect(out.includes(secret), `${JSON.stringify(secret)} leaked into:\n${out}`).toBe(false);
    }
  }

  test("unknown_nodes_render_as_the_canonical_golden", () => {
    const [, f] = unknownPage();
    const html = renderHtml(f, HtmlOpts.default());
    expect(canonical(html)).toBe(canonical(trimEnd(GOLDEN)));
  });

  test("nothing_of_an_unknown_node_leaks_into_any_format", () => {
    const [, f] = unknownPage();
    for (const out of outputs(f)) {
      assertNoLeak(out);
    }
    const rendered = renderText(f);
    expect(rendered.includes(PLACEHOLDER), "search text never holds the placeholder").toBe(false);
    expect(rendered).toBe("Unknown content\nitem\nHead\nOther\ncell\nbefore  after\nplain marked and bold");
    const page = renderPage(f);
    const read = readFull(f);
    expect(page.damage.toJSON(), "the render read reports what read_full does").toEqual(read.damage.toJSON());
    expect(page.damage.unknown.length).toBe(4);
    const holders = json.sortedMapEntries(page.damage.holders);
    const want: [string, string][] = [
      ["futureInline@4.1", "up5aaaaaaa"],
      ["unk2aaaaaa", "uli1aaaaaa"],
      ["unk3aaaaaa", "utb1aaaaaa"],
    ];
    expect(holders, "nearest readable holder per unknown handle; none for the page itself").toEqual(want);
    expect(!page.wasCut() && !read.wasCut() && page.damage.cut === undefined).toBe(true);
  });

  test("markers_stand_where_the_unknown_content_is", () => {
    const [, f] = unknownPage();
    const md = renderMarkdown(f, MarkdownOpts.default());
    expect(count(md, MD_UNKNOWN), md).toBe(4);
    const order = ["# Unknown content", MD_UNKNOWN, "- item", MD_UNKNOWN, "Head", "cell", MD_UNKNOWN];
    assertInOrder(md, order);
    assertInOrder(md, ["before <!-- os-unknown --> after", "plain marked and **bold**"]);
    const html = renderHtml(f, HtmlOpts.default());
    const div = `<div class="os-unknown">${PLACEHOLDER}</div>`;
    const span = `<span class="os-unknown">${PLACEHOLDER}</span>`;
    assertInOrder(html, ["Unknown content</h1>", div, "item</p>", div, "</li></ul>"]);
    assertInOrder(html, ["cell</p></td><td>", div, "</td></tr>", `before ${span} after</p>`]);
  });

  /** An inline marker opening a line would start an HTML block: a carrier goes before it, or it joins the line before. */
  test("an_inline_marker_never_opens_a_markdown_line", () => {
    const item = {
      type: "listItem",
      attrs: { blockId: "li1aaaaaaa" },
      content: [para("pitem00001", [futureInline(), text("x")])],
    };
    const doc: Json = {
      type: "doc",
      content: [
        para("pstart0001", [futureInline(), text(" after")]),
        para("pbreak0001", [text("a"), { type: "hardBreak" }, futureInline(), text("b")]),
        { type: "bulletList", attrs: { blockId: "ul1aaaaaaa" }, content: [item] },
        { type: "blockquote", attrs: { blockId: "bq1aaaaaaa" }, content: [para("pquote0001", [futureInline()])] },
      ],
    };
    const [, f] = plant.page(doc);
    const md = renderMarkdown(f, MarkdownOpts.default());
    const got = lines(md).filter((l) => l !== "");
    const noop = "<!-- indent=0 -->";
    const want = [
      `${noop} ${MD_UNKNOWN} after`,
      `a<br>${MD_UNKNOWN}b`,
      `- ${noop} ${MD_UNKNOWN}x`,
      `> ${noop} ${MD_UNKNOWN}`,
    ];
    expect(got, md).toEqual(want);
    const back = fromMarkdown(md);
    const plains = back.blocks().map((b) => b.plainText().replaceAll(MD_UNKNOWN, ""));
    expect(plains, `every marker stays in its block: ${JSON.stringify(back.toJson())}`).toEqual([
      " after",
      "ab",
      "x",
      "",
    ]);
  });

  /** A page written as a valid document renders exactly like the plain writers on `readY`. */
  test("a_page_read_whole_renders_like_the_plain_writers", () => {
    const doc = validate(parse(EVERY));
    const y = new Y.Doc();
    const f = y.getXmlFragment(FRAGMENT);
    writeY(f, doc);
    const page = renderPage(f);
    const read = readY(f);
    expect(!page.wasCut() && page.damage.cut === undefined && !readFull(f).wasCut()).toBe(true);
    for (const opts of [HtmlOpts.default(), { ...HtmlOpts.default(), anchors: true, standalone: true }]) {
      expect(page.html(opts)).toBe(toHtml(read, opts));
    }
    for (const blockIds of [false, true]) {
      const opts: MarkdownOpts = { ...MarkdownOpts.default(), blockIds };
      expect(page.markdown(opts)).toBe(toMarkdownWith(read, opts));
    }
    expect(page.text()).toBe(toText(read));
  });

  const CONTAINERS = [
    "paragraph",
    "heading",
    "codeBlock",
    "blockquote",
    "bulletList",
    "listItem",
    "taskList",
    "decisionList",
    "decisionItem",
    "table",
    "tableRow",
    "tableCell",
    "panel",
    "expand",
    "columns",
    "column",
    "mathBlock",
  ];

  test("unknown_content_in_any_container_never_leaks_and_never_breaks_the_page", () => {
    for (const container of CONTAINERS) {
      const [, f] = plant.page(inContainer(container));
      for (const out of outputs(f)) {
        assertNoLeak(out);
        expect(out.includes("before"), `${container}: the readable block stays: ${out}`).toBe(true);
      }
      const html = renderHtml(f, HtmlOpts.default());
      canonical(html);
      const shown = count(html, PLACEHOLDER);
      const none = ["codeBlock", "mathBlock", "table", "decisionList"].includes(container);
      expect(none || shown > 0, `${container}: a placeholder shows: ${html}`).toBe(true);
    }
  });

  /** What a person typed that looks like a marker: literal in text, inline code and code blocks. */
  const LOOKALIKES = [
    "<!-- os-unknown -->",
    "<!-- os-cut: the page continues beyond the server's read limits -->",
    "[os-cut: the page continues beyond the server's read limits]",
    "The page continues beyond the server's read limits",
    '<span class="os-unknown">Content this version cannot show</span>',
    "before <!-- os-unknown --> after",
  ];

  function lookalikePage(): Json {
    const blocks: Json[] = LOOKALIKES.map((t, i) => para(`look${String(i).padStart(6, "0")}`, [text(t)]));
    const code = { type: "text", text: LOOKALIKES[0] as string, marks: [{ type: "code" }] };
    blocks.push(para("lookcode01", [text("in code "), code]));
    const fenced = `${LOOKALIKES[0]}\n${LOOKALIKES[1]}`;
    blocks.push({ type: "codeBlock", attrs: { blockId: "lookblock1" }, content: [text(fenced)] });
    return { type: "doc", content: blocks };
  }

  /** Marker text a person typed is ordinary text: escaped in markdown, read back as itself, never a marker. */
  test("typed_marker_text_stays_text_in_every_format", () => {
    const [, f] = plant.page(lookalikePage());
    const read = readY(f);
    const page = renderPage(f);
    expect(page.damage.isEmpty(), JSON.stringify(page.damage)).toBe(true);
    const opts: MarkdownOpts = { ...MarkdownOpts.default(), blockIds: true };
    const md = page.markdown(opts);
    expect(md, "nothing extra in the render").toBe(toMarkdownWith(read, opts));
    expect(
      md.includes("\\<!-- os-unknown -->") && md.includes("\\<!-- os-cut:"),
      `a typed \`<!--\` is escaped: ${md}`,
    ).toBe(true);
    expect(texts(fromMarkdown(md)), `markdown reads back as typed: ${md}`).toEqual(texts(read));
    const html = page.html(HtmlOpts.default());
    expect(html).toBe(toHtml(read, HtmlOpts.default()));
    expect(!html.includes('class="os-unknown"') && !html.includes('class="os-cut"'), html).toBe(true);
    expect(fromHtml(html).eq(read), "HTML reads back as typed").toBe(true);
    const t = page.text();
    expect(t).toBe(toText(read));
    expect(
      LOOKALIKES.every((l) => t.includes(l)),
      `text keeps what was typed: ${t}`,
    ).toBe(true);
  });
});
