// Review-1 repros for deep pages (finding 2: content at or below the depth limit is kept by every write;
// finding 14: `read_y` and `repair` always return documents `validate` accepts).
import { describe, test } from "bun:test";
import * as Y from "yjs";
import { FRAGMENT, MAX_DEPTH, nodeFromJson, readFull, readY, repair, validate } from "../../index.ts";
import type { Json } from "../../json.ts";
import { write } from "./harness.ts";
import { bytesEq, check, keptCase, replaceFirst, stateVector } from "./mod.ts";
import { op, opOk, tags } from "./regress.ts";

function ypara(parent: Y.XmlFragment | Y.XmlElement, id: string, text: string): void {
  const p = new Y.XmlElement("paragraph");
  parent.push([p]);
  p.setAttribute("blockId", id);
  p.push([new Y.XmlText(text)]);
}

function push(parent: Y.XmlFragment | Y.XmlElement, tag: string, id: string): Y.XmlElement {
  const el = new Y.XmlElement(tag);
  parent.push([el]);
  el.setAttribute("blockId", id);
  return el;
}

const pad = (i: number, w: number): string => String(i).padStart(w, "0");

/** "top" paragraph, then `levels` nested bullet lists; the deepest item reads "deep text". */
function nestedLists(levels: number): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const f = y.getXmlFragment(FRAGMENT);
  y.transact(() => {
    ypara(f, "toppara001", "top");
    let list = push(f, "bulletList", "list000000");
    for (let i = 0; i < levels; i++) {
      const item = push(list, "listItem", `item${pad(i, 6)}`);
      const text = i + 1 === levels ? "deep text" : `level ${i}`;
      ypara(item, `para${pad(i, 6)}`, text);
      if (i + 1 < levels) list = push(item, "bulletList", `list${pad(i + 1, 6)}`);
    }
  });
  return [y, f];
}

/** "top" paragraph, then `levels` nested blockquotes around a "deep text" paragraph. */
function nestedQuotes(levels: number): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const f = y.getXmlFragment(FRAGMENT);
  y.transact(() => {
    ypara(f, "toppara001", "top");
    let q = push(f, "blockquote", "quote00000");
    for (let i = 1; i < levels; i++) q = push(q, "blockquote", `quote${pad(i, 5)}`);
    ypara(q, "deeppara01", "deep text");
  });
  return [y, f];
}

function editTopKeepsEverything(y: Y.Doc, f: Y.XmlFragment): void {
  const before: [string, number] = [f.toString(), tags(y, f).length];
  opOk(y, f, [{ op: "replace_text", block_id: "toppara001", find: "top", replace: "TOP" }]);
  const after: [string, number] = [f.toString(), tags(y, f).length];
  check(replaceFirst(after[0], "TOP", "top") === before[0], () => "an op elsewhere changed deep content");
  check(after[1] === before[1], () => `tags ${after[1]} vs ${before[1]}`);
  const sv = stateVector(y);
  const read = readY(f);
  write(f, read);
  check(bytesEq(stateVector(y), sv), () => "writing the read back changes nothing");
}

function validates(v: Json): string | undefined {
  try {
    validate(v);
    return undefined;
  } catch (e) {
    return String(e);
  }
}

/** Deep states for the y-tiptap check: an edit next to and inside deep nesting. */
export function interopStates(): [string, Json][] {
  const out: [string, Json][] = [];
  for (const levels of [22, 30]) {
    const [y, f] = nestedLists(levels);
    op(y, f, [{ op: "replace_text", block_id: "para000010", find: "level", replace: "L" }]);
    out.push([`deep_lists_${levels}`, keptCase(y, f, levels <= 22)]);
  }
  for (const levels of [45, 50]) {
    const [y, f] = nestedQuotes(levels);
    op(y, f, [{ op: "replace_text", block_id: "toppara001", find: "top", replace: "TOP" }]);
    out.push([`deep_quotes_${levels}`, keptCase(y, f, levels <= 45)]);
  }
  return out;
}

export function registerTests(): void {
  describe("regress_deep", () => {
    test("r3_ops_elsewhere_keep_nested_lists_below_the_limit", () => {
      for (const levels of [20, 23, 24, 25, 30]) {
        const [y, f] = nestedLists(levels);
        check(validates(readY(f).toJson()) === undefined, () => `r1: read_y of ${levels} lists validates`);
        editTopKeepsEverything(y, f);
      }
    });

    test("r17_ops_elsewhere_keep_quotes_below_the_limit", () => {
      for (const levels of [45, 46, 47, 48, 50, 60]) {
        const [y, f] = nestedQuotes(levels);
        const read = readFull(f);
        const bad = validates(read.doc.toJson());
        check(bad === undefined, () => `${levels}: Some(${bad})`);
        check((read.damage.unreadable.size === 0) === (levels < MAX_DEPTH - 2), () => `${levels}: too deep is reported`);
        editTopKeepsEverything(y, f);
      }
    });

    test("r3b_write_of_the_read_keeps_deep_content", () => {
      const [, f] = nestedLists(30);
      const before = f.toString();
      const d = readY(f);
      write(f, d);
      check(f.toString() === before, () => "the write changed deep content");
    });

    test("an_edit_at_the_deepest_readable_level_keeps_what_is_below", () => {
      const [y, f] = nestedLists(30);
      const read = readY(f);
      let id: string | undefined;
      for (let i = 29; i >= 0; i--) {
        const c = `para${pad(i, 6)}`;
        if (read.findBlock(c) !== undefined) {
          id = c;
          break;
        }
      }
      if (id === undefined) throw new Error("no readable paragraph");
      const before = f.toString();
      opOk(y, f, [{ op: "replace_text", block_id: id, find: "level", replace: "LEVEL" }]);
      check(replaceFirst(f.toString(), "LEVEL", "level") === before, () => "content below changed");
    });

    test("r2_repair_of_deep_trees_validates", () => {
      const cases: [number, string][] = [
        [60, "blockquote"],
        [47, "blockquote"],
        [46, "panel"],
        [60, "bulletList"],
      ];
      for (const [levels, kind] of cases) {
        let node: Json = { type: "paragraph", content: [{ type: "text", text: "deep" }] };
        for (let i = 0; i < levels; i++) {
          node =
            kind === "bulletList"
              ? { type: "bulletList", content: [{ type: "listItem", content: [node] }] }
              : { type: kind, content: [node] };
        }
        const cols: Json = { type: "columns", content: [{ type: "column", content: [node] }] };
        for (const root of [
          { type: "doc", content: [node] },
          { type: "doc", content: [cols] },
        ] as Json[]) {
          const n = nodeFromJson(root);
          const d = repair(n);
          const bad = validates(d.toJson());
          check(bad === undefined, () => `${levels} ${kind}: Some(${bad})`);
        }
      }
    });
  });
}
