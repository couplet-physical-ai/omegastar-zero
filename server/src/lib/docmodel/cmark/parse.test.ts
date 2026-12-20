// The upstream `node_size` and `body_size` tests check Rust memory layout, which JavaScript does not expose.
import { describe, expect, test } from "bun:test";
import { type Event, LinkType, Options, type Range } from "./lib.ts";
import { type BrokenLink, InlineStack, Parser } from "./parse.ts";
import { Tree } from "./tree.ts";

function parserWithExtensions(text: string): Parser {
  let opts = Options.empty;
  opts |= Options.ENABLE_TABLES;
  opts |= Options.ENABLE_FOOTNOTES;
  opts |= Options.ENABLE_STRIKETHROUGH;
  opts |= Options.ENABLE_SUPERSCRIPT;
  opts |= Options.ENABLE_SUBSCRIPT;
  opts |= Options.ENABLE_TASKLISTS;

  return Parser.newExt(text, opts);
}

/** `Options::all()`. */
const ALL = Object.values(Options).reduce((a, b) => a | b, 0);

function count(p: Iterable<unknown>): number {
  let n = 0;
  for (const _ of p) n++;
  return n;
}

const lifetimeClosure = (link: BrokenLink): [string, string] | undefined => ["#", link.reference];

function lifetimeFn(link: BrokenLink): [string, string] | undefined {
  return ["#", link.reference];
}

function ranges(p: Parser): [number, number][] {
  return Array.from(p.intoOffsetIter(), ([, r]) => [r.start, r.end]);
}

function escape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The subset of `crate::html::push_html` the html-feature tests below render (paragraphs, links, text). */
function pushHtml(parser: Iterable<Event>): string {
  let out = "";
  for (const ev of parser) {
    if (ev.kind === "Start" && ev.tag.kind === "Paragraph") out += "<p>";
    else if (ev.kind === "End" && ev.tag.kind === "Paragraph") out += "</p>\n";
    else if (ev.kind === "Start" && ev.tag.kind === "Link") {
      out += `<a href="${escape(ev.tag.destUrl)}"${ev.tag.title !== "" ? ` title="${escape(ev.tag.title)}"` : ""}>`;
    } else if (ev.kind === "End" && ev.tag.kind === "Link") out += "</a>";
    else if (ev.kind === "Text") out += escape(ev.text);
    else throw new Error(`pushHtml: unsupported event ${JSON.stringify(ev)}`);
  }
  return out;
}

