// Replacing a paragraph by id follows the whole-page JSON rule when it contains an unknown inline element.
// The element stays only if both alignments place the change wholly on one side of it.
// Otherwise, the operation is refused and nothing is written.
import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import {
  BlockOp,
  FRAGMENT,
  OpError,
  UnreadInline,
  WriteSource,
  type Written,
  applyOps,
  checkUnreadInline,
  readFull,
  readY,
  validate,
  writeY,
  writeYChecked,
} from "../index.ts";
import type { JsonObject } from "../json.ts";
import { Clock } from "./cpu_time/mod.ts";

const ID = "pe00000001";

/** A heading, then paragraph `ID` = `before` + an unknown `futureInline` element + `after`. */
function page(before: string, after: string): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const f = y.getXmlFragment(FRAGMENT);
  y.transact(() => {
    const h = new Y.XmlElement("heading");
    f.push([h]);
    h.setAttribute("blockId", "hd00000001");
    (h as unknown as Y.XmlElement<{ [key: string]: number }>).setAttribute("level", 2);
    h.push([new Y.XmlText("Title")]);
    const p = new Y.XmlElement("paragraph");
    f.push([p]);
    p.setAttribute("blockId", ID);
    if (before !== "") p.push([new Y.XmlText(before)]);
    const e = new Y.XmlElement("futureInline");
    p.push([e]);
    e.setAttribute("flavor", "newer");
    e.push([new Y.XmlText("hidden inner")]);
    if (after !== "") p.push([new Y.XmlText(after)]);
  });
  return [y, f];
}

type Outcome = { ok: true } | { ok: false; err: string };

/** The block op `replace` of the paragraph with markdown `text`. */
function replace(_y: Y.Doc, f: Y.XmlFragment, text: string): Outcome {
  const ops = [{ op: "replace", block_id: ID, markdown: text }].map((o) => BlockOp.fromJson(o));
  try {
    applyOps(f, ops);
    return { ok: true };
  } catch (e) {
    if (!(e instanceof OpError)) throw e;
    if (e.variant.code === "unread_content" && e.variant.index === 0) {
      if (e.variant.blockId !== ID) throw new Error(JSON.stringify(e.variant), { cause: e });
      expect(e.toString()).toContain("`futureInline`");
      expect(e.hint()).toBe("delete it by id or leave it in place");
      return { ok: false, err: e.toString() };
    }
    throw new Error(JSON.stringify(e.variant), { cause: e });
  }
}

/** The whole-page JSON write of the read page with the paragraph's text set to `text`. */
function jsonWrite(_y: Y.Doc, f: Y.XmlFragment, text: string): Outcome {
  const doc = readY(f).toJson();
  ((doc.content as JsonObject[])[1] as JsonObject).content = [{ type: "text", text }];
  const next = validate(doc);
  try {
    writeYChecked(f, next, WriteSource.Json);
    return { ok: true };
  } catch (e) {
    if (!(e instanceof UnreadInline)) throw e;
    expect(e.blockIds()).toEqual([ID]);
    const b = e.blocks[0];
    if (!(b !== undefined && b.ambiguous && b.placeholders.length === 0)) throw new Error(JSON.stringify(e), { cause: e });
    return { ok: false, err: e.toString() };
  }
}

function state(y: Y.Doc): Buffer {
  return Buffer.from(Y.encodeStateAsUpdate(y));
}

/** The paragraph as stored: text runs, `[tag]` per element; and the element's XML (attrs and content). */
function line(f: Y.XmlFragment): [string, string] {
  const p = f.get(1);
  if (!(p instanceof Y.XmlElement)) throw new Error("paragraph gone");
  const text: string[] = [];
  let xml = "";
  for (const c of p.toArray()) {
    if (c instanceof Y.XmlText) text.push(c.toString());
    else if (c instanceof Y.XmlElement) {
      text.push(`[${c.nodeName}]`);
      xml = c.toString();
    }
  }
  return [text.join(""), xml];
}

/**
 * A stored page has 60,000 paragraphs around one unknown block.
 * Every thousandth paragraph contains an `entityLink` missing `kind` and `id`.
 */
