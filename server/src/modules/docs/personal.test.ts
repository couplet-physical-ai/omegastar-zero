import { describe, expect, test } from "bun:test";

import { baseKey, candidates } from "./personal.ts";

describe("personal", () => {
  test("personal keys come from the local part", () => {
    expect(baseKey("Ana.Lopez@example.org")).toBe("~ana.lopez");
    expect(baseKey("_x+y@example.org")).toBe("~xy");
    expect(baseKey(`${"a".repeat(70)}@e.org`).length).toBe(57);
    const all = candidates("ana@e.org");
    expect(all.length).toBe(100);
    expect(all[0]).toBe("~ana");
    expect(all[1]).toBe("~ana1");
    expect(all.at(-1)).toBe("~ana99");
  });
});
