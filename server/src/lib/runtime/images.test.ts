import { describe, expect, test } from "bun:test";

import { BUNDLED } from "./images.ts";

describe("images", () => {
  test("every image is pinned to a registry and a versioned tag", () => {
    for (const image of BUNDLED) {
      const at = image.lastIndexOf(":");
      expect(at).toBeGreaterThanOrEqual(0);
      const path = image.slice(0, at);
      const tag = image.slice(at + 1);
      expect(path.includes("/")).toBe(true);
      expect(/^[0-9]/.test(tag)).toBe(true);
      expect(tag).not.toBe("latest");
    }
  });
});
