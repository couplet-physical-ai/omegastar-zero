// HTML in and out: the editor-vocabulary round trip, an XSS corpus, generated documents, hostile sizes, and pastes
// from Google Docs, Word and Slack. `lossy_cases_are_pinned` lists everything `fromHtml` loses.
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { readFileSync } from "node:fs";
import {
  type Doc,
  HtmlOpts,
  MAX_DEPTH,
  Mark,
  Node,
  Width,
  docSchema,
  fromHtml,
  nodesEq,
  repair,
  toHtml,
  validate,
} from "../index.ts";
import * as json from "../json.ts";
import type { Json, JsonObject } from "../json.ts";
import { parseU32, toAsciiLowercase, trim, trimEnd, utf8Len } from "../rs.ts";
import { tokenize } from "./canonical_html/mod.ts";

/** Generous runner timeout: the Rust tests carry their own time bounds as assertions. */
const SLOW = 600_000;

function depth(n: Node): number {
  let max = 0;
  const stack: [Node, number][] = [[n, 1]];
  for (;;) {
    const top = stack.pop();
    if (top === undefined) break;
    const [node, d] = top;
    max = Math.max(max, d);
    for (const c of node.content) stack.push([c, d + 1]);
  }
  return max;
}

/** Cases per property run (`DOCMODEL_CASES` raises it for a soak). */
function cases(def: number): number {
  const v = process.env["DOCMODEL_CASES"];
  return (v === undefined ? undefined : parseU32(v)) ?? def;
}

const FIXTURE = readFileSync(
  new URL("../../../../../contract/docs/schema/fixtures/every-node.json", import.meta.url),
  "utf8",
);

/** Attrs the every-node fixture loses through HTML: only the mention's email (never written). Keep this list exact. */
const FIXTURE_LOSSY: [string, string][] = [["mention", "email"]];

function fixture(): Doc {
  return validate(json.parse(FIXTURE));
}

function html(doc: Doc): string {
  return toHtml(doc, HtmlOpts.default());
}

function expectDocEq(a: Doc, b: Doc, msg?: string): void {
  if (!a.eq(b)) expect(json.stringify(a.toJson()), msg).toBe(json.stringify(b.toJson()));
  expect(a.eq(b), msg).toBe(true);
}

function expectJsonEq(a: Json, b: Json, msg?: string): void {
  if (!json.eq(a, b)) expect(json.stringify(a), msg).toBe(json.stringify(b));
  expect(json.eq(a, b), msg).toBe(true);
}

/** `fromHtml` output must pass strict validation unchanged (it is already canonical). */
function valid(doc: Doc): Doc {
  let v: Doc;
  try {
    v = validate(doc.toJson());
  } catch (e) {
    throw new Error(`from_html made an invalid doc: ${String(e)}\n${json.stringify(doc.toJson())}`, { cause: e });
  }
  expectDocEq(v, doc, "validate changed what from_html produced");
  return v;
}

function withoutLossy(v: Json, lossy: [string, string][]): Json {
  if (!json.isObject(v)) return v;
  const kind = json.asStr(json.get(v, "type"));
  const attrs = json.get(v, "attrs");
  if (kind !== undefined && json.isObject(attrs)) {
    for (const [k, a] of lossy) if (k === kind) json.remove(attrs, a);
  }
  const kids = json.get(v, "content");
  if (Array.isArray(kids)) json.set(v, "content", kids.map((c) => withoutLossy(c, lossy)));
  return v;
}

/** `serde_json` `IndexMut` assignment: `v[a][b]… = value` (missing keys and nulls become objects). */
function setPath(v: Json, path: (string | number)[], value: Json): void {
  let cur: Json = v;
  for (let i = 0; i < path.length; i++) {
    const k = path[i] as string | number;
    const last = i === path.length - 1;
    if (typeof k === "number") {
      const arr = cur as Json[];
      if (last) arr[k] = value;
      else cur = arr[k] as Json;
    } else {
      const o = cur as JsonObject;
      if (last) json.set(o, k, value);
      else {
        let next = json.get(o, k);
        if (next === undefined || next === null) {
          next = {};
          json.set(o, k, next);
        }
        cur = next;
      }
    }
  }
}

/** Rust `{:?}` of a `str`. */
function rustDebugStr(s: string): string {
  const out: string[] = ['"'];
  for (const c of s) {
    if (c === "\t") out.push("\\t");
    else if (c === "\r") out.push("\\r");
    else if (c === "\n") out.push("\\n");
    else if (c === "\\") out.push("\\\\");
    else if (c === '"') out.push('\\"');
    else if (c === "\0") out.push("\\0");
    else if (/^\p{Grapheme_Extend}$/u.test(c) || (c !== " " && !/^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u.test(c))) {
      out.push(`\\u{${(c.codePointAt(0) as number).toString(16)}}`);
    } else out.push(c);
  }
  out.push('"');
  return out.join("");
}

/** A compact view for paste assertions: kinds, non-default attrs (no block ids), marks, text. */
function sketch(doc: Doc): string {
  return doc
    .blocks()
    .map(nodeSketch)
    .join(" | ");
}

function nodeSketch(n: Node): string {
  const markText = n.marks.map(markSketch).join("");
  if (n.isText()) return `${rustDebugStr(n.text ?? "")}${markText}`;
  let kids = n.content.map(nodeSketch).join(", ");
  kids = kids === "" ? kids : `[${kids}]`;
  return `${n.type}${attrsSketch(n)}${markText}${kids}`;
}

function valueSketch(v: Json): string {
  const s = json.asStr(v);
  return s !== undefined ? s : json.stringify(v);
}

function attrsSketch(n: Node): string {
  const spec = docSchema().node(n.type)?.[1];
  const changed = json
    .entries(n.attrs)
    .filter(([k, v]) => {
      if (k === "blockId") return false;
      const a = spec?.attr(k);
      return a === undefined || !json.eq(a.default, v);
    })
    .map(([k, v]) => `${k}=${valueSketch(v)}`);
  return changed.length === 0 ? "" : `{${changed.join(",")}}`;
}

function markSketch(m: Mark): string {
  const vals = json.entries(m.attrs).map(([, v]) => valueSketch(v));
  return vals.length === 0 ? `+${m.type}` : `+${m.type}(${vals.join(",")})`;
}

function optsDebug(o: HtmlOpts): string {
  return JSON.stringify(o);
}

const emoji = (attrs: JsonObject): Node => el("emoji", attrs, []);

