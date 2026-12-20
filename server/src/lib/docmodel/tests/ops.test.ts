// Block ops, minimal Yjs writes and the history diff.
import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import {
  type Applied,
  BlockOp,
  type BlockChange,
  ChangeKind,
  type Doc,
  FRAGMENT,
  MAX_TEXT,
  OpError,
  SchemaErrorCode,
  applyOps,
  applyToDoc,
  diff,
  readY,
  validate,
  writeY,
} from "../index.ts";
import type { Json, JsonObject } from "../json.ts";

function page(blocks: Json[]): [Y.Doc, Y.XmlFragment] {
  const doc = validate({ type: "doc", content: blocks });
  const y = new Y.Doc();
  const frag = y.getXmlFragment(FRAGMENT);
  y.transact(() => writeY(frag, doc));
  return [y, frag];
}

function para(id: string, text: string): JsonObject {
  return { type: "paragraph", attrs: { blockId: id }, content: [{ type: "text", text }] };
}

type Res<T> = { ok: true; value: T } | { ok: false; err: OpError };

/** `Result<T, OpError>`: any other thrown error is a bug and propagates. */
function attempt<T>(f: () => T): Res<T> {
  try {
    return { ok: true, value: f() };
  } catch (e) {
    if (e instanceof OpError) return { ok: false, err: e };
    throw e;
  }
}

function unwrap<T>(r: Res<T>): T {
  if (!r.ok) throw new Error(`${r.err.toString()}`);
  return r.value;
}

function errCode(r: Res<unknown>): string {
  return r.ok ? "ok" : `${r.err.variant.code}@${r.err.variant.index}`;
}

function stateVector(y: Y.Doc): number[] {
  return Array.from(Y.encodeStateVector(y));
}

function branchId(t: Y.AbstractType<unknown> | Y.XmlElement | Y.XmlText): string {
  // oxlint-disable-next-line no-underscore-dangle -- yjs internal: the type's own item id is only reachable through _item
  const item = t._item;
  return item === null ? "root" : `${item.id.client}#${item.id.clock}`;
}

function texts(d: Doc): string[] {
  return d.blocks().map((b) => b.plainText());
}

function read(frag: Y.XmlFragment): Doc {
  return readY(frag);
}

function ops(v: Json[]): BlockOp[] {
  return v.map((o) => BlockOp.fromJson(o));
}

function itemIds(frag: Y.XmlFragment): string[] {
  const out: string[] = [];
  for (let i = 0; i < frag.length; i++) {
    const n = frag.get(i);
    if (n !== undefined) out.push(branchId(n));
  }
  return out;
}

function run(frag: Y.XmlFragment, v: Json[]): Res<Applied> {
  const parsed = ops(v);
  return attempt(() => applyOps(frag, parsed));
}

