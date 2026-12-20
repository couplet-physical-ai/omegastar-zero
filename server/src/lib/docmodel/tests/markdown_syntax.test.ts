// The markdown dialect's syntax: output snapshots, escaping, raw HTML, hostile input and output stability.
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  type Doc,
  type Json,
  MAX_DEPTH,
  MarkdownOpts,
  type Node,
  fromMarkdown,
  nodeToJson,
  toMarkdown,
  toMarkdownWith,
  validate,
} from "../index.ts";
import * as json from "../json.ts";
import { parseU32, utf8Len } from "../rs.ts";

function doc(v: Json): Doc {
  try {
    return validate(v);
  } catch (e) {
    throw new Error(`test doc must validate: ${String(e)}`, { cause: e });
  }
}

function depth(n: Node): number {
  let m = 0;
  for (const c of n.content) m = Math.max(m, depth(c));
  return 1 + m;
}

/** Cases per property run (`DOCMODEL_CASES` raises it for a soak). */
function cases(dflt: number): number {
  const v = process.env.DOCMODEL_CASES;
  return (v === undefined ? undefined : parseU32(v)) ?? dflt;
}

function withIds(): MarkdownOpts {
  return { ...MarkdownOpts.default(), blockIds: true };
}

/** `fromMarkdown` output must pass strict validation (required attrs, URLs, content). */
function checked(md: string): Doc {
  const d = fromMarkdown(md);
  try {
    validate(d.toJson());
  } catch (e) {
    throw new Error(`from_markdown made an invalid doc: ${String(e)}\n${md}`, { cause: e });
  }
  return d;
}

/** `serde_json::to_string` of the document. */
function jsonText(d: Doc): string {
  return json.stringify(d.toJson());
}

// ---- 5. readability snapshots ----

const AGENT_MD =
  "# Plan\n\n- one\n- two\n  1. nested\n\n| Name | Qty |\n|:--|--:|\n| bolt | 4 |\n\n:::panel{kind=warning}\nCareful with **torque**\n:::\nHi :mention[Ana Ruiz]{email=ana@example.com}, see :page[Old title]{id=019a8f2e-7c1d-7a3b-9c2e-0123456789ab}.\n";

/** A textblock's text with hard breaks as newlines. */
function lines(n: Node): string {
  return n.content.map((c) => (c.type === "hardBreak" ? "\n" : c.plainText())).join("");
}

/** Parses, validates and re-renders `md` within a budget only a quadratic blowup would exceed (debug: ~2.5 s max). */
function survives(label: string, md: string): Doc {
  const t = performance.now();
  const d = checked(md);
  const out = toMarkdown(d);
  const again = toMarkdown(fromMarkdown(out));
  const took = performance.now() - t;
  expect(took < 10_000, `${label}: ${took.toFixed(3)}ms for ${utf8Len(md)} bytes`).toBe(true);
  expect(again, `${label}: output is a fixed point`).toBe(out);
  return d;
}

function urls(n: Node, out: string[]): void {
  for (const k of ["href", "src", "url"]) {
    const v = n.attrStr(k);
    if (v !== undefined) out.push(v);
  }
  for (const m of n.marks) {
    const v = json.asStr(json.get(m.attrs, "href"));
    if (v !== undefined) out.push(v);
  }
  for (const c of n.content) urls(c, out);
}

function hrefs(md: string): string[] {
  const found: string[] = [];
  urls(survives(md, md).root(), found);
  return found;
}

// A directive line after a paragraph is read as text when its syntax cannot interrupt that paragraph.
// Cases include ordered lists not starting at 1, empty items, indented code, definitions, and HTML kind 7.
const AFTER_A_DIRECTIVE: readonly string[] = [
  "11. x\n\n    ::toc\n",
  "10. ::toc\n",
  "2. x\n\n    ::toc\n",
  "0. x\n\n    ::toc\n",
  "7) x\n\n    ::toc\n",
  "*\n  a\n\n    ::toc\n",
  "-\n  a\n\n    ::toc\n",
  "    a :rocket: b\n\n::toc\n",
  "    ::toc\n",
  "[a]: https://x.io\n\n[a]\n",
  "<x-y>\n::toc\n\n::toc\n",
  "===\n\n::toc\n",
  "> 11. x\n>\n>     ::toc\n",
];

