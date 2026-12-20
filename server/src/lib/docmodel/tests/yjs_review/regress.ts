// Review-1 repros for nested lists, list items and columns (finding 1) and big integers (finding 6).
import { describe, test } from "bun:test";
import * as Y from "yjs";
import { z } from "zod";
import {
  type Applied,
  BlockOp,
  type Doc,
  FRAGMENT,
  MarkdownOpts,
  applyToDoc,
  fromMarkdownOnto,
  readY,
  toMarkdownWith,
  validate,
} from "../../index.ts";
import * as json from "../../json.ts";
import type { Json, JsonObject } from "../../json.ts";
import { UUID } from "./generate.ts";
import { apply, diff, items, itemsEq, write } from "./harness.ts";
import {
  type Res,
  attempt,
  check,
  checkDocEq,
  elements,
  errJson,
  interopCase,
  replaceFirst,
  stateVector,
} from "./mod.ts";
import * as regressDeep from "./regress_deep.ts";

export function p(id: string, t: string): JsonObject {
  return { type: "paragraph", attrs: { blockId: id }, content: [{ type: "text", text: t }] };
}

/** `validate(..).unwrap_or_else(|e| panic!("{e}"))`. */
export function valid(v: Json): Doc {
  return validate(v);
}

export function load(page: Json): [Y.Doc, Y.XmlFragment, Doc] {
  const doc = valid(page);
  const y = new Y.Doc();
  const f = y.getXmlFragment(FRAGMENT);
  write(f, doc);
  const read = readY(f);
  checkDocEq(read, doc, () => "the page reads back as written");
  return [y, f, read];
}

/** Parses a JSON array of ops (panics on a bad shape). */
export function parseOps(v: Json): BlockOp[] {
  return z
    .array(z.unknown())
    .parse(v)
    .map((o) => BlockOp.fromJson(o as Json));
}

function validates(d: Doc): string | undefined {
  try {
    validate(d.toJson());
    return undefined;
  } catch (e) {
    return String(e);
  }
}

/** Runs `ops` through Yjs and through the model; both must agree, and the Yjs read must equal the model. */
export function op(_y: Y.Doc, f: Y.XmlFragment, v: Json): Res<Applied> {
  const ops = parseOps(v);
  const before = readY(f);
  const model = attempt(() => applyToDoc(before, new Map(), ops));
  const real = attempt(() => apply(f, ops));
  const after = readY(f);
  if (model.ok) {
    const want = model.value[0];
    checkDocEq(after, want, () => diff(want, after));
  } else {
    checkDocEq(after, before, () => "a refused batch changed the read");
  }
  const bad = validates(after);
  check(bad === undefined, () => `Some(${bad})`);
  const same =
    model.ok && real.ok
      ? model.value[1].eq(real.value)
      : !model.ok && !real.ok
        ? json.eq(errOf(model.err), errOf(real.err))
        : false;
  check(same, () => {
    const m = model.ok ? `Ok(${JSON.stringify(model.value[1])})` : `Err(${errJson(model.err)})`;
    const r = real.ok ? `Ok(${JSON.stringify(real.value)})` : `Err(${errJson(real.err)})`;
    return `left ${m}\nright ${r}`;
  });
  return real;
}

function errOf(e: { toJSON(): JsonObject }): Json {
  return e.toJSON();
}

/** `op(..).unwrap_or_else(|e| panic!("{e}"))`. */
export function opOk(y: Y.Doc, f: Y.XmlFragment, v: Json): Applied {
  const r = op(y, f, v);
  if (!r.ok) throw new Error(String(r.err));
  return r.value;
}

/** The tags of every element at any depth, in document order. */
export function tags(_y: Y.Doc, f: Y.XmlFragment): string[] {
  const out: string[] = [];
  const walk = (parent: Y.XmlFragment | Y.XmlElement): void => {
    for (const e of elements(parent)) {
      out.push(e.nodeName);
      walk(e);
    }
  };
  walk(f);
  return out;
}

function count(y: Y.Doc, f: Y.XmlFragment, tag: string): number {
  return tags(y, f).filter((t) => t === tag).length;
}

function item(id: string, para: Json, more: Json[]): JsonObject {
  return { type: "listItem", attrs: { blockId: id }, content: [para, ...more] };
}

function list(id: string, entries: Json[]): JsonObject {
  return { type: "bulletList", attrs: { blockId: id }, content: entries };
}

