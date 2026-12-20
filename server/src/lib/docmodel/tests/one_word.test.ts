// One-word write-backs in Markdown, HTML and JSON preserve the page's Yjs items and text runs.
// Only the word's characters change. An unedited write changes nothing.
import { describe, test } from "bun:test";
import * as fc from "fast-check";
import * as Y from "yjs";
import { type Doc, type Node, nodeToJson, readY, validate } from "../index.ts";
import * as json from "../json.ts";
import { bytesEq } from "./inline_damage/page.ts";
import * as astral from "./one_word/astral.ts";
import * as check from "./one_word/check.ts";
import * as pages from "./one_word/pages.ts";
import { EDITED, FORMATS, type Res, SOURCES, TOKEN, fail, msg, ok } from "./one_word/pages.ts";
import * as qa from "./one_word/qa.ts";
import { parseU32 } from "../rs.ts";

/** Cases per property run (`DOCMODEL_CASES` raises it for a long run). */
function cases(dflt: number): number {
  const v = process.env.DOCMODEL_CASES;
  const n = v === undefined ? undefined : parseU32(v);
  return n ?? dflt;
}

/** No time limit of its own (Rust has none); bounded by the runner's command timeout. */
const LONG = 3_600_000;

/** `any::<u64>()`. */
const u64 = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n });

/** What one write-back did: how the page reads against the edit, and its Yjs identity. */
interface Found {
  content: string | undefined;
  lost: check.Lost[];
  chars: string[];
}

/** Writes `d` and makes the one-word write-back in `format`; an error when the write-back itself failed. */
function oneWord(d: Doc, format: number, utf16: boolean): Res<Found> {
  const [y, f, read] = pages.load(d, utf16);
  const want = pages.edited(read);
  if (!want.ok) return want;
  const before = check.shot(y, f, utf16);
  const w = pages.writeBack(y, f, format, true);
  if (!w.ok) return w;
  const got = readY(f);
  let content: string | undefined;
  try {
    validate(got.toJson());
    content = got.eq(want.value) ? undefined : `the page does not read as the edit\n${diff(want.value, got)}`;
  } catch (e) {
    content = `the read does not validate: ${msg(e)}`;
  }
  const after = check.shot(y, f, utf16);
  return ok({ content, lost: check.lost(before, after), chars: check.deletedChars(before, after) });
}

/** `oneWord` as a pass/fail with a message naming the case. */
function checkOneWord(tag: string, d: Doc, format: number, utf16: boolean): Res<undefined> {
  const at = (e: string): string => `${tag} ${FORMATS[format]}: ${e}\n${pages.source(d, format)}`;
  const found = oneWord(d, format, utf16);
  if (!found.ok) return fail(at(found.err));
  let problems = found.value.lost.map((l) => `${l.place} ${l.tag} (${l.path}) got a new Yjs item`);
  if (problems.length === 0) problems = [...found.value.chars];
  if (found.value.content !== undefined) problems.push(found.value.content);
  return problems.length === 0 ? ok(undefined) : fail(at(problems.join("\n")));
}

/** Writing the page back in `format` without an edit leaves the Yjs state byte for byte. */
function checkUnchanged(tag: string, d: Doc, format: number, utf16: boolean): Res<undefined> {
  const [y, f] = pages.load(d, utf16);
  const state = check.state(y);
  const w = pages.writeBack(y, f, format, false);
  if (!w.ok) return fail(`${tag}: ${w.err}`);
  return bytesEq(check.state(y), state)
    ? ok(undefined)
    : fail(`${tag} ${FORMATS[format]}: an unchanged write-back changed the Yjs state`);
}

/** The innermost differing node of two documents (descending while both have as many children). */
const show = (n: Node): string => json.stringify(nodeToJson(n));

function diff(want: Doc, got: Doc): string {
  let a: Node = want.root();
  let b: Node = got.root();
  let path = "";
  while (a.content.length === b.content.length && a.type === b.type && json.eq(a.attrs, b.attrs)) {
    let k = -1;
    for (let i = 0; i < a.content.length; i++) {
      if (!(a.content[i] as Node).eq(b.content[i] as Node)) {
        k = i;
        break;
      }
    }
    if (k < 0) break;
    path += `/${k}`;
    a = a.content[k] as Node;
    b = b.content[k] as Node;
  }
  return `at ${path}\nwant ${show(a)}\ngot  ${show(b)}`;
}

