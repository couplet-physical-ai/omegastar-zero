// Rule 1 regression cases: whole-page writes keep blocks with unread content in place, reduced to readable parts.
// Block ops refuse to retype, move, or drop them (`unread_content`). Delete removes them; saving read data is a no-op.
import { describe, test } from "bun:test";
import * as Y from "yjs";
import { type Applied, type Doc, FRAGMENT, MAX_TEXT, fromMarkdownOnto, readFull, readY } from "../../index.ts";
import * as json from "../../json.ts";
import type { Json, JsonObject } from "../../json.ts";
import { apply, diff, items, itemOf, tripleEq, write } from "./harness.ts";
import { CaseError, type Res, attempt, attrString, bytesEq, check, checkDocEq, elements, errJson, tagged } from "./mod.ts";
import { load, p, parseOps, tags, valid } from "./regress.ts";
import * as restructure from "./restructure.ts";
import * as unread from "./unread.ts";
import { md, page } from "./unread.ts";

/** The full state: state vector and encoded update. */
function state(y: Y.Doc): [Uint8Array, Uint8Array] {
  return [Y.encodeStateVector(y), Y.encodeStateAsUpdate(y)];
}

function stateEq(a: [Uint8Array, Uint8Array], b: [Uint8Array, Uint8Array]): boolean {
  return bytesEq(a[0], b[0]) && bytesEq(a[1], b[1]);
}

/** Writing the read back, as JSON and through markdown, leaves the Yjs state as it was, byte for byte. */
export function identical(y: Y.Doc, f: Y.XmlFragment): void {
  const before = state(y);
  const read = readY(f);
  write(f, read);
  if (!stateEq(state(y), before)) throw new CaseError("write_y(read_y) changed the Yjs state");
  const back = fromMarkdownOnto(read, md(read));
  write(f, back);
  if (!stateEq(state(y), before)) {
    throw new CaseError(`writing the markdown round trip changed the Yjs state\n${diff(read, back)}`);
  }
}

/** `identical` over a generated page with planted unread content. */
export function savingTheRead(seed: bigint): void {
  const pg = page(seed, 0x1dean);
  tagged(`seed ${seed}`, () => identical(pg.y, pg.f));
}

