import { describe, expect, test } from "bun:test";
import * as Y from "yjs";

import { mergeUpdatesV1 } from "./snapshot.ts";

const hex = (text: string) => new Uint8Array(Buffer.from(text, "hex"));
const text = (state: Uint8Array) => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  return doc.getText("t").toString();
};

/**
 * Bytes from yrs 0.28.0, the lock's version.
 * A stored state "hello" from client 1 is followed by two updates: " world" inserted, the first character removed.
 * The last value is what `yrs::merge_updates_v1` made of the three.
 */
const YRS_PARTS = ["01010100040101740568656c6c6f00", "010101058401040620776f726c6400", "000101010001"];
const YRS_MERGED = "01020100040101740568656c6c6f8401040620776f726c640101010001";

/**
 * The same edits made by Yjs (client 2, " there"), and the merge this port writes for them. yrs 0.28.0 applied
 * these merged bytes and read "ello there"; it read the single-part merge as "hello" and the empty merge as "".
 */
const Y_MERGED = "01020200040101740568656c6c6f840204062074686572650102010001";
const Y_SINGLE = "01010200040101740568656c6c6f00";

describe("snapshot", () => {
  test("merged yjs state is cross readable with yrs", () => {
    // yrs-written state and updates: merged as yrs merges them, and Yjs reads the result.
    const fromYrs = mergeUpdatesV1(YRS_PARTS.map(hex));
    expect(Buffer.from(fromYrs).toString("hex")).toBe(YRS_MERGED);
    expect(text(fromYrs)).toBe("ello world");
    expect(text(hex(YRS_MERGED))).toBe("ello world");

    // Yjs-written state and updates: the merge yrs was checked to read.
    const doc = new Y.Doc();
    doc.clientID = 2;
    const body = doc.getText("t");
    body.insert(0, "hello");
    const base = Y.encodeStateAsUpdate(doc);
    const sv = Y.encodeStateVector(doc);
    body.insert(5, " there");
    const first = Y.encodeStateAsUpdate(doc, sv);
    const sv2 = Y.encodeStateVector(doc);
    body.delete(0, 1);
    const second = Y.encodeStateAsUpdate(doc, sv2);
    const fromY = mergeUpdatesV1([base, first, second]);
    expect(Buffer.from(fromY).toString("hex")).toBe(Y_MERGED);
    expect(text(fromY)).toBe("ello there");
    expect(Buffer.from(mergeUpdatesV1([base])).toString("hex")).toBe(Y_SINGLE);

    // No stored state and no updates: yrs writes the empty update.
    expect(Buffer.from(mergeUpdatesV1([])).toString("hex")).toBe("0000");
  });

  test("unreadable parts are refused", () => {
    expect(() => mergeUpdatesV1([hex("00")])).toThrow();
    expect(() => mergeUpdatesV1([hex(YRS_PARTS[0] ?? ""), hex("ffffff")])).toThrow();
  });
});