function bigPage(): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const f = y.getXmlFragment(FRAGMENT);
  y.transact(() => {
    for (let i = 0; i < 60_000; i++) {
      const p = new Y.XmlElement("paragraph");
      f.push([p]);
      p.setAttribute("blockId", `p${String(i).padStart(9, "0")}`);
      p.push([new Y.XmlText(`paragraph number ${i} `)]);
      if (i % 1000 === 0) {
        const m = new Y.XmlElement("entityLink");
        p.push([m]);
        m.setAttribute("label", "@Ana");
      }
      if (i === 30_000) f.push([new Y.XmlElement("futureBlock")]);
    }
  });
  return [y, f];
}

const center = (p: JsonObject): void => {
  (p.attrs as JsonObject).textAlign = "center";
};

const retype = (p: JsonObject): void => {
  p.type = "heading";
  (p.attrs as JsonObject).level = 2;
};

/** The whole-page JSON write of the read page with its paragraph changed by `change`. */
function writeCss(f: Y.XmlFragment, change: (p: JsonObject) => void): Written {
  const doc = readY(f).toJson();
  change((doc.content as JsonObject[])[0] as JsonObject);
  const next = validate(doc);
  return writeYChecked(f, next, WriteSource.Json);
}

function storedAlign(f: Y.XmlFragment): string | undefined {
  const p = f.get(0);
  if (!(p instanceof Y.XmlElement)) return undefined;
  const v: unknown = p.getAttribute("textAlign");
  return v === undefined || v === null ? undefined : String(v);
}