function stripIds(v: Json): void {
  if (Array.isArray(v)) {
    for (const x of v) stripIds(x);
  } else if (json.isObject(v)) {
    const a = json.get(v, "attrs");
    if (json.isObject(a)) json.remove(a, "blockId");
    for (const k of json.keys(v)) stripIds(json.get(v, k) as Json);
  }
}

/** The top-level nodes `md` reads as, without block ids. */
function nodes(md: string): Json[] {
  const v: Json = checked(md).toJson();
  stripIds(v);
  return json.asArray(json.get(v, "content")) ?? [];
}

/** `levels` panels, each in the `11.` item of the one above: every level costs the first parse one more round. */
function nestedPanels(levels: number): string {
  let md = "";
  for (let i = 0; i < levels; i++) {
    const p = " ".repeat(4 * i);
    md += `${p}:::panel{kind=info}\n${p}11. x\n\n`;
  }
  return `${md}${" ".repeat(4 * levels)}::toc\n`;
}

// ---- 2. stability: markdown → doc → markdown is a fixed point after one round ----

const FRAGMENTS: readonly string[] = [
  ":::panel{kind=warning}\n",
  ":::\n",
  "::::columns\n",
  ":::column{width=50}\n",
  "::toc\n",
  "::tr\n",
  ":::table\n",
  ":::td{colspan=2}\n",
  ":::decisions\n",
  ':::expand{title="a b"}\n',
  "::image{src=https://x.io/a.png width=99}\n",
  ":mention[Ana]{email=a@x.io}",
  ":date[2026-11-13]",
  ":status[ok]{tone=info}",
  ":rocket:",
  ":emoji[x]",
  ":page[t]{id=019a8f2e-7c1d-7a3b-9c2e-0123456789ab}",
  ':math{latex="a $ b"}',
  ":entity[E]{kind=part id=P-1}",
  "<!-- b:abcdefgh -->\n",
  "<!-- b:abcdefgh b:ijklmnop align=center -->",
  "<!-- align=right -->\n",
  "<!-- x -->",
  "- ",
  "* ",
  "1. ",
  "3) ",
  "> ",
  "- [ ] ",
  "- [x] ",
  "  ",
  "    ",
  "\n",
  "\n\n",
  "**",
  "*",
  "_",
  "__",
  "~~",
  "~",
  "`",
  "``",
  "$",
  "$$\n",
  "```\n",
  "```mermaid\n",
  "```math\n",
  "~~~\n",
  "| a | b |\n| - | - |\n",
  "|",
  "---\n",
  "===\n",
  "[x](https://x.io/(a))",
  '![a](https://x.io/a.png "cap")',
  "<https://x.io>",
  "<u>",
  "</u>",
  '<mark data-color="blue">',
  "</mark>",
  "<sub>",
  "</sup>",
  "<br>",
  "<strong>",
  "</em>",
  "&nbsp;",
  "&amp;",
  "&#32;",
  "\\",
  "\\\n",
  "# ",
  "###### ",
  "[",
  "]",
  "{",
  "}",
  "(",
  ")",
  "<!--",
  "-->",
  "<div>\n",
  "\t",
  "\u{a0}",
  "é",
  "🚀",
  "日本",
  "\u{200b}",
  "\u{0}",
  "\r\n",
];

