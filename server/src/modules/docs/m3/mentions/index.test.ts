import { describe, expect, test } from "bun:test";

import { uuidFromU128 } from "../../../../core/index.ts";
import { fromMarkdown } from "../../../../lib/docmodel/index.ts";

import { commentPeople, inOrder } from "./index.ts";

const BO = "01930000-0000-7000-8000-0000000000b0";
const CY = "01930000-0000-7000-8000-0000000000c0";


describe("m3::mentions", () => {
  test("a comment names its markup people then its nodes once", () => {
    const bo = BO;
    const cy = CY;
    const text = `ask @[Cy](person:${CY}) and @[Bo](person:${BO}), @[Cy](person:${CY})`;
    const doc = fromMarkdown(text);
    expect(commentPeople(text, doc)).toEqual([cy, bo]);
    expect(commentPeople(null, doc)).toEqual([cy, bo]);
    const other = fromMarkdown(`@[Bo](person:${BO})`);
    expect(commentPeople("hi @[Cy](person:", other)).toEqual([bo]);
    expect(commentPeople(null, fromMarkdown("plain"))).toEqual([]);
  });

  test("added people keep the order the body names them", () => {
    const [a, b, c] = [1n, 2n, 3n].map(uuidFromU128) as [string, string, string];
    expect(inOrder([c, a, b], [b, c])).toEqual([c, b]);
    expect(inOrder([a], [])).toEqual([]);
  });
});
