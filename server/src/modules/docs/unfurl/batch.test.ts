import { describe, expect, test } from "bun:test";

import { distinct, readsDb } from "./batch.ts";

function uuidFromU128(n: number): string {
  const hex = n.toString(16).padStart(32, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

describe("unfurl batch", () => {
  test("batches are capped and deduplicated", () => {
    expect(distinct(["b", "a", "b"])).toEqual(["a", "b"]);
    const many = Array.from({ length: 21 }, (_, i) => `https://x.example.com/${i}`);
    expect(() => distinct(many)).toThrow();
    const repeated = Array.from({ length: 100 }, () => "https://x.example.com/");
    expect(distinct(repeated).length).toBe(1);
    const over = Array.from({ length: 101 }, () => "https://x.example.com/");
    expect(() => distinct(over)).toThrow();
    const id = uuidFromU128(3);
    expect(readsDb(null, `/d/${id}`)).toBe(true);
    expect(readsDb(null, "/app/chat")).toBe(false);
    expect(readsDb(null, "https://example.com/")).toBe(false);
  });
});