describe("html", () => {
  test(
    "every_node_fixture_round_trips_exactly",
    () => {
      const doc = fixture();
      const expected = withoutLossy(doc.toJson(), FIXTURE_LOSSY);
      const wide = Width.fromStr("wide");
      const variants: HtmlOpts[] = [
        HtmlOpts.default(),
        { ...HtmlOpts.default(), anchors: true, width: wide },
        { ...HtmlOpts.default(), standalone: true, title: "Every node" },
      ];
      for (const opts of variants) {
        const out = toHtml(doc, opts);
        auditOk(out, opts.standalone, out);
        const back = fromHtml(out);
        expectJsonEq(withoutLossy(back.toJson(), FIXTURE_LOSSY), expected, `${optsDebug(opts)}\n${out}`);
        valid(back);
      }
    },
    SLOW,
  );

  test(
    "output_follows_the_docstatic_structure",
    () => {
      const out = toHtml(fixture(), { ...HtmlOpts.default(), anchors: true });
      for (const needle of [
        "<div class=\"os-doc os-doc--narrow\" data-static=\"true\"><div><div class=\"os-doc-body\"><h1 data-block-id=\"h1aaaaaaaa\" id=\"h-h1aaaaaaaa\">Every node</h1>",
        "<p data-block-id=\"p1aaaaaaaa\" id=\"b-p1aaaaaaaa\" data-indent=\"1\" style=\"text-align:center\">",
        "<span class=\"node-math os-node\"><span class=\"os-math\" data-latex=\"E = mc^2\"><span class=\"os-math-src\">E = mc^2</span></span></span><br class=\"ProseMirror-trailingBreak\"></p>",
        "<li data-type=\"taskItem\" data-checked=\"true\" data-block-id=\"ti1aaaaaaa\" id=\"b-ti1aaaaaaa\"><label><input type=\"checkbox\" disabled checked aria-label=\"Completed task\"></label><div>",
        "<li class=\"node-decisionItem os-node\"><div class=\"os-decision\" data-state=\"decided\" data-block-id=\"di1aaaaaaa\" id=\"b-di1aaaaaaa\"><span class=\"os-decision-glyph\" role=\"img\" aria-label=\"Decided\"></span><div class=\"os-decision-body\"><div>Ship Docs in S2</div></div></div></li>",
        "<div class=\"node-panel os-node\"><div class=\"os-panel\" data-kind=\"warning\" data-block-id=\"pn1aaaaaaa\" id=\"b-pn1aaaaaaa\" role=\"note\" aria-label=\"Warning\"><div class=\"os-panel-head\"><span class=\"os-panel-glyph\" aria-hidden=\"true\"></span><span class=\"os-panel-label\">Warning</span></div><div class=\"os-panel-body\"><div><p",
        "<span class=\"os-status\" data-tone=\"info\"><span class=\"os-status-dot\" aria-hidden=\"true\"></span><span class=\"os-status-text\">In progress</span></span>",
        "<span data-type=\"textColor\" data-color=\"red\">red</span>",
        "<mark data-color=\"yellow\">marked</mark>",
        "<div class=\"os-code has-lines\" style=\"--os-ln:2\" data-language=\"rust\" data-block-id=\"cb1aaaaaaa\" id=\"b-cb1aaaaaaa\"><div class=\"os-code-head\"><span class=\"os-code-title\">main.rs</span><span class=\"os-code-lang\">Rust</span><span class=\"os-code-actions\"></span></div><div class=\"os-code-body\"><pre><code class=\"language-rust\"><div>fn main() {",
        "<div class=\"tableWrapper\" data-block-id=\"tb1aaaaaaa\" id=\"b-tb1aaaaaaa\" data-numbered=\"true\" data-layout=\"wide\"><table style=\"width:400px\"><colgroup><col style=\"width:160px\"><col style=\"width:240px\"></colgroup><tbody>",
        "<td colspan=\"2\" data-colwidth=\"160,240\" data-background=\"green\">",
        "<div class=\"os-embed-frame\" style=\"padding-bottom:56.250%\"><div class=\"os-embed-poster\"><button type=\"button\" class=\"os-embed-play\" aria-label=\"Load YouTube\">",
        "<span class=\"os-embed-poster-text\"><b>YouTube</b><span>youtube.com</span></span></button></div></div><div class=\"os-embed-foot\"><span class=\"os-embed-label\">YouTube</span><a href=\"https://www.youtube.com/watch?v=dQw4w9WgXcQ\">Open </a></div>",
        "<div class=\"os-embed is-row\" data-provider=\"figma\" data-block-id=\"em2aaaaaaa\" id=\"b-em2aaaaaaa\"><div class=\"os-embed-frame\"><div class=\"os-embed-row\"><span class=\"os-embed-row-glyph\" aria-hidden=\"true\"></span><span class=\"os-embed-poster-text\"><b>Figma</b><span>figma.com</span></span><a class=\"os-embed-row-open\" href=\"https://www.figma.com/file/AbC123xyz/Design-review\">Open</a><button type=\"button\" class=\"os-embed-play\" aria-label=\"Load Figma\">Load</button></div></div></div></div>",
        "<button type=\"button\" class=\"os-expand-toggle\" aria-expanded=\"false\" aria-label=\"Expand\"></button><span class=\"os-expand-title\">Details</span></div><div class=\"os-expand-body\" style=\"display:none\"><div>",
        "<div class=\"os-diagram-out\"><pre class=\"os-diagram-src\">graph TD\n  A --&gt; B</pre></div><pre class=\"os-source is-collapsed\"><code><div>graph TD\n  A --&gt; B</div></code></pre>",
        "<span class=\"os-pagelink\" data-page-id=\"019a8f2e-7c1d-7a3b-9c2e-0123456789ab\" data-target-block-id=\"h1aaaaaaaa\"><a href=\"/d/019a8f2e-7c1d-7a3b-9c2e-0123456789ab#b-h1aaaaaaaa\"><span class=\"os-pagelink-icon\" aria-hidden=\"true\"></span><span class=\"os-pagelink-title\">Linked page</span></a></span>",
        "<nav class=\"os-toc\" aria-label=\"Table of contents\" data-block-id=\"tc1aaaaaaa\" id=\"b-tc1aaaaaaa\"><ol><li style=\"padding-left:0px\"><a href=\"#h-h1aaaaaaaa\">Every node</a></li></ol></nav>",
        "<p data-block-id=\"pdaaaaaaaa\" id=\"b-pdaaaaaaaa\"><br class=\"ProseMirror-trailingBreak\"></p></div></div></div>",
      ]) {
        expect(out.includes(needle), `missing ${needle}\n${out}`).toBe(true);
      }
      for (const internal of [
        "react-renderer",
        "data-node-view",
        "contenteditable",
        "ProseMirror-separator",
        "<iframe",
        "<svg",
      ]) {
        expect(out.includes(internal), `${internal} in ${out}`).toBe(false);
      }
      const plain = toHtml(fixture(), HtmlOpts.default());
      expect(
        !plain.includes(' id="b-') && plain.includes(' id="h-h1aaaaaaaa"'),
        "headings always anchor, blocks only on request",
      ).toBe(true);
    },
    SLOW,
  );

  // ---- XSS: every tag, attribute and URL of the output is checked with a real HTML tokenizer.

  test(
    "xss_corpus_never_reaches_the_output",
    () => {
      expect(XSS.length >= 40).toBe(true);
      XSS.forEach((payload, i) => {
        const doc = valid(fromHtml(payload));
        for (const standalone of [false, true]) {
          const out = toHtml(doc, { ...HtmlOpts.default(), standalone, anchors: true });
          auditOk(out, standalone, `case ${i} ${JSON.stringify(payload)}`);
        }
      });
    },
    SLOW,
  );

  test(
    "hostile_node_trees_are_escaped",
    () => {
      const evil = "\"'><script>alert(1)</script><img src=x onerror=alert(1)>";
      const link = Mark.new("link");
      json.set(link.attrs, "href", "javascript:alert(1)");
      const inlineNodes = [
        Node.text(evil, [link]),
        Node.element("mention", { email: "a@b.co", label: evil }, []),
        Node.element("status", { text: "<b onclick=x>" }, []),
        Node.element("emoji", { char: "<i>", name: '"x' }, []),
        Node.element("math", { latex: evil }, []),
        Node.element("entityLink", { kind: "po", id: evil, label: evil }, []),
      ];
      const blocks = [
        Node.element("paragraph", {}, inlineNodes),
        Node.element("codeBlock", {}, [Node.text("</code></pre><script>alert(1)</script>", [])]),
        Node.element("image", { src: "https://x.io/a.png", alt: evil, caption: evil }, []),
        Node.element("file", { blobId: "019a8f2e-7c1d-7a3b-9c2e-0123456789ab", name: evil }, []),
        Node.element("expand", { title: evil }, []),
      ];
      const doc = repair(Node.element("doc", {}, blocks));
      let out = toHtml(doc, { ...HtmlOpts.default(), anchors: true });
      auditOk(out, false, out);
      expect(out.includes("&quot;&#39;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"), out).toBe(true);
      expect(out.includes("a@b.co"), `a mention's email is never written: ${out}`).toBe(false);
      const want = doc.toJson();
      setPath(want, ["content", 0, "content", 1, "attrs", "email"], null);
      expectJsonEq(fromHtml(out).toJson(), want, "escaped payloads read back as the same text, less the email");
      const card = Node.element("linkCard", { url: "javascript:alert(1)" }, []);
      out = html(repair(Node.element("doc", {}, [card])));
      expect(
        audit(out, false) === undefined && !out.includes("href"),
        `a link card whose URL was refused has no href: ${out}`,
      ).toBe(true);
    },
    SLOW,
  );

  // ---- Generated documents round-trip exactly; arbitrary input always yields a valid, bounded document.

  test(
    "generated_docs_round_trip",
    async () => {
      await fc.assert(
        fc.property(docBlocks(), fc.boolean(), fc.boolean(), (blocks, anchors, standalone) => {
          const doc = repair(Node.element("doc", {}, blocks.map((b) => b.clone())));
          let ok = true;
          try {
            validate(doc.toJson());
          } catch {
            ok = false;
          }
          expect(ok, "the generator makes valid docs").toBe(true);
          const out = toHtml(doc, { ...HtmlOpts.default(), anchors, standalone });
          expect(audit(out, standalone) === undefined, out).toBe(true);
          expectDocEq(fromHtml(out), doc, out);
        }),
        { numRuns: cases(96) },
      );
    },
    SLOW,
  );

  test(
    "any_string_parses_to_a_valid_doc",
    async () => {
      await fc.assert(
        fc.property(fc.string({ unit: "binary", maxLength: 300, size: "max" }), (s) => {
          valid(fromHtml(s));
        }),
        { numRuns: 160 },
      );
    },
    SLOW,
  );

  test(
    "markup_noise_parses_to_a_valid_doc",
    async () => {
      const noise = fc.constantFrom(..."<>/abcdefghijklmnopqrstuvwxyz =\"'&#;!-");
      await fc.assert(
        fc.property(fc.string({ unit: noise, maxLength: 300, size: "max" }), (s) => {
          valid(fromHtml(s));
        }),
        { numRuns: 160 },
      );
    },
    SLOW,
  );

  test(
    "tag_soup_parses_to_a_valid_bounded_doc",
    async () => {
      await fc.assert(
        fc.property(fc.array(fc.constantFrom(...SOUP), { maxLength: 159, size: "max" }), (tokens) => {
          const doc = valid(fromHtml(tokens.join("")));
          expect(depth(doc.root()) <= MAX_DEPTH).toBe(true);
          expect(audit(html(doc), false) === undefined).toBe(true);
        }),
        { numRuns: 160 },
      );
    },
    SLOW,
  );

  // ---- Hostile sizes: linear time, bounded depth, no stack overflow.

  test(
    "hostile_nesting_is_flattened_fast",
    () => {
      const n = 100_000;
      let doc = hostile("divs", `${"<div>".repeat(n)}deep${"</div>".repeat(n)}`);
      expect(sketch(doc)).toBe('paragraph["deep"]');
      const m = 20_000;
      hostile("lists", `${"<ul><li>".repeat(m)}x`);
      doc = hostile("quotes", `${"<blockquote>".repeat(m)}q`);
      expect(doc.root().plainText()).toBe("q");
      hostile("tables", `${"<table><tr><td>".repeat(m / 4)}x`);
      hostile("marks", `${'<b><i><a href="https://x.io">'.repeat(m)}x`);
    },
    SLOW,
  );

  test(
    "hostile_breadth_is_bounded_fast",
    () => {
      const m = 20_000;
      hostile("panels", `${'<div data-type="panel">'.repeat(m)}x`);
      hostile("svg", "<svg><g>".repeat(m));
      hostile("details", "<details><summary>s</summary>".repeat(m / 4));
      hostile("unclosed", "<p>a<li>b<td>c<dt>d".repeat(m / 4));
      hostile("cells", `<table><tr>${"<td></td>".repeat(5 * m)}</table>`);
      hostile("atoms", '<span data-type="date" data-date="2026-11-13"></span>'.repeat(2 * m));
    },
    SLOW,
  );

  test(
    "five_thousand_row_table",
    () => {
      const rows: string[] = [];
      for (let i = 0; i < 5000; i++) rows.push(`<tr><td>r${i}</td><td>b</td><td>c</td></tr>`);
      const input = `<table><thead><tr><th>A</th><th>B</th><th>C</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
      const doc = hostile("rows", input);
      const tableNode = doc.blocks()[0] as Node;
      expect([tableNode.type, tableNode.content.length]).toEqual(["table", 5001]);
      expect(tableNode.content[0]?.content[0]?.type).toBe("tableHeader");
      expect(tableNode.content[5000]?.content[0]?.plainText()).toBe("r4999");
      const t = performance.now();
      const out = html(doc);
      const took = performance.now() - t;
      expect(took < 10_000 && utf8Len(out) < 2_000_000, `${took}ms ${utf8Len(out)}`).toBe(true);
    },
    SLOW,
  );

  test(
    "long_code_with_line_numbers_writes_linearly",
    () => {
      const big = "let x = 1; // <b>\n".repeat(20_000);
      const codeNode = el("codeBlock", { lineNumbers: true, wrap: true }, [Node.text(big, [])]);
      const doc = repair(Node.element("doc", {}, [codeNode]));
      const t = performance.now();
      const out = html(doc);
      const took = performance.now() - t;
      expect(took < 10_000 && utf8Len(out) < 4 * utf8Len(big), `${took}ms ${utf8Len(out)}`).toBe(true);
      expect(
        out.includes('style="--os-ln:5"') && out.split("<span>").length - 1 === 20_001,
        "one span per line",
      ).toBe(true);
      expectDocEq(hostile("own code", out), doc);
    },
    SLOW,
  );

  test(
    "two_megabytes_of_text",
    () => {
      const lorem = "lorem ipsum dolor sit amet ".repeat(80_000);
      let doc = hostile("text", `<p>${lorem}</p>`);
      expect(doc.blocks()[0]?.plainText()).toBe(trimEnd(lorem));
      doc = hostile("pre", `<pre>${"a<b>c</b>\n".repeat(200_000)}</pre>`);
      expect(utf8Len(doc.blocks()[0]?.plainText() ?? "")).toBe(600_000);
    },
    SLOW,
  );

  // ---- Pastes from other editors (trimmed from real clipboard HTML).

  test(
    "google_docs_paste",
    () => {
      const expected = [
        "heading[\"Launch plan\"]",
        "paragraph{textAlign=center}[\"Bold\"+bold, \" and \", \"italic\"+italic, \" with  two spaces, a \", \"link\"+link(https://example.com/), \"2\"+superscript]",
        "bulletList[listItem[paragraph[\"First\"], bulletList[listItem[paragraph[\"Nested\"]]]], listItem[paragraph[\"Second\"]]]",
        "table[tableRow[tableCell{colwidth=[200]}[paragraph[\"Name\"+bold]], tableCell{colwidth=[120]}[paragraph[\"Qty\"]]], tableRow[tableCell{colwidth=[200]}[paragraph[\"Mirrors\"]], tableCell{colwidth=[120]}[paragraph[\"12\"]]]]",
        "taskList[taskItem{checked=true}[paragraph[\"Done item\"]], taskItem[paragraph[\"Open item\"]]]",
      ];
      expect(sketch(valid(fromHtml(GOOGLE_DOCS)))).toBe(expected.join(" | "));
    },
    SLOW,
  );

  test(
    "word_paste",
    () => {
      const expected = [
        "paragraph[\"Status report\"+bold]",
        "paragraph[\"Plain \", \"italic\"+italic, \" and \", \"underlined\"+underline, \" text.\"]",
        "bulletList[listItem[paragraph[\"Bullet one\"], bulletList[listItem[paragraph[\"Sub bullet\"]]]], listItem[paragraph[\"Bullet two\"]]]",
        "paragraph[\"\\u{a0}\"]",
        "orderedList[listItem[paragraph[\"Step one\"]], listItem[paragraph[\"Step two\"]]]",
        "table[tableRow[tableCell{colwidth=[312]}[paragraph[\"Cell\"]]]]",
      ];
      expect(sketch(valid(fromHtml(WORD)))).toBe(expected.join(" | "));
    },
    SLOW,
  );

  test(
    "slack_github_and_web_pastes",
    () => {
      const slack = [
        "<meta charset='utf-8'><b data-stringify-type=\"bold\">Deploy</b><span> is done. Run </span><code ",
        "data-stringify-type=\"code\" class=\"c-mrkdwn__code\">make check</code><span data-stringify-type=",
        "\"paragraph-break\" class=\"c-mrkdwn__br\"></span><span>See </span><a target=\"_blank\" class=\"c-link\" ",
        "href=\"https://ci.example/run/1\" rel=\"noopener noreferrer\">the run</a><blockquote type=\"cite\" ",
        "class=\"c-mrkdwn__quote\">Quoted line</blockquote><pre class=\"c-mrkdwn__pre\">cargo test</pre>",
      ].join("");
      const github =
        "<ul class=\"contains-task-list\"><li class=\"task-list-item\"><input type=\"checkbox\" disabled checked> Done</li>\n<li class=\"task-list-item\"><input type=\"checkbox\" disabled> Todo</li></ul>";
      const web = [
        "<!doctype html><html><head><title>T</title><style>p{}</style><script>x()</script></head><body><nav><a ",
        "href=\"/\">Home</a></nav><article><h2>Title</h2><p>Text with <em>emphasis</em><br>\n and a break.</p><form>",
        "<input name=q><button>Go</button><select><option>A</option></select></form><figure><img src=\"https://cdn.",
        "example/a.jpg\" alt=\"Alt text\" width=\"640\"><figcaption>  A   caption </figcaption></figure><dl><dt>Term</dt>",
        "<dd>Definition</dd></dl><p>a&nbsp;b</p><video src=\"https://x.io/v.mp4\">no video</video></article></body></html>",
      ].join("");
      const caseList: [string, string][] = [
        [
            slack,
            "paragraph[\"Deploy\"+bold, \" is done. Run \", \"make check\"+code] | paragraph[\"See \", \"the run\"+link(https://ci.example/run/1)] | blockquote[paragraph[\"Quoted line\"]] | codeBlock[\"cargo test\"]",
        ],
        [
            github,
            "taskList[taskItem{checked=true}[paragraph[\"Done\"]], taskItem[paragraph[\"Todo\"]]]",
        ],
        [
            web,
            "paragraph[\"Home\"+link(/)] | heading{level=2}[\"Title\"] | paragraph[\"Text with \", \"emphasis\"+italic, hardBreak, \"and a break.\"] | image{alt=Alt text,caption=A caption,src=https://cdn.example/a.jpg,width=640} | paragraph[\"Term\"] | paragraph[\"Definition\"] | paragraph[\"a\\u{a0}b\"]",
        ],
      ];
      for (const [input, expected] of caseList) {
        expect(sketch(valid(fromHtml(input)))).toBe(expected);
      }
    },
    SLOW,
  );

  test(
    "tiptap_markup_reads_like_ours",
    () => {
      const input = [
        "<ul data-type=\"taskList\"><li data-checked=\"true\" data-type=\"taskItem\"><label><input type=\"checkbox\" ",
        "checked=\"checked\"><span></span></label><div><p>Done</p></div></li></ul><p>Hi <span data-type=\"mention\" ",
        "data-id=\"0190a8f2-7c1d-7a3b-9c2e-0123456789ab\" data-email=\"a@example.com\" data-label=\"Ann\">@Ann</span> ",
        "<span data-type=\"emoji\" ",
        "data-name=\"rocket\">🚀</span></p><pre><code class=\"language-rust\">fn x() {}</code></pre><table><tbody><tr>",
        "<th colspan=\"2\" data-colwidth=\"100,200\"><p>H</p></th></tr></tbody></table>",
      ].join("");
      const expected = [
        "taskList[taskItem{checked=true}[paragraph[\"Done\"]]] | paragraph[\"Hi \", mention{email=a@example.com,",
        "id=0190a8f2-7c1d-7a3b-9c2e-0123456789ab,label=Ann}, \" \", emoji{char=🚀,name=rocket}] | ",
        "codeBlock{language=rust}[\"fn x() {}\"] | table[tableRow[",
        "tableHeader{colspan=2,colwidth=[100,200]}[paragraph[\"H\"]]]]",
      ].join("");
      expect(sketch(valid(fromHtml(input)))).toBe(expected);
      const unresolved = '<span data-type="mention" data-label="Ann">@Ann</span>';
      expect(sketch(valid(fromHtml(unresolved))), "label only: unresolved").toBe("paragraph[mention{label=Ann}]");
    },
    SLOW,
  );

  test(
    "whitespace_collapses_like_a_browser_except_in_pre_and_pre_wrap",
    () => {
      const caseList: [string, string][] = [
        [
            "<p>  a \n\t b  <b> c </b> d </p>",
            "paragraph[\"a b \", \"c \"+bold, \"d\"]",
        ],
        ["<p>a<br>  b</p>", "paragraph[\"a\", hardBreak, \"b\"]"],
        ["<p>a<br></p><p><br></p>", "paragraph[\"a\"] | paragraph"],
        [
            "<pre>\n  two\n   lines </pre>",
            "codeBlock[\"  two\\n   lines \"]",
        ],
        [
            "<p><span style=\"white-space:pre-wrap\">  kept  <i style=\"white-space:normal\">  folded</i></span></p>",
            "paragraph[\"  kept  \", \"folded\"+italic]",
        ],
        [
            "<div>loose <i>text</i></div>\n\n<div> </div>",
            "paragraph[\"loose \", \"text\"+italic]",
        ],
      ];
      for (const [input, expected] of caseList) {
        expect(sketch(valid(fromHtml(input))), JSON.stringify(input)).toBe(expected);
      }
    },
    SLOW,
  );

  /** Everything `fromHtml` loses on purpose. */
  test(
    "lossy_cases_are_pinned",
    () => {
      const word_from_three =
        "<p style='mso-list:l0 level1 lfo1'><span style='mso-list:Ignore'>3.</span>Third</p>";
      const caseList: [string, string][] = [
        [
            "<p style=\"color:#c00;font-family:Comic Sans;font-size:30px\"><font color=red>styled</font></p>",
            "paragraph[\"styled\"]",
        ],
        [
            "<p>a<img src=\"data:image/png;base64,iVBORw0KGgo=\">b<img src=\"/rel.png\" alt=\"rel\"><img src=\"blob:x\"></p>",
            "paragraph[\"aImage (link removed)brelImage (link removed)\"]",
        ],
        [
            "<span data-type=\"entityLink\" data-label=\"@Ann\">@Ann</span>",
            "paragraph[\"@Ann\"]",
        ],
        ["<pre>a\r\nb\rc</pre>", "codeBlock[\"a\\nb\\nc\"]"],
        ["<p>a\u0000b</p>", "paragraph[\"ab\"]"],
        [
            "<span data-type=\"emoji\" data-name=\"rocket\">:rocket:</span>",
            "paragraph[emoji{name=rocket}]",
        ],
        [
            word_from_three,
            "orderedList[listItem[paragraph[\"Third\"]]]",
        ],
        [
            "<table><tr></tr><tr><td>x</td></tr></table>",
            "table[tableRow[tableCell[paragraph[\"x\"]]]]",
        ],
        [
            "<div data-type=\"columns\"><div data-type=\"column\">only one</div></div>",
            "paragraph[\"only one\"]",
        ],
        [
            "<ul><li><h3>Title</h3></li></ul>",
            "bulletList[listItem[paragraph, heading{level=3}[\"Title\"]]]",
        ],
        [
            "<a href=\"https://x.io\"><table><tr><td>t</td></tr></table></a>",
            "table[tableRow[tableCell[paragraph[\"t\"+link(https://x.io)]]]]",
        ],
      ];
      for (const [input, expected] of caseList) {
        expect(sketch(valid(fromHtml(input))), JSON.stringify(input)).toBe(expected);
      }
      const deep = `${"<blockquote>".repeat(60)}deep text${"</blockquote>".repeat(60)}`;
      const doc = valid(fromHtml(deep));
      expect(
        depth(doc.root()) <= MAX_DEPTH && doc.root().plainText() === "deep text",
        "nesting flattens, text stays",
      ).toBe(true);
    },
    SLOW,
  );

  test(
    "options_resolve_links_and_wrap_the_page",
    () => {
      const doc = fixture();
      const opts: HtmlOpts = {
        ...HtmlOpts.default(),
        anchors: true,
        standalone: true,
        title: "<Plan>",
        baseUrl: "https://omz.example.com/",
        attachmentUrl: "https://files.example/a/{id}",
        pageTitle: (id: string) => (id.endsWith("ab") ? 'Q3 "plan"' : undefined),
        imageProxy: undefined,
        entityUrl: (k: string, i: string) => `https://omz.example.com/e/${k}/${i}`,
      };
      let out = toHtml(doc, opts);
      auditOk(out, true, "");
      for (const needle of [
        "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\">",
        "<title>&lt;Plan&gt;</title>",
        "Content-Security-Policy",
        "<a href=\"https://omz.example.com/d/019a8f2e-7c1d-7a3b-9c2e-0123456789ab#b-h1aaaaaaaa\"><span class=\"os-pagelink-icon\" aria-hidden=\"true\"></span><span class=\"os-pagelink-title\">Q3 &quot;plan&quot;</span></a>",
        "<a href=\"https://omz.example.com/d/019a8f2e-7c1d-7a3b-9c2e-0123456789ab#b-pn1aaaaaaa\">Q3 &quot;plan&quot;</a><span class=\"os-include-part\">one block</span>",
        "<img src=\"https://files.example/a/019a8f2e-7c1d-7a3b-9c2e-0123456789ad\" alt=\"A chart\" width=\"1200\" height=\"800\" style=\"aspect-ratio:1200 / 800\" loading=\"lazy\" decoding=\"async\">",
        "<a class=\"os-file-action\" href=\"https://files.example/a/019a8f2e-7c1d-7a3b-9c2e-0123456789af\" download=\"spec.pdf\"",
        "<a href=\"https://omz.example.com/e/procurement.order/PO-1042\">",
        "<div class=\"os-expand is-open\" data-block-id=\"ex1aaaaaaa\" id=\"b-ex1aaaaaaa\"><div class=\"os-expand-head\"><button type=\"button\" class=\"os-expand-toggle\" aria-expanded=\"true\" aria-label=\"Collapse\"></button>",
        "<div class=\"os-expand-body\"><div><p",
      ]) {
        expect(out.includes(needle), `missing ${needle}`).toBe(true);
      }
      expect(out.split("<style>").length - 1).toBe(1);
      const back = withoutLossy(fromHtml(out).toJson(), FIXTURE_LOSSY);
      expectJsonEq(back, withoutLossy(doc.toJson(), FIXTURE_LOSSY), "hooks change hrefs, never the document");
      const ext = fromHtml('<img src="https://x.io/a.png">');
      const local = toHtml(ext, HtmlOpts.default());
      const pending =
        '<div class="os-image-missing is-pending" role="img" aria-label="Image from x.io"><span class="os-image-host">x.io</span><a href="https://x.io/a.png" rel="noopener noreferrer nofollow" target="_blank">Open original</a></div>';
      expect(local.includes(pending) && !local.includes("<img"), `never a third-party <img>: ${local}`).toBe(true);
      expectDocEq(fromHtml(local), ext, "the pending box reads back");
      const http = fromHtml('<img src="http://x.io/a.png">');
      out = toHtml(http, HtmlOpts.default());
      expect(out.includes("os-image-missing") && !out.includes("<img"), `http images are not loaded: ${out}`).toBe(
        true,
      );
      expectDocEq(fromHtml(out), http, "but their source is kept");
      const proxied: HtmlOpts = {
        ...HtmlOpts.default(),
        imageProxy: (u: string) => `/api/v1/unfurl/image?u=${u}`,
      };
      out = toHtml(ext, proxied);
      expect(out.includes('src="/api/v1/unfurl/image?u=https://x.io/a.png"'), out).toBe(true);
      expectDocEq(fromHtml(out), ext);
    },
    SLOW,
  );

  test(
    "hostile_options_are_refused_and_the_sheet_is_neutral",
    () => {
      const evil: HtmlOpts = {
        ...HtmlOpts.default(),
        standalone: true,
        title: "</title><script>alert(1)</script>",
        baseUrl: "javascript:alert(1)//",
        attachmentUrl: "javascript:alert('{id}')",
        pageTitle: () => "<img src=x onerror=alert(1)>",
        imageProxy: () => "data:image/svg+xml,<svg onload=alert(1)>",
        entityUrl: () => "//evil.example",
      };
      const raw = fixture().toJson();
      setPath(raw, ["content", 9, "attrs"], { src: "https://x.io/a.png", alt: "x" });
      const doc = validate(raw);
      const out = toHtml(doc, evil);
      auditOk(out, true, out);
      expect(!out.includes("javascript:") && !out.includes("data:image"), out).toBe(true);
      const css = (out.split("<style>")[1] ?? "").split("</style>")[0] ?? "";
      for (const c of css.matchAll(/border(-[a-z]+)?:([^;}]*)/g)) {
        const side = c[1] ?? "";
        const value = c[2] ?? "";
        const neutral = side === "-collapse" || side === "-radius" || value === "0" || value.endsWith("solid #d6d6d6");
        expect(
          neutral && side !== "-left" && side !== "-right",
          `border${side}:${value} is not a neutral hairline`,
        ).toBe(true);
      }
    },
    SLOW,
  );

  test(
    "emoji_characters_always_survive_a_read_back",
    () => {
      const caseList = [
        emoji({ char: "▫", name: "white_small_square" }),
        emoji({ char: "▫" }),
        emoji({ char: ":rocket:", name: "rocket" }),
        emoji({ name: "rocket" }),
        emoji({ char: "🚀", name: "rocket" }),
      ];
      for (const e of caseList) {
        const para = el("paragraph", { blockId: "pemoji0001" }, [e.clone()]);
        const doc = valid(repair(el("doc", {}, [para])));
        for (const opts of [HtmlOpts.default(), { ...HtmlOpts.default(), standalone: true }]) {
          const back = valid(fromHtml(toHtml(doc, opts)));
          const a = back.blocks()[0]?.content ?? [];
          const b = doc.blocks()[0]?.content ?? [];
          if (!nodesEq(a, b)) expect(JSON.stringify(a), `${JSON.stringify(e)} via ${optsDebug(opts)}`).toBe(JSON.stringify(b));
          expect(nodesEq(a, b)).toBe(true);
        }
      }
      const pasted = fromHtml(
        '<p><span class="os-emoji" role="img" aria-label="white_small_square">▫</span></p>',
      );
      expect(sketch(valid(pasted))).toBe("paragraph[emoji{char=▫,name=white_small_square}]");
    },
    SLOW,
  );

  /** The render markers (`.os-unknown` placeholders, the `.os-cut` line) stand for content kept in Yjs: a write-back
   * of rendered HTML reads them as nothing, wherever they sit. */
  test(
    "render_markers_read_as_nothing",
    () => {
      const unknown = '<div class="os-unknown">Content this version cannot show</div>';
      const cut = "<div class=\"os-cut\">The page continues beyond the server's read limits</div>";
      const caseList: [string, string][] = [
        [unknown, "paragraph"],
        [cut, "paragraph"],
        [`<p>a</p>${unknown}<p>b</p>${cut}`, 'paragraph["a"] | paragraph["b"]'],
        [`<p>before ${UNKNOWN_SPAN}after</p>`, 'paragraph["before after"]'],
        [`<p><strong>x${UNKNOWN_SPAN}</strong>y</p>`, 'paragraph["x"+bold, "y"]'],
        [`<ul><li><p>item</p>${unknown}</li></ul>`, 'bulletList[listItem[paragraph["item"]]]'],
        [`<table><tr><td>${unknown}</td></tr></table>`, "table[tableRow[tableCell[paragraph]]]"],
        [`<p>t</p><span class="os-cut x">${UNKNOWN_SPAN}</span>`, 'paragraph["t"]'],
      ];
      for (const [input, expected] of caseList) {
        const doc = valid(fromHtml(input));
        expect(sketch(doc), input).toBe(expected);
        expect(!toTextOf(doc).includes("cannot show") && !toTextOf(doc).includes("continues"), input).toBe(true);
      }
    },
    SLOW,
  );

  /** Typed marker text is content. It is escaped in paragraphs and block or inline code, then round-trips. */
  test(
    "typed_marker_text_is_literal",
    () => {
      const typed = [
        "<!-- os-unknown -->",
        UNKNOWN_SPAN,
        '<div class="os-cut">x</div>',
        "Content this version cannot show",
      ];
      for (const t of typed) {
        const para = el("paragraph", { blockId: "ptyped0001" }, [Node.text(t, [])]);
        const codeMark = [mark("code", {})];
        const typedInline = el("paragraph", { blockId: "ptyped0002" }, [Node.text(t, codeMark)]);
        const typedBlock = el("codeBlock", { blockId: "ctyped0001" }, [Node.text(t, [])]);
        const doc = valid(repair(el("doc", {}, [para, typedInline, typedBlock])));
        for (const opts of [HtmlOpts.default(), { ...HtmlOpts.default(), standalone: true }]) {
          expectDocEq(fromHtml(toHtml(doc, opts)), doc, `${JSON.stringify(t)} via ${optsDebug(opts)}`);
        }
      }
      const raw = `<pre>${UNKNOWN_SPAN}</pre><p><code>${UNKNOWN_SPAN}</code></p>`;
      const expected =
        'codeBlock["Content this version cannot show"] | paragraph["Content this version cannot show"+code]';
      expect(sketch(valid(fromHtml(raw))), "real marker elements inside code are code text").toBe(expected);
    },
    SLOW,
  );
});

