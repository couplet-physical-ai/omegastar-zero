import { describe, expect, test } from "bun:test";

import { uuidFromU128 } from "../../../../core/index.ts";
import { Level } from "../../caller.ts";
import { personKey } from "../../principals.ts";

import { withPerson } from "./decide.ts";


describe("m3::access_requests::decide", () => {
  test("a grant raises a held level and never lowers it", () => {
    const a = uuidFromU128(0xan);
    const list: [string, Level][] = [["everyone", Level.View]];
    withPerson(list, a, Level.Comment);
    expect(list.at(-1)).toEqual([personKey(a), Level.Comment]);
    withPerson(list, a, Level.View);
    expect(list.length).toBe(2);
    expect(list.at(-1)).toEqual([personKey(a), Level.Comment]);
    withPerson(list, a, Level.Edit);
    expect(list.at(-1)).toEqual([personKey(a), Level.Edit]);
  });
});
