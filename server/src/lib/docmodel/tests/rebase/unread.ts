// Pinned 2: Preserve unread content from the newer editor, such as unknown elements or lossy `entityLink` nodes.
// An agent change to a block that gained this content since the base is `BothChanged` (`rebaseRead`).
import { expect, test } from "bun:test";
import * as Y from "yjs";
import {
  type ConflictKind,
  type Doc,
  MAX_TEXT,
  type PageRead,
  RebaseConflict,
  readFull,
  rebaseOnto,
  rebaseRead,
} from "../../index.ts";
import { utf8Len } from "../../rs.ts";
import { type Op, para } from "./edits.ts";
import { conflictDebug, doc, ed, j, p, text } from "./hand.ts";
import { Page, yid } from "./ydoc.ts";

function read(page: Page): PageRead {
  return readFull(page.f);
}

/** Every element of an unread kind, with its Yjs id and stored content, in document order. */
function unreadElements(page: Page): string[] {
  const out: string[] = [];
  for (const c of page.f.toArray()) walk(c, out);
  return out;
}

function walk(n: Y.XmlElement | Y.XmlText | Y.XmlHook, out: string[]): void {
  if (!(n instanceof Y.XmlElement)) return;
  if (["futureInline", "futureBlock", "entityLink", "linkCard"].includes(n.nodeName)) {
    out.push(`${yid(n)} ${n.toString()}`);
  }
  for (const c of n.toArray()) walk(c, out);
}

/** `rebaseRead` as a Rust `Result`. */
function rebaseReadResult(base: PageRead, mine: Doc, current: PageRead): { ok: Doc } | { err: RebaseConflict } {
  try {
    return { ok: rebaseRead(base, mine, current) };
  } catch (e) {
    if (e instanceof RebaseConflict) return { err: e };
    throw e;
  }
}

function named(r: { ok: Doc } | { err: RebaseConflict }): [string, ConflictKind][] {
  if ("ok" in r) throw new Error("expected a conflict");
  return r.err.conflicts.map((c) => [c.blockId, c.kind]);
}

function element(page: Page, i: number): Y.XmlElement {
  const e = page.f.get(i);
  if (!(e instanceof Y.XmlElement)) throw new Error(`no element at ${i}`);
  return e;
}

/** Appends an empty element `tag` to `parent` (yrs `push_back(XmlElementPrelim::empty(tag))`). */
function pushBack(parent: Y.XmlElement, tag: string): Y.XmlElement {
  const e = new Y.XmlElement(tag);
  parent.push([e]);
  return e;
}

/**
 * Starts with p1, p2, p3 and two quotes.
 * A newer client adds an unknown inline atom to p2, invisible to the read, and a kindless `entityLink` to p3.
 * It also adds an unknown top-level block, one in quote 1, and a link card without a URL in quote 2.
 */
const quoteOf = (id: string, pid: string) => ({ type: "blockquote", attrs: { blockId: id }, content: [p(pid, "q")] });

function pages(): [Page, PageRead, PageRead] {
  const blocks = [
    p("aaaaaa01", "1"),
    p("aaaaaa02", "2"),
    p("aaaaaa03", "3"),
    quoteOf("quoteaa1", "aaaaaa04"),
    quoteOf("quoteaa2", "aaaaaa05"),
  ];
  const page = Page.load(doc(blocks));
  const base = read(page);
  const [p2, p3, q, q2] = [element(page, 1), element(page, 2), element(page, 3), element(page, 4)];
  page.y.transact(() => {
    const f = pushBack(p2, "futureInline");
    f.setAttribute("payload", "must stay");
    const m = pushBack(p3, "entityLink");
    m.setAttribute("label", "@Ana");
    const top = new Y.XmlElement("futureBlock");
    page.f.insert(0, [top]);
    top.setAttribute("blockId", "futureb01");
    pushBack(q, "futureBlock");
    const card = pushBack(q2, "linkCard");
    card.setAttribute("blockId", "cardbad01");
  });
  const current = read(page);
  return [page, base, current];
}