/** A block-directive line, then what cannot interrupt a paragraph, then a directive (the 1fae61ea soak's class). */
const TRAP_HEADS: readonly string[] = [
  ":::panel{kind=info}\n",
  ":::td\n",
  "::::columns\n",
  ":::expand{title=a}\n",
  ":::\n",
  "::toc\n",
];
const TRAP_LONG: readonly string[] = ["11. ", "10. x\n\n    ", "99) ", "123. a\n    "];
const TRAP_OTHER: readonly string[] = [
  "2. x\n\n    ",
  "0. ",
  "7) x\n\n   ",
  "*\n  a\n\n    ",
  "-\n  a\n\n    ",
  "    ",
  "[a]: /u\n",
  "<x-y>\n",
];
const TRAP_TAILS: readonly string[] = ["::toc\n", "::image{src=https://x.io/a.png}\n", ":::panel{kind=info}\n"];

const pick = (xs: readonly string[]): fc.Arbitrary<string> => fc.constantFrom(...xs);

function trap(): fc.Arbitrary<string> {
  const mid = fc.oneof({ arbitrary: pick(TRAP_LONG), weight: 3 }, { arbitrary: pick(TRAP_OTHER), weight: 1 });
  return fc.tuple(pick(TRAP_HEADS), mid, pick(TRAP_TAILS)).map(([h, m, t]) => `\n${h}${m}${t}`);
}

const SOUP_CHARS = [..."abcdefghijklmnopqrstuvwxyz0123456789 "];

function soup(): fc.Arbitrary<string> {
  const word = fc.array(fc.constantFrom(...SOUP_CHARS), { minLength: 1, maxLength: 8, size: "max" }).map((v) => v.join(""));
  const frag = fc.oneof(fc.constantFrom(...FRAGMENTS), word);
  return fc.array(frag, { minLength: 0, maxLength: 47, size: "max" }).map((v) => v.join(""));
}

function trapped(): fc.Arbitrary<string> {
  return fc.tuple(soup(), trap(), soup()).map(([a, t, b]) => `${a}${t}${b}`);
}

/** Fragment soup; one case in twenty carries a trap. */
export function markdownIsh(): fc.Arbitrary<string> {
  return fc.oneof({ arbitrary: soup(), weight: 19 }, { arbitrary: trapped(), weight: 1 });
}

const titled = (id: string): string | undefined =>
  id === "019a8f2e-7c1d-7a3b-9c2e-0123456789ab" ? "Q3 Plan" : undefined;

