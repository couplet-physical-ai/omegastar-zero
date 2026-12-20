// `toMarkdown` is inert with raw HTML and GFM enabled. It emits only the tags and links in the document.
// Hostile text in every position remains inert, and the output reads back to the same document.
import { describe, test } from "bun:test";
import * as fc from "fast-check";
import { type Doc, type Json, MarkdownOpts, fromMarkdown, toMarkdown, toMarkdownWith, validate } from "../index.ts";
import * as json from "../json.ts";
import { parseU32 } from "../rs.ts";
import * as docs from "./markdown_inert/docs.ts";
import * as oracle from "./markdown_inert/oracle.ts";
import { pinned } from "./markdown_inert/pinned.ts";

/** Cases per property run (`DOCMODEL_CASES` raises it for a long run). */
function cases(dflt: number): number {
  const v = process.env.DOCMODEL_CASES;
  return (v === undefined ? undefined : parseU32(v)) ?? dflt;
}

function doc(v: Json): Doc {
  try {
    return validate(v);
  } catch (e) {
    throw new Error(`test doc must validate: ${String(e)}`, { cause: e });
  }
}

/** A hostile page title for `:page[…]` labels (titles are never stored, so only inertness is checked). */
function hostileTitle(): string | undefined {
  return "<img src=x onerror=alert(1)> www.evil.example [x](javascript:alert(1))";
}

/** The output for every option set the server uses is inert (`undefined`), else why not. */
function allInert(d: Doc): string | undefined {
  const allowed = oracle.allowed(d);
  const opts: MarkdownOpts[] = [
    MarkdownOpts.default(),
    { ...MarkdownOpts.default(), blockIds: true },
    { blockIds: true, pageTitle: hostileTitle },
  ];
  for (const o of opts) {
    const md = toMarkdownWith(d, o);
    try {
      oracle.inert(md, allowed);
    } catch (e) {
      return `${e instanceof Error ? e.message : String(e)}\n(block ids ${o.blockIds}) markdown:\n${md}`;
    }
  }
  return undefined;
}

/** Pipe-table cell paragraphs get fresh ids (documented): ids of every cell paragraph are left out. */
function cellIdsOut(v: Json, inCell: boolean): void {
  if (!json.isObject(v)) return;
  const type = json.asStr(json.get(v, "type"));
  const cell = type === "tableCell" || type === "tableHeader";
  const attrs = json.get(v, "attrs");
  if (inCell && json.isObject(attrs)) json.remove(attrs, "blockId");
  for (const c of json.asArray(json.get(v, "content")) ?? []) cellIdsOut(c, cell);
}

function allIdsOut(v: Json): void {
  if (Array.isArray(v)) {
    for (const x of v) allIdsOut(x);
  } else if (json.isObject(v)) {
    json.remove(v, "blockId");
    for (const k of json.keys(v)) allIdsOut(json.get(v, k) as Json);
  }
}

/** A mention's address is never written (documented): it reads back null. */
function emailsOut(v: Json): void {
  if (!json.isObject(v)) return;
  const mention = json.asStr(json.get(v, "type")) === "mention";
  const attrs = json.get(v, "attrs");
  if (mention && json.isObject(attrs)) json.set(attrs, "email", null);
  for (const c of json.asArray(json.get(v, "content")) ?? []) emailsOut(c);
}

/** The document as markdown should read it back: `d` without mention addresses. */
function wantOf(d: Doc): Json {
  const want = d.toJson();
  emailsOut(want);
  return want;
}

/**
 * `fromMarkdown(toMarkdown(d)) == d`: with block ids exactly (cell paragraphs aside) and the markdown a fixed
 * point, without block ids up to ids. `undefined` when it holds, else why not.
 */
function roundTrips(d: Doc): string | undefined {
  const ids: MarkdownOpts = { ...MarkdownOpts.default(), blockIds: true };
  const md = toMarkdownWith(d, ids);
  const back = fromMarkdown(md);
  if (toMarkdownWith(back, ids) !== md) {
    return `not a fixed point:\n${md}\nthen:\n${toMarkdownWith(back, ids)}`;
  }
  {
    const want = wantOf(d);
    const got: Json = back.toJson();
    cellIdsOut(want, false);
    cellIdsOut(got, false);
    if (!json.eq(want, got)) {
      return `with ids:\n want ${json.stringify(want)}\n got  ${json.stringify(got)}\nmarkdown:\n${md}`;
    }
  }
  const md2 = toMarkdown(d);
  const want = wantOf(d);
  const got: Json = fromMarkdown(md2).toJson();
  allIdsOut(want);
  allIdsOut(got);
  if (!json.eq(want, got)) {
    return `without ids:\n want ${json.stringify(want)}\n got  ${json.stringify(got)}\nmarkdown:\n${md2}`;
  }
  return undefined;
}

