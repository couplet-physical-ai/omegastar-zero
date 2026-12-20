// 10 000-deep Yjs pages: every read, render, write and op runs on a 1 MiB stack; deep content stays in Yjs.
import { expect, test } from "bun:test";
import * as Y from "yjs";
import {
  BlockOp,
  type Doc,
  FRAGMENT,
  HtmlOpts,
  MarkdownOpts,
  OpError,
  type PageRead,
  UnreadInline,
  WriteSource,
  applyOps,
  checkUnreadInline,
  diff,
  ensureBlockIds,
  fromMarkdownOnto,
  outline,
  readFull,
  readWithAliases,
  readY,
  rebaseRead,
  refs,
  renderHtml,
  renderMarkdown,
  renderPage,
  renderText,
  toHtml,
  toMarkdown,
  toText,
  validate,
  writeY,
  writeYChecked,
} from "../../index.ts";
import type { Json, JsonObject } from "../../index.ts";
import { DEEP, assertBounded, chain, para, push, small, stateVector, yjsLevels } from "./mod.ts";

function ops(v: Json): BlockOp[] {
  return (v as Json[]).map((o) => BlockOp.fromJson(o));
}

/** `applyOps`: the `OpError` it refused with, or `undefined` when it applied. */
function refused(f: Y.XmlFragment, list: BlockOp[]): OpError | undefined {
  try {
    applyOps(f, list);
    return undefined;
  } catch (e) {
    if (e instanceof OpError) return e;
    throw e;
  }
}

/** `doc` with the first block's text replaced (the top paragraph). */
function withTop(doc: Doc, text: string): Doc {
  const j: JsonObject = doc.toJson();
  ((j.content as Json[])[0] as JsonObject).content = [{ type: "text", text }];
  return validate(j);
}

function onlyTop(text: string): Doc {
  const p = { type: "paragraph", attrs: { blockId: "toppara001" }, content: [{ type: "text", text }] };
  return validate({ type: "doc", content: [p] });
}

/** Reads and renders the page (its first block reads `top`); every document comes back within `MAX_DEPTH`. */
function reads(f: Y.XmlFragment, top: string): PageRead {
  const read = readFull(f);
  assertBounded("read_full", read.doc);
  expect(read.damage.elements > 0, `the deep part is reported: ${JSON.stringify(read.damage)}`).toBe(true);
  expect(readY(f).eq(read.doc)).toBe(true);
  expect(readWithAliases(f)[0].eq(read.doc)).toBe(true);
  expect(renderPage(f).text()).toContain(top);
  expect(renderHtml(f, HtmlOpts.default())).toContain(top);
  expect(renderMarkdown(f, MarkdownOpts.default())).toContain(top);
  expect(renderText(f)).toContain(top);
  return read;
}

/** Everything the library derives from a read document. */
function derived(read: PageRead): void {
  const doc = read.doc;
  expect(toHtml(doc, HtmlOpts.default())).toContain("top");
  expect(toText(doc)).toContain("top");
  void [outline(doc), refs(doc), diff(doc, withTop(doc, "TOP"))];
  validate(doc.toJson());
  assertBounded("from_markdown_onto", fromMarkdownOnto(doc, toMarkdown(doc)));
  const mine = withTop(doc, "TOP");
  expect(rebaseRead(read, mine, read).eq(mine)).toBe(true);
}

/** Writes that keep the deep part: the read itself (no change at all), an edit elsewhere, ids, the checked write. */
function writes(y: Y.Doc, f: Y.XmlFragment, read: PageRead): void {
  const sv = stateVector(y);
  writeY(f, read.doc);
  expect(stateVector(y), "saving the read changes nothing").toEqual(sv);
  checkUnreadInline(f, read.doc, WriteSource.Json);
  const edited = withTop(read.doc, "TOP");
  writeYChecked(f, edited, WriteSource.Json);
  expect(readY(f).blocks()[0]?.plainText()).toBe("TOP");
  ensureBlockIds(f);
  const edit = ops([{ op: "replace_text", block_id: "toppara001", find: "TOP", replace: "Top" }]);
  applyOps(f, edit);
}

