import { describe, expect, test } from "bun:test";
import * as Y from "yjs";

import { Gauge, compactBytes, fullSize } from "./gauge.ts";

describe("gauge", () => {
  test("a full document still takes deletions but not insertions", () => {
    const doc = new Y.Doc();
    const text = doc.getText("t");
    text.insert(0, "hello world");
    const size = fullSize(doc);
    const gauge = new Gauge(size);
    gauge.loaded(size);
    const other = new Y.Doc();
    const state = Y.encodeStateAsUpdate(doc);
    Y.applyUpdate(other, state);
    let before = Y.encodeStateVector(other);
    const theirs = other.getText("t");
    theirs.delete(0, 5);
    const del = Y.encodeStateAsUpdate(other, before);
    expect(() => gauge.admit(doc, [del])).not.toThrow();
    before = Y.encodeStateVector(other);
    theirs.insert(0, "more words");
    const insert = Y.encodeStateAsUpdate(other, before);
    expect(() => gauge.admit(doc, [insert])).toThrow();
  });

  test("the near full signal goes out once per crossing", () => {
    const gauge = new Gauge(100);
    gauge.loaded(0);
    gauge.grew(74);
    expect(gauge.takeSignal()).toBeNull();
    expect(gauge.nearNow()).toBeNull();
    gauge.grew(1);
    expect(gauge.takeSignal()).toEqual([75, 100]);
    gauge.grew(1);
    expect(gauge.takeSignal()).toBeNull();
    expect(gauge.nearNow()).toEqual([76, 100]);
    gauge.rebase(10);
    gauge.grew(70);
    expect(gauge.takeSignal()).toEqual([80, 100]);
    expect(new Gauge(null).nearNow()).toBeNull();
  });

  test("a server transaction is measured exactly only past the bound", () => {
    const doc = new Y.Doc();
    const exact = fullSize(doc);
    const atBound = new Gauge(100);
    atBound.loaded(100);
    expect(atBound.beforeServer(doc)).toBe(100);
    const past = new Gauge(100);
    past.loaded(101);
    expect(past.beforeServer(doc)).toBe(exact);
    const unbounded = new Gauge(null);
    unbounded.loaded(5000);
    expect(unbounded.beforeServer(doc)).toBe(5000);
  });

  test("a bounded document compacts at half its bound", () => {
    expect(compactBytes(32 << 20)).toBe(16 << 20);
    expect(compactBytes(7)).toBe(3);
    expect(compactBytes(null)).toBeNull();
  });
});
