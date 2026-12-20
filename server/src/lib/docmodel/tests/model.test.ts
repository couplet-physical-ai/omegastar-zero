// The editor's every-node fixture through validate, Yjs write/read, text, outline and refs; schema drift.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as Y from "yjs";
import {
  type Doc,
  FRAGMENT,
  type Node,
  SchemaErrorCode,
  docSchema,
  ensureBlockIds,
  nodeFromJson,
  outline,
  readY,
  refs,
  repair,
  schemaError,
  schemaVersion,
  toText,
  validate,
  writeY,
} from "../index.ts";
import * as json from "../json.ts";
import type { Json, JsonObject } from "../json.ts";
import type { SchemaError } from "../model.ts";

const FIXTURE = readFileSync(
  new URL("../../../../../contract/docs/schema/fixtures/every-node.json", import.meta.url),
  "utf8",
);

function fixture(): Doc {
  let value: Json;
  try {
    value = json.parse(FIXTURE);
  } catch (e) {
    throw new Error(`fixture: ${String(e)}`, { cause: e });
  }
  try {
    return validate(value);
  } catch (e) {
    throw new Error(`fixture must validate: ${String(e)}`, { cause: e });
  }
}

function roundtripY(doc: Doc): Doc {
  const y = new Y.Doc();
  const frag = y.getXmlFragment(FRAGMENT);
  y.transact(() => writeY(frag, doc));
  return readY(frag);
}

/** `format!("{:?}", item.id())` of each top-level item. */
function topIds(frag: Y.XmlFragment): string[] {
  const out: string[] = [];
  for (let i = 0; i < frag.length; i++) {
    const n = frag.get(i) as Y.XmlElement | Y.XmlText | undefined;
  // oxlint-disable-next-line no-underscore-dangle -- yjs internal: the type's own item id is only reachable through _item
    const item = n?._item;
    if (item != null) out.push(`<${item.id.client}#${item.id.clock}>`);
  }
  return out;
}

const sorted = (x: Iterable<string>): string[] => [...x].toSorted(json.cmpStr);

const bad = (v: Json): SchemaErrorCode | undefined => {
  try {
    validate(v);
    return undefined;
  } catch (e) {
    return (e as SchemaError).code;
  }
};

