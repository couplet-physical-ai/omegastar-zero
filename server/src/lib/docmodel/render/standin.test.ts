// Tests for stand-in tokens and marker swapping. Integration tests exercise these helpers through `renderPage`.
import { describe, expect, test } from "bun:test";
import { Node } from "../model.ts";
import { CUT, MD_CUT, MD_UNKNOWN, UNKNOWN, UNKNOWN_INLINE, isBlock, isInline, isMdMarker, mdBlock } from "./marker.ts";
import { ReadKind, Standins } from "./standin.ts";

describe("Standins", () => {
  test("fresh tokens differ per read", () => {
    const a = Standins.fresh();
    const b = Standins.fresh();
    expect(a.isStandin(a.inline())).toBe(true);
    expect(b.isStandin(a.inline())).toBe(false);
    expect(a.isStandin(a.block(ReadKind.Whole))).toBe(true);
    expect(a.isStandin(Node.element("math", { latex: "x" }, []))).toBe(false);
  });

  test("swap turns stand-ins into markers and counts them", () => {
    const s = Standins.fresh();
    const para = Node.element("paragraph", {}, [Node.text("a"), s.inline(), Node.text("b")]);
    const root = Node.element("doc", {}, [s.block(ReadKind.Whole), para, s.block(ReadKind.Cut)]);
    const [out, n] = s.swap(root, ReadKind.Cut);
    expect(n).toBe(3);
    expect(out.content.map((c) => c.type)).toEqual([UNKNOWN, "paragraph", CUT]);
    expect(out.content[1]?.content.map((c) => c.type)).toEqual(["text", UNKNOWN_INLINE, "text"]);
  });

  test("a cut read without its stand-in ends with the cut marker", () => {
    const s = Standins.fresh();
    const [out, n] = s.swap(Node.element("doc", {}, [Node.element("paragraph", {}, [])]), ReadKind.Cut);
    expect(n).toBe(1);
    expect(out.content.map((c) => c.type)).toEqual(["paragraph", CUT]);
    const [whole, m] = s.swap(Node.element("doc", {}, []), ReadKind.Whole);
    expect(m).toBe(0);
    expect(whole.content).toEqual([]);
  });

  test("a block-tagged atom repair left outside its paragraph is dropped", () => {
    const s = Standins.fresh();
    const block = s.block(ReadKind.Whole);
    const atom = block.content[0] as Node;
    const para = Node.element("paragraph", {}, [Node.text("a"), atom]);
    const [out, n] = s.swap(Node.element("doc", {}, [para]), ReadKind.Whole);
    expect(n).toBe(0);
    expect(out.content[0]?.content.map((c) => c.type)).toEqual(["text"]);
  });

  test("ReadKind.from maps true to Cut", () => {
    expect(ReadKind.from(true)).toBe(ReadKind.Cut);
    expect(ReadKind.from(false)).toBe(ReadKind.Whole);
  });
});

describe("markers", () => {
  test("kinds and markdown lines", () => {
    expect(isBlock(UNKNOWN) && isBlock(CUT) && !isBlock(UNKNOWN_INLINE)).toBe(true);
    expect(isInline(UNKNOWN_INLINE) && !isInline(UNKNOWN)).toBe(true);
    expect(mdBlock(UNKNOWN)).toBe(MD_UNKNOWN);
    expect(mdBlock(CUT)).toBe(MD_CUT);
    expect(mdBlock("paragraph")).toBeUndefined();
    expect(isMdMarker(`  ${MD_UNKNOWN}\n`)).toBe(true);
    expect(isMdMarker(`\u00a0${MD_CUT}\u2003`)).toBe(true);
    // U+0085 is not trimmed, while U+FEFF is.
    expect(isMdMarker(`\u0085${MD_CUT}`)).toBe(false);
    expect(isMdMarker(`\ufeff${MD_CUT}`)).toBe(true);
    expect(isMdMarker("<!-- other -->")).toBe(false);
  });
});
