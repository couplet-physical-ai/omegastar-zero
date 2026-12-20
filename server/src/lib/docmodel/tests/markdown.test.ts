// The markdown dialect: the every-node fixture, the documented lossy cases and the docs-survive property
// (syntax, snapshots and hostile input are in `markdown_syntax.test.ts`).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as fc from "fast-check";
import {
  type Doc,
  type Json,
  type JsonObject,
  MarkdownOpts,
  Node,
  fromMarkdown,
  nodeToJson,
  repair,
  toMarkdown,
  toMarkdownWith,
  validate,
} from "../index.ts";
import * as json from "../json.ts";
import { trimEnd, trimStart } from "../rs.ts";
import * as docgen from "./docgen/mod.ts";
import * as soak from "./soak/mod.ts";

function doc(v: Json): Doc {
  try {
    return validate(v);
  } catch (e) {
    throw new Error(`test doc must validate: ${String(e)}`, { cause: e });
  }
}

const U64_MAX = (1n << 64n) - 1n;

const FIXTURE: string = readFileSync(
  new URL("../../../../../contract/docs/schema/fixtures/every-node.json", import.meta.url),
  "utf8",
);
const DELIMITED = ["bold", "italic", "strike"] as const;

function fixture(): Doc {
  const v = json.parse(FIXTURE);
  try {
    return validate(v);
  } catch (e) {
    throw new Error(`fixture must validate: ${String(e)}`, { cause: e });
  }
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

// ---- the documented lossy cases, applied to an expected document ----

/** Edge whitespace of bold/italic/strike runs moves out of the run (same rule as the writer). */
function hoist(nodes: Node[], kind: string, leading: boolean): Node[] {
  const list = leading ? nodes : nodes.toReversed();
  const has = (n: Node): boolean => n.marks.some((m) => m.type === kind);
  const out: Node[] = [];
  let inRun = false;
  for (const n of list) {
    if (has(n) && !inRun && n.isText()) {
      const cut = peel(n, kind, leading);
      if (cut !== undefined) out.push(cut);
    }
    const keep = n.text !== "";
    inRun = has(n) && keep;
    if (keep) out.push(n);
  }
  if (!leading) out.reverse();
  return out;
}

function peel(n: Node, kind: string, leading: boolean): Node | undefined {
  const t = n.text ?? "";
  n.text = undefined;
  const core = leading ? trimStart(t) : trimEnd(t);
  const ws = leading ? t.slice(0, t.length - core.length) : t.slice(core.length);
  const cut =
    ws !== ""
      ? Node.text(
          ws,
          n.marks.filter((m) => m.type !== kind).map((m) => m.clone()),
        )
      : undefined;
  n.text = core;
  return cut;
}

function loneBreak(n: Node): boolean {
  return (
    (n.type === "paragraph" || n.type === "decisionItem") &&
    n.content.length === 1 &&
    (n.content[0] as Node).type === "hardBreak"
  );
}

/** A lone hard break cannot be written outside headings and pipe-table cells: the block reads back empty. */
function hoistTree(n: Node, inPipeTable: boolean): void {
  if (!inPipeTable && loneBreak(n)) n.content = [];
  if (n.content.some((c) => c.isText())) {
    for (const kind of [...DELIMITED, ...DELIMITED]) {
      n.content = hoist(hoist(n.content, kind, true), kind, false);
    }
  }
  const pipe = inPipeTable || (n.type === "table" && simpleTable(n));
  for (const c of n.content) hoistTree(c, pipe);
}

function plainCell(c: Node, head: boolean): boolean {
  const p = c.content[0];
  const defaults: [string, Json][] = [
    ["colspan", 1],
    ["rowspan", 1],
    ["colwidth", null],
    ["background", null],
  ];
  return (
    c.type === (head ? "tableHeader" : "tableCell") &&
    c.content.length === 1 &&
    p !== undefined &&
    p.type === "paragraph" &&
    json.has(p.attrs, "indent") &&
    json.eq(json.get(p.attrs, "indent"), 0) &&
    defaults.every(([k, v]) => json.has(c.attrs, k) && json.eq(json.get(c.attrs, k), v))
  );
}

function align(r: Node, col: number): string | undefined {
  return r.content[col]?.content[0]?.attrStr("textAlign");
}

/** The writer's pipe-table rule (cell paragraph ids are not written for these). */
function simpleTable(t: Node): boolean {
  const width = t.content[0]?.content.length ?? 0;
  const rowsOk = t.content.every(
    (r, i) => r.content.length === width && r.content.every((c) => plainCell(c, i === 0)),
  );
  const first = t.content[0];
  const head = (col: number): string | undefined => (first === undefined ? undefined : align(first, col));
  let aligned = true;
  let justify = false;
  for (let col = 0; col < width; col++) {
    if (!t.content.every((r) => align(r, col) === head(col))) aligned = false;
  }
  for (const r of t.content) {
    for (let col = 0; col < width; col++) if (align(r, col) === "justify") justify = true;
  }
  return width > 0 && rowsOk && aligned && !justify;
}

function forgetCellIds(n: Node): void {
  if (n.type === "table" && simpleTable(n)) {
    for (const r of n.content) {
      for (const c of r.content) {
        for (const p of c.content) json.set(p.attrs, "blockId", null);
      }
    }
  }
  for (const c of n.content) forgetCellIds(c);
}

/** A mention's address is never written: it reads back null (id and label survive). */
function forgetEmails(n: Node): void {
  if (n.type === "mention") json.set(n.attrs, "email", null);
  for (const c of n.content) forgetEmails(c);
}

function expected(d: Doc): Node {
  const n = d.root().clone();
  hoistTree(n, false);
  forgetEmails(n);
  const r = repair(n).intoNode();
  forgetCellIds(r);
  return r;
}

function roundTrip(d: Doc): [string, Node] {
  const md = toMarkdownWith(d, withIds());
  const back = checked(md).intoNode();
  forgetCellIds(back);
  return [md, back];
}

/** `assert_eq!(a, b)` on nodes, shown as their JSON. */
function expectNode(got: Node, want: Node, msg: string): void {
  expect(nodeToJson(got), msg).toEqual(nodeToJson(want));
}

/** The first place two JSON trees differ, for readable property failures. */
function firstDiff(a: Json, b: Json, path: string): string {
  if (json.isObject(a) && json.isObject(b) && json.size(a) === json.size(b)) {
    for (const [k, v] of json.entries(a)) {
      const d = firstDiff(v, json.get(b, k) ?? null, `${path}/${k}`);
      if (d !== "") return d;
    }
    return "";
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    for (let i = 0; i < a.length; i++) {
      const d = firstDiff(a[i] as Json, b[i] as Json, `${path}/${i}`);
      if (d !== "") return d;
    }
    return "";
  }
  if (json.eq(a, b)) return "";
  return `${path}:\n want ${json.stringify(a)}\n got  ${json.stringify(b)}`;
}

/**
 * Compares `d` round-tripped with ids against `expected`.
 * Returns `undefined` when equal, else the first difference and markdown.
 */
function loss(d: Doc): string | undefined {
  const [md, back] = roundTrip(d);
  const want: JsonObject = nodeToJson(expected(d));
  const got: JsonObject = nodeToJson(back);
  return json.eq(got, want) ? undefined : `${firstDiff(want, got, "")}\nmarkdown:\n${md}`;
}

/** `loss` of a JSON document (`undefined` when it is not a valid document). */
function jsonLoss(v: Json): string | undefined {
  let d: Doc;
  try {
    d = validate(json.clone(v));
  } catch {
    return undefined;
  }
  return loss(d);
}

/** Each span alone in a paragraph, a list item and a pipe-table cell. */
function codeSpansSurvive(texts: string[]): void {
  for (const text of texts) {
    const p: Json = { type: "paragraph", content: [{ type: "text", text, marks: [{ type: "code" }] }] };
    const item: Json = { type: "bulletList", content: [{ type: "listItem", content: [p] }] };
    const row: Json = { type: "tableRow", content: [{ type: "tableHeader", content: [p] }] };
    const d = doc({ type: "doc", content: [p, item, { type: "table", content: [row] }] });
    const lost = loss(d);
    expect(lost === undefined, `${JSON.stringify(text)}: ${lost ?? ""}`).toBe(true);
  }
}

function stripIds(v: Json): void {
  if (Array.isArray(v)) {
    for (const x of v) stripIds(x);
  } else if (json.isObject(v)) {
    json.remove(v, "blockId");
    for (const k of json.keys(v)) stripIds(json.get(v, k) as Json);
  }
}

const strip = (d: Node): Json => {
  const v: Json = nodeToJson(d);
  stripIds(v);
  return v;
};

describe("tests", () => {
  /**
   * Inline math with an escaped brace and no matching brace reads back as text when written `$…$`.
   * For example, `\{}` in a cases block is written as `:math{latex=…}` to preserve it.
   */
  test("inline_math_with_a_lone_escaped_brace_survives_markdown", () => {
    for (const latex of ["\\{}", "\\left\\{ x \\right.", "a\\{b", "\\}{", "\\{x\\}", "\\\\{}", "f(x) = \\{1\\}"]) {
      const d = doc({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "see " },
              { type: "math", attrs: { latex } },
              { type: "text", text: "x" },
            ],
          },
        ],
      });
      const [md, back] = roundTrip(d);
      expectNode(back, expected(d), `${latex}: ${md}`);
      expect(toMarkdownWith(fromMarkdown(md), withIds()), `${latex}: a fixed point`).toBe(md);
    }
  });

  // ---- 1. the every-node fixture ----

  test("every_node_survives_json_markdown_json", () => {
    const f = fixture();
    const [md, back] = roundTrip(f);
    expectNode(back, expected(f), `markdown was:\n${md}`);
    const p1 = back.content[1];
    if (p1 === undefined) throw new Error("p1");
    const runs = p1.content.slice(0, 6).map((n) => [n.text ?? "", n.marks.map((m) => m.type)]);
    const hoisted = [
      ["bold", ["bold"]],
      [" ", []],
      ["italic underline", ["italic", "underline"]],
      [" ", ["underline"]],
      ["strike", ["strike"]],
      [" ", []],
    ];
    expect(runs, "the only loss: edge spaces leave bold/italic/strike").toEqual(hoisted);
    expect(toMarkdownWith(fromMarkdown(md), withIds()), "ids-on output is a fixed point").toBe(md);
  });

  test("every_node_without_ids_keeps_everything_but_ids", () => {
    const f = fixture();
    const back = checked(toMarkdown(f));
    expect(strip(back.root())).toEqual(strip(expected(f)));
  });

  test("lossy_code_languages_are_exactly_these", () => {
    const d = doc({
      type: "doc",
      content: [
        { type: "codeBlock", attrs: { language: "mermaid" }, content: [{ type: "text", text: "graph TD" }] },
        { type: "codeBlock", attrs: { language: "math" }, content: [{ type: "text", text: "x^2" }] },
        { type: "paragraph", content: [{ type: "text", text: "a\nb" }] },
      ],
    });
    const back = checked(toMarkdown(d));
    const kinds = back.blocks().map((b) => b.type);
    expect(kinds).toEqual(["diagram", "mathBlock", "paragraph"]);
    const inline = (back.blocks()[2] as Node).content.map((n) => n.type);
    expect(inline).toEqual(["text", "hardBreak", "text"]);
  });

  test("lossy_inline_cases_are_exactly_these", () => {
    const bold: Json = [{ type: "bold" }];
    const d = doc({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "a" },
            { type: "hardBreak", marks: bold },
            { type: "text", text: "b" },
            { type: "date", attrs: { date: "2026-11-13" }, marks: [{ type: "code" }] },
            { type: "mention", attrs: { email: "a@x.io", label: "" } },
          ],
        },
        { type: "paragraph", content: [{ type: "hardBreak" }] },
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  content: [
                    { type: "paragraph", attrs: { blockId: "cellpara1" }, content: [{ type: "text", text: "h" }] },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const back = checked(toMarkdownWith(d, withIds()));
    const p = (back.blocks()[0] as Node).content;
    const at = (i: number): Node => p[i] as Node;
    expect(at(1).type === "hardBreak" && at(1).marks.length === 0, "hardBreak marks dropped").toBe(true);
    expect(at(2).text, "text after a marked break").toBe("b");
    expect(at(3).type === "date" && at(3).marks.length === 0, "code mark on an atom dropped").toBe(true);
    expect(json.get(at(4).attrs, "label"), "empty label reads back null").toBeNull();
    expect(json.get(at(4).attrs, "email"), "a mention's address is never written").toBeNull();
    expect((back.blocks()[1] as Node).content.length, "a lone hard break reads back as an empty paragraph").toBe(0);
    const cell = (back.blocks()[2] as Node).content[0]?.content[0]?.content[0] as Node;
    expect(cell.blockId(), "pipe-table cell paragraphs get fresh ids").not.toBe("cellpara1");
  });

  test("math_with_unbalanced_braces_round_trips", () => {
    for (const tex of ["a{", "}b{", "\\{x", "x^{2}", "a\\}"]) {
      const math: Json = [
        { type: "mathBlock", attrs: { blockId: "mmmmmm0001" }, content: [{ type: "text", text: tex }] },
      ];
      const d = validate({
        type: "doc",
        content: [{ type: "panel", attrs: { blockId: "pppppp0001", kind: "info" }, content: math }],
      });
      const md = toMarkdownWith(d, withIds());
      expectNode(fromMarkdown(md).root(), d.root(), `${tex}: ${md}`);
    }
  });

  // proptest's persisted failures (`proptest-regressions/markdown.txt`) list no case.
  test(
    "docs_survive_markdown",
    async () => {
      await fc.assert(
        fc.property(fc.bigInt({ min: 0n, max: U64_MAX }), (seed) => {
          const d = docgen.doc(seed);
          const [md, back] = roundTrip(d);
          const want = nodeToJson(expected(d));
          const got = nodeToJson(back);
          if (!json.eq(got, want)) {
            throw new Error(`seed ${seed}\nmarkdown:\n${md}\n${firstDiff(want, got, "")}`);
          }
        }),
        { numRuns: 256 },
      );
    },
    600_000,
  );

  // Seeds that failed docs_survive_markdown (8003… in docs-server's gate at 803f550, the rest in soaks of 9610649):
  // all are `code_span_padding_counts_only_spaces` except 15914673845578262971 (`code_after_item_comment_is_code`).
  const SEEDS: [string, bigint][] = [
    ["seed_8003295608931896178_survives_markdown", 8_003_295_608_931_896_178n],
    ["seed_16878216980396021546_survives_markdown", 16_878_216_980_396_021_546n],
    ["seed_15611877698579703040_survives_markdown", 15_611_877_698_579_703_040n],
    ["seed_1874931203269898246_survives_markdown", 1_874_931_203_269_898_246n],
    ["seed_15914673845578262971_survives_markdown", 15_914_673_845_578_262_971n],
    ["seed_3968796440202774968_survives_markdown", 3_968_796_440_202_774_968n],
    ["seed_12881342338233726834_survives_markdown", 12_881_342_338_233_726_834n],
  ];
  for (const [name, seed] of SEEDS) {
    test(name, () => {
      const lost = loss(docgen.doc(seed));
      expect(lost === undefined, `seed ${seed}: ${lost ?? ""}`).toBe(true);
    });
  }

  /**
   * A code span with tab or no-break-space edges loses one edge space on read unless every character is U+0020.
   * The writer pads these spans to preserve the edge characters; `trim()` would also treat tabs and NBSP as spaces.
   */
  test("code_span_padding_counts_only_spaces", () => {
    codeSpansSurvive([" \u{a0} ", "  \u{a0}  ", " \t ", " \t\u{a0}\u{2003} ", " a ", "\u{a0}", "\t"]);
  });

  /** All-U+0020 spans are written unpadded and the reader keeps every space (nothing is stripped). */
  test("code_span_of_only_spaces_survives", () => {
    codeSpansSurvive([" ", "  ", "   ", "     "]);
  });

  /** A backtick at an edge is padded and fenced longer than its run, whitespace edges or not. */
  test("code_span_with_edge_backticks_survives", () => {
    codeSpansSurvive(["` x", "x `", " `", "` ", "``  ``", "`", " `` ", "`\u{a0}`"]);
  });

  /**
   * A list item's id comment is parsed as an HTML block before rewriting. Code spans are then unrecognized.
   * A `:date[]{` sequence in code can be misread as a directive extending through the following mention's `}`.
   */
  test("code_after_item_comment_is_code", () => {
    const inline: Json = [
      { type: "text", text: ":date[]{", marks: [{ type: "code" }] },
      { type: "mention", attrs: { id: "019a8f2e-7c1d-7a3b-9c2e-0123456789ac" } },
    ];
    for (const list of ["bulletList", "orderedList"]) {
      const item: Json = { type: "listItem", content: [{ type: "paragraph", content: json.clone(inline) }] };
      const d = doc({ type: "doc", content: [{ type: list, content: [item] }] });
      const lost = loss(d);
      expect(lost === undefined, `${list}: ${lost ?? ""}`).toBe(true);
    }
  });

  /**
   * Soak (Rust `#[ignore]`: the 200k soak, run by soak-sha.sh): runs only when `DM_SOAK_CASES` is set, e.g.
   * `DM_SOAK_CASES=200000 DM_SOAK_SECS=900 DM_SOAK_START=7000001 bun test … -t soak_docs_survive_markdown`; then
   * `DM_SEEDS=<seed,…> … shrink_seeds` minimizes. Like Rust, it prints failing seeds and asserts nothing.
   */
  test(
    "soak_docs_survive_markdown",
    () => {
      if (process.env.DM_SOAK_CASES === undefined) return;
      soak.run((seed) => loss(docgen.doc(seed)));
    },
    86_400_000,
  );

  /** A tool (Rust `#[ignore]`): minimizes failing soak seeds; runs only when `DM_SEEDS` is set. */
  test(
    "shrink_seeds",
    () => {
      if (process.env.DM_SEEDS === undefined) return;
      soak.shrinkSeeds((seed) => docgen.doc(seed).toJson(), jsonLoss);
    },
    86_400_000,
  );
});
