// The shared URL cases (`contract/docs/schema/url-cases.json`; the editor's `url.ts` runs the same file)
// through `urlAllowed`, the schema's url attrs, and every reader of a link: validate, markdown and HTML.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  type Doc,
  HtmlOpts,
  type Json,
  type JsonObject,
  type Node,
  Relative,
  SchemaError,
  SchemaErrorCode,
  docSchema,
  fromHtml,
  fromMarkdown,
  nodeToJson,
  toHtml,
  toMarkdown,
  urlAllowed,
  validate,
} from "../index.ts";
import * as json from "../json.ts";
import { isAsciiWhitespace } from "../rs.ts";

const CASES: string = readFileSync(
  new URL("../../../../../contract/docs/schema/url-cases.json", import.meta.url),
  "utf8",
);

interface Case {
  value: string;
  schemes: string[];
  relative: boolean;
  maxLength: number;
  allowed: boolean;
  /** Pasted-HTML readers allow the value once they drop surrounding whitespace (+ U+00A0). */
  readerTrimmed: boolean;
  /** What every reader stores for the value (`null`: no link, the words stay); `undefined` when not stated. */
  stored: { value: string | null } | undefined;
  note: string;
}

function field<T>(o: JsonObject, k: string, ok: (v: Json | undefined) => v is T & Json): T {
  const v = json.get(o, k);
  if (!ok(v)) throw new Error(`url-cases.json: field ${k}: ${JSON.stringify(v)}`);
  return v as T;
}

const isStr = (v: Json | undefined): v is string => typeof v === "string";
const isBool = (v: Json | undefined): v is boolean => typeof v === "boolean";
const isUsize = (v: Json | undefined): v is number => json.isInt(v) && (v as number) >= 0;
const isStrs = (v: Json | undefined): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

function cases(): Case[] {
  const all = json.parse(CASES);
  if (!Array.isArray(all)) throw new Error("url-cases.json: not an array");
  const out = all.map((o): Case => {
    if (!json.isObject(o)) throw new Error("url-cases.json: not an object");
    const stored = json.get(o, "stored");
    if (stored !== undefined && stored !== null && typeof stored !== "string") {
      throw new Error(`url-cases.json: stored: ${JSON.stringify(stored)}`);
    }
    const rt = json.get(o, "readerTrimmed");
    if (rt !== undefined && typeof rt !== "boolean") throw new Error("url-cases.json: readerTrimmed");
    return {
      value: field(o, "value", isStr),
      schemes: field(o, "schemes", isStrs),
      relative: field(o, "relative", isBool),
      maxLength: field(o, "maxLength", isUsize),
      allowed: field(o, "allowed", isBool),
      readerTrimmed: rt ?? false,
      stored: stored === undefined ? undefined : { value: stored },
      note: field(o, "note", isStr),
    };
  });
  expect(out.length, "url-cases.json changed: check the new cases here").toBe(121);
  return out;
}

/** The whole rule for a case: `urlAllowed` plus `maxLength` in UTF-16 units. */
function rule(c: Case, value: string): boolean {
  return urlAllowed(value, c.schemes, Relative.from(c.relative)) && value.length <= c.maxLength;
}

/** The url attr a case stands for: `[owner, attr, isMark]`, matched on schemes, `relative` and `maxLength`. */
function attrOf(c: Case): [string, string, boolean] {
  const s = docSchema();
  const owners: [string, string, boolean][] = [
    ["link", "href", true],
    ["image", "src", false],
    ["embed", "url", false],
    ["linkCard", "url", false],
  ];
  const spec = ([o, a, mark]: [string, string, boolean]) =>
    mark ? s.mark(o)?.[1].attr(a) : s.node(o)?.[1].attr(a);
  const matches = (o: [string, string, boolean]): boolean => {
    const a = spec(o);
    return (
      a !== undefined &&
      a.schemes.length === c.schemes.length &&
      a.schemes.every((x, i) => x === c.schemes[i]) &&
      a.relative === c.relative &&
      a.maxLength === c.maxLength
    );
  };
  const found = owners.find(matches);
  if (found === undefined) throw new Error(`no url attr has the case's rule: ${c.note}`);
  return found;
}

function links(doc: Doc): string[] {
  const out: string[] = [];
  const walk = (n: Node): void => {
    for (const m of n.marks) {
      if (m.type !== "link") continue;
      const h = json.asStr(json.get(m.attrs, "href"));
      if (h !== undefined) out.push(h);
    }
    for (const c of n.content) walk(c);
  };
  walk(doc.root());
  // `Vec::dedup`: consecutive repeats only.
  return out.filter((h, i) => i === 0 || out[i - 1] !== h);
}

