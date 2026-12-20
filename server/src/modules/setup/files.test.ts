import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { randomHex, readText, setupToken, writePrivate } from "./files.ts";

function tempdir(): string {
  return mkdtempSync(join(tmpdir(), "omz-files-"));
}

describe("files", () => {
  test("private files are owner only and replace the old contents", () => {
    const dir = tempdir();
    try {
      const path = join(dir, "sub/secret.toml");
      writePrivate(path, new TextEncoder().encode("one"));
      writePrivate(path, new TextEncoder().encode("two"));
      expect(readText(path)).toBe("two");
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(existsSync(join(dir, "sub/secret.partial"))).toBe(false);
      expect(() => readText(join(dir, "missing"))).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("random values have the promised shape", () => {
    const hex = randomHex(24);
    expect(hex.length).toBe(48);
    expect(/^[0-9a-fA-F]+$/.test(hex)).toBe(true);
    expect(hex).not.toBe(randomHex(24));
    const token = setupToken();
    expect(token.length).toBe(43);
    expect(/^[A-Za-z0-9_-]+$/.test(token)).toBe(true);
  });

  test("the partial file takes the extension's place, as Path::with_extension", () => {
    const dir = tempdir();
    try {
      writePrivate(join(dir, "server.toml"), "x");
      writePrivate(join(dir, ".hidden"), "x");
      writePrivate(join(dir, "plain"), "x");
      expect(readdirSync(dir).toSorted()).toEqual([".hidden", "plain", "server.toml"]);
      // A leftover partial of an interrupted write is replaced.
      writeFileSync(join(dir, "a.b.partial"), "old");
      writePrivate(join(dir, "a.b.c"), "new");
      expect(existsSync(join(dir, "a.b.partial"))).toBe(false);
      expect(readText(join(dir, "a.b.c"))).toBe("new");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a file that is not UTF-8 fails like read_to_string", () => {
    const dir = tempdir();
    try {
      const path = join(dir, "bad");
      writePrivate(path, Uint8Array.from([0xff, 0xfe]));
      expect(() => readText(path)).toThrow(`cannot read or write ${path}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
