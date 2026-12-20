import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { UpdateError } from "./errors.ts";
import { archiveFor, expected, sha256, sha256File, verify } from "./sums.ts";

const A = "aa3f1c0e8b5d4e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f";

function failure(run: () => unknown): UpdateError {
  try {
    run();
  } catch (error) {
    if (error instanceof UpdateError) return error;
    throw error;
  }
  throw new Error("expected an UpdateError");
}

test("sums are found by exact name in either mode", () => {
  const sums =
    `${A}  omzero-x86_64-unknown-linux-gnu.tar.gz\n` +
    `${"b".repeat(64)}  omzero-x86_64-unknown-linux-gnu.tar.gz.sig\n` +
    `${"C".repeat(64)} *SHA-binary.tgz\n` +
    "not a line\n";
  expect(expected(sums, "omzero-x86_64-unknown-linux-gnu.tar.gz")).toBe(A);
  expect(expected(sums, "SHA-binary.tgz")).toBe("c".repeat(64));
  const none = failure(() => expected(sums, "omzero-aarch64-unknown-linux-gnu.tar.gz"));
  expect(none.variant).toEqual({ kind: "NoSum", name: "omzero-aarch64-unknown-linux-gnu.tar.gz" });
  expect(() => expected(`${"a".repeat(63)}  short`, "short")).toThrow();
});

test("verification compares with the listed sum", () => {
  const sum = sha256(new TextEncoder().encode("archive"));
  const sums = `${sum}  a.tar.gz\n`;
  expect(() => verify(sums, "a.tar.gz", sum)).not.toThrow();
  const wrong = failure(() => verify(sums, "a.tar.gz", sha256(new TextEncoder().encode("other"))));
  expect(wrong.message.startsWith("checksum mismatch for a.tar.gz: expected ")).toBe(true);
  expect(sha256(new Uint8Array(0))).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
});

test("each release target has its archive", () => {
  expect(archiveFor("linux", "x86_64")).toBe("omzero-x86_64-unknown-linux-gnu.tar.gz");
  expect(archiveFor("linux", "aarch64")).toBe("omzero-aarch64-unknown-linux-gnu.tar.gz");
  expect(archiveFor("macos", "aarch64")).toBe("omzero-aarch64-apple-darwin.tar.gz");
  expect(archiveFor("macos", "x86_64")).toBe("omzero-x86_64-apple-darwin.tar.gz");
  const none = failure(() => archiveFor("windows", "x86_64"));
  expect(none.message).toBe("this build runs on windows x86_64, which has no release archive");
});

test("a file hashes as a stream to the sum of its bytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omz-sums-"));
  try {
    const bytes = new Uint8Array(3 << 20).map((_, i) => i * 7);
    writeFileSync(join(dir, "a"), bytes);
    expect(await sha256File(join(dir, "a"))).toBe(sha256(bytes));
    writeFileSync(join(dir, "empty"), "");
    expect(await sha256File(join(dir, "empty"))).toBe(sha256(new Uint8Array(0)));
    await expect(sha256File(join(dir, "none"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