/** before, [parent item [nested list of `n` items]], after (`zz_review2/5`). */
export function nested(n: number): JsonObject {
  const kids: Json[] = [];
  for (let i = 0; i < n; i++) kids.push(item(`item00000${i + 2}`, p(`para00000${i + 2}`, `child ${i}`), []));
  return {
    type: "doc",
    content: [
      p("before0001", "before"),
      list("list000001", [item("item000001", p("para000001", "parent item"), [list("list000002", kids)])]),
      p("after00001", "after"),
    ],
  };
}

export function columns(): JsonObject {
  return {
    type: "doc",
    content: [
      {
        type: "columns",
        attrs: { blockId: "cols000001" },
        content: [
          { type: "column", content: [p("left000001", "left")] },
          { type: "column", content: [p("right00001", "right")] },
        ],
      },
    ],
  };
}

function eq<T>(got: T, want: T, msg: string): void {
  check(JSON.stringify(got) === JSON.stringify(want), () => `${msg}\nleft  ${JSON.stringify(got)}\nright ${JSON.stringify(want)}`);
}

/** Yjs states from the review cases, for the y-tiptap check (`y_tiptap_accepts_every_generated_state`). */
export function interopStates(): [string, Json][] {
  const out: [string, Json][] = [];
  const add = (name: string, page: Json, ops: Json): void => {
    const [y, f] = load(page);
    if (ops !== null) op(y, f, ops);
    out.push([name, interopCase(y, f)]);
  };
  add("columns_after_edit", columns(), [
    { op: "replace_text", block_id: "left000001", find: "left", replace: "LEFT" },
  ]);
  add("replace_item_first_para", nested(2), [
    { op: "replace", block_id: "para000001", blocks: [p("newpara001", "v2")] },
  ]);
  add("nested_dup", nested(2), [{ op: "replace_text", block_id: "para000001", find: "parent", replace: "Parent" }]);
  add("delete_nested", nested(2), [{ op: "delete", block_id: "list000002" }]);
  const big: Json = {
    type: "doc",
    content: [{ type: "file", attrs: { blockId: "file000001", blobId: UUID, size: 9_007_199_254_740_991 } }],
  };
  add("bigint_size", big, null);
  out.push(...regressDeep.interopStates());
  return out;
}

const refused = (v: Json): boolean => {
  try {
    validate(v);
    return false;
  } catch {
    return true;
  }
};

const file = (size: Json): Json => ({
  type: "doc",
  content: [{ type: "file", attrs: { blockId: "file000001", blobId: UUID, name: "big.bin", size } }],
});