function byId(parent: Y.XmlFragment | Y.XmlElement, id: string): Y.XmlElement | undefined {
  for (const e of elements(parent)) {
    if (attrString(e, "blockId") === id) return e;
    const hit = byId(e, id);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** Inserts an unknown `tag` element at `at` in the block `host`; returns its Yjs item. */
function plant(y: Y.Doc, f: Y.XmlFragment, [host, at]: [string, number], tag: string): string {
  const el = byId(f, host);
  if (el === undefined) throw new Error(`no block ${host}`);
  const fresh = new Y.XmlElement(tag);
  y.transact(() => {
    el.insert(at, [fresh]);
    fresh.setAttribute("blockId", `${tag}01`);
  });
  return itemOf(fresh);
}

function alive(_y: Y.Doc, f: Y.XmlFragment, item: string): boolean {
  const walk = (parent: Y.XmlFragment | Y.XmlElement): boolean => elements(parent).some((e) => itemOf(e) === item || walk(e));
  return walk(f);
}

function quote(id: string, kids: Json[]): JsonObject {
  return { type: "blockquote", attrs: { blockId: id }, content: kids };
}

/** [p1 "one", quote q1 [p2 "two", futureBlock], p3 "three"]; returns the unknown block's item. */
function quoted(): [Y.Doc, Y.XmlFragment, Doc, string] {
  const pg: Json = {
    type: "doc",
    content: [p("para000001", "one"), quote("quote00001", [p("para000002", "two")]), p("para000003", "three")],
  };
  const [y, f, doc] = load(pg);
  const item = plant(y, f, ["quote00001", 1], "futureBlock");
  return [y, f, doc, item];
}

function writeJson(_y: Y.Doc, f: Y.XmlFragment, v: Json): Doc {
  const doc = valid(v);
  write(f, doc);
  return doc;
}

const item = (n: number): Json => ({
  type: "listItem",
  attrs: { blockId: `item00000${n}` },
  content: [p(`para00000${n}`, `item ${n}`)],
});

function list3(): [Y.Doc, Y.XmlFragment, string] {
  const [y, f] = load({
    type: "doc",
    content: [{ type: "bulletList", attrs: { blockId: "list000001" }, content: [item(1), item(2), item(3)] }],
  });
  const fut = plant(y, f, ["item000002", 1], "futureBlock");
  return [y, f, fut];
}

function ops(_y: Y.Doc, f: Y.XmlFragment, v: Json): Res<Applied> {
  const parsed = parseOps(v);
  return attempt(() => apply(f, parsed));
}

function okOrPanic(r: Res<Applied>, msg: string): Applied {
  if (!r.ok) throw new Error(`${msg}${msg === "" ? "" : ": "}${r.err}`);
  return r.value;
}

function refused(y: Y.Doc, f: Y.XmlFragment, v: Json, holder: string): void {
  const before = state(y);
  const r = ops(y, f, json.clone(v));
  if (!r.ok && r.err.variant.code === "unread_content") {
    const wire = r.err.toJSON();
    const pair = [json.asStr(json.get(wire, "code")), json.asStr(json.get(wire, "block_id"))];
    check(
      pair[0] === "unread_content" && pair[1] === holder,
      () => `${JSON.stringify(pair)} vs ["unread_content","${holder}"]`,
    );
    const hint = r.err.hint();
    check(hint === "delete it by id or leave it in place", () => `hint ${hint}`);
  } else {
    throw new Error(`${json.stringify(v)}: ${r.ok ? `Ok(${JSON.stringify(r.value)})` : `Err(${errJson(r.err)})`}`);
  }
  check(stateEq(state(y), before), () => "a refused batch wrote");
}

function kidsOf(v: Json): Json[] {
  const c = json.isObject(v) ? json.get(v, "content") : undefined;
  return Array.isArray(c) ? c : [];
}

function contentOf(v: Json, i: number): Json {
  return kidsOf(v)[i] ?? null;
}

function bareElement(parent: Y.XmlFragment | Y.XmlElement, tag: string, id: string): Y.XmlElement {
  const el = new Y.XmlElement(tag);
  parent.push([el]);
  el.setAttribute("blockId", id);
  return el;
}

function barePage(build: (f: Y.XmlFragment) => void): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const f = y.getXmlFragment(FRAGMENT);
  y.transact(() => build(f));
  return [y, f];
}

export function registerTests(): void {
  describe("regress_holder", () => {
    test("a_whole_document_write_keeps_a_dropped_holder_reduced", () => {
      const [y, f, , itemId] = quoted();
      const before = readFull(f);
      writeJson(y, f, { type: "doc", content: [p("para000001", "one"), p("para000003", "three")] });
      check(alive(y, f, itemId), () => "the unknown block was deleted with its blockquote");
      const after = readFull(f);
      const q = after.doc.findBlock("quote00001");
      if (q === undefined) throw new Error("the holder is gone");
      check(q.plainText() === "", () => "its readable content went as written");
      check(after.doc.findBlock("para000002") === undefined, () => "para000002 still read");
      check(
        after.damage.elements === before.damage.elements,
        () => `the unread content still counts: ${after.damage.elements} vs ${before.damage.elements}`,
      );
      const t = tags(y, f);
      check(
        JSON.stringify(t) === JSON.stringify(["paragraph", "blockquote", "futureBlock", "paragraph"]),
        () => JSON.stringify(t),
      );
    });

    test("markdown_that_leaves_a_holder_out_keeps_it_reduced", () => {
      const [y, f, doc, itemId] = quoted();
      const text = md(doc);
      const cut = text
        .split("\n\n")
        .filter((b) => !b.includes("two") && !b.includes("quote00001"))
        .join("\n\n");
      const next = fromMarkdownOnto(doc, cut);
      check(next.findBlock("quote00001") === undefined, () => cut);
      write(f, next);
      check(alive(y, f, itemId), () => "the unknown block was deleted");
      const got = readY(f).findBlock("quote00001")?.plainText();
      check(got === "", () => `got ${String(got)}`);
    });

    test("a_retyped_holder_stays_and_its_new_type_gets_a_fresh_id", () => {
      const [y, f, , itemId] = quoted();
      const panel: Json = {
        type: "panel",
        attrs: { blockId: "quote00001", kind: "info" },
        content: [p("para000002", "two")],
      };
      writeJson(y, f, { type: "doc", content: [p("para000001", "one"), panel, p("para000003", "three")] });
      check(alive(y, f, itemId), () => "the unknown block was deleted");
      const after = readY(f);
      let ok = true;
      try {
        valid(after.toJson());
      } catch {
        ok = false;
      }
      check(ok, () => "the read validates");
      check(after.findBlock("quote00001")?.type === "blockquote", () => "the holder keeps its id");
      const pnl = after.blocks().find((b) => b.type === "panel");
      if (pnl === undefined) throw new Error("no panel");
      check(pnl.blockId() !== "quote00001", () => "the panel took the holder's id");
      check(pnl.plainText() === "two", () => pnl.plainText());
    });

    test("a_holder_moved_into_another_block_stays_where_it_was", () => {
      const [y, f] = load({
        type: "doc",
        content: [p("para000001", "one"), quote("quote00001", [p("para000002", "two")])],
      });
      const chip = plant(y, f, ["para000001", 1], "futureChip");
      const moved = quote("quote00001", [p("para000002", "two"), p("para000001", "one")]);
      writeJson(y, f, { type: "doc", content: [moved] });
      check(alive(y, f, chip), () => "the unknown inline element went with a moved paragraph");
      const after = readY(f);
      const b0 = after.blocks()[0];
      check(b0?.blockId() === "para000001", () => "the holder stays first, reduced");
      check(b0?.plainText() === "", () => `first block text ${String(b0?.plainText())}`);
      const copy = after.blocks()[1]?.content[1];
      const got = [copy?.plainText(), copy?.blockId() === "para000001"];
      check(JSON.stringify(got) === JSON.stringify(["one", false]), () => JSON.stringify(got));
    });

    test("reordering_items_keeps_the_holder_and_moves_the_others", () => {
      const [y, f, fut] = list3();
      const held = items(f).get("item000002");
      const v = readY(f).toJson();
      kidsOf(contentOf(v, 0)).reverse();
      const doc = writeJson(y, f, v);
      check(alive(y, f, fut), () => "the unknown block was deleted");
      check(tripleEq(items(f).get("item000002"), held), () => "the holder kept its Yjs element");
      checkDocEq(readY(f), doc, () => "nothing had to be reduced");
    });

    test("ops_refuse_to_retype_move_drop_or_reorder_a_holder", () => {
      {
        const [y, f] = quoted();
        const panel: Json = { type: "panel", attrs: { kind: "info" }, content: [p("newpara001", "x")] };
        refused(y, f, [{ op: "replace", block_id: "quote00001", blocks: [panel] }], "quote00001");
        const other = quote("quote00099", [p("newpara001", "x")]);
        refused(y, f, [{ op: "replace", block_id: "quote00001", blocks: [other] }], "quote00001");
      }
      const [y, f] = list3();
      plant(y, f, ["item000003", 1], "futureBlock");
      const doc = readY(f).toJson();
      const rev = json.clone(contentOf(doc, 0));
      kidsOf(rev).reverse();
      refused(y, f, [{ op: "replace", block_id: "list000001", blocks: [rev] }], "item000003");
      const short = json.clone(contentOf(doc, 0));
      const shortKids = kidsOf(short);
      const moved: Json = shortKids.length > 1 ? (shortKids.splice(1, 1)[0] as Json) : null;
      const elsewhere: Json = { type: "bulletList", content: [moved] };
      const batch: Json = [
        { op: "replace", block_id: "list000001", blocks: [json.clone(short)] },
        { op: "insert_after", block_id: "list000001", blocks: [elsewhere] },
      ];
      refused(y, f, batch, "item000002");
      refused(y, f, [{ op: "replace", block_id: "list000001", blocks: [short] }], "item000002");
    });

    test("ops_keep_unread_content_on_replace_and_remove_it_on_delete", () => {
      {
        const [y, f, , itemId] = quoted();
        okOrPanic(
          ops(y, f, [{ op: "replace", block_id: "quote00001", markdown: "> new words" }]),
          "a same-type replace is allowed",
        );
        check(alive(y, f, itemId), () => "a replace keeps the unread element");
        const q = readY(f).findBlock("quote00001")?.plainText();
        check(q === "new words", () => `got ${String(q)}`);
        okOrPanic(ops(y, f, [{ op: "delete", block_id: "quote00001" }]), "");
        check(!alive(y, f, itemId), () => "delete by id removes the block with everything inside");
      }
      const [y, f, fut] = list3();
      const held = items(f).get("item000002");
      const doc = readY(f).toJson();
      const rev = json.clone(contentOf(doc, 0));
      kidsOf(rev).reverse();
      okOrPanic(
        ops(y, f, [{ op: "replace", block_id: "list000001", blocks: [rev] }]),
        "one holder among readable items may stay put",
      );
      check(alive(y, f, fut), () => "the unknown block was deleted");
      check(tripleEq(items(f).get("item000002"), held), () => "the holder kept its Yjs element");
    });

    /** Replays one structural case with the documents dumped: `EBH_SEED=<seed> EBH_EDIT=<edit>`. */
    test("debug_seed", () => {
      const seed = process.env.EBH_SEED;
      if (seed !== undefined) {
        const e = process.env.EBH_EDIT;
        const edit = e !== undefined && /^\d+$/.test(e) ? Number(e) : 1;
        const s = /^\d+$/.test(seed) && BigInt(seed) < 1n << 64n ? BigInt(seed) : 0n;
        restructure.run(s, edit);
      }
    });

    test("saving_the_read_of_an_all_unread_page_changes_nothing", () => {
      const pages: [string, [Y.Doc, Y.XmlFragment]][] = [
        [
          "unknown blocks",
          barePage((f) => {
            bareElement(f, "futureBlock", "future0001");
            bareElement(f, "futureChart", "future0002");
          }),
        ],
        [
          "unreadable link cards",
          barePage((f) => {
            bareElement(f, "linkCard", "lcbad00001");
          }),
        ],
        [
          "a list of unknown blocks",
          barePage((f) => {
            const l = bareElement(f, "bulletList", "list000001");
            bareElement(l, "futureBlock", "future0001");
          }),
        ],
        [
          "too deep",
          barePage((f) => {
            let q = bareElement(f, "blockquote", "quote00000");
            for (let i = 1; i < 60; i++) q = bareElement(q, "blockquote", `quote${String(i).padStart(5, "0")}`);
          }),
        ],
      ];
      for (const [name, [y, f]] of pages) {
        let ok = true;
        try {
          valid(readY(f).toJson());
        } catch {
          ok = false;
        }
        check(ok, () => name);
        try {
          identical(y, f);
        } catch (e) {
          throw new Error(`${name}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
        }
      }
    });

    test("saving_the_read_of_a_page_whose_first_block_is_past_max_text_changes_nothing", () => {
      const big = "y".repeat(MAX_TEXT + 1);
      const [y, f] = barePage((frag) => {
        const para = bareElement(frag, "paragraph", "bigpara001");
        para.push([new Y.XmlText(big)]);
        bareElement(frag, "paragraph", "after00001");
      });
      const read = readFull(f);
      check(read.doc.findBlock("bigpara001") === undefined, () => "the read is a filler page");
      identical(y, f);
    });

    // Seed 3822835358718111228 (soak of 50c246ea): a JSON write of the ops' result put a paragraph past MAX_DEPTH.
    test("soak_seed_3822835358718111228_writes_nothing_past_max_depth", () => {
      unread.run(3_822_835_358_718_111_228n, 1);
    });
  });
}
