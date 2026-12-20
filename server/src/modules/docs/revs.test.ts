import { describe, expect, test } from "bun:test";

import { OmzError } from "../../core/index.ts";
import { Doc, fromMarkdown } from "../../lib/docmodel/index.ts";

import { docFromWire, docWire } from "./blocking.ts";

import { Base, Settled, expectOps, expectPut, isBlank } from "./revs.ts";

function at(doc: Doc): Settled {
  return Settled.of(4, new Map(), doc);
}

function code(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    if (e instanceof OmzError && e.kind === "domain") {
      return e.code ?? "other";
    }
    return "other";
  }
  throw new Error("expected an error");
}

describe("revs", () => {
  test("a whole page write names the rev it read or overwrites", () => {
    const full = at(fromMarkdown("words"));
    expect(expectPut(full, Base.Read(4n))).not.toBeNull();
    expect(expectPut(full, Base.Overwrite)).toBeNull();
    expect(code(() => expectPut(full, Base.Read(3n)))).toBe("docs_stale_rev");
    expect(code(() => expectPut(full, Base.Read(null)))).toBe("docs_base_rev_required");
    const blank = at(Doc.empty());
    expect(isBlank(blank.doc)).toBe(true);
    expect(isBlank(full.doc)).toBe(false);
    expect(expectPut(blank, Base.Read(null))).not.toBeNull();
  });

  test("block ops match the rev they name", () => {
    const full = at(fromMarkdown("words"));
    expect(expectOps(full, 4n)).toBeDefined();
    expect(code(() => expectOps(full, 5n))).toBe("docs_stale_rev");
  });

  test("base_rev is compared as the i64 it is", () => {
    const big = Settled.of(2 ** 53, new Map(), fromMarkdown("words"));
    expect(expectPut(big, Base.Read(9007199254740992n))).not.toBeNull();
    expect(code(() => expectPut(big, Base.Read(9007199254740993n)))).toBe("docs_stale_rev");
    expect(expectOps(big, 9007199254740992n)).toBeDefined();
    expect(code(() => expectOps(big, 9007199254740993n))).toBe("docs_stale_rev");
    expect(code(() => expectOps(big, 9223372036854775807n))).toBe("docs_stale_rev");
  });

  test("a head read as wire text gives the same document, read once", () => {
    const doc = fromMarkdown("# Plan\n\n**words** and more");
    const wire = docWire(doc);
    const wired = new Settled(4, new Map(), null, wire, false);
    expect(wired.doc.root().eq(doc.root())).toBe(true);
    expect(wired.doc).toBe(wired.doc);
    expect(wired.wire()).toBe(wire);
    const held = Settled.of(4, new Map(), doc);
    expect(held.blank).toBe(false);
    expect(docFromWire(held.wire()).root().eq(doc.root())).toBe(true);
    expect(Settled.of(1, new Map(), Doc.empty()).blank).toBe(true);
  });
});
