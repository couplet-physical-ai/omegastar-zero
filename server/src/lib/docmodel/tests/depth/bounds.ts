// Test the server's room limits: 64 Yjs levels and 128 nested array/map levels.
// Every block at that depth deletes by id on a 1 MiB stack.
// Also test deletion at 128 Yjs levels and 256 nested values, plus inputs far beyond both limits.
import { expect, test } from "bun:test";
import * as Y from "yjs";
import {
  BlockOp,
  FRAGMENT,
  OpError,
  applyOps,
  ensureBlockIds,
  readFull,
  readY,
  renderPage,
  validate,
  writeY,
} from "../../index.ts";
import type { Json, JsonObject } from "../../index.ts";
import { DEEP, chain, nestedAny, para, small, stateVector, yjsLevels } from "./mod.ts";

/** `apply_ops` of one delete: the `OpError` it refused with, or `undefined` when it applied. */
function del(y: Y.Doc, f: Y.XmlFragment, id: string): OpError | undefined {
  void y;
  const ops = [BlockOp.fromJson({ op: "delete", block_id: id })];
  try {
    applyOps(f, ops);
    return undefined;
  } catch (e) {
    if (e instanceof OpError) return e;
    throw e;
  }
}

function mustDelete(y: Y.Doc, f: Y.XmlFragment, id: string, what: string): void {
  const e = del(y, f, id);
  if (e !== undefined) throw new Error(`${what}: ${e.toString()}`);
}

/** The read and the read written back: no change. */
function roundTrip(y: Y.Doc, f: Y.XmlFragment): void {
  const read = readFull(f);
  void renderPage(f);
  const sv = stateVector(y);
  writeY(f, read.doc);
  expect(stateVector(y)).toEqual(sv);
}

/** A top-level quote whose subtree spans `levels` Yjs levels (quotes, then a paragraph and its text run). */
function quotePage(levels: number): [Y.Doc, Y.XmlFragment] {
  const [y, f] = chain(levels - 2, ["blockquote"]);
  expect(yjsLevels(f)).toBe(levels);
  return [y, f];
}

/** "top", then a paragraph `valued` whose attribute `x` holds `n` nested arrays. */
function valued(n: number): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const f = y.getXmlFragment(FRAGMENT);
  y.transact(() => {
    para(f, "toppara001", "top");
    const p = para(f, "valuedpara", "v");
    p.setAttribute("x", nestedAny(n) as never);
  });
  return [y, f];
}

/**
 * Builds a page with a top paragraph and two hostile-value paragraphs.
 * One has a 10,000-deep attribute and formatting; the other stores a 10,000-deep shared map as its `blockId`.
 * The write leaves those values untouched.
 */
function hostileValues(): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const f = y.getXmlFragment(FRAGMENT);
  y.transact(() => {
    para(f, "toppara001", "top");
    const p = para(f, "valuedpara", "v");
    p.setAttribute("x", nestedAny(DEEP) as never);
    const xt = p.firstChild;
    if (xt instanceof Y.XmlText) {
      xt.insert(1, "w", { bold: nestedAny(DEEP) });
    }
    const q = para(f, "unused0001", "m");
    let m = new Y.Map<unknown>();
    q.setAttribute("blockId", m as never);
    for (let i = 0; i < DEEP; i++) {
      const next = new Y.Map<unknown>();
      m.set("k", next);
      m = next;
    }
  });
  return [y, f];
}

export function tests(): void {
  test("room_limit_pages_delete_every_block_by_id", () => {
    for (const levels of [64, 65]) {
      small(() => {
        const [y, f] = quotePage(levels);
        roundTrip(y, f);
        mustDelete(y, f, "lvl0000000", `${levels} levels`);
        expect(readY(f).blocks().length).toBe(1);
        expect(yjsLevels(f)).toBe(2);
      });
    }
  });

  test("the_delete_limit_is_128_levels", () => {
    small(() => {
      {
        const [y, f] = quotePage(128);
        mustDelete(y, f, "lvl0000000", "128 levels");
      }
      const [y, f] = quotePage(129);
      const before = stateVector(y);
      const e = del(y, f, "lvl0000000");
      const v = e?.variant;
      if (v === undefined || v.code !== "too_deep" || v.index !== 0 || v.limit !== 128) {
        throw new Error(`129 levels: ${e === undefined ? "Ok" : JSON.stringify(e.variant)}`);
      }
      expect((e as OpError).hint()).toContain("editor");
      expect(stateVector(y), "nothing written").toEqual(before);
      expect(yjsLevels(f)).toBe(129);
    });
  });

  test("values_nested_to_the_room_limit_delete_and_past_the_crate_limit_stay", () => {
    for (const n of [128, 129, 256]) {
      small(() => {
        const [y, f] = valued(n);
        roundTrip(y, f);
        mustDelete(y, f, "valuedpara", `${n} nested`);
      });
    }
    small(() => {
      const [y, f] = valued(257);
      expect(del(y, f, "valuedpara")?.variant.code).toBe("too_deep");
    });
  });

  test("values_10000_deep_read_and_are_never_deleted_or_overwritten", () => {
    small(() => {
      const [y, f] = hostileValues();
      const read = readFull(f);
      expect(read.doc.blocks().length).toBe(3);
      const derived = read.doc.blocks()[2]?.blockId() ?? "";
      expect(ensureBlockIds(f) <= 1).toBe(true);
      const j: JsonObject = read.doc.toJson();
      ((j.content as Json[])[2] as JsonObject).content = [{ type: "text", text: "edited" }];
      writeY(f, validate(j));
      expect(readY(f).blocks()[2]?.plainText()).toBe("edited");
      expect(del(y, f, "valuedpara")?.variant.code).toBe("too_deep");
      expect(del(y, f, derived)?.variant.code).toBe("too_deep");
    });
  });
}
