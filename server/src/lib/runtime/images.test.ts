import { describe, expect, test } from "bun:test";

import { BUNDLED, REDIS, TWENTY, TWENTY_DIGEST } from "./images.ts";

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

describe("twenty", () => {
  test("the CRM engine is pinned to a version tag and its index digest", () => {
    expect(TWENTY).toMatch(/^docker\.io\/twentycrm\/twenty:v[0-9]+\.[0-9]+\.[0-9]+$/u);
    expect(TWENTY_DIGEST).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(REDIS.startsWith("docker.io/library/redis:")).toBe(true);
  });
});
