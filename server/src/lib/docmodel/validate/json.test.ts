import { describe, expect, test } from "bun:test";
import type { Json } from "../json.ts";
import { dropFlat, hasNul, nestsWithin } from "./json.ts";

describe("validate/json", () => {
  test("deep_json_is_walked_and_dropped_flat", () => {
    let v: Json = "leaf";
    for (let i = 0; i < 100_000; i++) v = [v];
    expect(!nestsWithin(v, 104) && nestsWithin([[1]], 3) && !nestsWithin([[1]], 2)).toBe(true);
    expect(!hasNul(v) && hasNul({ a: [1, { "b\u0000": 2 }] }) && hasNul(["x\u0000"])).toBe(true);
    dropFlat(v);
  });
});
