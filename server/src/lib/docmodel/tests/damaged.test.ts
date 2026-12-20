// Reads stay valid when a page holds content the server cannot read as stored. Operations elsewhere do not delete it.
// This includes blocks or inline atoms missing required attrs and elements from a newer schema. Ops on them fail.
import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import {
  type Applied,
  BlockOp,
  type Doc,
  FRAGMENT,
  type Kept,
  KeptWhy,
  OpError,
  UnreadInline,
  WriteSource,
  type Written,
  applyOps,
  outline,
  readFull,
  readY,
  refs,
  toText,
  validate,
  writeYChecked,
} from "../index.ts";
import type { Json, JsonObject } from "../json.ts";

function para(frag: Y.XmlFragment, id: string, text: string): Y.XmlElement {
  const p = new Y.XmlElement("paragraph");
  frag.push([p]);
  p.setAttribute("blockId", id);
  p.push([new Y.XmlText(text)]);
  return p;
}

function attrString(e: Y.XmlElement, name: string): string | undefined {
  const v: unknown = e.getAttribute(name);
  return v === undefined || v === null ? undefined : String(v);
}

function stateVector(y: Y.Doc): number[] {
  return Array.from(Y.encodeStateVector(y));
}

function pbad(frag: Y.XmlFragment): Y.XmlElement | undefined {
  for (const c of frag.toArray()) {
    if (c instanceof Y.XmlElement && attrString(c, "blockId") === "pbad000001") return c;
  }
  return undefined;
}

/** Every top-level Yjs element as (tag, stored blockId): what must not drift across writes. */
function shape(frag: Y.XmlFragment): [string, string | undefined][] {
  const out: [string, string | undefined][] = [];
  for (const c of frag.toArray()) {
    if (c instanceof Y.XmlElement) out.push([c.nodeName, attrString(c, "blockId")]);
  }
  return out;
}

function tags(frag: Y.XmlFragment): string[] {
  return frag.toArray().map((c) => (c instanceof Y.XmlElement ? c.nodeName : "#text"));
}

/** heading, p1, linkCard without url, paragraph with an entityLink missing kind and id, p2, an unknown future block. */
function damagedPage(): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const frag = y.getXmlFragment(FRAGMENT);
  y.transact(() => {
    const h = new Y.XmlElement("heading");
    frag.push([h]);
    h.setAttribute("blockId", "hdamaged01");
    (h as unknown as Y.XmlElement<{ [key: string]: number }>).setAttribute("level", 2);
    h.push([new Y.XmlText("Status")]);
    para(frag, "p1aaaaaaaa", "first");
    const lc = new Y.XmlElement("linkCard");
    frag.push([lc]);
    lc.setAttribute("blockId", "lcbad00001");
    const pb = para(frag, "pbad000001", "hi ");
    const m = new Y.XmlElement("entityLink");
    pb.push([m]);
    m.setAttribute("label", "@Ana");
    pb.push([new Y.XmlText(" there")]);
    para(frag, "p2aaaaaaaa", "second");
    const f = new Y.XmlElement("futureBlock");
    frag.push([f]);
    f.setAttribute("blockId", "future0001");
  });
  return [y, frag];
}

function kept(list: readonly (readonly [string, KeptWhy])[]): Kept[] {
  return list.map(([id, why]) => ({ id, why }));
}

function plainKept(list: readonly Kept[]): Kept[] {
  return list.map((k) => ({ id: k.id, why: k.why }));
}

function run(frag: Y.XmlFragment, v: Json[]): Res {
  const ops = v.map((o) => BlockOp.fromJson(o));
  try {
    return { ok: true, value: applyOps(frag, ops) };
  } catch (e) {
    if (e instanceof OpError) return { ok: false, err: e };
    throw e;
  }
}

function jsonWrite(frag: Y.XmlFragment, doc: Doc): Kept[] {
  const written = writeYChecked(frag, doc, WriteSource.Json);
  return plainKept(written.kept);
}

function linkCount(frag: Y.XmlFragment): number {
  const p = pbad(frag);
  if (p === undefined) return 0;
  return p.toArray().filter((c) => c instanceof Y.XmlElement && c.nodeName === "entityLink").length;
}

/** pbad000001 as stored: its text runs, `[tag]` per element. */
function pbadLine(frag: Y.XmlFragment): string {
  const p = pbad(frag);
  if (p === undefined) return "";
  return p
    .toArray()
    .map((c) => (c instanceof Y.XmlElement ? `[${c.nodeName}]` : c instanceof Y.XmlText ? c.toString() : ""))
    .join("");
}