function check(d: Doc): void {
  const e = allInert(d) ?? roundTrips(d);
  if (e !== undefined) throw new Error(e);
}

const PAYLOADS: readonly string[] = [
  "<script>alert(1)</script>",
  "<img src=x onerror=alert(1)>",
  "<img src=x onerror=alert(1)//>",
  "<svg/onload=alert(1)>",
  '<a href="javascript:alert(1)">x</a>',
  "javascript:alert(1)",
  "<javascript:alert(1)>",
  "<https://evil.example>",
  "[x](javascript:alert(1))",
  "![p](javascript:alert(1))",
  "](javascript:alert(1))",
  "www.evil.example",
  "WWW.EVIL.EXAMPLE",
  "https://evil.example/p",
  "ftp://evil.example",
  "&lt;script&gt;",
  "&#60;b&#62;",
  "&amp;",
  "<!--",
  "-->",
  "--!>",
  "<!-- b:abcdefgh -->",
  "<!-- os-unknown -->",
  "<?php x ?>",
  "<![CDATA[x]]>",
  "<!DOCTYPE html>",
  "<u>",
  "</u>",
  "<br>",
  '<mark data-color="red">',
  "`",
  "``",
  "$",
  "$$",
  "\\",
  "\\<b>",
  "<",
  ">",
  "&",
  "[",
  "]",
  "]:",
  ":",
  "::",
  ":::",
  ":mention[x]{email=a}",
  "{",
  "}",
  '"',
  "'",
  "*",
  "_",
  "~~",
  "|",
  "# ",
  "- ",
  "1. ",
  "> ",
  "\u{a0}",
  "é",
  "🚀",
  " ",
  "\t",
];

/** `"[<chars>]{min,max}"` as a strategy. */
function charsOf(chars: string[], min: number, max: number): fc.Arbitrary<string> {
  return fc.array(fc.constantFrom(...chars), { minLength: min, maxLength: max, size: "max" }).map((v) => v.join(""));
}

const PRINTABLE = Array.from({ length: 0x7e - 0x20 + 1 }, (_, i) => String.fromCharCode(0x20 + i));
const LOWER = Array.from({ length: 26 }, (_, i) => String.fromCharCode(0x61 + i));

function hostile(): fc.Arbitrary<string> {
  const piece = fc.oneof(
    { arbitrary: fc.constantFrom(...PAYLOADS), weight: 4 },
    { arbitrary: charsOf(PRINTABLE, 1, 6), weight: 1 },
    { arbitrary: charsOf(LOWER, 1, 4), weight: 1 },
  );
  return fc.array(piece, { minLength: 1, maxLength: 3, size: "max" }).map((v) => v.join(""));
}

/** Hostile strings in every position: the rendered markdown is inert and reads back as the document. */
function hostileTextIsInert(strings: string[]): void {
  let d: Doc;
  try {
    d = validate(docs.doc(strings));
  } catch (e) {
    throw new Error(`invalid test doc: ${String(e)}`, { cause: e });
  }
  const e = allInert(d) ?? roundTrips(d);
  if (e !== undefined) throw new Error(e);
}

describe("markdown_inert::pinned", () => {
  pinned(check, doc);
});

describe("tests", () => {
  test(
    "hostile_text_is_inert_everywhere",
    async () => {
      await fc.assert(
        fc.property(fc.array(hostile(), { minLength: 24, maxLength: 24 }), (strings) => hostileTextIsInert(strings)),
        { numRuns: cases(256) },
      );
    },
    900_000,
  );

  // `proptest-regressions/markdown_inert.txt`: the shrunk inputs of the two persisted failures.
  const SCRIPT = "<script>alert(1)</script>";
  test("hostile_text_is_inert_everywhere regression cc 847a801f (24 x <script>)", () => {
    hostileTextIsInert(Array.from({ length: 24 }, () => SCRIPT));
  });

  test("hostile_text_is_inert_everywhere regression cc 5e3fcb70 (<script># at 1)", () => {
    const strings = Array.from({ length: 24 }, () => SCRIPT);
    strings[1] = `${SCRIPT}# `;
    hostileTextIsInert(strings);
  });
});
