// Compare whole-page checks and writes with Rust server outputs for three operations.
// Cases use `write_y_checked`, `check_unread_inline`, and `write_y_checked_by_reading`, with yrs client id 7.
import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import type { Json, JsonObject } from "../json.ts";
import { validate } from "../validate.ts";
import { WriteSource, checkUnreadInline, writeYChecked, writeYCheckedByReading } from "./inline_guard.ts";
import { UnreadInline } from "./inline_guard/error.ts";
import { FRAGMENT } from "./mod.ts";

interface PageNode {
  type: string;
  attrs?: Record<string, Json>;
  content?: PageNode[];
  text?: string;
}

interface Case {
  name: string;
  page: PageNode;
  next: Json;
  source: { kind: "Json" } | { kind: "Markdown"; text: string } | { kind: "Html"; text: string };
  result:
    | { written: JsonObject }
    | { error: { code: string; display: string; hint: string; json: JsonObject } };
  tree: Json[];
}

/** A page holding `doc`'s content exactly as written: elements by type with their non-null attrs, each run of text
 * nodes one `XmlText`. */
function page(doc: PageNode): Y.XmlFragment {
  const ydoc = new Y.Doc();
  ydoc.clientID = 7;
  const frag = ydoc.getXmlFragment(FRAGMENT);
  ydoc.transact(() => plant(frag, doc.content ?? []));
  return frag;
}

function plant(parent: Y.XmlFragment, nodes: PageNode[]): void {
  let run: string[] = [];
  const flush = (): void => {
    if (run.length === 0) return;
    const t = new Y.XmlText();
    parent.push([t]);
    for (const s of run) t.insert(t.length, s);
    run = [];
  };
  for (const n of nodes) {
    if (n.type === "text") {
      run.push(n.text ?? "");
      continue;
    }
    flush();
    const el = new Y.XmlElement(n.type);
    parent.push([el]);
    for (const [k, v] of Object.entries(n.attrs ?? {})) {
      if (v !== null) el.setAttribute(k, v as unknown as string);
    }
    plant(el, n.content ?? []);
  }
  flush();
}

/** The page's tree: elements with their attrs, each text run as its string (an embed as U+FFFC). */
function dump(parent: Y.XmlFragment): Json[] {
  return parent.toArray().map((c): Json => {
    if (c instanceof Y.XmlElement) {
      const attrs: JsonObject = {};
      for (const [k, v] of Object.entries(c.getAttributes())) attrs[k] = v as Json;
      return { tag: c.nodeName, attrs, children: dump(c) };
    }
    if (c instanceof Y.XmlText) {
      const delta = c.toDelta() as { insert: unknown }[];
      return { text: delta.map((d) => (typeof d.insert === "string" ? d.insert : "\u{FFFC}")).join("") };
    }
    return { fragment: true };
  });
}

function source(s: Case["source"]): WriteSource {
  switch (s.kind) {
    case "Json":
      return WriteSource.Json;
    case "Markdown":
      return WriteSource.Markdown(s.text);
    case "Html":
      return WriteSource.Html(s.text);
  }
}