// ---- The XSS audit: a tag/attribute/URL allow-list checked over the tokenizer's tags.

interface Tag {
  kind: "StartTag" | "EndTag";
  name: string;
  attrs: [string, string][];
}

function tagsOf(src: string): Tag[] {
  const out: Tag[] = [];
  tokenize(src, {
    onStartTag(t) {
      out.push({ kind: "StartTag", name: t.tagName, attrs: t.attrs.map((a) => [a.name, a.value]) });
    },
    onEndTag(t) {
      out.push({ kind: "EndTag", name: t.tagName, attrs: t.attrs.map((a) => [a.name, a.value]) });
    },
  });
  return out;
}

const TAGS: readonly string[] = [
  "div",
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "blockquote",
  "pre",
  "code",
  "hr",
  "table",
  "colgroup",
  "col",
  "tbody",
  "tr",
  "th",
  "td",
  "figure",
  "img",
  "figcaption",
  "a",
  "span",
  "details",
  "summary",
  "br",
  "strong",
  "em",
  "u",
  "s",
  "sub",
  "sup",
  "mark",
  "time",
  "input",
  "button",
  "label",
  "nav",
  "b",
];
const PAGE_TAGS: readonly string[] = ["html", "head", "meta", "title", "style", "body"];
const ATTRS: readonly string[] = [
  "class",
  "id",
  "href",
  "rel",
  "target",
  "src",
  "alt",
  "width",
  "height",
  "start",
  "type",
  "colspan",
  "rowspan",
  "datetime",
  "disabled",
  "checked",
  "aria-hidden",
  "aria-label",
  "aria-expanded",
  "role",
  "title",
  "download",
  "loading",
  "decoding",
  "style",
];
/** Inline styles `toHtml` may write: alignment, sizes, column flex, embed ratio, hidden parts, line-number width. */
const STYLES: readonly string[] = [
  "^text-align:(left|center|right|justify)$",
  "^(width|min-width|height|padding-left):\\d+px$",
  "^flex:\\d+(\\.\\d+)? 1 0%$",
  "^padding-bottom:\\d+\\.\\d{3}%$",
  "^display:none$",
  "^aspect-ratio:\\d+ / \\d+$",
  "^--os-ln:\\d+$",
];
const PAGE_ATTRS: readonly string[] = ["charset", "name", "content", "http-equiv", "lang"];
const SCHEMES: readonly string[] = ["http:", "https:", "mailto:", "tel:", "omegastar:"];

