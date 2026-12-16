// @vitest-environment jsdom

// Two in-process clients of one page, each with its own Y.Doc.
// They join through the in-memory room (./fake.ts) over the y-websocket protocol.
// Edits made at the same time, and edits made while one is offline, end up the same on both and in the room.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { FakeDocsServer } from "./fake";
import { LiveProvider } from "./live";

const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};
const paragraphs = (d: Y.Doc) =>
  d
    .getXmlFragment("default")
    .toArray()
    .map((n) => (n instanceof Y.XmlElement ? n.toString() : ""));
const write = (d: Y.Doc, t: string, at?: number) => {
  const p = new Y.XmlElement("paragraph");
  p.insert(0, [new Y.XmlText(t)]);
  const f = d.getXmlFragment("default");
  f.insert(at ?? f.length, [p]);
};
/** Types `t` into paragraph `index` at `offset`; a negative offset counts from the end. */
const typeInto = (d: Y.Doc, index: number, offset: number, t: string) => {
  const text = (d.getXmlFragment("default").get(index) as Y.XmlElement).get(0) as Y.XmlText;
  text.insert(offset < 0 ? text.length + 1 + offset : offset, t);
};

describe("two clients over the room socket", () => {
  let s: FakeDocsServer;
  let pageId: string;
  let a: LiveProvider;
  let b: LiveProvider;
  beforeEach(async () => {
    s = new FakeDocsServer();
    s.addSpace("ENG", "Engineering");
    pageId = s.addPage("ENG", "Doc").id;
    a = new LiveProvider(pageId, new Y.Doc(), { connect: s.socket });
    b = new LiveProvider(pageId, new Y.Doc(), { connect: s.socket });
    a.connect();
    b.connect();
    await settle();
  });
  afterEach(() => {
    a.destroy();
    b.destroy();
  });

  it("edits made at the same time converge to one document on both and in the room", async () => {
    expect([a.current.status, b.current.status]).toEqual(["live", "live"]);
    write(a.doc, "from a");
    write(b.doc, "from b");
    await settle();
    const room = s.docOf(pageId)!;
    expect(paragraphs(a.doc)).toEqual(paragraphs(b.doc));
    expect(paragraphs(room)).toEqual(paragraphs(a.doc));
    expect(paragraphs(a.doc).join("")).toContain("from a");
    expect(paragraphs(a.doc).join("")).toContain("from b");
    expect(Y.encodeStateVector(a.doc)).toEqual(Y.encodeStateVector(b.doc));
  });

  it("typing into the same paragraph from both sides keeps every character, in the same order on both", async () => {
    write(a.doc, "shared");
    await settle();
    typeInto(a.doc, 0, 0, "A-");
    typeInto(b.doc, 0, -1, "-B");
    await settle();
    expect(paragraphs(a.doc)).toEqual(["<paragraph>A-shared-B</paragraph>"]);
    expect(paragraphs(b.doc)).toEqual(paragraphs(a.doc));
  });

  it("edits made while one client is offline reach the other when it reconnects", async () => {
    write(a.doc, "first");
    await settle();
    b.disconnect();
    expect(b.current.status).toBe("offline");
    write(b.doc, "written offline", 0);
    write(a.doc, "written online");
    await settle();
    expect(paragraphs(a.doc).join("")).not.toContain("written offline");
    b.connect();
    await settle();
    expect(b.current.status).toBe("live");
    expect(paragraphs(a.doc)).toEqual(paragraphs(b.doc));
    expect(paragraphs(s.docOf(pageId)!)).toEqual(paragraphs(a.doc));
    expect(paragraphs(a.doc)).toHaveLength(3);
  });
});