function seeded(seed: bigint, format: number): Res<undefined> {
  const d = pages.page(seed);
  if (!d.ok) return d;
  return checkOneWord(`seed ${seed} (${SOURCES[Number(seed % 3n)]})`, d.value, format, seed % 4n < 2n);
}

function must(r: Res<unknown>, label = ""): void {
  if (!r.ok) throw new Error(`${label}${r.err}`);
}

const p = (id: string, text: string): json.Json => ({
  type: "paragraph",
  attrs: { blockId: id },
  content: [{ type: "text", text }],
});

describe("tests", () => {
  for (const [name, format] of [
    ["a_one_word_markdown_write_back_keeps_every_other_item", 0],
    ["a_one_word_html_write_back_keeps_every_other_item", 1],
    ["a_one_word_json_write_back_keeps_every_other_item", 2],
  ] as const) {
    test(
      name,
      async () => {
        await fc.assert(
          fc.property(u64, (seed) => must(seeded(seed, format))),
          { numRuns: cases(128) },
        );
      },
      LONG,
    );
  }

  test(
    "an_unchanged_write_back_changes_nothing",
    async () => {
      await fc.assert(
        fc.property(u64, (seed) => {
          const d = pages.page(seed);
          if (!d.ok) throw new Error(`seed ${seed}: ${d.err}`);
          for (let format = 0; format < FORMATS.length; format++) {
            must(checkUnchanged(`seed ${seed}`, d.value, format, seed % 4n < 2n));
          }
        }),
        { numRuns: cases(128) },
      );
    },
    LONG,
  );

  /** Failures of the first survey (before the merge kept edited nodes' stored parts): (seed, format, shape). */
  const PINNED: [bigint, number, string][] = [
    [15n, 0, "markdown drops bold on a whitespace-only run of the edited block"],
    [11n, 0, "markdown moves an edge space out of a mark in the edited block"],
    [49n, 1, "HTML reads a bulletList ancestor (empty first paragraph, nested task list) as a taskList"],
    [2_606_062_857_793_284_571n, 1, "HTML flattens lists past its reader's depth (46) around the edited block"],
    [
      17_479_551_948_120_525_283n,
      1,
      "HTML flattened a panel at depth 46 holding the edited block (reader limit 46 < 48)",
    ],
  ];

  test(
    "pinned_shapes_keep_every_item",
    () => {
      for (const [seed, format, shape] of PINNED) must(seeded(seed, format), `${shape}: `);
    },
    LONG,
  );

  /** The HTML reader reads this bulletList (its item's paragraph empty, a task list after it) as a taskList. */
  test(
    "a_list_html_misreads_keeps_its_type_and_items",
    () => {
      const task: json.Json = {
        type: "taskList",
        attrs: { blockId: "tl000001" },
        content: [
          { type: "taskItem", attrs: { blockId: "ti000001", checked: false }, content: [p("pp000002", `x ${TOKEN}`)] },
        ],
      };
      const empty: json.Json = { type: "paragraph", attrs: { blockId: "pp000001" } };
      const item: json.Json = { type: "listItem", attrs: { blockId: "li000001" }, content: [empty, task] };
      const list: json.Json = { type: "bulletList", attrs: { blockId: "bl000001" }, content: [item] };
      const d = validate({ type: "doc", content: [p("pp000000", "before"), list] });
      for (let format = 0; format < FORMATS.length; format++) {
        must(checkOneWord("misread list", d, format, false));
      }
    },
    LONG,
  );

  /**
   * A peer's CSS value in `textAlign` can be outside the schema rules.
   * A one-word write-back elsewhere preserves the untouched block's item and raw value in Yjs.
   */
  test(
    "untouched_block_keeps_its_raw_fixed_attr",
    () => {
      const CSS = "left; position: fixed; inset: 0";
      FORMATS.forEach((name, format) => {
        const [y, f] = pages.ydoc(true);
        y.transact(() => {
          for (const [id, text, align] of [
            ["pfixed0001", "kept as is", CSS],
            ["pedit00001", TOKEN, undefined],
          ] as const) {
            const para = new Y.XmlElement("paragraph");
            f.push([para]);
            para.setAttribute("blockId", id);
            if (align !== undefined) para.setAttribute("textAlign", align);
            const t = new Y.XmlText();
            para.push([t]);
            t.insert(0, text);
          }
        });
        const before = check.shot(y, f, true);
        must(pages.writeBack(y, f, format, true), `${name}: `);
        const lost = check.lost(before, check.shot(y, f, true));
        if (lost.length !== 0) throw new Error(`${name}: ${lost.length} re-created`);
        const para = f.get(0);
        if (!(para instanceof Y.XmlElement)) throw new Error("first block");
        const align: unknown = para.getAttribute("textAlign");
        if (align !== CSS) {
          throw new Error(`${name}: the raw value stays as stored\n left: ${JSON.stringify(align)}\nright: ${JSON.stringify(CSS)}`);
        }
        if (!f.toString().includes(EDITED)) throw new Error(`${name}: the edit landed`);
      });
    },
    LONG,
  );

  /** docs-qa's round 0 page with the token in place of each of its tokens, in every format. */
  test(
    "docs_qa_lossy_page_one_word_in_every_textblock",
    () => {
      const page = json.stringify(qa.lossyDoc());
      const failures: string[] = [];
      for (let n = 0; n <= 16; n++) {
        if (!page.includes(`tokls${n} `)) continue;
        let v: json.Json;
        try {
          v = json.parse(pages.replaceAll(page, `tokls${n} `, `${TOKEN} `));
        } catch {
          v = null;
        }
        let d: Doc;
        try {
          d = validate(v);
        } catch (e) {
          throw new Error(`tokls${n}: ${msg(e)}`, { cause: e });
        }
        for (let format = 0; format < FORMATS.length; format++) {
          const a = checkOneWord(`tokls${n}`, d, format, n % 2 === 0);
          if (!a.ok) failures.push(a.err);
          const b = checkUnchanged(`tokls${n}`, d, format, n % 2 === 0);
          if (!b.ok) failures.push(b.err);
        }
      }
      if (failures.length > 0) throw new Error(`${failures.length} failures:\n${failures.join("\n\n")}`);
    },
    LONG,
  );

  /**
   * Tally of what write-backs re-create, per format, source and kind (Rust `#[ignore]`: a survey, no assertion): runs
   * only when `DOCMODEL_SURVEY=1`.
   */
  test("survey_recreated_kinds", () => {
    if (process.env.DOCMODEL_SURVEY !== "1") return;
    const sv = new Survey();
    const total = BigInt(cases(300));
    for (let seed = 0n; seed < total; seed++) {
      const d = pages.page(seed);
      if (!d.ok) continue;
      FORMATS.forEach((name, format) => {
        const tag = `${name} ${SOURCES[Number(seed % 3n)]}`;
        sv.case(seed, tag, oneWord(d.value, format, seed % 4n < 2n));
      });
    }
    for (const [k, v] of json.sortedMapEntries(sv.tally)) console.error(`${String(v).padStart(6)}  ${k}`);
    for (const [k, v] of json.sortedMapEntries(sv.examples)) console.error(`\n== ${k}\n${v}`);
  }, LONG);

  /** Astral edits on Utf16 and Bytes pages preserve surrogate pairs in every format. */
  test(
    "astral_edits_never_split_a_surrogate_pair",
    () => {
      const failed = astral.everyCase();
      if (failed.length > 0) throw new Error(failed.join("\n"));
    },
    LONG,
  );
});

