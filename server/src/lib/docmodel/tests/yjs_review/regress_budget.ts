// Pages over either budget stop at the first unread element.
// Writes preserve the tail, so unread elements are never deleted, moved, or rewritten. The read still validates.
import { describe, test } from "bun:test";
import * as Y from "yjs";
import { FRAGMENT, MAX_NODES, MAX_TEXT, Node, readFull, readY, repair, validate } from "../../index.ts";
import * as json from "../../json.ts";
import type { Json, JsonObject } from "../../json.ts";
import { apply, itemOf, write } from "./harness.ts";
import { acceptStates, bytesEq, check, elements, stateCase, stateVector } from "./mod.ts";
import { opOk, parseOps } from "./regress.ts";

const pad7 = (i: number): string => String(i).padStart(7, "0");

function id(v: string): JsonObject {
  return { blockId: v };
}

function para(block: string, text: string): Node {
  return Node.element("paragraph", id(block), [Node.text(text, [])]);
}

/** A Yjs element with a blockId, built in one insert. */
function yel(tag: string, block: string, children: (Y.XmlElement | Y.XmlText)[]): Y.XmlElement {
  const el = new Y.XmlElement(tag);
  el.setAttribute("blockId", block);
  if (children.length > 0) el.insert(0, children);
  return el;
}

/** A Yjs paragraph of text runs, each bold or plain (one document text node per run). */
function ypara(block: string, pieces: [string, boolean][]): Y.XmlElement {
  const text = new Y.XmlText();
  text.applyDelta(pieces.map(([t, b]) => (b ? { insert: t, attributes: { bold: {} } } : { insert: t })));
  return yel("paragraph", block, [text]);
}

/**
 * A page has "top text", a list of `n` items with runs from `runs(i)`, then "tail".
 * Items are inserted at index 0 from back to front, making construction linear.
 */
function page(n: number, runsOf: (i: number) => [string, boolean][]): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const f = y.getXmlFragment(FRAGMENT);
  y.transact(() => {
    const top = ypara("toppara001", [["top text", false]]);
    const list = yel("bulletList", "list000001", []);
    const tail = ypara("tailpara01", [["tail", false]]);
    [top, list, tail].forEach((el, i) => f.insert(i, [el]));
    const l = elementAt(f, 1);
    for (let i = n - 1; i >= 0; i--) {
      l.insert(0, [yel("listItem", `item${pad7(i)}`, [ypara(`para${pad7(i)}`, runsOf(i))])]);
    }
  });
  return [y, f];
}

function elementAt(parent: Y.XmlFragment | Y.XmlElement, i: number): Y.XmlElement {
  const c = parent.get(i);
  if (c instanceof Y.XmlElement) return c;
  throw new Error(`no element at ${i}: ${String(c)}`);
}

/** Yjs item → content of every list item the read left out, and of the tail paragraph after the list. */
function unread(f: Y.XmlFragment, readCount: number): Map<string, string> {
  const list = elementAt(f, 1);
  const out = new Map<string, string>();
  const kids = list.toArray().slice(readCount);
  for (const c of kids) if (c instanceof Y.XmlElement) out.set(itemOf(c), c.toString());
  const tail = elementAt(f, 2);
  out.set(itemOf(tail), tail.toString());
  return out;
}

/** Every element in `kept` is still in the page (at the top or one level down) with the same content. */
function assertKept(f: Y.XmlFragment, kept: ReadonlyMap<string, string>, step: string): void {
  const live = new Map<string, Y.XmlElement>();
  for (const e of elements(f)) {
    for (const k of elements(e)) live.set(itemOf(k), k);
    live.set(itemOf(e), e);
  }
  for (const [item, text] of kept) {
    const got = live.get(item)?.toString();
    check(got === text, () => `${step}: unread element ${item} was deleted or rewritten`);
  }
}

/** The read validates; returns how many list items it shows. */
function readItems(f: Y.XmlFragment, step: string): number {
  const d = readY(f);
  try {
    validate(d.toJson());
  } catch (e) {
    throw new Error(`${step}: the read does not validate: ${String(e)}`, { cause: e });
  }
  return d.findBlock("list000001")?.content.length ?? 0;
}