/** Rust `regex` semantics: `\d` is any Unicode decimal digit. */
const STYLE_RES: RegExp[] = STYLES.map((p) => new RegExp(p.replaceAll("\\d", "\\p{Nd}"), "u"));

/** `undefined` (Ok) when every tag and attribute is on the allow-list and every URL is http(s)/mailto/tel/omegastar
 * or same-site; else the error. */
function audit(src: string, standalone: boolean): string | undefined {
  const lower = toAsciiLowercase(src);
  for (const bad of [
    "<script",
    "<iframe",
    "<object",
    "<embed",
    "<svg",
    "<math",
    "<form",
    "<base",
    "<link",
    "srcdoc",
  ]) {
    if (lower.includes(bad)) return `contains ${bad}`;
  }
  if (!standalone && lower.includes("<style")) return "a style element outside the standalone page";
  for (const t of tagsOf(src)) {
    const e = auditTag(t, standalone);
    if (e !== undefined) return e;
  }
  return undefined;
}

function auditOk(src: string, standalone: boolean, context: string): void {
  const e = audit(src, standalone);
  if (e !== undefined) throw new Error(`${context}: ${e}\n${src}`);
}

function auditTag(t: Tag, standalone: boolean): string | undefined {
  const name = t.name;
  const page = standalone && PAGE_TAGS.includes(name);
  if (!TAGS.includes(name) && !page) return `tag <${name}> (${t.kind})`;
  if (t.kind === "EndTag") return undefined;
  const typed = typedControls(t);
  if (typed !== undefined) return typed;
  for (const [k, v] of t.attrs) {
    const e = auditAttr(name, k, v, page);
    if (e !== undefined) return e;
  }
  return undefined;
}