function linked(value: string): Json {
  const text: Json = { type: "text", text: "x", marks: [{ type: "link", attrs: { href: value } }] };
  return { type: "doc", content: [{ type: "paragraph", content: [text] }] };
}

function errCode(f: () => unknown): SchemaErrorCode | undefined {
  try {
    f();
    return undefined;
  } catch (e) {
    if (e instanceof SchemaError) return e.code;
    throw e;
  }
}

/**
 * The case's value through `validate` on its own attr: kept exactly, or refused (dropped, or the node refused).
 * U+0000 cannot be stored: validate refuses the whole document with `invalid_character`.
 */
function throughValidate(c: Case): boolean {
  const [owner, attr, mark] = attrOf(c);
  if (c.value.includes("\0")) {
    const block: Json = { type: "doc", content: [{ type: owner, attrs: json.fromEntries([[attr, c.value]]) }] };
    const doc = mark ? linked(c.value) : block;
    const code = errCode(() => validate(doc));
    expect(code, `${c.note}: U+0000 is refused`).toBe(SchemaErrorCode.InvalidCharacter);
    return false;
  }
  if (mark) {
    let doc: Doc;
    try {
      doc = validate(linked(c.value));
    } catch (e) {
      throw new Error(`${c.note}: ${String(e)}`, { cause: e });
    }
    expect(doc.root().plainText(), `${c.note}: the text stays`).toBe("x");
    const l = links(doc);
    return l.length === 1 && l[0] === c.value;
  }
  const attrs = json.fromEntries([[attr, c.value]]);
  if (owner === "embed") json.set(attrs, "provider", "youtube");
  let got: string | undefined;
  try {
    got = validate({ type: "doc", content: [{ type: owner, attrs }] }).blocks()[0]?.attrStr(attr);
  } catch (e) {
    if (!(e instanceof SchemaError)) throw e;
    got = undefined;
  }
  return got === c.value;
}

/** What an HTML source can carry: the parser turns NUL into U+FFFD and CR into LF; `undefined` when that changes it. */
function htmlCarries(value: string): string | undefined {
  const v = value.replaceAll("\0", "\u{FFFD}").replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  return v === value ? v : undefined;
}

/** Markdown carries every value but NUL (`CommonMark` replaces it; the reader makes no link of it). */
function markdownCarries(value: string): string | undefined {
  return value.includes("\0") ? undefined : value;
}

/**
 * `[x](<value>)` preserves leading and trailing spaces in the bracketed destination.
 * Backslash escapes keep `\`, `&`, `<`, and `>` literal, so the destination stays unchanged.
 * A line ending prevents a link.
 */
function markdownLink(value: string): string {
  let dest = "";
  for (const ch of value) {
    if (ch === "\\" || ch === "&" || ch === "<" || ch === ">") dest += "\\";
    dest += ch;
  }
  return `[x](<${dest}>)`;
}

