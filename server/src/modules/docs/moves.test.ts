import { describe, expect, test } from "bun:test";

import { deserializeJsonText, NIL_UUID, SerdeError, uuidFromU128 } from "../../core/index.ts";

import { Access, choose, keyBetween, MoveInSchema, moveIn, neighbours } from "./moves.ts";

function sib(): [string, string][] {
  return [
    [uuidFromU128(1n), "a0"],
    [uuidFromU128(2n), "a1"],
    [uuidFromU128(3n), "a2"],
  ];
}

const read = (v: unknown) => moveIn(deserializeJsonText(JSON.stringify(v), MoveInSchema));

/** `err <kind>` when serde refuses the body (`data` is 422), else "ok". */
const refusal = (v: unknown): string => {
  try {
    deserializeJsonText(JSON.stringify(v), MoveInSchema);
  } catch (e) {
    if (e instanceof SerdeError) return `err ${e.kind}`;
    throw e;
  }
  return "ok";
};

describe("moves", () => {
  test("neighbours are read from the visible siblings", () => {
    const s = sib();
    const one = uuidFromU128(1n);
    const three = uuidFromU128(3n);
    expect(neighbours(s, one, null)).toEqual(["a0", "a1"]);
    expect(neighbours(s, three, null)).toEqual(["a2", null]);
    expect(neighbours(s, null, one)).toEqual([null, "a0"]);
    expect(neighbours(s, null, three)).toEqual(["a1", "a2"]);
    expect(neighbours(s, null, null)).toEqual(["a2", null]);
    expect(neighbours([], null, null)).toEqual([null, null]);
    expect(() => neighbours(s, NIL_UUID, null)).toThrow();
    expect(() => neighbours(s, null, NIL_UUID)).toThrow();
    expect(keyBetween(s, one, null)).toBe("a0V");
    expect(keyBetween([], null, null)).toBe("a0");
    const tied: [string, string][] = [
      [uuidFromU128(1n), "a0"],
      [uuidFromU128(2n), "a0"],
    ];
    expect(keyBetween(tied, uuidFromU128(1n), null)).toBeNull();
    const long: [string, string][] = [[uuidFromU128(1n), `a0${"0".repeat(126)}1`]];
    expect(keyBetween(long, null, uuidFromU128(1n))).toBe("a0");
  });

  test("access follows the place unless it widens", () => {
    const from = uuidFromU128(1n);
    const to = uuidFromU128(2n);
    expect(choose(true, false, false, true, [from, to])).toEqual(Access.Keep);
    expect(choose(false, false, false, true, [from, to])).toEqual(Access.Pin(from));
    expect(choose(false, false, false, false, [from, to])).toEqual(Access.Take(to));
    expect(choose(false, true, true, true, [from, to])).toEqual(Access.Take(to));
    expect(() => choose(false, true, false, false, [from, to])).toThrow();
    expect(Access.pinned(Access.Pin(from))).toBe(true);
    expect(Access.pinned(Access.Take(to))).toBe(false);
    expect(Access.pinned(Access.Keep)).toBe(false);
  });

  // TS-only: the request body follows `MoveIn` (Option fields, `#[serde(default)] inherit`, deny_unknown_fields).
  test("a move body reads like serde reads MoveIn", () => {
    expect(read({})).toEqual({
      space_key: null,
      parent_id: null,
      after_id: null,
      before_id: null,
      inherit: false,
    });
    const nulls = { space_key: null, parent_id: null, after_id: null, before_id: null };
    expect(read(nulls).parent_id).toBeNull();
    expect(refusal({ inherit: null })).toBe("err data");
    expect(read({ inherit: true }).inherit).toBe(true);
    expect(refusal({ nope: 1 })).toBe("err data");
    const id = uuidFromU128(0xa1n);
    expect(read({ parent_id: id.toUpperCase() }).parent_id).toBe(id);
    expect(read({ after_id: id.replaceAll("-", "") }).after_id).toBe(id);
    expect(refusal({ before_id: 7 })).toBe("err data");
  });
});
