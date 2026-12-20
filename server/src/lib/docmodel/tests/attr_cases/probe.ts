// Hostile Yjs values written directly: CSS in `textAlign` and column width, quotes in code language and panel kind.
// The probe also includes huge spans and prototype-key elements.
import { expect, test } from "bun:test";
import * as Y from "yjs";
import { z } from "zod";
import {
  BlockOp,
  FRAGMENT,
  HtmlOpts,
  MarkdownOpts,
  applyOps,
  readFull,
  renderHtml,
  renderMarkdown,
  toHtml,
  toMarkdown,
  validate,
  writeY,
} from "../../index.ts";
import type { Json } from "../../index.ts";
import * as json from "../../json.ts";
import { fromUtf8 } from "../../rs.ts";

type Parent = Y.XmlFragment | Y.XmlElement;

/** A JSON value as yrs `Any::from_json` stores it (a whole float is a number like any other in Yjs). */
function any(v: Json): unknown {
  if (v instanceof json.JsonFloat) return v.value;
  if (Array.isArray(v)) return v.map(any);
  if (json.isObject(v)) {
    const o: Record<string, unknown> = {};
    for (const [k, x] of json.entries(v)) o[k] = any(x);
    return o;
  }
  return v;
}

function el(parent: Parent, tag: string, attrs: readonly [string, Json][]): Y.XmlElement {
  const e = new Y.XmlElement(tag);
  parent.push([e]);
  for (const [k, v] of attrs) e.setAttribute(k, any(v) as string);
  return e;
}

function para(parent: Parent, attrs: readonly [string, Json][], text: string): Y.XmlElement {
  const p = el(parent, "paragraph", attrs);
  p.push([new Y.XmlText(text)]);
  return p;
}

function probePage(): Y.Doc {
  const y = new Y.Doc();
  const frag = y.getXmlFragment(FRAGMENT);
  y.transact(() => {
    para(
      frag,
      [
        ["blockId", "pprobe0001"],
        ["textAlign", "left;position:fixed;top:0"],
      ],
      "a",
    );
    const cols = el(frag, "columns", [["blockId", "cprobe0001"]]);
    const c1 = el(cols, "column", [["width", "calc(100%);background:url(javascript:x)"]]);
    para(c1, [], "b");
    const c2 = el(cols, "column", [["width", 50]]);
    para(c2, [], "b2");
    const code = el(frag, "codeBlock", [
      ["blockId", "kprobe0001"],
      ["language", 'js" onload="alert(1)'],
    ]);
    code.push([new Y.XmlText("x")]);
    const panel = el(frag, "panel", [
      ["blockId", "nprobe0001"],
      ["kind", 'info" onmouseover="alert(1)'],
    ]);
    para(panel, [], "c");
    const table = el(frag, "table", [["blockId", "tprobe0001"]]);
    const row = el(table, "tableRow", []);
    const spans: [string, Json][] = [
      ["colspan", 99_999_999],
      ["rowspan", 70_000],
      ["colwidth", [99_999]],
    ];
    const cell = el(row, "tableCell", spans);
    para(cell, [], "d");
    const img: [string, Json][] = [
      ["blockId", "iprobe0001"],
      ["width", "999px;position:fixed"],
      ["naturalWidth", 99_999],
    ];
    el(frag, "image", img);
    const c = el(frag, "constructor", [
      ["blockId", "uprobe0001"],
      ["style", "position:fixed"],
    ]);
    para(c, [], "hidden one");
    el(frag, "__proto__", [["blockId", "uprobe0002"]]);
    const p = para(frag, [["blockId", "pprobe0002"]], "e ");
    el(p, "__proto__", [["class", "evil"]]);
  });
  return y;
}

const PAYLOAD: readonly string[] = [
  "position",
  "javascript",
  "onload",
  "onmouseover",
  "calc(",
  "99999999",
  "constructor",
  "__proto__",
  "hidden one",
];

/** A page whose only damage is a fixed attr: the raw CSS stays stored in Yjs, the read shows the fixed value. */
function fixedPage(css: string): [Y.Doc, Y.XmlFragment, Y.XmlElement] {
  const y = new Y.Doc();
  const frag = y.getXmlFragment(FRAGMENT);
  let p: Y.XmlElement | undefined;
  y.transact(() => {
    p = para(
      frag,
      [
        ["blockId", "pfixed0001"],
        ["textAlign", css],
      ],
      "hello",
    );
    para(frag, [["blockId", "pother0001"]], "other");
  });
  return [y, frag, p as Y.XmlElement];
}

const CSS = "left; position: fixed; background-image: url(https://evil.example/x)";

function ops(v: Json): BlockOp[] {
  return z.array(z.custom<Json>()).parse(v).map((x) => BlockOp.fromJson(x));
}

