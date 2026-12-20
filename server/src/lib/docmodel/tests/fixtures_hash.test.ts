// Editor fixtures tested here match `.sha256` files in `sha256sum -c` format: `<64 hex>  <file name>`.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const contract = (name: string): string =>
  readFileSync(new URL(`../../../../../contract/docs/schema/fixtures/${name}`, import.meta.url), "utf8");

const FIXTURES: readonly [string, string, string][] = ["every-node.json", "unknown-node.json", "image-sized.json"].map(
  (name) => [name, contract(name), contract(`${name}.sha256`)],
);

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

describe("tests", () => {
  test("fixtures_match_their_sha256_files", () => {
    for (const [name, body, sum] of FIXTURES) {
      // `str::lines`: split on `\n`, dropping one trailing `\r`.
      const line = sum === "" ? undefined : sum.split("\n")[0]?.replace(/\r$/, "");
      if (line === undefined) throw new Error(`${name}.sha256 is empty`);
      const at = line.indexOf("  ");
      if (at < 0) throw new Error(`${name}.sha256: not sha256sum format`);
      const want = line.slice(0, at);
      const file = line.slice(at + 2);
      expect(file, `${name}.sha256 names another file`).toBe(name);
      expect(want.length, `${name}.sha256: not a sha256`).toBe(64);
      expect(hex(createHash("sha256").update(body, "utf8").digest()), `${name} changed: regenerate the goldens with it`).toBe(
        want,
      );
    }
  });
});