/** A whole-page write without the deep block keeps it (reduced holder); a delete by id is refused, typed. */
function drops(f: Y.XmlFragment, levels: number): void {
  writeY(f, onlyTop("only"));
  expect(yjsLevels(f), "the deep part stays").toBe(levels);
  const del = ops([{ op: "delete", block_id: "lvl0000000" }]);
  const e = refused(f, del);
  const v = e?.variant;
  if (v !== undefined && v.code === "too_deep" && v.index === 0 && v.limit === 128) {
    expect(v.blockId).toBe("lvl0000000");
  } else if (v === undefined || (v.code !== "block_not_editable" && v.code !== "block_not_found")) {
    throw new Error(`delete of a 10 000-level block: ${v === undefined ? "Ok" : JSON.stringify(v)}`);
  }
  expect(yjsLevels(f)).toBe(levels);
}

function everyEntryPoint(tags: readonly string[]): void {
  small(() => {
    const [y, f] = chain(DEEP, tags);
    const levels = yjsLevels(f);
    expect(levels).toBe(DEEP + 2);
    const read = reads(f, "top");
    derived(read);
    writes(y, f, read);
    expect(yjsLevels(f), "edits elsewhere keep the deep part").toBe(levels);
    drops(f, levels);
    reads(f, "only");
  });
}

/** "top", then a paragraph "a<hardBreak>b" whose hard break (an inline atom) hides a 10 000-level chain. */
function hiddenUnderAtom(): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const f = y.getXmlFragment(FRAGMENT);
  y.transact(() => {
    para(f, "toppara001", "top");
    const p = para(f, "atompara01", "a");
    const br = new Y.XmlElement("hardBreak");
    p.push([br]);
    p.push([new Y.XmlText("b")]);
    let el = push(br, "blockquote", 0);
    for (let i = 1; i < DEEP; i++) {
      el = push(el, "blockquote", i);
    }
  });
  return [y, f];
}

/** "top", then a paragraph whose text run embeds a shared element holding a 10 000-level chain. */
function embeddedInText(): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const f = y.getXmlFragment(FRAGMENT);
  y.transact(() => {
    para(f, "toppara001", "top");
    const p = para(f, "embedpara1", "text");
    const xt = p.firstChild;
    if (!(xt instanceof Y.XmlText)) throw new Error("no text run");
    let el = new Y.XmlElement("blockquote");
    xt.insertEmbed(2, el);
    for (let i = 0; i < DEEP; i++) {
      el = push(el, "blockquote", i);
    }
  });
  return [y, f];
}

export function tests(): void {
  test("yjs_10000_nested_blockquotes", () => {
    everyEntryPoint(["blockquote"]);
  });

  test("yjs_10000_nested_lists", () => {
    everyEntryPoint(["bulletList", "listItem"]);
  });

  test("yjs_10000_nested_unknown_elements", () => {
    everyEntryPoint(["futureBlock"]);
  });

  test("yjs_10000_nested_mixed_known_and_unknown", () => {
    everyEntryPoint(["blockquote", "futureBlock", "bulletList", "listItem"]);
  });

  test("an_inline_atom_hiding_10000_levels_is_never_deleted", () => {
    small(() => {
      const [, f] = hiddenUnderAtom();
      const levels = yjsLevels(f);
      const read = readFull(f);
      assertBounded("read_full", read.doc);
      const j: JsonObject = read.doc.toJson();
      ((j.content as Json[])[1] as JsonObject).content = [{ type: "text", text: "ab" }];
      const next = validate(j);
      try {
        writeYChecked(f, next, WriteSource.Json);
      } catch (e) {
        // Rust ignores the result (`let _written = …`); a panic would still fail the test.
        if (!(e instanceof UnreadInline)) throw e;
      }
      writeY(f, next);
      expect(yjsLevels(f), "an edit around the atom keeps it").toBe(levels);
      writeY(f, onlyTop("only"));
      expect(yjsLevels(f), "the atom and what it hides stay").toBe(levels);
      const del = ops([{ op: "delete", block_id: "atompara01" }]);
      expect(refused(f, del)?.variant.code).toBe("too_deep");
    });
  });

  test("a_text_embedding_10000_levels_is_never_deleted", () => {
    small(() => {
      const [, f] = embeddedInText();
      const read = readFull(f);
      assertBounded("read_full", read.doc);
      expect(toText(read.doc)).toContain("text");
      writeY(f, onlyTop("only"));
      expect(readY(f).blocks().length === 2, `the paragraph stays: ${JSON.stringify(readY(f))}`).toBe(true);
      const del = ops([{ op: "delete", block_id: "embedpara1" }]);
      expect(refused(f, del)?.variant.code).toBe("too_deep");
      expect(f.length).toBe(2);
    });
  });
}