export function tests(): void {
  test("reviewer_probe_is_reset_counted_and_never_rendered", () => {
    const y = probePage();
    const frag = y.getXmlFragment(FRAGMENT);
    const read = readFull(frag);
    const attr = (id: string, k: string): Json | undefined => {
      const b = read.doc.findBlock(id);
      const v = b === undefined ? undefined : json.get(b.attrs, k);
      return v === undefined ? undefined : json.clone(v);
    };
    expect(attr("pprobe0001", "textAlign")).toBeNull();
    expect(attr("kprobe0001", "language")).toBeNull();
    expect(attr("nprobe0001", "kind")).toBe("info");
    expect([attr("iprobe0001", "width"), attr("iprobe0001", "naturalWidth")]).toEqual([null, 20000]);
    const t = read.doc.findBlock("tprobe0001");
    const cell = t === undefined ? {} : (t.content[0]?.content[0]?.attrs ?? {});
    expect(
      json.eq(json.get(cell, "colspan"), 1000) &&
        json.eq(json.get(cell, "rowspan"), 65534) &&
        json.eq(json.get(cell, "colwidth"), null),
      json.stringify(cell),
    ).toBe(true);
    const cb = read.doc.findBlock("cprobe0001");
    const col = cb === undefined ? undefined : json.get(cb.content[0]?.attrs ?? {}, "width");
    expect(col).toBeNull();
    const d = read.damage;
    expect([d.attrsReset, d.nulRemoved, d.elements, d.unknown.length], JSON.stringify(d)).toEqual([9, 0, 3, 3]);
    const reasons: [string, string][] = [
      ["pprobe0001", "attr `textAlign` reset"],
      ["cprobe0001", "attr `width` reset"],
      ["kprobe0001", "attr `language` reset"],
      ["nprobe0001", "attr `kind` reset"],
      ["tprobe0001", "attr `colspan` clamped"],
      ["iprobe0001", "attr `width` reset"],
    ];
    for (const [id, why] of reasons) {
      expect(d.attrFixes.get(id), `${id}: ${JSON.stringify(d)}`).toBe(why);
      expect(d.lossy.has(id), `${id}: a fixed attr is no holder (writes diff against the read)`).toBe(false);
    }
    expect(d.lossy.get("pprobe0002"), JSON.stringify(d)).toBe("unknown `__proto__` element");
    let same = false;
    try {
      same = validate(read.doc.toJson()).eq(read.doc);
    } catch {
      same = false;
    }
    expect(same).toBe(true);
    const opts: HtmlOpts = { ...HtmlOpts.default(), anchors: true, standalone: false };
    const outputs = [
      toHtml(read.doc, opts),
      renderHtml(frag, opts),
      renderMarkdown(frag, MarkdownOpts.default()),
    ];
    for (const out of outputs) {
      const hit = PAYLOAD.find((p) => out.includes(p));
      expect(hit, `${hit} reached the output:\n${out}`).toBeUndefined();
    }
  });

  /**
   * A fixed attr is report-only. The read is not cut and has no lossy, unreadable or unknown content.
   * Every block operation succeeds. `replace_text` keeps the stored value, which is not rendered.
   */
  test("a_block_with_a_fixed_attr_stays_editable", () => {
    const [y, frag, p] = fixedPage(CSS);
    const read = readFull(frag);
    expect(
      !read.wasCut() && read.damage.lossy.size === 0 && read.damage.unreadable.size === 0,
      JSON.stringify(read.damage),
    ).toBe(true);
    expect(
      read.damage.unknown.length === 0 && read.damage.attrFixes.has("pfixed0001"),
      JSON.stringify(read.damage),
    ).toBe(true);
    const edit: Json = [{ op: "replace_text", block_id: "pfixed0001", find: "hello", replace: "bye" }];
    try {
      y.transact(() => applyOps(frag, ops(edit)));
    } catch (e) {
      throw new Error(`a fixed attr must not block: ${String(e)}`, { cause: e });
    }
    expect(readFull(frag).doc.blocks()[0]?.plainText()).toBe("bye");
    expect(p.getAttribute("textAlign") as unknown, "kept as stored").toBe(CSS);
    const html = renderHtml(frag, HtmlOpts.default());
    expect(!html.includes("position") && !html.includes("url("), html).toBe(true);
    const batches: Json[] = [
      [{ op: "set_attrs", block_id: "pfixed0001", attrs: { indent: 1 } }],
      [{ op: "insert_after", block_id: "pfixed0001", markdown: "next to it" }],
      [{ op: "replace", block_id: "pfixed0001", markdown: "replaced" }],
      [{ op: "delete", block_id: "pfixed0001" }],
    ];
    for (const batch of batches) {
      const [y2, frag2] = fixedPage(CSS);
      try {
        y2.transact(() => applyOps(frag2, ops(json.clone(batch))));
      } catch (e) {
        throw new Error(`${json.stringify(batch)}: ${String(e)}`, { cause: e });
      }
    }
  });

  /**
   * Copies to new documents use the read, not the raw fixed value.
   * Templates, restore-as-new and exports also use the read in JSON, Yjs state and every format.
   */
  test("a_copy_carries_the_fixed_value_never_the_raw_one", () => {
    const [, frag] = fixedPage(CSS);
    const read = readFull(frag);
    const text = json.stringify(read.doc.toJson());
    expect(!text.includes("position") && !text.includes("evil"), text).toBe(true);
    const copy = new Y.Doc();
    const cfrag = copy.getXmlFragment(FRAGMENT);
    copy.transact(() => writeY(cfrag, read.doc));
    const state = json.stringify(readFull(cfrag).doc.toJson());
    expect(state.includes("position"), state).toBe(false);
    const raw = fromUtf8(Y.encodeStateAsUpdate(copy));
    expect(
      !raw.includes("position: fixed") && !raw.includes("evil.example"),
      "the raw value never reaches a copy",
    ).toBe(true);
    const md = toMarkdown(read.doc);
    const html = toHtml(read.doc, HtmlOpts.default());
    expect(!md.includes("position") && !html.includes("position"), `${md}\n${html}`).toBe(true);
  });
}
