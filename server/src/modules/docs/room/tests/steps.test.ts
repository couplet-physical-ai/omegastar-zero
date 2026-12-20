// An edit that touches many places of a large document is applied by a room in steps.
// Applied one after another, the steps build the same document as the whole update.
// None holds more than CHUNK_STRUCTS parts.
import { expect, test } from "bun:test";

import * as Y from "yjs";

import { CHUNK_STRUCTS, CHUNK_UNITS, chunked, deletionSteps, partsOf } from "../ydoc.ts";

// A text of `n` items, each typed apart, so the document holds many structs.
function longText(n: number): Y.Doc {
  const doc = new Y.Doc();
  const text = doc.getText("t");
  for (let i = 0; i < n; i++) {
    text.insert(text.length, `word${i % 10} `);
  }
  return doc;
}

test("a scattered edit splits into steps of at most CHUNK_STRUCTS parts that build the same document", () => {
  const source = longText(2000);
  const before = Y.encodeStateVector(source);
  const target = new Y.Doc();
  Y.applyUpdate(target, Y.encodeStateAsUpdate(source));
  let update: Uint8Array | null = null;
  source.on("update", (u: Uint8Array) => {
    update = u;
  });
  // 300 places: each replaces two characters inside an item, which splits it.
  source.transact(() => {
    const text = source.getText("t");
    for (let at = text.length - 20; at > 0; at -= 40) {
      text.delete(at, 2);
      text.insert(at, "xy");
    }
  });
  const whole = update as unknown as Uint8Array;
  expect(partsOf(whole)).toBeGreaterThan(CHUNK_STRUCTS);
  const sv = Y.decodeStateVector(before);
  const deletions = deletionSteps(Y.diffUpdate(whole, Y.encodeStateVector(source)), CHUNK_STRUCTS);
  const steps = [...chunked(source, sv, CHUNK_UNITS, CHUNK_STRUCTS), ...deletions];
  expect(steps.length).toBeGreaterThan(2);
  for (const step of steps) {
    expect(partsOf(step)).toBeLessThanOrEqual(CHUNK_STRUCTS);
    Y.applyUpdate(target, step);
  }
  expect(target.getText("t").toString()).toBe(source.getText("t").toString());
  expect(Y.encodeStateVector(target)).toEqual(Y.encodeStateVector(source));
  expect(Y.equalDeleteSets(Y.createDeleteSetFromStructStore(target.store), Y.createDeleteSetFromStructStore(source.store))).toBe(
    true,
  );
});

test("the deletion steps of an update delete what it deletes, in any order", () => {
  const source = longText(500);
  const target = new Y.Doc();
  Y.applyUpdate(target, Y.encodeStateAsUpdate(source));
  source.transact(() => {
    const text = source.getText("t");
    for (let at = text.length - 10; at > 0; at -= 25) {
      text.delete(at, 3);
    }
  });
  const deletions = Y.diffUpdate(Y.encodeStateAsUpdate(source), Y.encodeStateVector(source));
  const steps = deletionSteps(deletions, 7);
  expect(steps.length).toBeGreaterThan(1);
  for (const step of steps.toReversed()) {
    Y.applyUpdate(target, step);
  }
  expect(target.getText("t").toString()).toBe(source.getText("t").toString());
  expect(deletionSteps(Y.diffUpdate(Y.encodeStateAsUpdate(new Y.Doc()), new Uint8Array([0])), 7)).toEqual([]);
});