/** What a write returned, as the Rust oracle prints it. */
function outcome(f: () => { toJSON(): JsonObject }): Case["result"] {
  try {
    return { written: f().toJSON() };
  } catch (e) {
    if (!(e instanceof UnreadInline)) throw e;
    return { error: { code: e.code(), display: e.toString(), hint: e.hint(), json: e.toJSON() } };
  }
}
const CASES: Case[] = [{"name": "markdown keeps the marker", "page": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "Hello "}, {"type": "futureInline", "attrs": {"x": "1"}}, {"type": "text", "text": " world"}]}]}, "next": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "Hello  brave world"}]}]}, "source": {"kind": "Markdown", "text": "<!-- b:para0001 -->\nHello <!-- os-unknown --> brave world\n"}, "result": {"written": {"attrs_replaced": [], "deleted": [], "kept": []}}, "tree": [{"attrs": {"blockId": "para0001"}, "children": [{"text": "Hello "}, {"attrs": {"x": "1"}, "children": [], "tag": "futureInline"}, {"text": " brave world"}], "tag": "paragraph"}]}, {"name": "markdown drops the marker", "page": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "Hello "}, {"type": "futureInline", "attrs": {"x": "1"}}, {"type": "text", "text": " world"}]}]}, "next": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "Hello brave world"}]}]}, "source": {"kind": "Markdown", "text": "<!-- b:para0001 -->\nHello brave world\n"}, "result": {"error": {"code": "unread_content", "display": "the write would lose track of content this version cannot show: block `para0001` (removed: <!-- os-unknown -->; edited right next to content this version cannot show)", "hint": "keep the placeholder (`<!-- os-unknown -->`) where the content should stay; send markdown or HTML with `<!-- os-unknown -->` where the content should stay, or use block ops on para0001 (`replace_text`, or `delete` of the whole block)", "json": {"blocks": [{"ambiguous": true, "block_id": "para0001", "placeholders": ["<!-- os-unknown -->"]}]}}}, "tree": [{"attrs": {"blockId": "para0001"}, "children": [{"text": "Hello "}, {"attrs": {"x": "1"}, "children": [], "tag": "futureInline"}, {"text": " world"}], "tag": "paragraph"}]}, {"name": "markdown marker inside code does not count", "page": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "Hello "}, {"type": "futureInline", "attrs": {"x": "1"}}, {"type": "text", "text": " world"}]}]}, "next": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "Hello "}, {"type": "text", "text": "<!-- os-unknown -->", "marks": [{"type": "code"}]}, {"type": "text", "text": " brave world"}]}]}, "source": {"kind": "Markdown", "text": "<!-- b:para0001 -->\nHello `<!-- os-unknown -->` brave world\n"}, "result": {"error": {"code": "unread_content", "display": "the write would lose track of content this version cannot show: block `para0001` (removed: <!-- os-unknown -->; edited right next to content this version cannot show)", "hint": "keep the placeholder (`<!-- os-unknown -->`) where the content should stay; send markdown or HTML with `<!-- os-unknown -->` where the content should stay, or use block ops on para0001 (`replace_text`, or `delete` of the whole block)", "json": {"blocks": [{"ambiguous": true, "block_id": "para0001", "placeholders": ["<!-- os-unknown -->"]}]}}}, "tree": [{"attrs": {"blockId": "para0001"}, "children": [{"text": "Hello "}, {"attrs": {"x": "1"}, "children": [], "tag": "futureInline"}, {"text": " world"}], "tag": "paragraph"}]}, {"name": "json edit next to the element", "page": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "Hello "}, {"type": "futureInline", "attrs": {"x": "1"}}, {"type": "text", "text": " world"}]}]}, "next": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "Hello brave world"}]}]}, "source": {"kind": "Json"}, "result": {"error": {"code": "unread_content", "display": "the write would lose track of content this version cannot show: block `para0001` (edited right next to content this version cannot show)", "hint": "send markdown or HTML with `<!-- os-unknown -->` where the content should stay, or use block ops on para0001 (`replace_text`, or `delete` of the whole block)", "json": {"blocks": [{"ambiguous": true, "block_id": "para0001", "placeholders": []}]}}}, "tree": [{"attrs": {"blockId": "para0001"}, "children": [{"text": "Hello "}, {"attrs": {"x": "1"}, "children": [], "tag": "futureInline"}, {"text": " world"}], "tag": "paragraph"}]}, {"name": "json edit far from the element", "page": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "Hello "}, {"type": "futureInline", "attrs": {"x": "1"}}, {"type": "text", "text": " world"}]}]}, "next": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "Hello  world!"}]}]}, "source": {"kind": "Json"}, "result": {"written": {"attrs_replaced": [], "deleted": [], "kept": []}}, "tree": [{"attrs": {"blockId": "para0001"}, "children": [{"text": "Hello "}, {"attrs": {"x": "1"}, "children": [], "tag": "futureInline"}, {"text": " world!"}], "tag": "paragraph"}]}, {"name": "lossy atom text removed", "page": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0002"}, "content": [{"type": "text", "text": "See "}, {"type": "entityLink", "attrs": {"kind": "task", "label": "Ana"}}, {"type": "text", "text": " now"}]}]}, "next": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0002"}, "content": [{"type": "text", "text": "See it now"}]}]}, "source": {"kind": "Json"}, "result": {"error": {"code": "unread_content", "display": "the write would lose track of content this version cannot show: block `para0002` (removed: Ana)", "hint": "keep the placeholder (`Ana`) where the content should stay, or use block ops on para0002 (`replace_text`, or `delete` of the whole block)", "json": {"blocks": [{"ambiguous": false, "block_id": "para0002", "placeholders": ["Ana"]}]}}}, "tree": [{"attrs": {"blockId": "para0002"}, "children": [{"text": "See "}, {"attrs": {"kind": "task", "label": "Ana"}, "children": [], "tag": "entityLink"}, {"text": " now"}], "tag": "paragraph"}]}, {"name": "lossy atom text kept", "page": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0002"}, "content": [{"type": "text", "text": "See "}, {"type": "entityLink", "attrs": {"kind": "task", "label": "Ana"}}, {"type": "text", "text": " now"}]}]}, "next": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0002"}, "content": [{"type": "text", "text": "Please see Ana now"}]}]}, "source": {"kind": "Json"}, "result": {"written": {"attrs_replaced": [], "deleted": [], "kept": []}}, "tree": [{"attrs": {"blockId": "para0002"}, "children": [{"text": "Please see "}, {"attrs": {"kind": "task", "label": "Ana"}, "children": [], "tag": "entityLink"}, {"text": " now"}], "tag": "paragraph"}]}, {"name": "unknown block kept, paragraph deleted", "page": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "One"}]}, {"type": "futureBlock", "attrs": {"blockId": "fut00001"}}, {"type": "futureBlock"}, {"type": "paragraph", "attrs": {"blockId": "para0002"}, "content": [{"type": "text", "text": "Two"}]}, {"type": "paragraph", "attrs": {"blockId": "para0003"}, "content": [{"type": "text", "text": "Three"}]}]}, "next": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "One!"}]}, {"type": "paragraph", "attrs": {"blockId": "para0003"}, "content": [{"type": "text", "text": "Three"}]}]}, "source": {"kind": "Json"}, "result": {"written": {"attrs_replaced": [], "deleted": ["para0002"], "kept": [{"id": "fut00001", "why": "unknown"}, {"id": "futureBlock@2", "why": "unknown"}]}}, "tree": [{"attrs": {"blockId": "para0001"}, "children": [{"text": "One!"}], "tag": "paragraph"}, {"attrs": {"blockId": "fut00001"}, "children": [], "tag": "futureBlock"}, {"attrs": {}, "children": [], "tag": "futureBlock"}, {"attrs": {"blockId": "para0003"}, "children": [{"text": "Three"}], "tag": "paragraph"}]}, {"name": "dropped textblock holding unread inline content", "page": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "One"}]}, {"type": "paragraph", "attrs": {"blockId": "para0002"}, "content": [{"type": "text", "text": "x "}, {"type": "futureInline"}, {"type": "text", "text": " y"}]}]}, "next": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "One"}]}]}, "source": {"kind": "Json"}, "result": {"written": {"attrs_replaced": [], "deleted": [], "kept": [{"id": "para0002", "why": "unread_inline"}]}}, "tree": [{"attrs": {"blockId": "para0001"}, "children": [{"text": "One"}], "tag": "paragraph"}, {"attrs": {"blockId": "para0002"}, "children": [{"attrs": {}, "children": [], "tag": "futureInline"}], "tag": "paragraph"}]}, {"name": "html keeps the span", "page": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "Hello "}, {"type": "futureInline", "attrs": {"x": "1"}}, {"type": "text", "text": " world"}]}]}, "next": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "Hello Content this version cannot show brave world"}]}]}, "source": {"kind": "Html", "text": "<p data-block-id=\"para0001\">Hello <span class=\"os-unknown\">Content this version cannot show</span> brave world</p>"}, "result": {"error": {"code": "unread_content", "display": "the write would lose track of content this version cannot show: block `para0001` (edited right next to content this version cannot show)", "hint": "send markdown or HTML with `<!-- os-unknown -->` where the content should stay, or use block ops on para0001 (`replace_text`, or `delete` of the whole block)", "json": {"blocks": [{"ambiguous": true, "block_id": "para0001", "placeholders": []}]}}}, "tree": [{"attrs": {"blockId": "para0001"}, "children": [{"text": "Hello "}, {"attrs": {"x": "1"}, "children": [], "tag": "futureInline"}, {"text": " world"}], "tag": "paragraph"}]}, {"name": "html drops the span", "page": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "Hello "}, {"type": "futureInline", "attrs": {"x": "1"}}, {"type": "text", "text": " world"}]}]}, "next": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "Hello brave world"}]}]}, "source": {"kind": "Html", "text": "<p data-block-id=\"para0001\">Hello brave world</p><pre><span class=\"os-unknown\">x</span></pre>"}, "result": {"error": {"code": "unread_content", "display": "the write would lose track of content this version cannot show: block `para0001` (removed: span.os-unknown; edited right next to content this version cannot show)", "hint": "keep the placeholder (`span.os-unknown`) where the content should stay; send markdown or HTML with `<!-- os-unknown -->` where the content should stay, or use block ops on para0001 (`replace_text`, or `delete` of the whole block)", "json": {"blocks": [{"ambiguous": true, "block_id": "para0001", "placeholders": ["span.os-unknown"]}]}}}, "tree": [{"attrs": {"blockId": "para0001"}, "children": [{"text": "Hello "}, {"attrs": {"x": "1"}, "children": [], "tag": "futureInline"}, {"text": " world"}], "tag": "paragraph"}]}, {"name": "attr fix replaced", "page": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001", "indent": 99}, "content": [{"type": "text", "text": "One"}]}, {"type": "paragraph", "attrs": {"blockId": "para0002", "textAlign": "middle"}, "content": [{"type": "text", "text": "Two"}]}]}, "next": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001", "indent": 8}, "content": [{"type": "text", "text": "One more"}]}, {"type": "paragraph", "attrs": {"blockId": "para0002"}, "content": [{"type": "text", "text": "Two"}]}]}, "source": {"kind": "Json"}, "result": {"written": {"attrs_replaced": [], "deleted": [], "kept": []}}, "tree": [{"attrs": {"blockId": "para0001", "indent": 99}, "children": [{"text": "One more"}], "tag": "paragraph"}, {"attrs": {"blockId": "para0002", "textAlign": "middle"}, "children": [{"text": "Two"}], "tag": "paragraph"}]}, {"name": "two blocks in a list, one refused", "page": {"type": "doc", "content": [{"type": "bulletList", "attrs": {"blockId": "list0001"}, "content": [{"type": "listItem", "attrs": {"blockId": "item0001"}, "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "a "}, {"type": "futureInline"}, {"type": "text", "text": " b"}]}]}, {"type": "listItem", "attrs": {"blockId": "item0002"}, "content": [{"type": "paragraph", "attrs": {"blockId": "para0002"}, "content": [{"type": "text", "text": "c "}, {"type": "entityLink", "attrs": {"kind": "task", "label": "Zed"}}, {"type": "text", "text": " d"}]}]}]}]}, "next": {"type": "doc", "content": [{"type": "bulletList", "attrs": {"blockId": "list0001"}, "content": [{"type": "listItem", "attrs": {"blockId": "item0001"}, "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "a  b!"}]}]}, {"type": "listItem", "attrs": {"blockId": "item0002"}, "content": [{"type": "paragraph", "attrs": {"blockId": "para0002"}, "content": [{"type": "text", "text": "c  d"}]}]}]}]}, "source": {"kind": "Markdown", "text": "- <!-- b:item0001 -->a <!-- os-unknown --> b!\n- c  d\n"}, "result": {"error": {"code": "unread_content", "display": "the write would lose track of content this version cannot show: block `para0002` (removed: Zed)", "hint": "keep the placeholder (`Zed`) where the content should stay, or use block ops on para0002 (`replace_text`, or `delete` of the whole block)", "json": {"blocks": [{"ambiguous": false, "block_id": "para0002", "placeholders": ["Zed"]}]}}}, "tree": [{"attrs": {"blockId": "list0001"}, "children": [{"attrs": {"blockId": "item0001"}, "children": [{"attrs": {"blockId": "para0001"}, "children": [{"text": "a "}, {"attrs": {}, "children": [], "tag": "futureInline"}, {"text": " b"}], "tag": "paragraph"}], "tag": "listItem"}, {"attrs": {"blockId": "item0002"}, "children": [{"attrs": {"blockId": "para0002"}, "children": [{"text": "c "}, {"attrs": {"kind": "task", "label": "Zed"}, "children": [], "tag": "entityLink"}, {"text": " d"}], "tag": "paragraph"}], "tag": "listItem"}], "tag": "bulletList"}]}, {"name": "html keeps the span where the text fits", "page": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "Hello "}, {"type": "futureInline", "attrs": {"x": "1"}}, {"type": "text", "text": " world"}]}]}, "next": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "Hello  brave world"}]}]}, "source": {"kind": "Html", "text": "<p data-block-id=\"para0001\">Hello <span class=\"os-unknown\">Content this version cannot show</span> brave world</p>"}, "result": {"written": {"attrs_replaced": [], "deleted": [], "kept": []}}, "tree": [{"attrs": {"blockId": "para0001"}, "children": [{"text": "Hello "}, {"attrs": {"x": "1"}, "children": [], "tag": "futureInline"}, {"text": " brave world"}], "tag": "paragraph"}]}, {"name": "attr fixes set or kept", "page": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001", "indent": 99}, "content": [{"type": "text", "text": "One"}]}, {"type": "paragraph", "attrs": {"blockId": "para0002", "textAlign": "middle"}, "content": [{"type": "text", "text": "Two"}]}, {"type": "paragraph", "attrs": {"blockId": "para0003", "textAlign": "middle"}, "content": [{"type": "text", "text": "Three"}]}]}, "next": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001", "indent": 3}, "content": [{"type": "text", "text": "One"}]}, {"type": "paragraph", "attrs": {"blockId": "para0002", "textAlign": "left"}, "content": [{"type": "text", "text": "Two"}]}, {"type": "paragraph", "attrs": {"blockId": "para0003"}, "content": [{"type": "text", "text": "Three!"}]}]}, "source": {"kind": "Json"}, "result": {"written": {"attrs_replaced": [{"attr": "indent", "id": "para0001"}, {"attr": "textAlign", "id": "para0002"}], "deleted": [], "kept": []}}, "tree": [{"attrs": {"blockId": "para0001", "indent": 3}, "children": [{"text": "One"}], "tag": "paragraph"}, {"attrs": {"blockId": "para0002", "textAlign": "left"}, "children": [{"text": "Two"}], "tag": "paragraph"}, {"attrs": {"blockId": "para0003", "textAlign": "middle"}, "children": [{"text": "Three!"}], "tag": "paragraph"}]}, {"name": "fixed block deleted and written again", "page": {"type": "doc", "content": [{"type": "blockquote", "attrs": {"blockId": "quote001"}, "content": [{"type": "paragraph", "attrs": {"blockId": "para0002", "textAlign": "middle"}, "content": [{"type": "text", "text": "Two"}]}]}]}, "next": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0002"}, "content": [{"type": "text", "text": "Two"}]}]}, "source": {"kind": "Json"}, "result": {"written": {"attrs_replaced": [{"attr": "textAlign", "id": "para0002"}], "deleted": ["quote001"], "kept": []}}, "tree": [{"attrs": {"blockId": "para0002", "indent": 0}, "children": [{"text": "Two"}], "tag": "paragraph"}]}, {"name": "unknown inline in a code block", "page": {"type": "doc", "content": [{"type": "codeBlock", "attrs": {"blockId": "code0001"}, "content": [{"type": "text", "text": "let a"}, {"type": "futureInline"}, {"type": "text", "text": " = 1"}]}]}, "next": {"type": "doc", "content": [{"type": "codeBlock", "attrs": {"blockId": "code0001"}, "content": [{"type": "text", "text": "let a = 2"}]}]}, "source": {"kind": "Markdown", "text": "<!-- b:code0001 -->\n```\nlet a = 2\n```\n"}, "result": {"written": {"attrs_replaced": [], "deleted": [], "kept": []}}, "tree": [{"attrs": {"blockId": "code0001"}, "children": [{"text": "let a"}, {"attrs": {}, "children": [], "tag": "futureInline"}, {"text": " = 2"}], "tag": "codeBlock"}]}, {"name": "markers counted per scope", "page": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "A "}, {"type": "futureInline"}, {"type": "text", "text": " B"}]}, {"type": "paragraph", "attrs": {"blockId": "para0002"}, "content": [{"type": "text", "text": "C "}, {"type": "futureInline"}, {"type": "text", "text": " D"}]}]}, "next": {"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "para0001"}, "content": [{"type": "text", "text": "A  B"}]}, {"type": "paragraph", "attrs": {"blockId": "para0002"}, "content": [{"type": "text", "text": "C D!"}]}]}, "source": {"kind": "Markdown", "text": "A <!-- os-unknown --> B\n\nC D!\n"}, "result": {"error": {"code": "unread_content", "display": "the write would lose track of content this version cannot show: block `para0002` (removed: <!-- os-unknown -->)", "hint": "keep the placeholder (`<!-- os-unknown -->`) where the content should stay, or use block ops on para0002 (`replace_text`, or `delete` of the whole block)", "json": {"blocks": [{"ambiguous": false, "block_id": "para0002", "placeholders": ["<!-- os-unknown -->"]}]}}}, "tree": [{"attrs": {"blockId": "para0001"}, "children": [{"text": "A "}, {"attrs": {}, "children": [], "tag": "futureInline"}, {"text": " B"}], "tag": "paragraph"}, {"attrs": {"blockId": "para0002"}, "children": [{"text": "C "}, {"attrs": {}, "children": [], "tag": "futureInline"}, {"text": " D"}], "tag": "paragraph"}]}];