/** Inputs are checkboxes and buttons plain buttons (never submit controls). */
function typedControls(t: Tag): string | undefined {
  const typed = (v: string): boolean => t.attrs.some(([k, x]) => k === "type" && x === v);
  const ok = t.name === "input" ? typed("checkbox") : t.name === "button" ? typed("button") : true;
  return ok ? undefined : `an untyped <${t.name}>`;
}

function auditAttr(tag: string, attr: string, value: string, page: boolean): string | undefined {
  const allowed = ATTRS.includes(attr) || attr.startsWith("data-") || (page && PAGE_ATTRS.includes(attr));
  if (!allowed || attr.startsWith("on")) return `attribute ${attr} on <${tag}>`;
  const bad = attr === "href" || attr === "src" ? !safeUrl(value) : attr === "style" ? !safeStyle(value) : false;
  return bad ? `${attr}=${rustDebugStr(value)} on <${tag}>` : undefined;
}

function safeStyle(value: string): boolean {
  return value.split(";").every((d) => STYLE_RES.some((re) => re.test(d)));
}

/** http(s), mailto, tel, omegastar, a fragment or a same-site path. */
function safeUrl(value: string): boolean {
  const v = toAsciiLowercase(trim(value));
  return SCHEMES.some((s) => v.startsWith(s)) || v.startsWith("#") || (v.startsWith("/") && !v.startsWith("//"));
}

