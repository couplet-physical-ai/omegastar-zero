// @vitest-environment jsdom
import "../editor/testing/setup";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { Node } from "@tiptap/pm/model";
import { prosemirrorJSONToYDoc, yDocToProsemirrorJSON } from "@tiptap/y-tiptap";
import { attrError, BLOCK_ID_RE, BLOCK_ID_TYPES, MARK_NAMES, newBlockId, NODE_NAMES, pmSchema, schemaJson } from ".";
import every from "../../../../../contract/docs/schema/fixtures/every-node.json";

function walk(n: { type: string; content?: unknown[]; marks?: { type: string }[] }, seen: Set<string>, marks: Set<string>) {
  seen.add(n.type);
  for (const m of n.marks ?? []) marks.add(m.type);
  for (const c of (n.content ?? []) as (typeof n)[]) walk(c, seen, marks);
}

const link = (href: string) => ({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href } }] }] }],
});

describe("schema.json", () => {
  it("builds a ProseMirror schema whose names match the TS types", () => {
    const s = pmSchema();
    expect(Object.keys(s.nodes).toSorted()).toEqual([...NODE_NAMES].toSorted());
    expect(Object.keys(s.marks).toSorted()).toEqual([...MARK_NAMES].toSorted());
    expect(schemaJson.nodes[0]!.name).toBe("doc");
    expect(schemaJson.nodes[1]!.name).toBe("paragraph");
  });

  it("gives every attr a default that passes its own check", () => {
    for (const spec of [...schemaJson.nodes, ...schemaJson.marks]) {
      for (const a of spec.attrs) {
        expect("default" in a, `${spec.name}.${a.name}`).toBe(true);
        expect(attrError(a, a.default), `${spec.name}.${a.name}`).toBeNull();
      }
    }
  });

  it("puts blockId on exactly the flagged nodes", () => {
    for (const n of schemaJson.nodes) {
      const has = n.attrs.some((a) => a.name === "blockId");
      expect(has, n.name).toBe(BLOCK_ID_TYPES.has(n.name));
    }
  });

  it("accepts the every-node fixture, which covers every node and mark", () => {
    const doc = Node.fromJSON(pmSchema(), every);
    doc.check();
    const seen = new Set<string>();
    const marks = new Set<string>();
    walk(every, seen, marks);
    expect([...seen].toSorted()).toEqual([...NODE_NAMES].toSorted());
    expect([...marks].toSorted()).toEqual([...MARK_NAMES].toSorted());
  });

  it("refuses bad attrs and bad structure", () => {
    const s = pmSchema();
    const bad = (json: unknown) => () => Node.fromJSON(s, json).check();
    expect(bad(link("javascript:alert(1)"))).toThrow();
    expect(bad(link("java\nscript:alert(1)"))).toThrow();
    expect(bad(link("https://ok.example/"))).not.toThrow();
    expect(bad({ type: "doc", content: [{ type: "panel", attrs: { kind: "purple" }, content: [{ type: "paragraph" }] }] })).toThrow();
    expect(bad({ type: "doc", content: [{ type: "columns", content: [{ type: "column", content: [{ type: "paragraph" }] }] }] })).toThrow();
    expect(bad({ type: "doc", content: [{ type: "panel", content: [{ type: "columns" }] }] })).toThrow();
    expect(bad({ type: "doc", content: [{ type: "date", attrs: { date: "2026-13-01" } }] })).toThrow();
  });

  it("makes blockIds that match the pattern", () => {
    const ids = new Set(Array.from({ length: 200 }, newBlockId));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(BLOCK_ID_RE.test(id)).toBe(true);
  });

  it("round-trips the fixture through Yjs (fragment `default`) and a binary update", () => {
    const ydoc = prosemirrorJSONToYDoc(pmSchema(), every, schemaJson.yjs.fragment);
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(ydoc));
    const back = yDocToProsemirrorJSON(copy, schemaJson.yjs.fragment);
    expect(Node.fromJSON(pmSchema(), back).eq(Node.fromJSON(pmSchema(), every))).toBe(true);
  });

  it("stores elements by node name, attrs as attributes and marks as text formatting", () => {
    const ydoc = prosemirrorJSONToYDoc(pmSchema(), {
      type: "doc",
      content: [
        {
          type: "paragraph",
          attrs: { blockId: "abcdefghij", textAlign: null, indent: 0 },
          content: [
            { type: "text", text: "Hi " },
            { type: "text", text: "there", marks: [{ type: "bold" }, { type: "link", attrs: { href: "https://x.example/" } }] },
            { type: "mention", attrs: { id: null, email: "a@example.com", label: "A" } },
          ],
        },
      ],
    }, "default");
    const frag = ydoc.getXmlFragment("default");
    const p = frag.get(0) as Y.XmlElement;
    expect(p.nodeName).toBe("paragraph");
    expect(p.getAttributes()).toEqual({ blockId: "abcdefghij", indent: 0 });
    const text = p.get(0) as Y.XmlText;
    expect(text.toDelta()).toEqual([
      { insert: "Hi " },
      { insert: "there", attributes: { bold: {}, link: { href: "https://x.example/" } } },
    ]);
    const mention = p.get(1) as Y.XmlElement;
    expect(mention.nodeName).toBe("mention");
    expect(mention.getAttributes()).toEqual({ email: "a@example.com", label: "A" });
  });
});

describe("link schemes", () => {
  it("url.ts LINK_SCHEMES is schema.json's link.href.schemes", async () => {
    const { LINK_SCHEMES } = await import("./url");
    const json = (await import("../../../../../contract/docs/schema/schema.json")).default as { marks: { name: string; attrs: { name: string; schemes?: string[]; relative?: boolean }[] }[] };
    const linkMark = json.marks.find((m) => m.name === "link")!;
    const href = linkMark.attrs.find((a) => a.name === "href")!;
    expect(LINK_SCHEMES).toEqual(href.schemes);
    expect(href.relative).toBe(true);
  });
  it("url-cases.json: every case (docmodel's sanitizer runs the same file)", async () => {
    const { htmlTrim, linkAllowed, LINK_SCHEMES } = await import("./url");
    const cases = (await import("../../../../../contract/docs/schema/url-cases.json")).default as { value: string; schemes: string[]; relative: boolean; maxLength: number; allowed: boolean; readerTrimmed?: boolean; note: string }[];
    expect(cases.length).toBeGreaterThan(60);
    for (const c of cases) {
      const spec = { name: "u", type: "url" as const, default: null, schemes: c.schemes, relative: c.relative, maxLength: c.maxLength };
      expect(attrError(spec, c.value) === null, `${c.note}: ${JSON.stringify(c.value)}`).toBe(c.allowed);
      const isLink = c.relative && c.maxLength === 2048 && JSON.stringify(c.schemes) === JSON.stringify(LINK_SCHEMES);
      if (isLink) expect(linkAllowed(c.value), `link ${c.note}`).toBe(c.allowed);
      if (c.readerTrimmed !== undefined) expect(attrError(spec, htmlTrim(c.value)) === null, `reader ${c.note}`).toBe(c.readerTrimmed);
    }
  });
});