describe("parse", () => {
  test("single_open_fish_bracket", () => {
    // dont crash
    expect(count(new Parser("<"))).toBe(3);
  });

  test("lone_hashtag", () => {
    // dont crash
    expect(count(new Parser("#"))).toBe(2);
  });

  test("lots_of_backslashes", () => {
    // dont crash
    count(new Parser("\\\\\r\r"));
    count(new Parser("\\\r\r\\.\\\\\r\r\\.\\"));
  });

  test("issue_1095", () => {
    const s = "- [n]:Z\r\n\t\t";
    const parser = Parser.newExt(s, ALL);
    for (const _ of parser) {
      // drain
    }
  });

  test("issue_1084", () => {
    const markdownInput = "* [ ] ~![=?\\*\x0c\x00\x00  \x0d* [  1=1\x00\x0d<!]:[=?\\\x0d\x0c\n* [ ] \x0d\x0c%    ";

    let options = Options.empty;
    options |= Options.ENABLE_TASKLISTS;
    options |= Options.ENABLE_STRIKETHROUGH;

    const parser = Parser.newExt(markdownInput, options);
    for (const _ of parser) {
      // drain
    }
  });

  test("issue_1030", () => {
    let opts = Options.empty;
    opts |= Options.ENABLE_WIKILINKS;

    const parser = Parser.newExt("For a new ferrari, [[Wikientry|click here]]!", opts);

    const offsets = ranges(parser);
    const expectedOffsets: [number, number][] = [
      [0, 44], // Paragraph START
      [0, 19], // `For a new ferrari, `
      [19, 43], // Wikilink START
      [31, 41], // `click here`
      [19, 43], // Wikilink END
      [43, 44], // `!`
      [0, 44], // Paragraph END
    ];
    expect(offsets).toEqual(expectedOffsets);
  });

  test("issue_320", () => {
    // dont crash
    count(parserWithExtensions(":\r\t> |\r:\r\t> |\r"));
  });

  test("issue_319", () => {
    // dont crash
    count(parserWithExtensions("|\r-]([^|\r-]([^"));
    count(parserWithExtensions("|\r\r=][^|\r\r=][^car"));
  });

  test("issue_303", () => {
    // dont crash
    count(parserWithExtensions("[^\r\ra]"));
    count(parserWithExtensions("\r\r]Z[^\x00\r\r]Z[^\x00"));
  });

  test("issue_313", () => {
    // dont crash
    count(parserWithExtensions("*]0[^\r\r*]0[^"));
    count(parserWithExtensions("[^\r> `][^\r> `][^\r> `]["));
  });

  test("issue_311", () => {
    // dont crash
    count(parserWithExtensions("\\\u{0d}-\u{09}\\\u{0d}-\u{09}"));
  });

  test("issue_283", () => {
    const input = new TextDecoder("utf-8", { fatal: true }).decode(
      new Uint8Array([0xf0, 0x9b, 0xb2, 0x9f, 0x3c, 0x74, 0x64, 0x3a, 0x5e, 0xf0, 0x9b, 0xb2, 0x9f]),
    );
    // dont crash
    count(parserWithExtensions(input));
  });

  test("issue_289", () => {
    // dont crash
    count(parserWithExtensions("> - \\\n> - "));
    count(parserWithExtensions("- \n\n"));
  });

  test("issue_306", () => {
    // dont crash
    count(parserWithExtensions("*\r_<__*\r_<__*\r_<__*\r_<__"));
  });

  test("issue_305", () => {
    // dont crash
    count(parserWithExtensions("_6**6*_*"));
  });

  test("another_emphasis_panic", () => {
    count(parserWithExtensions("*__#_#__*"));
  });

  test("offset_iter", () => {
    const eventOffsets = ranges(new Parser("*hello* world"));
    const expectedOffsets: [number, number][] = [
      [0, 13],
      [0, 7],
      [1, 6],
      [0, 7],
      [7, 13],
      [0, 13],
    ];
    expect(eventOffsets).toEqual(expectedOffsets);
  });

  test("issue_1142_deflist_offset_is_char_boundary", () => {
    // The title is `%`; its definition contains combining acute U+0301.
    // A second definition is TAB-indented. Its start used to land inside the combining character.
    const doc = "%\n:\u0301\n\t:";
    const bytes = new TextEncoder().encode(doc);
    const isBoundary = (i: number) => i === bytes.length || (i < bytes.length && ((bytes[i] as number) & 0xc0) !== 0x80);
    let opts = Options.empty;
    opts |= Options.ENABLE_DEFINITION_LIST;
    for (const [, range] of Parser.newExt(doc, opts).intoOffsetIter()) {
      // `&doc[range]` panics in Rust unless both ends are char boundaries.
      expect(range.start <= range.end && isBoundary(range.start) && isBoundary(range.end)).toBe(true);
    }
  });

  test("reference_link_offsets", () => {
    let range: Range | undefined;
    for (const [ev, r] of new Parser(
      "# H1\n[testing][Some reference]\n\n[Some reference]: https://github.com",
    ).intoOffsetIter()) {
      if (ev.kind === "Start" && ev.tag.kind === "Link" && ev.tag.linkType.kind === "Reference") {
        range = r;
        break;
      }
    }
    expect(range).toEqual({ start: 5, end: 30 });
  });

  test("footnote_offsets", () => {
    let range: Range | undefined;
    for (const [ev, r] of parserWithExtensions("Testing this[^1] out.\n\n[^1]: Footnote.").intoOffsetIter()) {
      if (ev.kind === "FootnoteReference") {
        range = r;
        break;
      }
    }
    expect(range).toEqual({ start: 12, end: 16 });
  });

  test("footnote_offsets_exclamation", () => {
    let immediatelyBeforeFootnote: [Event, Range] | undefined;
    let range: Range | undefined;
    for (const [ev, r] of parserWithExtensions("Testing this![^1] out.\n\n[^1]: Footnote.").intoOffsetIter()) {
      if (ev.kind === "FootnoteReference") {
        range = r;
        break;
      }
      immediatelyBeforeFootnote = [ev, r];
    }
    expect(range).toEqual({ start: 13, end: 17 });
    const before = immediatelyBeforeFootnote;
    if (before !== undefined && before[0].kind === "Text") {
      expect(before[0].text).toBe("!");
      expect(before[1]).toEqual({ start: 12, end: 13 });
    } else {
      throw new Error(`what came first, then? ${JSON.stringify(before)}`);
    }
  });

  test("table_offset", () => {
    const markdown = "a\n\nTesting|This|Outtt\n--|:--:|--:\nSome Data|Other data|asdf";
    const eventOffset = ranges(parserWithExtensions(markdown))[3];
    const expectedOffset: [number, number] = [3, 59];
    expect(eventOffset).toEqual(expectedOffset);
  });

  test("table_cell_span", () => {
    const markdown = "a|b|c\n--|--|--\na|  |c";
    const spans: Range[] = [];
    for (const [ev, span] of parserWithExtensions(markdown).intoOffsetIter()) {
      if (ev.kind === "Start" && ev.tag.kind === "TableCell") spans.push(span);
    }
    const eventOffset = spans[4];
    const expectedOffsetStart = "a|b|c\n--|--|--\na|".length;
    expect(eventOffset).toEqual({ start: expectedOffsetStart, end: expectedOffsetStart + 2 });
  });

  test("offset_iter_issue_378", () => {
    const eventOffsets = ranges(new Parser("a [b](c) d"));
    const expectedOffsets: [number, number][] = [
      [0, 10],
      [0, 2],
      [2, 8],
      [3, 4],
      [2, 8],
      [8, 10],
      [0, 10],
    ];
    expect(eventOffsets).toEqual(expectedOffsets);
  });

  test("offset_iter_issue_404", () => {
    const eventOffsets = ranges(new Parser("###\n"));
    const expectedOffsets: [number, number][] = [
      [0, 4],
      [0, 4],
    ];
    expect(eventOffsets).toEqual(expectedOffsets);
  });

  // Note: upstream meant to add this one to the regression suite.
  test("link_def_at_eof", () => {
    const testStr = "[My site][world]\n\n[world]: https://vincentprouillet.com";
    const expected = '<p><a href="https://vincentprouillet.com">My site</a></p>\n';

    expect(pushHtml(new Parser(testStr))).toBe(expected);
  });

  test("no_footnote_refs_without_option", () => {
    const testStr = "a [^a]\n\n[^a]: yolo";
    const expected = '<p>a <a href="yolo">^a</a></p>\n';

    expect(pushHtml(new Parser(testStr))).toBe(expected);
  });

  test("ref_def_at_eof", () => {
    const testStr = "[test]:\\";
    const expected = "";

    expect(pushHtml(new Parser(testStr))).toBe(expected);
  });

  test("ref_def_cr_lf", () => {
    const testStr = "[a]: /u\r\n\n[a]";
    const expected = '<p><a href="/u">a</a></p>\n';

    expect(pushHtml(new Parser(testStr))).toBe(expected);
  });

  test("no_dest_refdef", () => {
    const testStr = "[a]:";
    const expected = "<p>[a]:</p>\n";

    expect(pushHtml(new Parser(testStr))).toBe(expected);
  });

  test("broken_links_called_only_once", () => {
    for (const [markdown, expected] of [
      ["See also [`g()`][crate::g].", 1],
      ["See also [`g()`][crate::g][].", 1],
      ["[brokenlink1] some other node [brokenlink2]", 2],
    ] as const) {
      let timesCalled = 0;
      const callback = (_brokenLink: BrokenLink): [string, string] | undefined => {
        timesCalled += 1;
        return undefined;
      };
      const parser = Parser.newWithBrokenLinkCallback(markdown, Options.empty, callback);
      for (const _ of parser) {
        // drain
      }
      expect(timesCalled).toBe(expected);
    }
  });

  test("simple_broken_link_callback", () => {
    const testStr = "This is a link w/o def: [hello][world]";
    const bytes = new TextEncoder().encode(testStr);
    const callback = (brokenLink: BrokenLink): [string, string] | undefined => {
      expect(brokenLink.reference).toBe("world");
      expect(new TextDecoder().decode(bytes.subarray(brokenLink.span.start, brokenLink.span.end))).toBe(
        "[hello][world]",
      );
      const url = "YOLO";
      const title = "SWAG";
      return [url, title];
    };
    const parser = Parser.newWithBrokenLinkCallback(testStr, Options.empty, callback);
    let linkTagCount = 0;
    for (const event of parser) {
      if (event.kind !== "Start" || event.tag.kind !== "Link") continue;
      const { linkType: typ, destUrl: url, title, id } = event.tag;
      linkTagCount += 1;
      expect(typ).toEqual(LinkType.ReferenceUnknown);
      expect(url).toBe("YOLO");
      expect(title).toBe("SWAG");
      expect(id).toBe("world");
    }
    expect(linkTagCount > 0).toBe(true);
  });

  test("code_block_kind_check_fenced", () => {
    const parser = new Parser("hello\n```test\ntadam\n```");
    let found = 0;
    for (const [ev] of parser.intoOffsetIter()) {
      if (ev.kind === "Start" && ev.tag.kind === "CodeBlock" && ev.tag.codeKind.kind === "Fenced") {
        expect(ev.tag.codeKind.info).toBe("test");
        found += 1;
      }
    }
    expect(found).toBe(1);
  });

  test("code_block_kind_check_indented", () => {
    const parser = new Parser("hello\n\n    ```test\n    tadam\nhello");
    let found = 0;
    for (const [ev] of parser.intoOffsetIter()) {
      if (ev.kind === "Start" && ev.tag.kind === "CodeBlock" && ev.tag.codeKind.kind === "Indented") {
        found += 1;
      }
    }
    expect(found).toBe(1);
  });

  test("ref_defs", () => {
    const input = `[a B c]: http://example.com
[another]: https://google.com

text

[final ONE]: http://wikipedia.org
`;
    const parser = new Parser(input);

    expect(parser.referenceDefinitions().get("a b c")).toBeDefined();
    expect(parser.referenceDefinitions().get("nope")).toBeUndefined();

    if (parser.next() !== undefined) {
      // testing keys with shorter lifetimes than parser and its input
      const s = "final one";
      const linkDef = parser.referenceDefinitions().get(s);
      expect(linkDef).toBeDefined();
      if (linkDef === undefined) return;
      const span = input.slice(linkDef.span.start, linkDef.span.end);
      expect(span).toBe("[final ONE]: http://wikipedia.org");
    }
  });

  test("common_lifetime_patterns_allowed", () => {
    const closure = lifetimeClosure;
    const fn = lifetimeFn;
    const temporaryStr = "xyz";

    for (const _ of Parser.newWithBrokenLinkCallback("static lifetime", Options.empty, closure)) {
      // drain
    }

    for (const _ of Parser.newWithBrokenLinkCallback("static lifetime", Options.empty, fn)) {
      // drain
    }
    for (const _ of Parser.newWithBrokenLinkCallback(temporaryStr, Options.empty, fn)) {
      // drain
    }
  });

  test("inline_html_inside_blockquote", () => {
    // Regression for #960
    const input = "> <foo\n> bar>";
    const events = Array.from(new Parser(input));
    const expected: Event[] = [
      { kind: "Start", tag: { kind: "BlockQuote", quoteKind: undefined } },
      { kind: "Start", tag: { kind: "Paragraph" } },
      { kind: "InlineHtml", text: "<foo\nbar>" },
      { kind: "End", tag: { kind: "Paragraph" } },
      { kind: "End", tag: { kind: "BlockQuote", quoteKind: undefined } },
    ];
    expect(events).toEqual(expected);
  });

  test("wikilink_has_pothole", () => {
    const input = "[[foo]] [[bar|baz]]";
    const events = Array.from(Parser.newExt(input, Options.ENABLE_WIKILINKS));
    const expected: Event[] = [
      { kind: "Start", tag: { kind: "Paragraph" } },
      {
        kind: "Start",
        tag: { kind: "Link", linkType: { kind: "WikiLink", hasPothole: false }, destUrl: "foo", title: "", id: "" },
      },
      { kind: "Text", text: "foo" },
      { kind: "End", tag: { kind: "Link" } },
      { kind: "Text", text: " " },
      {
        kind: "Start",
        tag: { kind: "Link", linkType: { kind: "WikiLink", hasPothole: true }, destUrl: "bar", title: "", id: "" },
      },
      { kind: "Text", text: "baz" },
      { kind: "End", tag: { kind: "Link" } },
      { kind: "End", tag: { kind: "Paragraph" } },
    ];
    expect(events).toEqual(expected);
  });

  test("wikilink_no_event_blowup", () => {
    // `handle_wikilink` reused an existing tree node as the wikilink's child without terminating its `next` chain.
    // The chain crossed the closing `]]` into content after the wikilink.
    // EventIter then visited the tail twice: as children through `child` and as siblings through `next`.
    // Repeated adversarial `[[|]]` patterns compounded the duplication exponentially.
    const one = "[[[[^(\n|]]]]=]]]]]]]]\n".repeat(1);
    const eight = "[[[[^(\n|]]]]=]]]]]]]]\n".repeat(8);

    const n1 = count(Parser.newExt(one, Options.ENABLE_WIKILINKS));
    const n8 = count(Parser.newExt(eight, Options.ENABLE_WIKILINKS));

    expect(n8).toBeLessThanOrEqual(n1 * 20);
  });

  test("issue_1154", () => {
    // A closing-only `_` without an opener also rules out a same-length delimiter that can open and close.
    // Its lower bound can increase as well.
    const tree = Tree.withCapacity(4);
    const stack = new InlineStack();
    for (let k = 0; k < 3; k++) {
      const start = tree.append({ start: 0, end: 1, body: { t: "Text", backslashEscaped: false } });
      stack.push({ start, count: 1, runLength: 1, c: 0x2a /* * */, both: false });
    }
    expect(stack.findMatch(tree, 0x5f /* _ */, 1, false)).toBeUndefined();
    expect(stack.getLowerbound(0x5f, 1, false)).toBe(3);
    expect(stack.getLowerbound(0x5f, 1, true)).toBe(3);
  });
});