describe("tests", () => {
  test("snapshot_heading_list_table_panel_mention", () => {
    const expectMd =
      "# Plan\n\n- one\n- two\n  1. nested\n\n| Name | Qty |\n| :-- | --: |\n| bolt | 4 |\n\n:::panel{kind=warning}\nCareful with **torque**\n:::\n\nHi :mention[Ana Ruiz], see :page[]{id=019a8f2e-7c1d-7a3b-9c2e-0123456789ab}.\n";
    expect(toMarkdown(checked(AGENT_MD))).toBe(expectMd);
    const opts: MarkdownOpts = { ...MarkdownOpts.default(), pageTitle: titled };
    expect(
      toMarkdownWith(checked(AGENT_MD), opts).includes(":page[Q3 Plan]{id=019a8f2e-7c1d-7a3b-9c2e-0123456789ab}"),
    ).toBe(true);
  });

  test("snapshot_block_ids_and_hidden_attrs", () => {
    const d = doc({
      type: "doc",
      content: [
        {
          type: "heading",
          attrs: { blockId: "h1aaaaaaaa", level: 2 },
          content: [{ type: "text", text: "Goals" }],
        },
        {
          type: "paragraph",
          attrs: { blockId: "p1aaaaaaaa", textAlign: "center" },
          content: [{ type: "text", text: "Centered" }],
        },
        {
          type: "taskList",
          attrs: { blockId: "tl1aaaaaaa" },
          content: [
            {
              type: "taskItem",
              attrs: { blockId: "ti1aaaaaaa", checked: false },
              content: [{ type: "paragraph", attrs: { blockId: "p2aaaaaaaa" }, content: [{ type: "text", text: "Ship" }] }],
            },
          ],
        },
        {
          type: "orderedList",
          attrs: { blockId: "ol1aaaaaaa", start: 3, type: "a" },
          content: [
            {
              type: "listItem",
              attrs: { blockId: "li1aaaaaaa" },
              content: [
                { type: "paragraph", attrs: { blockId: "p3aaaaaaaa" }, content: [{ type: "text", text: "Third" }] },
              ],
            },
          ],
        },
        { type: "paragraph", attrs: { blockId: "p4aaaaaaaa" } },
      ],
    });
    const withMd =
      "<!-- b:h1aaaaaaaa -->\n## Goals\n\n<!-- b:p1aaaaaaaa align=center -->\nCentered\n\n<!-- b:tl1aaaaaaa -->\n- [ ] <!-- b:ti1aaaaaaa b:p2aaaaaaaa --> Ship\n\n<!-- b:ol1aaaaaaa type=a -->\n3. <!-- b:li1aaaaaaa b:p3aaaaaaaa --> Third\n\n<!-- b:p4aaaaaaaa -->\n&nbsp;\n";
    expect(toMarkdownWith(d, withIds())).toBe(withMd);
    const without = "## Goals\n\n<!-- align=center -->\nCentered\n\n- [ ] Ship\n\n<!-- type=a -->\n3. Third\n\n&nbsp;\n";
    expect(toMarkdown(d)).toBe(without);
    expect(nodeToJson(checked(withMd).root()), "ids and hidden attrs come back").toEqual(nodeToJson(d.root()));
    expect(checked(withMd).eq(d), "ids and hidden attrs come back").toBe(true);
  });

  test("snapshot_directives_and_atoms", () => {
    const md =
      ':::::columns\n::::column{width=40}\n:::expand{title="Read me"}\nx :date[2026-11-13] :status[Done]{tone=success} :emoji[🚀]{name=rocket} $x^2$\n:::\n::::\n\n:::column\n::toc{minLevel=1 maxLevel=3}\n:::\n:::::\n';
    expect(toMarkdown(checked(md))).toBe(md);
    const short = checked(
      'I :rocket: it :nope: <u>u</u> <sub>2</sub> <mark>m</mark> <span data-color="red">r</span>',
    );
    const expectMd =
      'I :emoji[🚀]{name=rocket} it :nope: <u>u</u> <sub>2</sub> <mark>m</mark> <span data-color="red">r</span>\n';
    expect(toMarkdown(short)).toBe(expectMd);
  });

  // ---- escaping: contextual and minimal ----

  test("escaping_is_minimal_and_round_trips", () => {
    const caseList: [string, string][] = [
      ["2 * 3 * 4 and snake_case and AT&T", "2 * 3 * 4 and snake_case and AT&T"],
      ["a*b*c", "a\\*b\\*c"],
      ["literal &amp; entity", "literal \\&amp; entity"],
      [":::panel", "\\:::panel"],
      ["costs $5", "costs $5"],
      ["$5 and $10", "\\$5 and \\$10"],
      ["<u>not a tag</u>", "\\<u>not a tag\\</u>"],
      ["<!-- b:abcdefgh -->", "\\<!-- b:abcdefgh -->"],
      ["# not a heading", "\\# not a heading"],
      ["1. not a list", "1\\. not a list"],
      ["[x](not a link)", "\\[x](not a link)"],
      [":mention[x]{email=a} and :rocket:", "\\:mention\\[x]{email=a} and \\:rocket:"],
      ["  indented", "&#32; indented"],
      ["C:\\path", "C:\\path"],
      ["`tick`", "\\`tick\\`"],
    ];
    for (const [text, md] of caseList) {
      const d = doc({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
      expect(toMarkdown(d), `writing ${JSON.stringify(text)}`).toBe(`${md}\n`);
      const back = checked(md);
      expect((back.blocks()[0] as Node).plainText(), `reading ${JSON.stringify(md)}`).toBe(text);
    }
  });

  test("text_that_looks_like_a_link_definition_keeps_its_paragraph", () => {
    const link: Json = [
      { type: "text", text: "]:", marks: [{ type: "link", attrs: { href: "https://x.io" } }, { type: "code" }] },
    ];
    const d = doc({ type: "doc", content: [{ type: "paragraph", content: link }] });
    expect(toMarkdown(d)).toBe("<!-- indent=0 --> [`]:`](https://x.io)\n");
    const got = (checked(toMarkdown(d)).blocks()[0] as Node).content.map((n) => nodeToJson(n));
    expect(got).toEqual((d.blocks()[0] as Node).content.map((n) => nodeToJson(n)));
  });

  test("raw_html_and_unknown_directives_stay_text", () => {
    const d = checked('<div onclick="x()">\nhi\n</div>\n\n:::spoiler\nx\n:::\n\n::widget{a=1}\n');
    const texts = d.blocks().map(lines);
    expect(texts).toEqual(['<div onclick="x()">\nhi\n</div>', ":::spoiler x", ":::", "::widget{a=1}"]);
    const md = toMarkdown(d);
    expect(toMarkdown(fromMarkdown(md))).toBe(md);
  });

  test("agents_may_skip_blank_lines_around_fences", () => {
    const d = checked(":::panel{kind=tip}\n- a\n- b\n:::\n> q\n:::expand\n| a |\n| - |\n| 1 |\n:::\ntail");
    const kinds = d.blocks().map((b) => b.type);
    expect(kinds).toEqual(["panel", "blockquote", "expand", "paragraph"]);
    expect((d.blocks()[0] as Node).content[0]?.type).toBe("bulletList");
    expect((d.blocks()[2] as Node).content[0]?.type).toBe("table");
  });

  // ---- 4. hostile input ----

  test(
    "deep_nesting_is_flattened_not_fatal",
    () => {
      const quoteLines: string[] = [];
      for (let i = 1; i <= 1000; i++) quoteLines.push(`${">".repeat(i)} x\n`);
      const caseList: [string, string][] = [
        ["quotes", `${"> ".repeat(10_000)}x`],
        ["bullets", `${"- ".repeat(10_000)}x`],
        ["ordered", `${"1. ".repeat(10_000)}x`],
        ["fences", `${":::panel\n".repeat(10_000)}x\n${":::\n".repeat(10_000)}`],
        ["mixed", `${"> - 1. ".repeat(3_000)}x`],
        ["quote lines", quoteLines.join("")],
      ];
      for (const [label, md] of caseList) {
        const d = survives(label, md);
        expect(depth(d.root()) <= MAX_DEPTH, `${label} too deep`).toBe(true);
        expect(d.root().plainText().includes("x"), `${label} kept its text`).toBe(true);
      }
    },
    600_000,
  );

  test(
    "big_inputs_stay_linear",
    () => {
      const table: string[] = ["| n | name |\n| --- | --- |\n"];
      for (let i = 0; i < 5_000; i++) table.push(`| ${i} | row *${i}* |\n`);
      const caseList: [string, string][] = [
        ["1 MB of prose", "lorem ipsum dolor sit amet ".repeat(40_000)],
        ["1 MB of syntax", "a *b _c [d `e $f :g <h &i ~j |k \\l :date[ :::\n".repeat(20_000)],
        ["open labels", ":date[".repeat(100_000)],
        ["many atoms", ":date[2026-11-13] :rocket: ".repeat(20_000)],
        ["5 000-row table", table.join("")],
      ];
      for (const [label, md] of caseList) {
        const d = survives(label, md);
        expect(d.blocks().length > 0, label).toBe(true);
      }
      const rows = survives("table", `| a |\n| - |\n${"| x |\n".repeat(5_000)}`);
      expect((rows.blocks()[0] as Node).content.length).toBe(5_001);
    },
    600_000,
  );

  test("unsafe_urls_are_dropped_and_attrs_stay_data", () => {
    const md =
      '[x](javascript:alert(1)) ![pic](data:image/png;base64,AAAA) :mention[x]{email="<script>"} [ok](https://x.io)\n\n::embed{url="javascript:alert(1)"}\n\n::image{src="data:x" alt=a}\n\n::card{url=" https://ok.io/ "}\n';
    const d = survives("unsafe", md);
    const found: string[] = [];
    urls(d.root(), found);
    expect(found).toEqual(["https://x.io", "https://ok.io/"]);
    const p = d.blocks()[0] as Node;
    expect(p.content.some((n) => n.type === "mention" && n.attrStr("email") === "<script>")).toBe(true);
    expect(p.plainText().startsWith("x pic "), "the unsafe link and image keep their text").toBe(true);
    const inner = survives("inner", '::card{url="https://ok.io/a b"}\n');
    const found2: string[] = [];
    urls(inner.root(), found2);
    expect(
      found2.length === 0,
      `an inner ASCII space is refused, never trimmed or repaired: ${JSON.stringify(found2)}`,
    ).toBe(true);
  });

  // Readers trim ASCII whitespace and U+00A0 at destination edges. Other characters remain as written.
  // The URL rule refuses an inner no-break space and keeps the link text.
  test("nbsp_at_a_destination_edge_is_trimmed_and_inside_refused", () => {
    expect(hrefs("[t](https://ok.io/\u{a0})\n"), "trailing").toEqual(["https://ok.io/"]);
    expect(hrefs("[l](\u{a0}https://ok.io/)\n"), "leading").toEqual(["https://ok.io/"]);
    const inner = checked("[i](https://ok.io/a\u{a0}b)\n");
    const found: string[] = [];
    urls(inner.root(), found);
    expect(found.length === 0, `inner: refused, never encoded or repaired: ${JSON.stringify(found)}`).toBe(true);
    expect((inner.blocks()[0] as Node).plainText(), "inner: the link's text stays").toBe("i");
  });

  test("an_encoded_destination_is_never_encoded_twice", () => {
    for (const href of ["https://ok.io/%C2%A0", "https://ok.io/100%25", "https://ok.io/%25C2%25A0"]) {
      expect(hrefs(`[x](${href})\n`), href).toEqual([href]);
    }
  });

  test("a_control_or_ascii_space_in_a_destination_is_not_repaired", () => {
    const space = checked("[x](https://ok.io/a b)\n");
    const found: string[] = [];
    urls(space.root(), found);
    expect(
      found.length === 0 && (space.blocks()[0] as Node).plainText().includes("https://ok.io/a b"),
      jsonText(space),
    ).toBe(true);
    const ctl = checked("[x](https://ok.io/a\u{1}b)\n");
    const found2: string[] = [];
    urls(ctl.root(), found2);
    expect(found2.length === 0, `a control character is never encoded into a link: ${JSON.stringify(found2)}`).toBe(
      true,
    );
  });

  /** What follows a directive line reads as it does after any block, and as it does inside a container. */
  test("soak_lines_after_a_directive_line_read_as_after_any_block", () => {
    const panel = ":::panel{kind=info}\nx\n:::\n";
    for (const b of AFTER_A_DIRECTIVE) {
      const alone = nodes(b);
      const after = (head: string): Json[] => [...nodes(head), ...json.clone(alone)];
      expect(nodes(`::toc\n${b}`), `after a leaf line: ${JSON.stringify(b)}`).toEqual(after("::toc\n"));
      expect(nodes(`${panel}${b}`), `after a closing fence: ${JSON.stringify(b)}`).toEqual(after(panel));
      const inside = `:::panel{kind=info}\n${b}:::\n`;
      const first = nodes(inside)[0];
      const held = first !== undefined && json.isObject(first) ? json.get(first, "content") : undefined;
      expect(held, `inside a panel: ${JSON.stringify(b)}`).toEqual(alone);
      survives(b, inside);
    }
    const soakMd = "[x](https://x.io/(a))<div>\n:::table\na<div>\n::::columns\n11. ::toc\n";
    expect(jsonText(survives("soak", soakMd)).includes('"toc"'), "the toc stays a toc").toBe(true);
  });

  /**
   * Eight parse rounds resolve directive lines nested in seven panels.
   * A toc nested nine deep needs another round, so it remains text and reads consistently on repeat passes.
   */
  test("nesting_past_the_first_parse_rounds_reads_as_text_and_stays_stable", () => {
    const count = (d: Doc, kind: string): number => jsonText(d).split(`"type":"${kind}"`).length - 1;
    const eight = survives("8 deep", nestedPanels(7));
    expect([count(eight, "panel"), count(eight, "toc")], "eight deep settle").toEqual([7, 1]);
    const nine = nestedPanels(8);
    const d = survives("9 deep", nine);
    expect([count(d, "panel"), count(d, "toc")], "the ninth line deep reads as text").toEqual([8, 0]);
    expect(jsonText(d).includes('"text":"::toc"'), "kept as its source text").toBe(true);
    const again = checked(toMarkdown(d));
    expect(toMarkdown(again), "a second read gives the same").toBe(toMarkdown(d));
  });

  /**
   * A directive line in a multi-line `<span>` becomes a table of contents.
   * pulldown-cmark ignores raw HTML there, and this test detects parser changes to that behavior.
   */
  test("a_directive_line_inside_a_multi_line_span_tag_reads_as_today", () => {
    const d = survives("span", "a <span\n::toc\n> b\n");
    const kinds = d.blocks().map((b) => b.type);
    expect(kinds).toEqual(["paragraph", "toc", "blockquote"]);
  });

  /** Directive lines inside code and raw HTML remain text after parsing. */
  test("directive_lines_inside_code_and_html_stay_text", () => {
    const caseList = [
      "```\n::toc\n:::panel{kind=info}\n:::\n```\n",
      "a `b\n::toc\n:::\nc` d\n",
      "a `b\n:::panel{kind=info}\nc` d\n",
      "<div>\n::toc\n:::\n</div>\n",
      "x\n\n    ::toc\n    :::\n",
    ];
    for (const md of caseList) {
      const j = jsonText(survives(md, md));
      expect(
        !j.includes('"toc"') && !j.includes('"panel"') && j.includes("::toc") === md.includes("::toc"),
        `${JSON.stringify(md)}: ${j}`,
      ).toBe(true);
    }
  });

  // Soak of 50c246ea: bold that starts with a symbol after a non-space (U+200B) did not open on the second read.
  test("soak_bold_symbol_after_zero_width_space_is_stable", () => {
    survives("zwsp bold", ":::panel{kind=warning}\n\u{200b}<strong>\u{1f680}");
  });

  // proptest's persisted failures (`proptest-regressions/markdown_syntax.txt`) list no case.
  test(
    "markdown_output_is_stable",
    async () => {
      await fc.assert(
        fc.property(markdownIsh(), (x) => {
          const d = checked(x);
          const md1 = toMarkdown(d);
          const md2 = toMarkdown(checked(md1));
          if (md1 !== md2) {
            throw new Error(`input ${JSON.stringify(x)}\n left: ${JSON.stringify(md1)}\nright: ${JSON.stringify(md2)}`);
          }
          const ids1 = toMarkdownWith(d, withIds());
          const ids2 = toMarkdownWith(checked(ids1), withIds());
          if (ids2 !== ids1) {
            throw new Error(`input ${JSON.stringify(x)}\n left: ${JSON.stringify(ids2)}\nright: ${JSON.stringify(ids1)}`);
          }
        }),
        { numRuns: cases(256) },
      );
    },
    900_000,
  );

  /** Every case carries a trap: the 1fae61ea class is met within the gate's cases. */
  test(
    "directive_traps_are_stable",
    async () => {
      await fc.assert(
        fc.property(trapped(), (x) => {
          const md1 = toMarkdown(checked(x));
          const md2 = toMarkdown(checked(md1));
          if (md1 !== md2) {
            throw new Error(`input ${JSON.stringify(x)}\n left: ${JSON.stringify(md1)}\nright: ${JSON.stringify(md2)}`);
          }
        }),
        { numRuns: cases(256) },
      );
    },
    900_000,
  );
});