function htmlLink(value: string): string {
  const attr = value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<p><a href="${attr}">x</a></p>`;
}

/**
 * Before URL validation, every reader trims ASCII whitespace and U+00A0 from the edges.
 * Markdown and HTML use the same set. The remaining value stays as written; nothing is percent-encoded.
 */
const drop = (c: string): boolean => isAsciiWhitespace(c) || c === "\u{a0}";

function readerTrim(_format: string, value: string): string {
  const cs = Array.from(value);
  let a = 0;
  let b = cs.length;
  while (a < b && drop(cs[a] as string)) a++;
  while (b > a && drop(cs[b - 1] as string)) b--;
  return cs.slice(a, b).join("");
}

/**
 * Readers check the URL as written without what `readerTrim` drops, so a value differing only by that reads as
 * the trimmed URL; any other value as the case says.
 */
function checkReader(c: Case, format: string, doc: Doc, carried: string | undefined): void {
  const got = links(doc);
  const text = doc.root().plainText();
  const trimmed = readerTrim(format, c.value);
  const allowed = rule(c, trimmed);
  expect(text === "x" || (format === "markdown" && !allowed), `${format}: ${c.note} keeps the text: ${JSON.stringify(text)}`).toBe(true);
  expect(!got.includes(c.value) || c.allowed, `${format}: refused ${JSON.stringify(c.value)} became a link`).toBe(true);
  expect(
    got.every((h) => rule(c, h)),
    `${format}: ${c.note} read a link the rule refuses: ${JSON.stringify(got)}`,
  ).toBe(true);
  if (carried !== undefined) {
    const want = allowed ? [trimmed] : [];
    expect(got, `${format}: ${c.note} (${JSON.stringify(c.value)})`).toEqual(want);
  }
}

/** A bare destination's backslash escape: `\`, `&` (else an entity decodes), `<`, `>` and parentheses. */
function bareEscape(ch: string): string {
  return ["\\", "&", "<", ">", "(", ")"].includes(ch) ? "\\" : "";
}

const run = (t: string, href: string): Json => ({ type: "text", text: t, marks: [{ type: "link", attrs: { href } }] });

function relativeDoc(): Doc {
  const para: Json = {
    type: "paragraph",
    content: [run("page", "/d/abc"), { type: "text", text: " " }, run("block", "#b-id")],
  };
  return validate({ type: "doc", content: [para] });
}

describe("tests", () => {
  test("every_case_through_url_allowed_and_its_schema_attr", () => {
    for (const c of cases()) {
      expect(rule(c, c.value), `url_allowed: ${c.note} (${JSON.stringify(c.value)})`).toBe(c.allowed);
      expect(throughValidate(c), `validate: ${c.note} (${JSON.stringify(c.value)})`).toBe(c.allowed);
    }
  });

  /**
   * For `readerTrimmed` rows, stored values remain strict; pasted HTML allows the trimmed value.
   * Trimming removes only surrounding TAB, LF, FF, CR, SPACE, and U+00A0.
   * Other Unicode spaces are retained. So are spaces inside the URL.
   */
  test("reader_trims_only_surrounding_whitespace", () => {
    const all = cases();
    for (const c of all.filter((x) => x.readerTrimmed)) {
      expect(!c.allowed && !rule(c, c.value), `${c.note}: stored values are strict`).toBe(true);
      expect(rule(c, readerTrim("html", c.value)), `${c.note}: readers allow the trimmed value`).toBe(true);
    }
    const turned = (format: string): string[] =>
      all.filter((c) => !c.allowed && rule(c, readerTrim(format, c.value))).map((c) => c.note);
    const ascii = ["leading space on an allowed URL", "trailing space", "leading space"];
    expect(turned("markdown"), "one trim for every reader").toEqual(turned("html"));
    const flagged = all.filter((c) => c.readerTrimmed).map((c) => c.note);
    const html = turned("html");
    expect([...flagged, ...ascii].every((n) => html.includes(n)), JSON.stringify(html)).toBe(true);
    const kept = fromHtml('<a href="&nbsp;https://a.example/&nbsp;">x</a>');
    expect(links(kept), "HTML drops a surrounding no-break space").toEqual(["https://a.example/"]);
    for (const refused of ["https://a.example/a&nbsp;b", "https://a.example/\u{2028}", "https://a.example/\u{2003}"]) {
      const doc = fromHtml(`<a href="${refused}">x</a>`);
      expect(links(doc).length === 0 && doc.root().plainText() === "x", JSON.stringify(refused)).toBe(true);
    }
  });

  /**
   * Markdown trims ASCII whitespace and U+00A0 from destination edges, then stores the rest as written.
   * An inner or other Unicode space fails the URL rule, leaving the text unchanged. Nothing is percent-encoded.
   */
  test("markdown_trims_edges_and_stores_destinations_as_written", () => {
    const cs: [string, string | undefined][] = [
      ["[x](https://a.example/\u{a0})", "https://a.example/"],
      ["[x](https://a.example/a\u{a0}b)", undefined],
      ["[x](\u{a0}https://a.example/)", "https://a.example/"],
      ["[x](<https://a.example/\u{3000}>)", undefined],
      ["[x](https://a.example/%C2%A0)", "https://a.example/%C2%A0"],
      ["[x](https://a.example/caf\u{e9}?q=\u{e9}#\u{e9})", "https://a.example/caf\u{e9}?q=\u{e9}#\u{e9}"],
      ["[x](https://b\u{fc}cher.example/)", "https://b\u{fc}cher.example/"],
      ["[x](https://a.example/100%)", "https://a.example/100%"],
    ];
    for (const [md, want] of cs) {
      const doc = fromMarkdown(md);
      expect(links(doc), JSON.stringify(md)).toEqual(want === undefined ? [] : [want]);
      expect(doc.root().plainText(), JSON.stringify(md)).toBe("x");
      expect(links(fromMarkdown(toMarkdown(doc))), `${JSON.stringify(md)}: written back, read the same`).toEqual(
        links(doc),
      );
    }
    for (const literal of ["[x](https://a.example/\u{1}x)", "[x](https://a.example/a b)"]) {
      const doc = fromMarkdown(literal);
      expect(
        links(doc).length === 0,
        `${JSON.stringify(literal)}: a control character or an inner space makes no link`,
      ).toBe(true);
      expect(
        doc.root().plainText().includes("https://a.example/"),
        `${JSON.stringify(literal)}: the text stays as typed`,
      ).toBe(true);
    }
  });

  test("every_link_case_through_markdown_and_html_readers", () => {
    const reshaped: string[] = [];
    for (const c of cases().filter((x) => attrOf(x)[2])) {
      const md = markdownCarries(c.value);
      checkReader(c, "markdown", fromMarkdown(markdownLink(c.value)), md);
      const html = htmlCarries(c.value);
      checkReader(c, "html", fromHtml(htmlLink(c.value)), html);
      if (md === undefined || html === undefined) reshaped.push(c.note);
    }
    expect(reshaped, "only these values cannot be carried as written").toEqual(["CR split", "NUL", "NUL in path"]);
  });

  /**
   * For every stored row, each reader preserves the value exactly, whether Markdown bare, Markdown bracketed, or HTML.
   * Otherwise it makes no link and keeps the words. It does not percent-encode or repair the value.
   */
  test("every_stored_row_is_what_every_reader_stores", () => {
    const rows = cases().filter((c) => c.stored !== undefined);
    expect(rows.length, "url-cases.json: stored rows changed; check the new ones here").toBe(21);
    for (const c of rows) {
      const s = c.stored?.value;
      const want = s === undefined || s === null ? [] : [s];
      let bareSrc = "";
      for (const ch of c.value) bareSrc += bareEscape(ch) + ch;
      const bare = fromMarkdown(`[x](${bareSrc})`);
      const reads: [string, Doc][] = [
        ["markdown <>", fromMarkdown(markdownLink(c.value))],
        ["markdown", bare],
        ["html", fromHtml(htmlLink(c.value))],
      ];
      for (const [format, doc] of reads) {
        expect(links(doc), `${format}: ${c.note} (${JSON.stringify(c.value)})`).toEqual(want);
        expect(doc.root().plainText(), `${format}: ${c.note}: the words stay`).toBe("x");
      }
    }
  });

  test("relative_links_survive_every_format_and_stay_relative_without_a_base", () => {
    const doc = relativeDoc();
    expect(links(doc)).toEqual(["/d/abc", "#b-id"]);
    const html = toHtml(doc, HtmlOpts.default());
    expect(html.includes('href="/d/abc"') && html.includes('href="#b-id"'), html).toBe(true);
    expect(nodeToJson(fromHtml(html).root()), "HTML reads them back").toEqual(nodeToJson(doc.root()));
    expect(fromHtml(html).eq(doc), "HTML reads them back").toBe(true);
    expect(links(fromMarkdown(toMarkdown(doc))), "markdown reads them back").toEqual(["/d/abc", "#b-id"]);
    const base: HtmlOpts = { ...HtmlOpts.default(), baseUrl: "https://omz.example.com/" };
    const out = toHtml(doc, base);
    expect(out.includes('href="https://omz.example.com/d/abc"') && out.includes('href="#b-id"'), out).toBe(true);
    const odd: HtmlOpts = { ...HtmlOpts.default(), baseUrl: "javascript:" };
    expect(toHtml(doc, odd).includes('href="/d/abc"'), "a base the rule refuses is not used").toBe(true);
  });

  /** The overseer's userinfo list (docs-editor adds the same rows to url-cases.json): the authority only. */
  test("userinfo_is_refused_only_in_the_authority", () => {
    const all = ["http", "https", "mailto", "tel", "omegastar"];
    const refused = [
      "https://user@host.example/",
      "https://user:pass@host.example/p?sig=x",
      "https://a@b@host.example/",
      "https://user:@host.example/",
      "https://:pass@host.example/",
      "HTTPS://USER@HOST.EXAMPLE/",
      "https://user@b\u{fc}cher.example/",
      "https://us%40er@host.example/",
      "https:user@host.example/",
      "omegastar://user@docs/x",
    ];
    for (const v of refused) expect(urlAllowed(v, all, Relative.Allowed), v).toBe(false);
    const allowed = [
      "https://host.example/@user",
      "https://host.example/p?u=a@b.c",
      "https://host.example/#@x",
      "mailto:a@b.c",
      "https://b\u{fc}cher.example/",
      "/d/a@b",
      "#@x",
    ];
    for (const v of allowed) expect(urlAllowed(v, all, Relative.Allowed), v).toBe(true);
  });
});
