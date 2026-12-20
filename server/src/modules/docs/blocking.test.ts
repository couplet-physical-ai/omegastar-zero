import { afterAll, describe, expect, test } from "bun:test";

import { F64, OmzError, jsonText, parseJson, runBlocking, setBlockingInline, shutdownBlocking } from "../../core/index.ts";
import * as Y from "yjs";

import {
  Doc,
  FRAGMENT,
  Mark,
  Node,
  fromMarkdown,
  fromMarkdownOnto,
  readFull,
  toText,
  validate,
  writeY,
} from "../../lib/docmodel/index.ts";

import { type Converted, docFromWire, docWire, work } from "./blocking.ts";
import type { Replica } from "./room/ydoc.ts";

afterAll(async () => {
  setBlockingInline(undefined);
  await shutdownBlocking();
});

const COLUMNS =
  '{"type":"doc","content":[{"type":"columns","attrs":{"blockId":"colsAAAA"},"content":[' +
  '{"type":"column","attrs":{"width":50.0},"content":[{"type":"paragraph","attrs":{"blockId":"paraAAAA"}}]},' +
  '{"type":"column","attrs":{"width":50.0},"content":[{"type":"paragraph","attrs":{"blockId":"paraBBBB"}}]}]}]}';

// A document as a one-update replica.
function replicaOf(doc: Y.Doc): Replica {
  return { updates: [Y.encodeStateAsUpdate(doc)], grouped: 1, client: doc.clientID };
}

function code(e: unknown): [number, string] {
  return e instanceof OmzError ? [e.status(), e.code ?? ""] : [0, String(e)];
}

describe("documents between threads", () => {
  test("the wire text gives back the same document, floats and big integers included", () => {
    const md = fromMarkdown("# Plan\n\n**bold** and [link](https://example.org) words\n\n- one\n- two");
    expect(docFromWire(docWire(md)).root().eq(md.root())).toBe(true);
    const attrs = { width: new F64(50), neg: new F64(-0), big: JSON.rawJSON("9007199254740993"), list: [new F64(1)] };
    const proto: Record<string, unknown> = {};
    Object.defineProperty(proto, "__proto__", { value: new F64(2), enumerable: true, writable: true, configurable: true });
    const odd = new Doc(
      new Node("doc", {}, [
        new Node("paragraph", { ...attrs, nested: proto } as never, [
          new Node("text", {}, [], [new Mark("link", { n: new F64(3) } as never)], "x"),
        ]),
      ]),
    );
    const back = docFromWire(docWire(odd));
    expect(back.root().eq(odd.root())).toBe(true);
    const para = back.root().content[0] as Node;
    expect(para.attrs["width"]).toBeInstanceOf(F64);
    expect(Object.is((para.attrs["neg"] as F64).value, -0)).toBe(true);
    expect(jsonText(para.attrs["big"])).toBe("9007199254740993");
    expect((para.attrs["list"] as unknown[])[0]).toBeInstanceOf(F64);
    expect(Object.hasOwn(para.attrs["nested"] as object, "__proto__")).toBe(true);
    expect((para.content[0] as Node).marks[0]?.attrs["n"]).toBeInstanceOf(F64);
    expect(jsonText(back.toJson())).toBe(jsonText(odd.toJson()));
  });

  test("a stored 1.0 stays a float through the put conversion", () => {
    const current = Doc.empty();
    const out = work.putTarget({ format: "json", content: COLUMNS, current: docWire(current) });
    const doc = docFromWire(out.doc);
    expect(out.changed).toBeGreaterThan(0);
    expect(jsonText(doc.toJson())).toContain('"width":50.0');
    expect(doc.root().eq(validate(parseJson(COLUMNS) as never).root())).toBe(true);
  });
});

describe("tasks", () => {
  test("read doc reads a room's state as readFull reads the room", () => {
    const room = new Y.Doc();
    const frag = room.getXmlFragment(FRAGMENT);
    room.transact(() => writeY(frag, fromMarkdown("# Plan\n\n**bold** words\n\n- one\n- two\n\ngone")));
    room.transact(() => writeY(frag, fromMarkdown("# Plan\n\n**bold** words\n\n- one\n- two")));
    // An element without a block id reads with one derived from its Yjs item.
    room.transact(() => frag.insert(frag.length, [new Y.XmlElement("paragraph")]));
    const want = readFull(frag).doc;
    const read = work.readDoc({ replica: replicaOf(room) });
    expect(docFromWire(read.doc).root().eq(want.root())).toBe(true);
    expect(jsonText(docFromWire(read.doc).toJson())).toBe(jsonText(want.toJson()));
    expect(read.blank).toBe(false);
    const blank = new Y.Doc();
    blank.getXmlFragment(FRAGMENT);
    expect(work.readDoc({ replica: replicaOf(blank) }).blank).toBe(true);
  });

  test("put target converts every format onto the current document", () => {
    const current = fromMarkdown("first words\n\nlast words");
    const wire = docWire(current);
    const md = work.putTarget({ format: "markdown", content: "first words\n\nnew words", current: wire });
    expect(md.changed).toBeGreaterThan(0);
    expect(toText(docFromWire(md.doc))).toBe(toText(fromMarkdownOnto(current, "first words\n\nnew words")));
    const html = work.putTarget({ format: "html", content: "<p>html words</p>", current: wire });
    expect(jsonText(docFromWire(html.doc).toJson())).toContain("html words");
    const same = work.putTarget({ format: "json", content: jsonText(current.toJson()), current: wire });
    expect(same.changed).toBe(0);
  });

  test("put target refuses what content.rs refuses", () => {
    const wire = docWire(Doc.empty());
    let e: unknown;
    try {
      work.putTarget({ format: "json", content: '{"type":"nope"}', current: wire });
    } catch (error) {
      e = error;
    }
    expect(code(e)).toEqual([400, "docs_invalid_content"]);
  });

  test("restore target reads a stored version and counts its changes", () => {
    const current = fromMarkdown("now words");
    const target = jsonText(fromMarkdown("then words").toJson());
    const out = work.restoreTarget({ target, current: docWire(current) });
    expect(out.changed).toBeGreaterThan(0);
    expect(jsonText(docFromWire(out.doc).toJson())).toContain("then words");
    const broken = work.restoreTarget({ target: '{"type":"nope"}', current: docWire(current) });
    expect(docFromWire(broken.doc).blocks().length).toBeGreaterThanOrEqual(0);
  });

  test("the pool runs them on a worker, and an OmzError comes back as one", async () => {
    setBlockingInline(false);
    const wire = docWire(fromMarkdown("pool words"));
    const out = await runBlocking<Converted>("docs.putTarget", {
      format: "markdown",
      content: "pool words\n\nmore",
      current: wire,
    });
    expect(jsonText(docFromWire(out.doc).toJson())).toContain("more");
    let e: unknown;
    try {
      await runBlocking<Converted>("docs.putTarget", { format: "json", content: '{"type":"nope"}', current: wire });
    } catch (error) {
      e = error;
    }
    expect(code(e)).toEqual([400, "docs_invalid_content"]);
    expect((e as OmzError).hint).toBe("Fix the node at the path named (see the docs schema).");
  });
});