export function tests(): void {
  test("unread_content_of_current_is_carried_through", () => {
    const [page, base, current] = pages();
    expect(j(current.doc.findBlock("aaaaaa02")), "the inline atom is invisible").toEqual(j(base.doc.findBlock("aaaaaa02")));
    const before = unreadElements(page);
    expect(before.length).toBe(5);
    const mine = ed(base.doc, [text("aaaaaa01", "1 by agent")]);
    const r = rebaseReadResult(base, mine, current);
    if ("err" in r) throw new Error(conflictDebug(r.err));
    page.write(r.ok);
    expect(unreadElements(page), "unread elements stay as stored, never re-created").toEqual(before);
    expect(read(page).doc.findBlock("aaaaaa01")?.plainText()).toBe("1 by agent");
  });

  test("agent_change_to_a_block_that_gained_unread_content_is_both_changed", () => {
    const [, base, current] = pages();
    const mine = ed(base.doc, [text("aaaaaa02", "2 by agent")]);
    let docsOk = true;
    try {
      rebaseOnto(base.doc, mine, current.doc);
    } catch (e) {
      if (!(e instanceof RebaseConflict)) throw e;
      docsOk = false;
    }
    expect(docsOk, "the documents alone cannot see it").toBe(true);
    expect(named(rebaseReadResult(base, mine, current))).toEqual([["aaaaaa02", "both_changed"]]);
    const lossy = ed(base.doc, [text("aaaaaa03", "3 by agent")]);
    expect(named(rebaseReadResult(base, lossy, current))).toEqual([["aaaaaa03", "both_changed"]]);
    const intoQuote: Op = { kind: "Insert", parent: "quoteaa1", after: undefined, node: para("agentnew1", "x") };
    const quote = ed(base.doc, [intoQuote]);
    expect(named(rebaseReadResult(base, quote, current))).toEqual([["quoteaa1", "both_changed"]]);
    const intoCardQuote: Op = { kind: "Insert", parent: "quoteaa2", after: undefined, node: para("agentnew2", "x") };
    const card = ed(base.doc, [intoCardQuote]);
    expect(current.damage.holders.get("cardbad01")).toBe("quoteaa2");
    expect(named(rebaseReadResult(base, card, current))).toEqual([["quoteaa2", "both_changed"]]);
    const sameBase = rebaseReadResult(current, mine, current);
    expect("ok" in sameBase, "a holder the agent already read is no conflict").toBe(true);
  });

  /**
   * The budget cut: a typist pastes more than `MAX_TEXT` into the quote, so current reads up to there. Blocks past
   * the cut are kept by the write; an agent change at the cut's holder conflicts, one past it is `ChangedDeleted`.
   */
  test("content_past_the_read_budget_is_kept_and_guarded", () => {
    const quote = { type: "blockquote", attrs: { blockId: "quoteaa1" }, content: [p("aaaaaa02", "2")] };
    const page = Page.load(doc([p("aaaaaa01", "1"), quote, p("aaaaaa03", "3")]));
    const base = read(page);
    const q = element(page, 1);
    page.y.transact(() => {
      const big = pushBack(q, "paragraph");
      big.setAttribute("blockId", "bigpara01");
      big.push([new Y.XmlText("y".repeat(MAX_TEXT + 1))]);
    });
    const current = read(page);
    expect(current.wasCut() && current.doc.findBlock("aaaaaa03") === undefined, String(current.damage.cut)).toBe(
      true,
    );
    expect(current.damage.holders.get("bigpara01")).toBe("quoteaa1");
    const mine = ed(base.doc, [text("aaaaaa01", "1 by agent")]);
    const r = rebaseReadResult(base, mine, current);
    if ("err" in r) throw new Error(conflictDebug(r.err));
    page.write(r.ok);
    const tops = page.f
      .toArray()
      .map((c) => (c instanceof Y.XmlElement ? String(utf8Len(c.toString())) : "text"));
    expect(tops.length, "the block past the cut stays").toBe(3);
    const n = tops[1] === undefined ? Number.NaN : Number(tops[1]);
    expect(n > MAX_TEXT).toBe(true);
    const intoQuote: Op = { kind: "Insert", parent: "quoteaa1", after: undefined, node: para("agentnew1", "x") };
    const quoteDoc = ed(base.doc, [intoQuote]);
    expect(named(rebaseReadResult(base, quoteDoc, current))).toEqual([["quoteaa1", "both_changed"]]);
    const past = ed(base.doc, [text("aaaaaa03", "3 by agent")]);
    expect(named(rebaseReadResult(base, past, current))).toEqual([["aaaaaa03", "changed_deleted"]]);
  });
}