/** Filter-evasion payloads (OWASP cheat sheet and friends) plus attacks on our own `data-*` vocabulary. */
const XSS: readonly string[] = [
  "<script>alert(1)</script>",
  "<img src=x onerror=alert(1)>",
  "<img src=\"javascript:alert(1)\">",
  "<a href=\"javascript:alert(1)\">x</a>",
  "<a href=\"jav&#x09;ascript:alert(1)\">x</a>",
  "<a href=\"jav&#x0A;ascript:alert(1)\">x</a>",
  "<a href=\" javascript:alert(1)\">x</a>",
  "<a href=\"JaVaScRiPt:alert(1)\">x</a>",
  "<a href=\"&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;&#58;alert(1)\">x</a>",
  "<a href=\"&#0000106&#0000097&#0000118&#0000097&#0000115&#0000099&#0000114&#0000105&#0000112&#0000116&#0000058alert(1)\">x</a>",
  "<a href=\"data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==\">x</a>",
  "<a href=\"vbscript:msgbox(1)\">x</a>",
  "<a href=\"java\u0000script:alert(1)\">x</a>",
  "<a href=\"//evil.example/x\">x</a>",
  "<a href=\"https://ok.example\" onclick=\"alert(1)\" target=\"_self\">ok</a>",
  "<svg onload=alert(1)>",
  "<svg><script>alert(1)</script></svg>",
  "<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>",
  "<iframe src=\"javascript:alert(1)\"></iframe>",
  "<iframe srcdoc=\"<script>alert(1)</script>\"></iframe>",
  "<style>@import 'http://evil.example/x.css';</style>",
  "<div style=\"background:url(javascript:alert(1))\">x</div>",
  "<p title=\"&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;\">x</p>",
  "\"><script>alert(1)</script>",
  "<!--><script>alert(1)</script>-->",
  "<!--[if gte IE 4]><script>alert(1)</script><![endif]-->",
  "<object data=\"javascript:alert(1)\"></object>",
  "<embed src=\"javascript:alert(1)\">",
  "<form action=\"javascript:alert(1)\"><button formaction=\"javascript:alert(1)\">x</button></form>",
  "<input onfocus=alert(1) autofocus>",
  "<body onload=alert(1)>x",
  "<details open ontoggle=alert(1)><summary>s</summary>x</details>",
  "<video><source onerror=\"alert(1)\"></video>",
  "<audio src=x onerror=alert(1)>",
  "<marquee onstart=alert(1)>x</marquee>",
  "<meta http-equiv=\"refresh\" content=\"0;url=javascript:alert(1)\">",
  "<base href=\"javascript:alert(1)//\">",
  "<link rel=stylesheet href=\"http://evil.example/x.css\">",
  "<table background=\"javascript:alert(1)\"><tr><td>x</td></tr></table>",
  "<img src=\"x` `<script>alert(1)</script>\"` `>",
  "<img \"\"\"><script>alert(1)</script>\">",
  "<<script>script>alert(1)<</script>/script>",
  "<scr<script>ipt>alert(1)</script>",
  "<template><script>var a = \"</template><img src=x onerror=alert(1)>\";</script></template>",
  "<noscript><p title=\"</noscript><img src=x onerror=alert(1)>\"></noscript>",
  "<xmp><script>alert(1)</script></xmp>",
  "<textarea><script>alert(1)</script></textarea>",
  "<span data-type=\"mention\" data-email=\"a@b.co\" data-label=\"&quot;&gt;&lt;img src=x onerror=alert(1)&gt;\">x</span>",
  "<a data-type=\"embed\" href=\"javascript:alert(1)\">x</a>",
  "<a data-type=\"linkCard\" href=\"data:text/html,<script>alert(1)</script>\">x</a>",
  "<figure data-type=\"image\" data-src=\"javascript:alert(1)\"><img src=\"javascript:alert(1)\"></figure>",
  "<pre data-language=\"&quot; onmouseover=&quot;alert(1)\">x</pre>",
  "<span data-type=\"textColor\" data-color=\"red&quot; onmouseover=&quot;alert(1)\">x</span>",
  "<div data-type=\"include\" data-page-id=\"019a8f2e-7c1d-7a3b-9c2e-0123456789ab\" data-target-block-id=\"x&quot;&gt;&lt;script&gt;\"></div>",
  "<div data-type=\"panel\" data-emoji=\"&lt;script&gt;\">x</div>",
  "<a data-type=\"pageLink\" data-page-id=\"javascript:alert(1)\" href=\"javascript:alert(1)\">x</a>",
  "<time data-type=\"date\" data-date=\"2026-11-13&quot; onclick=&quot;x\">d</time>",
  "<div data-type=\"file\" data-blob-id=\"019a8f2e-7c1d-7a3b-9c2e-0123456789ab\" data-name=\"&lt;/div&gt;&lt;script&gt;\">f</div>",
  "<plaintext><script>alert(1)</script>",
];

// ---- Generators.