describe("tests", () => {
  test("fixture_validates_and_is_a_fixed_point", () => {
    const doc = fixture();
    const again = validate(doc.toJson());
    expect(doc.eq(again)).toBe(true);
  });

  test("fixture_survives_yjs_exactly", () => {
    const doc = fixture();
    expect(roundtripY(doc).eq(doc)).toBe(true);
  });

  test("fixture_covers_every_node_and_mark", () => {
    const nodes = new Set<string>();
    const marks = new Set<string>();
    const walk = (n: Node): void => {
      nodes.add(n.type);
      for (const m of n.marks) marks.add(m.type);
      for (const c of n.content) walk(c);
    };
    walk(fixture().root());
    const s = docSchema();
    expect(sorted(nodes)).toEqual(sorted(s.nodeNames()));
    expect(sorted(marks)).toEqual(sorted(s.markNames()));
  });

  test("schema_drift_is_caught", () => {
    const s = docSchema();
    expect(schemaError()).toBeUndefined();
    expect(s.fragment).toBe(FRAGMENT);
    expect(schemaVersion(), "schema version changed: update the docmodel mirror tables and this test").toBe(1);
    const names = s.nodeNames();
    const expected = [
      "doc",
      "paragraph",
      "heading",
      "bulletList",
      "orderedList",
      "listItem",
      "taskList",
      "taskItem",
      "decisionList",
      "decisionItem",
      "blockquote",
      "codeBlock",
      "horizontalRule",
      "table",
      "tableRow",
      "tableHeader",
      "tableCell",
      "image",
      "file",
      "embed",
      "linkCard",
      "panel",
      "expand",
      "columns",
      "column",
      "toc",
      "childPages",
      "include",
      "mathBlock",
      "diagram",
      "text",
      "hardBreak",
      "pageLink",
      "entityLink",
      "mention",
      "date",
      "status",
      "emoji",
      "math",
    ];
    expect(names, "schema.json nodes changed: the Rust tables (text, markdown, html) must follow").toEqual(expected);
    const expectedMarks = [
      "link",
      "bold",
      "italic",
      "underline",
      "strike",
      "code",
      "textColor",
      "highlight",
      "subscript",
      "superscript",
    ];
    expect(s.markNames()).toEqual(expectedMarks);
  });

  test("validate_refuses_and_sanitizes", () => {
    expect(bad({ type: "doc", content: [{ type: "blink" }] })).toBe(SchemaErrorCode.UnknownNode);
    expect(bad({ type: "doc", content: [{ type: "paragraph", attrs: { onclick: "x" } }] })).toBe(
      SchemaErrorCode.UnknownAttr,
    );
    expect(bad({ type: "doc", content: [{ type: "heading", attrs: { level: 7 } }] })).toBe(SchemaErrorCode.BadAttr);
    expect(bad({ type: "doc", content: [] })).toBe(SchemaErrorCode.BadContent);
    expect(bad({ type: "doc", content: [{ type: "text", text: "loose" }] })).toBe(SchemaErrorCode.BadContent);
    expect(
      bad({
        type: "doc",
        content: [{ type: "embed", attrs: { url: "https://evil.example/x", provider: "youtube" } }],
      }),
    ).toBe(SchemaErrorCode.MissingAttr);
    const linked: Json = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }] }],
        },
      ],
    };
    const doc = validate(linked);
    expect(doc.blocks()[0]?.content[0]?.marks.length, "unsafe link dropped, text kept").toBe(0);
    let deep: Json = { type: "paragraph" };
    for (let i = 0; i < 60; i++) deep = { type: "blockquote", content: [deep] };
    expect(bad({ type: "doc", content: [deep] })).toBe(SchemaErrorCode.TooDeep);
  });

  test("validate_fills_and_dedupes_block_ids", () => {
    const doc = validate({
      type: "doc",
      content: [
        { type: "paragraph", attrs: { blockId: "same-id-1" } },
        { type: "paragraph", attrs: { blockId: "same-id-1" } },
        { type: "paragraph" },
      ],
    });
    const ids = doc
      .blocks()
      .map((b) => b.blockId())
      .filter((x): x is string => x !== undefined);
    expect(ids.length).toBe(3);
    expect(ids[0]).toBe("same-id-1");
    expect(ids[1]).not.toBe("same-id-1");
    expect(ids[1]).not.toBe(ids[2]);
  });

  test("text_outline_refs", () => {
    const doc = fixture();
    const text = toText(doc);
    expect(text.startsWith("Every node\n"), text).toBe(true);
    const o = outline(doc);
    expect(o[0]?.text).toBe("Every node");
    expect(o[0]?.id).toBe("h1aaaaaaaa");
    const r = refs(doc);
    expect(r.pageIds.some((p) => p === "019a8f2e-7c1d-7a3b-9c2e-0123456789ab")).toBe(true);
    expect(r.links.some((l) => l === "https://example.com/x?y=1")).toBe(true);
    expect(r.mentions).not.toEqual([]);
  });

  test("write_y_keeps_unchanged_blocks_in_place", () => {
    const doc = fixture();
    const y = new Y.Doc();
    const frag = y.getXmlFragment(FRAGMENT);
    y.transact(() => writeY(frag, doc));
    const idsBefore = topIds(frag);
    const value = doc.toJson();
    const block = (value.content as Json[])[1] as JsonObject;
    ((block.content as Json[])[0] as JsonObject).text = "changed ";
    const changed = validate(value);
    y.transact(() => writeY(frag, changed));
    const idsAfter = topIds(frag);
    expect(idsBefore.length).toBe(idsAfter.length);
    const same = idsBefore.filter((a, i) => a === idsAfter[i]).length;
    expect(same, "the edited block is updated in place; every top-level item is kept").toBe(idsBefore.length);
    expect(readY(frag).eq(changed)).toBe(true);
  });

  test("read_y_survives_foreign_content_and_derives_stable_ids", () => {
    const y = new Y.Doc();
    const frag = y.getXmlFragment(FRAGMENT);
    y.transact(() => {
      const p = new Y.XmlElement("paragraph");
      frag.push([p]);
      p.setAttribute("indent", "not-a-number");
      p.push([new Y.XmlText("hello")]);
      const alien = new Y.XmlElement("futureWidget");
      frag.push([alien]);
      alien.push([new Y.XmlElement("paragraph")]);
      frag.push([new Y.XmlText("stray text")]);
    });
    const first = readY(frag);
    const second = readY(frag);
    expect(first.eq(second), "ids derived from Yjs items are stable").toBe(true);
    expect(json.eq(json.get(first.blocks()[0]?.attrs ?? {}, "indent"), 0)).toBe(true);
    expect(() => validate(first.toJson())).not.toThrow();
    let n = 0;
    y.transact(() => {
      n = ensureBlockIds(frag);
    });
    expect(n >= 2).toBe(true);
    expect(readY(frag).blocks()[0]?.blockId()).toBe(first.blocks()[0]?.blockId() as string);
  });

  test("repaired_docs_always_validate", () => {
    const raw: Json = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "hi " },
            { type: "mention", attrs: { label: "Ana" } },
            { type: "pageLink", attrs: {} },
          ],
        },
        { type: "linkCard", attrs: { url: "javascript:alert(1)" } },
        { type: "file", attrs: { name: "x.pdf" } },
        { type: "embed", attrs: { url: "https://evil.example/x" } },
      ],
    };
    const node = nodeFromJson(raw);
    const doc = repair(node);
    let err: unknown;
    try {
      validate(doc.toJson());
    } catch (e) {
      err = e;
    }
    expect(err, String(err)).toBeUndefined();
    expect(toText(doc)).toBe("hi @Ana\nhttps://evil.example/x");
  });
});
