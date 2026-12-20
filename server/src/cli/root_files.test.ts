// `omzero status` and `omzero pair` read the server's own files: a person who may not read them is told to use sudo.

import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { chain } from "./errors.ts";
import { asRoot, deniedFile } from "./pair.ts";

const eacces = () => Object.assign(new Error("EACCES: permission denied, open /etc/omegastar-zero/server.toml"), { code: "EACCES" });

describe("the server's files as another user", () => {
  test("a file this user may not read says to run the command with sudo, without the file system's words", async () => {
    const failed = await asRoot("status", () => Promise.reject(eacces()), false).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(chain(failed)).toBe("only root may read the server's files on this machine: run `sudo omzero status`");
  });

  test("the same error as root, and any other error, stay as they were", async () => {
    const asRootUser = await asRoot("status", () => Promise.reject(eacces()), true).catch((error: unknown) => error);
    expect(chain(asRootUser)).toContain("EACCES");
    const other = new Error("connection refused");
    expect(await asRoot("pair", () => Promise.reject(other), false).catch((error: unknown) => error)).toBe(other);
    expect(await asRoot("pair", () => Promise.resolve(7), false)).toBe(7);
  });

  test("tells a denied file from others, also through wrapped errors and the real file system", () => {
    expect(deniedFile(new Error("loading x", { cause: eacces() }))).toBe(true);
    expect(deniedFile(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))).toBe(false);
    const dir = mkdtempSync(join(tmpdir(), "omz-root-files-"));
    try {
      const file = join(dir, "server.toml");
      writeFileSync(file, "x");
      chmodSync(file, 0o000);
      let caught: unknown;
      try {
        readFileSync(file);
      } catch (error) {
        caught = error;
      }
      // As root the read works, so there is nothing to tell apart.
      expect(caught === undefined || deniedFile(caught)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