const PAGE = "019a8f2e-7c1d-7a3b-9c2e-0123456789ab";
const PERSON = "019a8f2e-7c1d-7a3b-9c2e-0123456789ac";
const PIECES: readonly string[] = [
  "a", "Zed", " ", "  ", "\n", "\t", "<", ">", "&", "\"", "'", "é", "🚀", " ", "&amp;",
  "<b>x</b>", "--", "x y",
];
const TONES: readonly string[] = ["neutral", "info", "success", "warning", "error", "discovery"];
const KINDS: readonly string[] = ["info", "note", "tip", "warning", "error", "success"];
const ALIGNS: readonly (string | null)[] = [null, "center", "right", "justify"];
const SOUP: readonly string[] = [
  "<p>",
  "</p>",
  "<div>",
  "</div>",
  "<ul>",
  "</ul>",
  "<ol start=\"4\">",
  "<li>",
  "</li>",
  "<table>",
  "</table>",
  "<tr>",
  "<td colspan=2>",
  "<th>",
  "</td>",
  "<pre>",
  "</pre>",
  "<code>",
  "<b>",
  "</b>",
  "<i>",
  "<a href=\"https://x.io\">",
  "<a href=\"javascript:x\">",
  "</a>",
  "<img src=\"https://x.io/a.png\">",
  "<br>",
  "<svg>",
  "</svg>",
  "<script>",
  "</script>",
  "<style>",
  "x",
  " ",
  "\n",
  "<details><summary>",
  "</details>",
  "<blockquote>",
  "<h2>",
  "<span data-type=\"mention\" data-email=\"a@b.co\">",
  "<div data-type=\"panel\">",
  "<div data-type=\"columns\">",
  "<div data-type=\"column\">",
  "<li data-type=\"taskItem\" data-checked=\"true\">",
  "<ul data-type=\"taskList\">",
  "<figure data-type=\"image\">",
  "<pre data-type=\"diagram\">",
  "<p style=\"mso-list:l0 level3 lfo1\">",
  "<span style=\"mso-list:Ignore\">1.</span>",
  "<span style=\"font-weight:700;white-space:pre-wrap\">",
  "<!--",
  "-->",
  "<![CDATA[",
  "&amp;",
  "&#0;",
  "<template>",
  "</template>",
  "<textarea>",
  "<xmp>",
  "<math>",
  "<caption>",
  "<colgroup><col width=100>",
  "<ul data-type=\"decisionList\"><li data-type=\"decisionItem\">",
  "<plaintext>",
];

function el(kind: string, attrs: Json, content: Node[]): Node {
  return Node.element(kind, json.isObject(attrs) ? json.clone(attrs) : {}, content);
}

function mark(kind: string, attrs: Json): Mark {
  return new Mark(kind, json.isObject(attrs) ? json.clone(attrs) : {});
}

/** `Just(value)`: a fresh value per draw (the code under test may mutate what it is given). */
function just<T>(make: () => T): fc.Arbitrary<T> {
  return fc.constant(0).map(() => make());
}

/** `proptest::collection::vec(s, lo..hi)` (`hi` exclusive). */
function vec<T>(s: fc.Arbitrary<T>, lo: number, hi: number): fc.Arbitrary<T[]> {
  return fc.array(s, { minLength: lo, maxLength: hi - 1, size: "max" });
}

function text(): fc.Arbitrary<string> {
  return vec(fc.constantFrom(...PIECES), 1, 5).map((v) => v.join(""));
}

const all = (): Mark[] => [
  mark("link", { href: 'https://example.com/a?b=1&c="<2>"' }),
  mark("bold", {}),
  mark("italic", {}),
  mark("underline", {}),
  mark("strike", {}),
  mark("code", {}),
  mark("textColor", { color: "red" }),
  mark("highlight", { color: "blue" }),
  mark("subscript", {}),
];

function marks(): fc.Arbitrary<Mark[]> {
  return fc.subarray(all(), { minLength: 0, maxLength: 3 }).map((ms) => ms.map((m) => m.clone()));
}

function atom(): fc.Arbitrary<Node> {
  return fc.oneof(
    fc
      .tuple(text(), fc.boolean(), fc.boolean())
      .map(([l, has, person]) => el("mention", { id: person ? PERSON : null, label: has ? l : null }, [])),
    fc.tuple(text(), fc.constantFrom(...TONES)).map(([t, tone]) => el("status", { text: t, tone }, [])),
    just(() => el("date", { date: "2026-11-13" }, [])),
    fc.constantFrom("🚀", "😀", "é", "▫").map((c) => el("emoji", { char: c, name: "x" }, [])),
    just(() => el("emoji", { name: "rocket" }, [])),
    text().map((t) => el("math", { latex: t }, [])),
    just(() => el("pageLink", { pageId: PAGE, targetBlockId: "abcdefgh" }, [])),
    just(() => el("entityLink", { kind: "procurement.order", id: "PO-1" }, [])),
  );
}

function withMarks(n: Node, m: Mark[]): Node {
  n.marks = m;
  return n;
}

function inline(): fc.Arbitrary<Node> {
  return fc.oneof(
    { weight: 6, arbitrary: fc.tuple(text(), marks()).map(([t, m]) => Node.text(t, m)) },
    { weight: 1, arbitrary: marks().map((m) => withMarks(el("hardBreak", {}, []), m)) },
    { weight: 2, arbitrary: fc.tuple(atom(), marks()).map(([n, m]) => withMarks(n, m)) },
  );
}

function paragraph(): fc.Arbitrary<Node> {
  return fc
    .tuple(vec(inline(), 0, 5), fc.constantFrom(...ALIGNS), fc.integer({ min: 0, max: 2 }))
    .map(([c, align, indent]) => el("paragraph", { textAlign: align, indent }, c));
}

function leaf(): fc.Arbitrary<Node> {
  return fc.oneof(
    { weight: 4, arbitrary: paragraph() },
    {
      weight: 1,
      arbitrary: fc
        .tuple(vec(inline(), 0, 4), fc.integer({ min: 1, max: 6 }))
        .map(([c, l]) => el("heading", { level: l }, c)),
    },
    {
      weight: 1,
      arbitrary: fc
        .tuple(text(), fc.boolean(), fc.integer({ min: 0, max: 2 }), fc.boolean())
        .map(([t, l, title, wrap]) => code(t, l, title, wrap)),
    },
    { weight: 1, arbitrary: just(() => el("horizontalRule", {}, [])) },
    { weight: 1, arbitrary: fc.tuple(text(), fc.boolean()).map(([t, ext]) => image(t, ext)) },
    {
      weight: 1,
      arbitrary: fc
        .tuple(text(), fc.boolean(), fc.integer({ min: 0, max: 2 }))
        .map(([t, a, n]) => file(t, a, n)),
    },
    { weight: 1, arbitrary: just(() => el("linkCard", { url: "https://example.com/x?y=<1>" }, [])) },
    {
      weight: 1,
      arbitrary: just(() =>
        el("embed", { url: "https://www.youtube.com/watch?v=1", provider: "youtube", height: 300 }, []),
      ),
    },
    { weight: 1, arbitrary: just(() => el("toc", { minLevel: 2 }, [])) },
    { weight: 1, arbitrary: just(() => el("include", { pageId: PAGE }, [])) },
    { weight: 1, arbitrary: text().map((t) => el("mathBlock", {}, [Node.text(t, [])])) },
    { weight: 1, arbitrary: text().map((t) => el("diagram", {}, [Node.text(t, [])])) },
    { weight: 1, arbitrary: vec(vec(inline(), 0, 3), 1, 3).map(decisions) },
  );
}

function image(t: string, external: boolean): Node {
  const attrs: Json = external
    ? { src: "https://x.io/a.png?q=<1>", alt: t, caption: t, width: 480 }
    : {
        attachmentId: PAGE,
        blobId: PAGE,
        naturalWidth: 1200,
        naturalHeight: 800,
        align: "wide",
        width: 300,
      };
  return el("image", attrs, []);
}

/** Titles: none, empty (not shown) or text; wrap and line numbers toggle together the other way round. */
function code(t: string, language: boolean, title: number, wrap: boolean): Node {
  const titles: (string | null)[] = [null, "", t];
  const attrs: Json = {
    language: language ? "c#" : null,
    title: titles[title] ?? null,
    wrap,
    lineNumbers: !wrap,
  };
  return el("codeBlock", attrs, [Node.text(`\n${t}\n`, [])]);
}

/** Names: text, none, or the placeholder the view shows for none. */
function file(t: string, attached: boolean, name: number): Node {
  const names = [t, "", "Untitled file"];
  return el(
    "file",
    { blobId: PAGE, attachmentId: attached ? PAGE : null, name: names[name] ?? t, size: 2048 },
    [],
  );
}

function decisions(items: Node[][]): Node {
  return el(
    "decisionList",
    {},
    items.map((c) => el("decisionItem", { state: "undecided" }, c)),
  );
}

/**
 * `leaf().prop_recursive(3, 24, 3, …)` layers arbitraries. Each level picks the previous one or adds a container.
 * Branch probabilities from the innermost level outward are 0.111, 0.667 and 0.9.
 */