/** Counts per finding, and the first case of each. */
class Survey {
  tally = new Map<string, number>();
  examples = new Map<string, string>();

  note(key: string, example: () => string): void {
    this.tally.set(key, (this.tally.get(key) ?? 0) + 1);
    if (!this.examples.has(key)) this.examples.set(key, example());
  }

  case(seed: bigint, tag: string, found: Res<Found>): void {
    this.note(`${tag}: cases`, () => "");
    if (found.ok) this.found(seed, tag, found.value);
    else this.note(`${tag}: FAILED ${first(found.err)}`, () => `seed ${seed}: ${found.err}`);
  }

  found(seed: bigint, tag: string, f: Found): void {
    const e = f.content;
    if (e !== undefined) this.note(`${tag}: CONTENT ${first(e)}`, () => `seed ${seed}: ${e}`);
    for (const l of f.lost) this.note(`${tag}: lost ${l.tag} (${l.place})`, () => `seed ${seed} at ${l.path}`);
    if (f.lost.length > 0) this.note(`${tag}: cases with a lost item`, () => "");
    if (f.lost.length === 0 && f.chars.length > 0) {
      this.note(`${tag}: cases with rewritten characters only`, () => `seed ${seed}`);
    }
  }
}

function first(e: string): string {
  return e.split("\n")[0] ?? "";
}