describe("writeYChecked", () => {
  for (const c of CASES) {
    test(c.name, () => {
      const frag = page(c.page);
      const before = dump(frag);
      const next = validate(c.next);
      const got = outcome(() => writeYChecked(frag, next, source(c.source)));
      expect(got).toEqual(c.result);
      expect(dump(frag)).toEqual(c.tree);
      if ("error" in c.result) expect(dump(frag)).toEqual(before);
    });
  }
});

describe("writeYCheckedByReading", () => {
  for (const c of CASES) {
    test(c.name, () => {
      const frag = page(c.page);
      const got = outcome(() => writeYCheckedByReading(frag, validate(c.next), source(c.source)));
      expect(got).toEqual(c.result);
      expect(dump(frag)).toEqual(c.tree);
    });
  }
});

describe("checkUnreadInline", () => {
  for (const c of CASES) {
    test(c.name, () => {
      const frag = page(c.page);
      const before = dump(frag);
      const got = outcome(() => {
        checkUnreadInline(frag, validate(c.next), source(c.source));
        return { toJSON: (): JsonObject => ({}) };
      });
      if ("error" in c.result) expect(got).toEqual(c.result);
      else expect(got).toEqual({ written: {} });
      expect(dump(frag)).toEqual(before);
    });
  }
});