function ops(f: Y.XmlFragment, v: Json): void {
  apply(f, parseOps(v));
}

/** One batch editing a block before the cut list and the last item read in it, then a write of the read back. */
function editBothSides(y: Y.Doc, f: Y.XmlFragment, kept: ReadonlyMap<string, string>, last: number): void {
  const inList = `para${pad7(last)}`;
  ops(f, [
    { op: "replace_text", block_id: "toppara001", find: "top", replace: "TOP" },
    { op: "replace_text", block_id: inList, find: "item", replace: "ITEM" },
  ]);
  assertKept(f, kept, "ops before and inside the cut list");
  const sv = stateVector(y);
  const read = readY(f);
  try {
    validate(read.toJson());
  } catch (e) {
    throw new Error(`the read after the ops does not validate: ${String(e)}`, { cause: e });
  }
  const text = (blockId: string): string => read.findBlock(blockId)?.plainText() ?? "";
  check(text("toppara001") === "TOP text", () => `top reads ${text("toppara001")}`);
  check(text(inList).startsWith(`ITEM ${last}`), () => "the edit in the cut list reads back");
  write(f, read);
  check(bytesEq(stateVector(y), sv), () => "writing the read back changes nothing");
}

/** Structural edits around the cut, each checked for what the read left out (the cut may move: more or less fits). */
const kids = (v: Json | undefined): Json[] | undefined => {
  const c = json.isObject(v) ? json.get(v, "content") : undefined;
  return Array.isArray(c) ? c : undefined;
};

function editAroundTheCut(y: Y.Doc, f: Y.XmlFragment, kept: ReadonlyMap<string, string>, last: number): void {
  const checkStep = (step: string): void => {
    readItems(f, step);
    assertKept(f, kept, step);
  };
  const newItem: Json = {
    type: "listItem",
    content: [{ type: "paragraph", content: [{ type: "text", text: "new" }] }],
  };
  ops(f, [
    { op: "delete", block_id: "item0000001" },
    { op: "insert_after", block_id: "item0000005", blocks: [newItem] },
  ]);
  checkStep("delete and insert in the cut list");
  opOk(y, f, [{ op: "set_attrs", block_id: `para${pad7(last)}`, attrs: { textAlign: "center" } }]);
  checkStep("set_attrs on the last item read");
  const next = readY(f).toJson();
  const top = kids(next);
  const listItems = kids(top?.[1]);
  if (listItems !== undefined) listItems.splice(2, 1);
  const firstText = kids(top?.[0])?.[0];
  if (json.isObject(firstText)) json.set(firstText, "text", "rewritten top");
  const doc = validate(next);
  write(f, doc);
  checkStep("whole-document write of an edited read");
}

/** Forty text runs, bold and plain in turn: 42 nodes per list item, so 250 000 nodes take few Yjs elements. */
function runs(i: number): [string, boolean][] {
  const out: [string, boolean][] = [[`item ${i} `, false]];
  for (let k = 0; k < 39; k++) out.push([`w${k} `, k % 2 === 0]);
  return out;
}

/** The whole edit set on the 250 000-node page only for a long run (`DOCMODEL_CASES` set): each step reads it again. */
function longRun(): boolean {
  return process.env.DOCMODEL_CASES !== undefined;
}