describe("tests", () => {

  test("wire_shape_is_tagged_snake_case", () => {
    const o = ops([
      { op: "insert_after", block_id: "abcdef1", markdown: "hi" },
      { op: "delete", block_id: "abcdef1" },
    ]);
    const first = o[0];
    expect(
      first !== undefined &&
        first.op === "insert_after" &&
        first.block_id === "abcdef1" &&
        first.markdown !== undefined &&
        first.blocks === undefined,
    ).toBe(true);
    expect(BlockOp.toJson(o[1] as BlockOp)).toEqual({ op: "delete", block_id: "abcdef1" });
    expect(() => BlockOp.fromJson({ op: "delete", block_id: "x", oops: 1 })).toThrow();
  });

  test("insert_append_replace_delete", () => {
    const [, frag] = page([para("aaaaaa1", "one"), para("bbbbbb2", "two")]);
    const a = unwrap(
      run(frag, [
        { op: "insert_after", block_id: "aaaaaa1", blocks: [para("cccccc3", "between")] },
        { op: "append", markdown: "## End\n\ntail" },
      ]),
    );
    expect(a.applied).toBe(2);
    expect(a.blockIds.length).toBe(3);
    expect(a.blockIds[0]).toBe("cccccc3");
    expect(texts(read(frag)).slice(0, 3)).toEqual(["one", "between", "two"]);
    unwrap(run(frag, [{ op: "replace", block_id: "bbbbbb2", markdown: "TWO" }]));
    const d = read(frag);
    // same-kind replacement keeps the id
    expect(d.findBlock("bbbbbb2")?.plainText() === "TWO").toBe(true);
    unwrap(run(frag, [{ op: "delete", block_id: "cccccc3" }]));
    expect(read(frag).findBlock("cccccc3")).toBeUndefined();
  });

  test("deleting_everything_leaves_an_empty_paragraph", () => {
    const [, frag] = page([para("aaaaaa1", "only")]);
    unwrap(run(frag, [{ op: "delete", block_id: "aaaaaa1" }]));
    const d = read(frag);
    expect(d.blocks().length).toBe(1);
    expect(d.blocks()[0]?.type).toBe("paragraph");
  });

  test("refusals_are_typed_and_atomic", () => {
    const list = {
      type: "bulletList",
      attrs: { blockId: "list001" },
      content: [{ type: "listItem", attrs: { blockId: "item001" }, content: [para("pitem01", "x")] }],
    };
    const [y, frag] = page([para("aaaaaa1", "one"), list]);
    const before = stateVector(y);
    const err = run(frag, [
      { op: "replace_text", block_id: "aaaaaa1", find: "one", replace: "uno" },
      { op: "delete", block_id: "item001" },
    ]);
    expect(errCode(err)).toBe("not_allowed@1");
    // a failed batch writes nothing
    expect(stateVector(y)).toEqual(before);
    const notFound = run(frag, [{ op: "delete", block_id: "aaaaaa2" }]);
    if (notFound.ok || notFound.err.variant.code !== "block_not_found") {
      throw new Error(`expected BlockNotFound, got ${errCode(notFound)}`);
    }
    expect(notFound.err.variant.nearest[0]).toBe("aaaaaa1");
    const badAttr = run(frag, [{ op: "set_attrs", block_id: "aaaaaa1", attrs: { indent: 99 } }]);
    expect(errCode(badAttr).split("@")[0]).toBe("invalid_content");
    const idChange = run(frag, [{ op: "set_attrs", block_id: "aaaaaa1", attrs: { blockId: "zzzzzz9" } }]);
    expect(errCode(idChange).split("@")[0]).toBe("not_allowed");
    const missing = run(frag, [{ op: "replace_text", block_id: "aaaaaa1", find: "nope", replace: "x" }]);
    expect(errCode(missing).split("@")[0]).toBe("text_not_found");
    const hostile = run(frag, [{ op: "append", blocks: [{ type: "paragraph", attrs: { onclick: "x" } }] }]);
    expect(errCode(hostile).split("@")[0]).toBe("invalid_content");
  });

  test("retyping_a_block_that_holds_unread_content_is_refused_with_unread_content", () => {
    const quote = { type: "blockquote", attrs: { blockId: "quote01" }, content: [para("qpara01", "q")] };
    const [y, frag] = page([quote, para("aaaaaa1", "one")]);
    y.transact(() => {
      const q = frag.get(0);
      if (!(q instanceof Y.XmlElement)) throw new Error("no blockquote");
      q.push([new Y.XmlElement("futureBlock")]);
    });
    const before = stateVector(y);
    const panel = { type: "panel", attrs: { kind: "info" }, content: [para("ppara01", "p")] };
    const err = run(frag, [{ op: "replace", block_id: "quote01", blocks: [panel] }]);
    if (err.ok || err.err.variant.code !== "unread_content" || err.err.variant.index !== 0) {
      throw new Error(`expected UnreadContent at 0, got ${errCode(err)}`);
    }
    const e = err.err;
    const wire = e.toJSON();
    expect(wire.code).toBe("unread_content");
    expect(wire.block_id).toBe("quote01");
    expect([e.index(), e.hint()]).toEqual([0, "delete it by id or leave it in place"]);
    // a refused batch writes nothing
    expect(stateVector(y)).toEqual(before);
    unwrap(run(frag, [{ op: "delete", block_id: "quote01" }]));
    // delete by id removes it with everything inside
    expect(texts(read(frag))).toEqual(["one"]);
    expect(frag.length).toBe(1);
  });

  test("list_items_insert_next_to_list_items", () => {
    const list = {
      type: "bulletList",
      attrs: { blockId: "list001" },
      content: [{ type: "listItem", attrs: { blockId: "item001" }, content: [para("pitem01", "first")] }],
    };
    const [, frag] = page([list]);
    const asList = { type: "bulletList", content: [{ type: "listItem", content: [para("pitem02", "second")] }] };
    unwrap(run(frag, [{ op: "insert_after", block_id: "item001", blocks: [asList] }]));
    const d = read(frag);
    expect(d.blocks().length).toBe(1);
    expect(d.blocks()[0]?.content.length).toBe(2);
    expect(d.blocks()[0]?.content[1]?.plainText()).toBe("second");
  });

  test("replace_text_keeps_marks_and_items", () => {
    const p: Json = {
      type: "paragraph",
      attrs: { blockId: "aaaaaa1" },
      content: [
        { type: "text", text: "Ship " },
        { type: "text", text: "Friday", marks: [{ type: "bold" }] },
        { type: "text", text: " after " },
        { type: "mention", attrs: { email: "a@example.com", label: "A" } },
        { type: "text", text: " review" },
      ],
    };
    const [, frag] = page([p, para("bbbbbb2", "untouched")]);
    const items = itemIds(frag);
    unwrap(run(frag, [{ op: "replace_text", block_id: "aaaaaa1", find: "Friday", replace: "Monday" }]));
    // the edited paragraph and its sibling keep their Yjs items
    expect(itemIds(frag)).toEqual(items);
    const d = read(frag);
    const c = d.blocks()[0]?.content ?? [];
    expect(c[1]?.text).toBe("Monday");
    expect(c[1]?.marks[0]?.type).toBe("bold");
    expect(c[3]?.type).toBe("mention");
    const across = run(frag, [{ op: "replace_text", block_id: "aaaaaa1", find: "after A", replace: "x" }]);
    // a match never spans an inline atom
    expect(errCode(across).split("@")[0]).toBe("text_not_found");
  });

  test("text_splice_keeps_the_text_item", () => {
    const [, frag] = page([para("aaaaaa1", "hello wonderful world")]);
    const textItem = (): string | undefined => {
      const p = frag.get(0);
      if (!(p instanceof Y.XmlElement)) throw new Error("paragraph");
      const t = p.get(0);
      return t === undefined || t === null ? undefined : branchId(t);
    };
    const before = textItem();
    unwrap(run(frag, [{ op: "replace_text", block_id: "aaaaaa1", find: "wonderful", replace: "small" }]));
    expect(textItem()).toBe(before);
    expect(texts(read(frag))).toEqual(["hello small world"]);
  });

  test("derived_ids_resolve_even_after_an_id_is_stored", () => {
    const y = new Y.Doc();
    const frag = y.getXmlFragment(FRAGMENT);
    y.transact(() => {
      const p = new Y.XmlElement("paragraph");
      frag.push([p]);
      p.push([new Y.XmlText("no id yet")]);
    });
    const derived = read(frag).blocks()[0]?.blockId() ?? "";
    y.transact(() => {
      const p = frag.get(0);
      if (!(p instanceof Y.XmlElement)) throw new Error("paragraph");
      p.setAttribute("blockId", "fromclient1");
    });
    expect(read(frag).blocks()[0]?.blockId()).toBe("fromclient1");
    unwrap(run(frag, [{ op: "replace_text", block_id: derived, find: "no id yet", replace: "found" }]));
    expect(texts(read(frag))).toEqual(["found"]);
  });

  test("diff_reports_changes_in_reading_order", () => {
    const a = validate({
      type: "doc",
      content: [para("aaaaaa1", "a"), para("bbbbbb2", "b"), para("cccccc3", "c"), para("dddddd4", "d")],
    });
    const b = validate({
      type: "doc",
      content: [para("aaaaaa1", "a"), para("cccccc3", "C"), para("eeeeee5", "e"), para("dddddd4", "d")],
    });
    const kinds: [ChangeKind, string | null][] = diff(a, b).map((c) => [c.change, c.blockId]);
    expect(kinds).toEqual([
      [ChangeKind.Removed, "bbbbbb2"],
      [ChangeKind.Changed, "cccccc3"],
      [ChangeKind.Added, "eeeeee5"],
    ]);
    const none: BlockChange[] = [];
    expect(diff(a, a)).toEqual(none);
  });

  test("ops_never_grow_a_page_past_the_text_limit", () => {
    const doc = validate({ type: "doc", content: [para("aaaaaa1", "one")] });
    const md = "x".repeat(MAX_TEXT + 1);
    const parsed = ops([{ op: "append", markdown: md }]);
    const r = attempt(() => applyToDoc(doc, new Map(), parsed));
    if (!r.ok && r.err.variant.code === "invalid_content" && r.err.variant.index === 0) {
      expect(r.err.variant.error.code).toBe(SchemaErrorCode.TooLarge);
    } else {
      throw new Error(`expected InvalidContent at 0, got ${errCode(r)}`);
    }
  });
});