export function registerTests(): void {
  describe("regress", () => {
    test("r10_edit_in_nested_item_keeps_one_nested_list", () => {
      const [y, f] = load(nested(1));
      const before = items(f);
      opOk(y, f, [{ op: "replace_text", block_id: "para000002", find: "child", replace: "CHILD" }]);
      eq(count(y, f, "bulletList"), 2, "nested list duplicated in Yjs");
      check(itemsEq(items(f), before), () => "every element keeps its Yjs item");
    });

    test("r10b_markdown_write_back_of_nested_item_keeps_one_nested_list", () => {
      const [y, f, doc] = load(nested(1));
      const md = toMarkdownWith(doc, { ...MarkdownOpts.default(), blockIds: true });
      const next = fromMarkdownOnto(doc, md.replaceAll("child 0", "child 0 edited"));
      write(f, next);
      checkDocEq(readY(f), next, () => "read after the write");
      eq(count(y, f, "bulletList"), 2, "nested list duplicated in Yjs");
    });

    test("r10c_parent_item_edit_keeps_two_item_nested_list", () => {
      const [y, f] = load(nested(2));
      const before = items(f);
      opOk(y, f, [{ op: "replace_text", block_id: "para000001", find: "parent", replace: "Parent" }]);
      eq(count(y, f, "bulletList"), 2, "bulletList count");
      check(itemsEq(items(f), before), () => "items changed");
    });

    test("r11_edit_inside_columns_keeps_two_columns", () => {
      const [y, f] = load(columns());
      opOk(y, f, [{ op: "replace_text", block_id: "left000001", find: "left", replace: "LEFT" }]);
      eq(count(y, f, "column"), 2, "columns element now holds more columns");
    });

    test("r12_edit_in_item_keeps_its_blockquote", () => {
      const quote: Json = { type: "blockquote", attrs: { blockId: "quote00001" }, content: [p("qpara00001", "quoted")] };
      const [y, f] = load({
        type: "doc",
        content: [list("list000001", [item("item000001", p("para000001", "item text"), [quote])])],
      });
      const before = items(f);
      opOk(y, f, [{ op: "replace_text", block_id: "para000001", find: "item", replace: "ITEM" }]);
      eq(count(y, f, "blockquote"), 1, "blockquote count");
      check(itemsEq(items(f), before), () => "items changed");
    });

    test("replacing_an_items_first_paragraph_keeps_the_item_valid", () => {
      const [y, f] = load(nested(2));
      opOk(y, f, [{ op: "replace", block_id: "para000001", blocks: [p("newpara001", "parent item v2")] }]);
      const got = tags(y, f);
      eq(got.slice(0, 5), ["paragraph", "bulletList", "listItem", "paragraph", "bulletList"], JSON.stringify(got));
    });

    test("deleting_a_nested_list_removes_it", () => {
      const [y, f] = load(nested(2));
      opOk(y, f, [{ op: "delete", block_id: "list000002" }]);
      eq(count(y, f, "bulletList"), 1, "bulletList count");
      check(readY(f).findBlock("list000002") === undefined, () => "list000002 still read");
    });

    test("unsafe_integers_are_refused_and_safe_ones_round_trip", () => {
      // 2^53+1 has no JS number: the literal reads as 2^53, which the next line refuses too.
      check(refused(file(2 ** 53)), () => "2^53+1 is not a JS safe integer");
      check(refused(file(9_007_199_254_740_992)), () => "2^53 is not a JS safe integer");
      const [, f, doc] = load(file(9_007_199_254_740_991));
      const first = doc.blocks()[0];
      check(
        first !== undefined && json.eq(json.get(first.attrs, "size"), 9_007_199_254_740_991),
        () => `size ${JSON.stringify(first?.attrs)}`,
      );
      check(f.toString().includes("9007199254740991"), () => f.toString());
    });

    /**
     * Astral edits by id (`replace_text`, replace) preserve the requested text on UTF-16 and byte-offset pages.
     * They produce no U+FFFD, and replaying the update on a UTF-16 peer preserves surrogate pairs.
     * Yjs uses UTF-16 offsets. The byte-offset run sends no byte offsets to Yjs, so both runs use the same path.
     */
    test("astral_ops_never_split_a_surrogate_pair", () => {
      const cases: [string, string, string][] = [
        ["a😀b", "😀", "😁"],
        ["🇺🇸 flag", "🇺🇸", "🇺🇦"],
        ["𠀀𠀁", "𠀁", "𠀂"],
        ["ok 👍🏻", "🏻", "🏿"],
      ];
      for (const c of cases) {
        for (const utf16 of [true, false]) {
          const [text, find, withText] = c;
          for (const by of ["replace_text", "replace"]) {
            const y = new Y.Doc();
            const f = y.getXmlFragment(FRAGMENT);
            const doc = valid({ type: "doc", content: [p("astralp01x", text)] });
            write(f, doc);
            const sv = stateVector(y);
            const before = Y.encodeStateAsUpdate(y);
            const want = replaceFirst(text, find, withText);
            const ops: Json =
              by === "replace_text"
                ? [{ op: "replace_text", block_id: "astralp01x", find, replace: withText }]
                : [{ op: "replace", block_id: "astralp01x", markdown: want }];
            const r = attempt(() => apply(f, parseOps(ops)));
            if (!r.ok) throw new Error(`${text} ${by}: ${r.err}`);
            const stored = f.toString();
            check(
              stored.includes(want) && !stored.includes("\u{fffd}"),
              () => `${text} ${by} utf16=${utf16}: ${stored}`,
            );
            const peer = new Y.Doc();
            const pf = peer.getXmlFragment(FRAGMENT);
            const delta = Y.encodeStateAsUpdate(y, sv);
            for (const u of [before, delta]) Y.applyUpdate(peer, u);
            const mine = readY(f);
            const theirs = readY(pf);
            checkDocEq(theirs, mine, () => `${text} ${by} utf16=${utf16}: the peer reads otherwise`);
          }
        }
      }
    });
  });
}