export function registerTests(): void {
  describe("regress_budget", () => {
    test("a_page_past_max_nodes_keeps_what_the_read_left_out", () => {
      const t = performance.now();
      const n = Math.floor(MAX_NODES / 42) + 60;
      const [y, f] = page(n, runs);
      const built = performance.now() - t;
      const read = readFull(f);
      try {
        validate(read.doc.toJson());
      } catch (e) {
        throw new Error(`the read does not validate: ${String(e)}`, { cause: e });
      }
      const shown = read.doc.findBlock("list000001")?.content.length ?? 0;
      check(shown > 1000 && shown < n, () => `the cut falls inside the list: ${shown} items read`);
      const firstLeft = `item${pad7(shown)}`;
      check(
        read.damage.unreadable.get(firstLeft)?.includes("page limits") === true,
        () => JSON.stringify(read.damage.toJSON()),
      );
      check(read.wasCut() && read.damage.cut === firstLeft, () => String(read.damage.cut));
      const kept = unread(f, shown);
      editBothSides(y, f, kept, shown - 1);
      if (longRun()) editAroundTheCut(y, f, kept, shown - 1);
      console.error(
        `max-nodes page: built in ${built.toFixed(0)}ms, ${shown} items read, checked in ${(performance.now() - t).toFixed(0)}ms`,
      );
      acceptStates("budget-nodes", [["max_nodes", stateCase(y)]]);
    });

    test("a_page_past_max_text_keeps_what_the_read_left_out", () => {
      const t = performance.now();
      const filler = "x".repeat(64 << 10);
      const [y, f] = page(Math.floor(MAX_TEXT / (64 << 10)) + 40, (i) => [[`item ${i} ${filler}`, false]]);
      const read = readFull(f);
      try {
        validate(read.doc.toJson());
      } catch (e) {
        throw new Error(`the read does not validate: ${String(e)}`, { cause: e });
      }
      const shown = read.doc.findBlock("list000001")?.content.length ?? 0;
      check(
        shown > 100 && shown < Math.floor(MAX_TEXT / (64 << 10)),
        () => `the cut falls inside the list: ${shown} items read`,
      );
      check(read.damage.unreadable.has(`item${pad7(shown)}`), () => JSON.stringify(read.damage.toJSON()));
      const kept = unread(f, shown);
      editBothSides(y, f, kept, shown - 1);
      editAroundTheCut(y, f, kept, shown - 1);
      console.error(`max-text page: ${shown} items read, all edits in ${(performance.now() - t).toFixed(0)}ms`);
      acceptStates("budget-text", [["max_text", stateCase(y)]]);
    });

    test("one_block_past_max_text_reads_as_an_empty_page_and_stays", () => {
      const big = "y".repeat(MAX_TEXT + 1);
      const root = Node.element("doc", {}, [para("bigpara001", big), para("after00001", "after")]);
      const y = new Y.Doc();
      const f = y.getXmlFragment(FRAGMENT);
      write(f, repair(root));
      const read = readFull(f);
      validate(read.doc.toJson());
      check(
        read.doc.findBlock("bigpara001") === undefined && read.doc.findBlock("after00001") === undefined,
        () => "the page past the budget was read",
      );
      check(read.damage.unreadable.has("bigpara001"), () => JSON.stringify(read.damage.toJSON()));
      check(read.wasCut() && read.damage.cut === "bigpara001", () => `flagged: ${String(read.damage.cut)}`);
      const kept = new Map<string, string>();
      for (const e of elements(f)) kept.set(itemOf(e), e.toString());
      const next = read.doc.toJson();
      const content = json.get(next, "content");
      const first = Array.isArray(content) ? content[0] : undefined;
      if (json.isObject(first)) json.set(first, "content", [{ type: "text", text: "typed into the empty page" }]);
      write(f, validate(next));
      assertKept(f, kept, "a write into the page read as empty");
    });

    /**
     * Repair fills damaged content, with each empty `columns` element expanding to five nodes, within `MAX_NODES`.
     * Writing the read preserves every element.
     */
    test("fillers_past_max_nodes_still_validate", () => {
      const t = performance.now();
      const y = new Y.Doc();
      const f = y.getXmlFragment(FRAGMENT);
      const n = Math.floor(MAX_NODES / 5) + 1000;
      y.transact(() => {
        for (let i = 0; i < n; i++) f.insert(0, [new Y.XmlElement("columns")]);
      });
      const read = readY(f);
      validate(read.toJson());
      check(read.blocks().length < n, () => "not every empty columns element fits once filled");
      const sv = stateVector(y);
      write(f, read);
      check(bytesEq(stateVector(y), sv), () => "writing the read back changes nothing");
      check(f.length === n, () => `${f.length} top elements, want ${n}`);
      console.error(`filled columns: ${read.blocks().length} of ${n} read, in ${(performance.now() - t).toFixed(0)}ms`);
    });
  });
}
