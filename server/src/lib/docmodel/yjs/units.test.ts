import { describe, expect, test } from "bun:test";
import { Node } from "../model.ts";
import { charRange, commonPrefix, commonSuffix, find, pieces, slice } from "./units.ts";

function t(s: string): Node {
  return Node.text(s, []);
}

describe("yjs::units", () => {
  test("prefix_suffix_and_slices_work_on_characters", () => {
    const a = [t("héllo wörld")];
    const b = [t("héllo"), t(" big wörld")];
    const [pa, pb] = [pieces(a), pieces(b)];
    expect(commonPrefix(pa, pb)).toBe(6);
    expect(commonSuffix(pa, pb, 5)).toBe(5);
    expect(commonSuffix(pa, pb, 3)).toBe(3);
    expect(charRange("héllo", 1, 3)).toBe("él");
    const s = slice(pb, 3, 8).flatMap((p) => (p.kind === "Text" ? [p.text] : []));
    expect(s).toEqual(["lo", " bi"]);
    expect(find(pb, pieces([t("wö")]), 0, 16)).toBe(10);
    expect(find(pb, pieces([t("zz")]), 0, 16)).toBeUndefined();
  });
});
