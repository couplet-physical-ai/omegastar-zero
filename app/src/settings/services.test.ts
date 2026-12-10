import { describe, expect, it } from "vitest";

import { installBody } from "./services";

describe("installBody", () => {
  it("sends a source or a parsed manifest", () => {
    expect(installBody("  ghcr.io/org/app:1 ", "")).toEqual({ body: { source: "ghcr.io/org/app:1" } });
    expect(installBody("", ' {"id": "hello"} ')).toEqual({ body: { manifest: { id: "hello" } } });
  });

  it("refuses both, neither, and manifests that are not JSON objects", () => {
    expect(installBody("x", "{}")).toEqual({ error: "Give a URL or image, or paste a manifest, not both." });
    expect(installBody(" ", " ")).toEqual({ error: "Give a manifest URL or image, or paste omz-module.json." });
    expect(installBody("", "[1]")).toEqual({ error: "The manifest must be a JSON object." });
    expect(installBody("", "null")).toEqual({ error: "The manifest must be a JSON object." });
    expect(installBody("", "7")).toEqual({ error: "The manifest must be a JSON object." });
    const broken = installBody("", "{id:");
    expect("error" in broken && broken.error.startsWith("The manifest is not JSON: ")).toBe(true);
  });
});