describe("tests", () => {
  const E = "[futureInline]";

  type Write = (y: Y.Doc, f: Y.XmlFragment, text: string) => Outcome;
  const WAYS: [string, Write][] = [
    ["json", jsonWrite],
    ["replace", replace],
  ];

  /** Both ways accept the edit and leave the element, untouched, exactly at `want`. */
  function accepted([before, after]: [string, string], text: string, want: string): void {
    for (const [way, write] of WAYS) {
      const [y, f] = page(before, after);
      const [, xml] = line(f);
      const r = write(y, f, text);
      if (!r.ok) throw new Error(`${way}: \`${text}\` refused: ${r.err}`);
      // `${way}: \`${before}${E}${after}\` -> \`${text}\``
      expect([way, line(f)]).toEqual([way, [want, xml]]);
    }
  }

  /** Both ways refuse the edit and write nothing. */
  function refused([before, after]: [string, string], text: string): void {
    for (const [way, write] of WAYS) {
      const [y, f] = page(before, after);
      const s0 = state(y);
      if (write(y, f, text).ok) throw new Error(`${way}: \`${before}${E}${after}\` -> \`${text}\` not refused`);
      if (!state(y).equals(s0)) throw new Error(`${way}: a refused write changed the page`);
    }
  }

  /** The change ("Hello " -> "Hi") ends at the element with its right side intact in both alignments. */
  test("hello_to_hi_keeps_the_element_after_the_change", () => {
    accepted(["Hello ", "world and more"], "Hiworld and more", "Hi[futureInline]world and more");
  });

  test("a_change_right_of_the_element_keeps_it_before_the_change", () => {
    accepted(["item ", " tail"], "item -tail", "item [futureInline]-tail");
    accepted(["hi ", " there"], "hi now", "hi [futureInline]now");
    accepted(["hi ", " there"], "yo there", "yo[futureInline] there");
  });

  /** Prefix first removes the `a` after the element, suffix first the one before: the alignments disagree. */
  test("aa_e_a_to_aa_is_ambiguous_and_refused", () => {
    refused(["aa", "a"], "aa");
  });

  /** "item [E] tail" -> "item tail": either space may be the one removed, so either side may hold the element. */
  test("space_on_either_side_removed_is_ambiguous_and_refused", () => {
    refused(["item ", " tail"], "item tail");
    refused(["hi ", " there"], "hi there");
  });

  test("an_element_at_an_edge_stays_there_when_only_its_neighbour_changes", () => {
    accepted(["", " there"], "x", "[futureInline]x");
    accepted(["hi ", ""], "yo", "yo[futureInline]");
  });

  test("a_change_around_the_element_or_an_insertion_at_it_is_refused", () => {
    refused(["hi ", " there"], "rewritten");
    refused(["hi ", " there"], "hi you there");
    refused(["Hello ", "world and more"], "Bye");
  });

  test("edits_away_from_the_element_keep_it_in_place", () => {
    accepted(["hi ", " there"], "hi  there now", "hi [futureInline] there now");
    accepted(["Hello ", "world and more"], "Hi, hello world and more", "Hi, hello [futureInline]world and more");
  });

  /** A whole-page write that drops the paragraph keeps it, reduced to the element, and says so. */
  test("the_json_write_names_what_it_kept", () => {
    const [, f] = page("hi ", " there");
    const doc = readY(f).toJson();
    const c = doc.content;
    if (Array.isArray(c)) c.length = Math.min(c.length, 1);
    const next = validate(doc);
    const w = writeYChecked(f, next, WriteSource.Json);
    const wire = { kept: [{ id: ID, why: "unread_inline" }], attrs_replaced: [], deleted: [] };
    expect(w.toJSON()).toEqual(wire);
    expect(line(f)[0]).toBe(E);
  });

  const CSS = "pcss000001";
  const RAW = "position:absolute;left:0";

  /** A paragraph whose stored `textAlign` is raw CSS: it reads as the default (`Damage.attr_fixes`), not as lossy. */
  function cssPage(): [Y.Doc, Y.XmlFragment] {
    const y = new Y.Doc();
    const f = y.getXmlFragment(FRAGMENT);
    y.transact(() => {
      const p = new Y.XmlElement("paragraph");
      f.push([p]);
      p.setAttribute("blockId", CSS);
      p.setAttribute("textAlign", RAW);
      p.push([new Y.XmlText("styled")]);
    });
    return [y, f];
  }

  test("a_write_replacing_a_stored_out_of_rule_attr_says_so", () => {
    const [, f] = cssPage();
    const fixes = readFull(f).damage.attrFixes;
    expect(fixes.get(CSS)).toBe("attr `textAlign` reset");
    const w = writeCss(f, (p) => {
      p.content = [{ type: "text", text: "styled more" }];
    });
    // a text edit leaves the stored value alone
    expect(w.attrsReplaced).toEqual([]);
    expect(storedAlign(f)).toBe(RAW);
    for (const change of [retype, center]) {
      const [, f2] = cssPage();
      const w2 = writeCss(f2, change);
      const wire = w2.toJSON();
      expect(wire.attrs_replaced).toEqual([{ id: CSS, attr: "textAlign" }]);
      expect(storedAlign(f2)).not.toBe(RAW);
    }
  });

  /**
   * What `Written.kept` costs: a whole-page JSON write of a 60k-block page with one word edited, checked and plain
   * (Rust `#[ignore]`: a timing run by hand): runs only when `DOCMODEL_TIMING=1`.
   */
  test("kept_costs_about_one_read_on_a_60k_block_page", () => {
    if (process.env.DOCMODEL_TIMING !== "1") return;
    const [, f] = bigPage();
    let clock = Clock.start();
    const read = readFull(f);
    const tRead = clock.elapsed();
    const doc = read.doc.toJson();
    const target = (((doc.content as JsonObject[])[30_001] as JsonObject).content as JsonObject[])[0] as JsonObject;
    target.text = "paragraph edited";
    const next = validate(doc);
    clock = Clock.start();
    let checked: unknown;
    try {
      checkUnreadInline(f, next, WriteSource.Json);
    } catch (e) {
      checked = e;
    }
    const tCheck = clock.elapsed();
    if (checked !== undefined) throw new Error(String(checked));
    const [, f2] = bigPage();
    clock = Clock.start();
    f2.doc?.transact(() => writeY(f2, next));
    const tPlain = clock.elapsed();
    clock = Clock.start();
    const w = writeYChecked(f, next, WriteSource.Json);
    const tChecked = clock.elapsed();
    expect(w.kept.length).toBe(1);
    const kept = Math.max(0, tChecked - (tCheck + tPlain));
    console.error(
      `read_full ${tRead}ms, check ${tCheck}ms, write_y ${tPlain}ms, write_y_checked ${tChecked}ms, kept ~${kept}ms`,
    );
  }, 600_000);
});

