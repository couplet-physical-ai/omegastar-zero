import { describe, expect, test } from "bun:test";

import { readFile } from "node:fs/promises";

import { FileError, pathOf, sha256 } from "./blobs.ts";

describe("blobs", () => {
  test("content addresses are sha256 split by their first byte", () => {
    const sum = sha256(new TextEncoder().encode("abc"));
    expect(Buffer.from(sum).toString("hex")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(pathOf("/d", sum)).toBe("/d/ba/ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  test("a store file error is a 500 with node's message after the path", async () => {
    const path = "/nonexistent-omz-docs-blob-dir/aa/bb";
    const source = await readFile(path).then(
      () => null,
      (e: unknown) => e,
    );
    const error = new FileError(path, source).toOmz();
    // The detail after the path is the runtime's error message, so only docs' own prefix is checked.
    expect(error.domainStatus).toBe(500);
    expect(error.code).toBe("docs_blob_store_failed");
    expect(error.message).toStartWith(`cannot read or write ${path}: `);
  });
});