type Res = { ok: true; value: Applied } | { ok: false; err: OpError };

function show(r: Res): string {
  return r.ok ? `Ok(${JSON.stringify(r.value)})` : `Err(${JSON.stringify(r.err.variant)})`;
}

function unwrap(r: Res): Applied {
  if (!r.ok) throw new Error(r.err.toString());
  return r.value;
}

describe("tests", () => {

  const ALL = ["heading", "paragraph", "linkCard", "paragraph", "paragraph", "futureBlock"];

  test("reads_stay_valid_and_report_damage", () => {
    const [, frag] = damagedPage();
    const read = readFull(frag);
    expect(() => validate(read.doc.toJson())).not.toThrow();
    const ids = read.doc.blocks().map((b) => b.blockId());
    expect(ids).toEqual(["hdamaged01", "p1aaaaaaaa", "pbad000001", "p2aaaaaaaa"]);
    expect(read.damage.unreadable.has("lcbad00001")).toBe(true);
    expect(read.damage.lossy.has("pbad000001")).toBe(true);
    const doc = readY(frag);
    expect(toText(doc)).toBe("Status\nfirst\nhi @Ana there\nsecond");
    expect(outline(doc).length).toBe(1);
    expect(outline(doc)[0]?.text).toBe("Status");
    // an entityLink without kind and id is text, not an entity ref
    expect(refs(doc).entities).toEqual([]);
  });

  test("ops_elsewhere_keep_unreadable_content", () => {
    const [, frag] = damagedPage();
    unwrap(run(frag, [{ op: "replace_text", block_id: "p2aaaaaaaa", find: "second", replace: "2nd" }]));
    expect(tags(frag)).toEqual(ALL);
    expect(linkCount(frag)).toBe(1);
    unwrap(
      run(frag, [
        { op: "insert_after", block_id: "p1aaaaaaaa", markdown: "new" },
        { op: "delete", block_id: "p2aaaaaaaa" },
        { op: "set_attrs", block_id: "pbad000001", attrs: { textAlign: "center" } },
        { op: "append", markdown: "tail" },
      ]),
    );
    expect(tags(frag)).toEqual([
      "heading",
      "paragraph",
      "paragraph",
      "linkCard",
      "paragraph",
      "futureBlock",
      "paragraph",
    ]);
    // set_attrs on the damaged paragraph keeps its entityLink element
    expect(linkCount(frag)).toBe(1);
  });

  test("ops_on_damaged_blocks_fail_typed", () => {
    const [y, frag] = damagedPage();
    const before = stateVector(y);
    const onCard = run(frag, [{ op: "set_attrs", block_id: "lcbad00001", attrs: { url: "https://x.y" } }]);
    if (onCard.ok || onCard.err.variant.code !== "block_not_editable" || onCard.err.variant.index !== 0) {
      throw new Error(show(onCard));
    }
    const text = run(frag, [
      { op: "replace_text", block_id: "p1aaaaaaaa", find: "first", replace: "1st" },
      { op: "replace_text", block_id: "pbad000001", find: "there", replace: "here" },
    ]);
    if (!text.ok && text.err.variant.code === "block_not_editable" && text.err.variant.index === 1) {
      expect(text.err.variant.reason).toContain("entityLink");
      expect(text.err.hint()).not.toBe("");
    } else {
      throw new Error(show(text));
    }
    // refused batches write nothing
    expect(stateVector(y)).toEqual(before);
    const gone = run(frag, [{ op: "replace", block_id: "pbad000001", markdown: "rewritten" }]);
    if (
      !gone.ok &&
      gone.err.variant.code === "unread_content" &&
      gone.err.variant.index === 0 &&
      gone.err.variant.blockId === "pbad000001"
    ) {
      expect(gone.err.variant.reason).toContain("`@Ana`");
      expect(gone.err.hint()).toBe("delete it by id or leave it in place");
    } else {
      throw new Error(`a replace dropping the entityLink's text must be refused: ${show(gone)}`);
    }
    // refused batches write nothing
    expect(stateVector(y)).toEqual(before);
    expect(tags(frag)).toEqual(ALL);
    expect(linkCount(frag)).toBe(1);
  });

  /** The entityLink reads as `@Ana`: a replacement that keeps that text keeps the element there (no second `@Ana`). */
  test("replace_keeps_a_lossy_link_where_its_text_stands", () => {
    for (const [markdown, want] of [
      ["hi @Ana now", "hi [entityLink] now"],
      ["yo @Ana there", "yo [entityLink] there"],
    ] as const) {
      const [, frag] = damagedPage();
      const r = run(frag, [{ op: "replace", block_id: "pbad000001", markdown }]);
      if (!r.ok) throw new Error(`\`${markdown}\`: ${r.err.toString()}`);
      expect(pbadLine(frag)).toBe(want);
      expect(linkCount(frag)).toBe(1);
      const doc = readY(frag);
      // one `@Ana`
      expect(doc.findBlock("pbad000001")?.plainText() === markdown).toBe(true);
    }
  });

  /**
   * The page dropped by a whole-page write: the unread blocks and the holder (reduced to its entityLink, id and type
   * kept) stay first, in order, and the write names them. Repeating it changes nothing; neither drifts.
   */
  test("full_document_write_keeps_unreadable_elements_first", () => {
    const [y, frag] = damagedPage();
    const doc = validate({
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 1, blockId: "newhead001" }, content: [{ type: "text", text: "New" }] },
        { type: "paragraph", attrs: { blockId: "newpara001" }, content: [{ type: "text", text: "body" }] },
      ],
    });
    const first = jsonWrite(frag, doc);
    const unread = [
      ["lcbad00001", KeptWhy.UnreadBlock],
      ["pbad000001", KeptWhy.UnreadInline],
    ] as const;
    expect(first).toEqual(kept([unread[0], unread[1], ["future0001", KeptWhy.Unknown]]));
    expect(tags(frag)).toEqual(["linkCard", "paragraph", "futureBlock", "heading", "paragraph"]);
    expect([linkCount(frag), pbadLine(frag)]).toEqual([1, "[entityLink]"]);
    const read = readFull(frag);
    const blocks = read.doc.blocks().map((b) => [b.blockId(), b.plainText()]);
    const want = [
      ["pbad000001", "@Ana"],
      ["newhead001", "New"],
      ["newpara001", "body"],
    ];
    expect(blocks).toEqual(want);
    if (!read.damage.lossy.has("pbad000001")) throw new Error(JSON.stringify(read.damage));
    const sv = stateVector(y);
    const shape0 = shape(frag);
    for (let i = 0; i < 5; i++) {
      // the same write names the same kept elements
      expect(jsonWrite(frag, doc)).toEqual(first);
      // one holder, no drift, no accumulation
      expect(shape(frag)).toEqual(shape0);
      // an identical write changes nothing
      expect(stateVector(y)).toEqual(sv);
    }
    expect(linkCount(frag)).toBe(1);
    let w: Written | undefined;
    try {
      w = writeYChecked(frag, doc, WriteSource.Json);
    } catch (e) {
      if (!(e instanceof UnreadInline)) throw e;
      w = undefined;
    }
    const wire: Json = w === undefined ? null : w.toJSON();
    const keptWire = wire === null ? null : ((wire as JsonObject).kept as Json[])[1];
    expect(keptWire).toEqual({ id: "pbad000001", why: "unread_inline" });
    const again = readY(frag);
    expect(jsonWrite(frag, again)).toEqual(kept([unread[0], ["future0001", KeptWhy.Unknown]]));
  });

  test("unknown_elements_are_reported_with_handles", () => {
    const [y, frag] = damagedPage();
    y.transact(() => {
      frag.push([new Y.XmlElement("futureChart")]);
      const p1 = frag.get(1);
      if (!(p1 instanceof Y.XmlElement)) throw new Error("p1");
      p1.push([new Y.XmlElement("futureChip")]);
    });
    const read = readFull(frag);
    expect(() => validate(read.doc.toJson())).not.toThrow();
    const handles = read.damage.unknown.map((u) => [u.tag, u.inBlock ?? null, u.handle]);
    expect(handles).toEqual([
      ["futureChip", "p1aaaaaaaa", "futureChip@1.1"],
      ["futureBlock", null, "future0001"],
      ["futureChart", null, "futureChart@6"],
    ]);
    expect(read.damage.unknown[2]?.path).toEqual([6]);
    // linkCard, entityLink, futureChip, futureBlock, futureChart
    expect(read.damage.elements).toBe(5);
    const j = read.damage.toJSON();
    expect(j.elements).toBe(5);
    const onFuture = run(frag, [{ op: "delete", block_id: "future0001" }]);
    if (onFuture.ok || onFuture.err.variant.code !== "block_not_editable") throw new Error(show(onFuture));
    unwrap(run(frag, [{ op: "append", markdown: "more" }]));
    const after = readFull(frag);
    // a write keeps every unknown element
    expect(after.damage.unknown.length).toBe(3);
    expect(after.damage.elements).toBe(5);
  });
});