function block(): fc.Arbitrary<Node> {
  const probs = [0.9, 24 / 36, 24 / 216];
  let strat = leaf();
  for (const p of probs.toReversed()) {
    const inner = strat;
    const wb = Math.round(p * 1000);
    strat = fc.oneof({ weight: 1000 - wb, arbitrary: inner }, { weight: wb, arbitrary: recurse(inner) });
  }
  return strat;
}

function recurse(inner: fc.Arbitrary<Node>): fc.Arbitrary<Node> {
  const blocks = vec(inner, 1, 3);
  return fc.oneof(
    blocks.map((b) => el("blockquote", {}, b)),
    fc.tuple(blocks, fc.constantFrom(...KINDS)).map(([b, k]) => el("panel", { kind: k }, b)),
    fc.tuple(blocks, text()).map(([b, t]) => el("expand", { title: t }, b)),
    fc.tuple(vec(blocks, 1, 3), fc.integer({ min: 0, max: 2 })).map(([items, kind]) => list(items, kind)),
    vec(vec(blocks, 1, 3), 1, 3).map(table),
  );
}

function list(items: Node[][], kind: number): Node {
  const [lst, item, attrs]: [string, string, JsonObject] =
    kind === 0
      ? ["bulletList", "listItem", {}]
      : kind === 1
        ? ["orderedList", "listItem", { start: 0, type: "a" }]
        : ["taskList", "taskItem", { checked: true }];
  const built = items.map((b) => {
    const kids = [el("paragraph", {}, [Node.text("item", [])]), ...b];
    return el(item, attrs, kids);
  });
  return el(lst, kind === 1 ? attrs : {}, built);
}

function table(rows: Node[][][]): Node {
  const row = (cells: Node[][], r: number): Node =>
    el(
      "tableRow",
      {},
      cells.map((b, i) => {
        const kind = r === 0 ? "tableHeader" : "tableCell";
        return el(kind, { colspan: i + 1, colwidth: [100 + i], background: i === 1 ? "teal" : null }, b);
      }),
    );
  return el("table", { numbered: true }, rows.map(row));
}

function columns(): fc.Arbitrary<Node> {
  return vec(vec(paragraph(), 1, 3), 2, 4).map((cols) =>
    el(
      "columns",
      {},
      cols.map((c) => el("column", { width: 33.3 }, c)),
    ),
  );
}

function docBlocks(): fc.Arbitrary<Node[]> {
  return fc
    .tuple(vec(block(), 1, 5), fc.oneof(fc.constant(undefined), columns()))
    .map(([b, cols]) => (cols === undefined ? b : [...b, cols]));
}

// ---- Hostile sizes.

function hostile(label: string, input: string): Doc {
  const t = performance.now();
  const doc = fromHtml(input);
  const took = performance.now() - t;
  expect(took < 20_000, `${label}: ${took}ms (quadratic?)`).toBe(true);
  expect(depth(doc.root()) <= MAX_DEPTH, `${label}: depth ${depth(doc.root())}`).toBe(true);
  return valid(doc);
}

// ---- Pastes.

const GOOGLE_DOCS = [
  "<meta charset=\"utf-8\"><b style=\"font-weight:normal;\" id=\"docs-internal-guid-4a1b2c3d-7fff-1234-5678-9abc\">",
  "<h1 dir=\"ltr\" style=\"line-height:1.38;margin-top:20pt;\"><span style=\"font-size:20pt;font-family:Arial;",
  "color:#000000;font-weight:400;font-style:normal;text-decoration:none;vertical-align:baseline;white-space:pre;",
  "white-space:pre-wrap;\">Launch plan</span></h1><p dir=\"ltr\" style=\"line-height:1.38;text-align:center;\">",
  "<span style=\"font-weight:700;font-style:normal;white-space:pre-wrap;\">Bold</span><span style=\"font-weight:400;",
  "white-space:pre-wrap;\"> and </span><span style=\"font-weight:400;font-style:italic;white-space:pre-wrap;\">italic",
  "</span><span style=\"font-weight:400;white-space:pre-wrap;\"> with  two spaces, a </span><a href=\"https://example.",
  "com/\" style=\"text-decoration:none;\"><span style=\"color:#1155cc;font-weight:400;text-decoration:underline;",
  "white-space:pre-wrap;\">link</span></a><span style=\"font-weight:400;vertical-align:super;white-space:pre-wrap;\">",
  "2</span></p><br><ul style=\"margin-top:0;padding-inline-start:48px;\"><li dir=\"ltr\" style=\"list-style-type:disc;",
  "\" aria-level=\"1\"><p dir=\"ltr\" role=\"presentation\"><span style=\"font-weight:400;\">First</span></p></li>",
  "<ul><li dir=\"ltr\" style=\"list-style-type:circle;\" aria-level=\"2\"><p dir=\"ltr\" role=\"presentation\"><span>",
  "Nested</span></p></li></ul><li dir=\"ltr\" aria-level=\"1\"><p dir=\"ltr\" role=\"presentation\"><span>Second</span>",
  "</p></li></ul><br><div dir=\"ltr\" style=\"margin-left:0pt;\" align=\"left\"><table style=\"border:none;",
  "border-collapse:collapse;\"><colgroup><col width=\"200\" /><col width=\"120\" /></colgroup><tbody><tr style=\"height:",
  "0pt\"><td style=\"border-left:solid #000000 1pt;\"><p dir=\"ltr\"><span style=\"font-weight:700;\">Name</span></p>",
  "</td><td><p dir=\"ltr\"><span>Qty</span></p></td></tr><tr><td><p dir=\"ltr\"><span>Mirrors</span></p></td><td><p ",
  "dir=\"ltr\"><span>12</span></p></td></tr></tbody></table></div><ul><li role=\"checkbox\" aria-checked=\"true\"><p ",
  "role=\"presentation\"><span>Done item</span></p></li><li role=\"checkbox\" aria-checked=\"false\"><p><span>Open ",
  "item</span></p></li></ul></b><br class=\"Apple-interchange-newline\">",
].join("");

const WORD = [
  "<html xmlns:o=\"urn:schemas-microsoft-com:office:office\"><head><meta name=Generator content=\"Microsoft Word 15\">",
  "<style><!-- p.MsoNormal {margin:0in;} --></style><!--[if gte mso 9]><xml><o:OfficeDocumentSettings>",
  "</o:OfficeDocumentSettings></xml><![endif]--></head><body lang=EN-US><!--StartFragment--><p class=MsoNormal><b>",
  "<span style='font-size:14.0pt'>Status report</span></b><o:p></o:p></p><p class=MsoNormal>Plain <i>italic</i> and ",
  "<u>underlined</u>\ntext.<o:p></o:p></p><p class=MsoListParagraphCxSpFirst style='text-indent:-.25in;mso-list:l0 ",
  "level1 lfo1'><![if !supportLists]><span style='font-family:Symbol'><span style='mso-list:Ignore'>·<span ",
  "style='font:7.0pt \"Times New Roman\"'>&nbsp;&nbsp;&nbsp; </span></span></span><![endif]>Bullet one<o:p></o:p></p>",
  "<p class=MsoListParagraphCxSpMiddle style='margin-left:1.0in;mso-list:l0 level2 lfo1'><![if !supportLists]><span ",
  "style='font-family:\"Courier New\"'><span style='mso-list:Ignore'>o<span>&nbsp;&nbsp; </span></span></span>",
  "<![endif]>Sub bullet<o:p></o:p></p><p class=MsoListParagraphCxSpLast style='mso-list:l0 level1 lfo1'><![if ",
  "!supportLists]><span style='mso-list:Ignore'>·<span>&nbsp; </span></span><![endif]>Bullet two<o:p></o:p></p>",
  "<p class=MsoNormal><o:p>&nbsp;</o:p></p><p class=MsoListParagraph style='mso-list:l1 level1 lfo2'><![if ",
  "!supportLists]><span style='mso-list:Ignore'>1.<span>&nbsp; </span></span><![endif]>Step one<o:p></o:p></p><p ",
  "class=MsoListParagraph style='mso-list:l1 level1 lfo2'><![if !supportLists]><span style='mso-list:Ignore'>2.<span>",
  "&nbsp; </span></span><![endif]>Step <span style='mso-bidi-font-weight:bold'>two</span><o:p></o:p></p>",
  "<table class=MsoTableGrid border=1 cellspacing=0 cellpadding=0><tr><td width=312 valign=top style='width:233.75pt'>",
  "<p class=MsoNormal>Cell<o:p></o:p></p></td></tr></table><!--EndFragment--></body></html>",
].join("");

const UNKNOWN_SPAN = '<span class="os-unknown">Content this version cannot show</span>';

function toTextOf(doc: Doc): string {
  return doc.root().plainText();
}
