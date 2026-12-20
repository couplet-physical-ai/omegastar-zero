// The end clocks of an update the room sends: the same as Yjs's own reader finds, for every kind of content.
// They are read without building the update's structs, so a room's whole state is not decoded twice.
import * as encoding from "lib0/encoding";
import { createWorkbook, putCell } from "ooxml-core/xlsx";
import { writeSharedWorkbook } from "ooxml-core/xlsx/collab";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

import { endClocks, type Vector } from "./saved";

vi.mock("yjs", async (importOriginal) => {
  const real = await importOriginal<typeof import("yjs")>();
  return { ...real, decodeUpdate: vi.fn(real.decodeUpdate) };
});

afterEach(() => vi.mocked(Y.decodeUpdate).mockClear());

/** What Yjs's own reader says: the end of every item and gc struct, per client. */
function reference(update: Uint8Array): Vector {
  const out: Vector = new Map();
  for (const s of Y.decodeUpdate(update).structs) {
    if (!(s instanceof Y.Item) && !(s instanceof Y.GC)) continue;
    const end = s.id.clock + s.length;
    if ((out.get(s.id.client) ?? 0) < end) out.set(s.id.client, end);
  }
  return out;
}

/** The end clocks, and how many times Yjs decoded the update to find them. */
function read(update: Uint8Array): { ends: Vector; decodes: number } {
  vi.mocked(Y.decodeUpdate).mockClear();
  const ends = endClocks(update);
  return { ends, decodes: vi.mocked(Y.decodeUpdate).mock.calls.length };
}

/** A document with every kind of content Yjs writes, from two clients, with deletions. */
function everything(gc: boolean): Y.Doc {
  const doc = new Y.Doc({ gc });
  doc.clientID = 11;
  const text = doc.getText("text");
  text.insert(0, "plain words, an emoji 😀, a byte order mark \uFEFF and é");
  text.format(0, 5, { bold: true });
  text.insertEmbed(3, { image: "a.png" });
  text.delete(10, 4);
  // A string of its own that starts with a byte order mark, which the decoder keeps.
  text.insert(0, "\uFEFF at the start ");
  const map = doc.getMap<unknown>("map");
  map.set("int", 42);
  map.set("negative", -9_000_000_000);
  map.set("float", 1.5);
  map.set("float32", 0.5);
  map.set("big", 12_345_678_901_234_567_890n);
  map.set("yes", true);
  map.set("no", false);
  map.set("nothing", null);
  map.set("text", "a value");
  map.set("bytes", new Uint8Array([1, 2, 3]));
  map.set("nested", { list: [1, "two", { three: [3] }], empty: {} });
  map.set("child", new Y.Map([["inner", "value"]]));
  map.set("sub", new Y.Doc({ guid: "sub-document" }));
  map.delete("yes");
  // A deleted type: with gc on, what it held becomes gc structs.
  map.set("gone", new Y.Map([["x", new Y.Text("collected")]]));
  map.delete("gone");
  const list = doc.getArray<unknown>("list");
  list.insert(0, [1, "two", [3], { four: 4, gone: undefined }, null]);
  list.delete(1, 2);
  const xml = doc.getXmlFragment("xml");
  const element = new Y.XmlElement("p");
  element.setAttribute("class", "lead");
  element.insert(0, [new Y.XmlText("inside")]);
  xml.insert(0, [element]);
  doc.getMap("hooks").set("hook", new Y.XmlHook("hook"));
  const other = new Y.Doc({ gc });
  other.clientID = 12;
  Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
  other.getText("text").insert(0, "from another client ");
  other.getMap("map").set("later", [1, 2]);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(other, Y.encodeStateVector(doc)));
  return doc;
}

/** An update of one root array item holding JSON content, the legacy kind Yjs still reads, written byte by byte. */
function jsonContent(): Uint8Array {
  const e = encoding.createEncoder();
  // One client with one struct, from clock 3.
  for (const n of [1, 1, 7, 3]) encoding.writeVarUint(e, n);
  // JSON content (2), no origins: the parent is the root type "legacy".
  encoding.writeUint8(e, 2);
  encoding.writeVarUint(e, 1);
  encoding.writeVarString(e, "legacy");
  const values = ["1", '"two"', '{"three":3}', "undefined"];
  encoding.writeVarUint(e, values.length);
  for (const value of values) encoding.writeVarString(e, value);
  // No deletions.
  encoding.writeVarUint(e, 0);
  return encoding.toUint8Array(e);
}

describe("the end clocks of a room's update", () => {
  it("match Yjs's own reader for a whole state with every kind of content, without decoding it", () => {
    for (const gc of [true, false]) {
      const update = Y.encodeStateAsUpdate(everything(gc));
      const expected = reference(update);
      expect(expected.size).toBe(2);
      const { ends, decodes } = read(update);
      expect(ends).toEqual(expected);
      expect(decodes).toBe(0);
    }
  });

  it("match it for an update that starts past clock 0 and one merged over a gap, whose skips leave no end", () => {
    const doc = new Y.Doc();
    doc.clientID = 21;
    const updates: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => updates.push(update));
    const text = doc.getText("text");
    for (const word of ["one ", "two ", "three ", "four "]) text.insert(text.length, word);
    const [first, , third, fourth] = updates;
    if (!first || !third || !fourth) throw new Error("no updates");
    for (const update of [third, Y.mergeUpdates([first, third]), Y.mergeUpdates([first, fourth])]) {
      const expected = reference(update);
      const { ends, decodes } = read(update);
      expect(ends).toEqual(expected);
      expect(decodes).toBe(0);
    }
    expect(Y.decodeUpdate(Y.mergeUpdates([first, third])).structs.some((s) => s instanceof Y.Skip)).toBe(true);
  });

  it("match it for legacy JSON content and for a spreadsheet room's state", () => {
    const workbook = createWorkbook();
    const sheet = workbook.sheets[0];
    if (!sheet) throw new Error("no sheet");
    for (let row = 0; row < 200; row += 1) putCell(sheet, row, row % 3, { value: row % 2 ? `row ${row}` : row * 1.25 });
    sheet.merges = [{ start: { row: 0, col: 0 }, end: { row: 0, col: 2 } }];
    const room = new Y.Doc();
    writeSharedWorkbook(room, workbook);
    for (const update of [jsonContent(), Y.encodeStateAsUpdate(room)]) {
      const expected = reference(update);
      expect(expected.size).toBe(1);
      const { ends, decodes } = read(update);
      expect(ends).toEqual(expected);
      expect(decodes).toBe(0);
    }
  });

  it("leaves an update it cannot read to Yjs's reader, which answers as before", () => {
    const update = Y.encodeStateAsUpdate(everything(true));
    const cut = update.slice(0, Math.floor(update.length / 2));
    let before: unknown;
    try {
      before = reference(cut);
    } catch (error) {
      before = error;
    }
    let after: unknown;
    try {
      after = read(cut).ends;
    } catch (error) {
      after = error;
    }
    expect(after).toEqual(before);
    expect(vi.mocked(Y.decodeUpdate)).toHaveBeenCalled();
  });
});
