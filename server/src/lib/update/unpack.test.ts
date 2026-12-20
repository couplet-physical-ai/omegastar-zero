import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { UpdateError } from "./errors.ts";
import { inside, readArchiveFile, unpackArchive } from "./unpack.ts";

/// `octal_into`: the value in octal, zero-padded, NUL-terminated, right-aligned in the field.
function octal(field: Uint8Array, value: number): void {
  const text = value.toString(8).padStart(field.length - 1, "0");
  field.set(new TextEncoder().encode(text), 0);
  field[field.length - 1] = 0;
}

/// A GNU header as the `tar` crate's `Header::new_gnu` and `Builder::append_data`/`append_link` write it.
function gnuHeader(path: string, type: string, size: number, mode: number | undefined, link?: string): Uint8Array {
  const header = new Uint8Array(512);
  header.set(new TextEncoder().encode(path), 0);
  if (mode !== undefined) octal(header.subarray(100, 108), mode);
  octal(header.subarray(124, 136), size);
  header[156] = type.charCodeAt(0);
  if (link !== undefined) header.set(new TextEncoder().encode(link), 157);
  header.set(new TextEncoder().encode("ustar "), 257);
  header.set(new TextEncoder().encode(" \0"), 263);
  let sum = 8 * 32;
  for (let i = 0; i < 512; i++) if (i < 148 || i >= 156) sum += header[i] ?? 0;
  octal(header.subarray(148, 156), sum);
  return header;
}

/// One member: a header of `type` and its data padded to whole blocks.
type Member = { path: string; type?: string; data?: Uint8Array | string; link?: string };

/// A gzipped tar of `members` (regular files unless a type says otherwise).
function tarOf(at: string, members: Member[]): void {
  const blocks: Uint8Array[] = [];
  for (const { path, type = "0", data = "", link } of members) {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    blocks.push(gnuHeader(path, type, bytes.length, type === "2" ? undefined : 0o644, link));
    const padded = new Uint8Array(Math.ceil(bytes.length / 512) * 512);
    padded.set(bytes);
    blocks.push(padded);
  }
  blocks.push(new Uint8Array(1024));
  writeFileSync(at, gzipSync(Buffer.concat(blocks), { level: 1 }));
}

/// A gzipped tar of `(path, contents)` files, with `links` as symlinks.
function tarball(at: string, files: [string, string][], links: [string, string][]): void {
  tarOf(at, [
    ...files.map(([path, data]) => ({ path, data })),
    ...links.map(([path, link]) => ({ path, type: "2", link })),
  ]);
}

function tempdir(): string {
  return mkdtempSync(join(tmpdir(), "omz-unpack-"));
}

type ArchiveError = UpdateError & { variant: { kind: "Archive"; why: string } };

async function archiveError(run: () => Promise<unknown>): Promise<ArchiveError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof UpdateError && error.variant.kind === "Archive") {
      return error as ArchiveError;
    }
    throw error;
  }
  throw new Error("expected an Archive error");
}

/// A pax record `<length> <key>=<value>\n`.
function paxRecord(key: string, value: string): string {
  let length = key.length + value.length + 3;
  for (;;) {
    const record = `${length} ${key}=${value}\n`;
    if (record.length === length) return record;
    length = record.length;
  }
}

const SPECIAL = "it holds a link or a special file";
const OUTSIDE = "an entry points outside the archive";

describe("unpack", () => {
  test("a release unpacks with an executable omzero", async () => {
    const dir = tempdir();
    try {
      const archive = join(dir, "omzero.tar.gz");
      tarball(
        archive,
        [
          ["omzero", "#!/bin/sh\n"],
          ["omzero-tui", "tui"],
          ["web/index.html", "<html>"],
          ["web/assets/app.js", "js"],
        ],
        [],
      );
      const to = join(dir, "release");
      await unpackArchive(archive, to);
      expect(readFileSync(join(to, "web/assets/app.js"), "utf8")).toBe("js");
      expect(statSync(join(to, "omzero")).mode & 0o777).toBe(0o755);
      expect((await archiveError(() => unpackArchive(archive, to))).variant.why).toContain("already exists");
      expect(new TextDecoder().decode(await readArchiveFile(archive, "omzero"))).toBe("#!/bin/sh\n");
      expect((await archiveError(() => readArchiveFile(archive, "index.html"))).variant.why).toBe("it has no omzero");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("archives with links or without omzero are refused", async () => {
    const dir = tempdir();
    try {
      const linked = join(dir, "linked.tar.gz");
      tarball(linked, [["omzero", "x"]], [["web", "/etc"]]);
      expect((await archiveError(() => unpackArchive(linked, join(dir, "a")))).variant.why).toBe(SPECIAL);
      const empty = join(dir, "empty.tar.gz");
      tarball(empty, [["README", "x"]], []);
      expect((await archiveError(() => unpackArchive(empty, join(dir, "b")))).variant.why).toContain("no omzero");
      const junk = join(dir, "junk.tar.gz");
      writeFileSync(junk, "not gzip");
      const failure = await unpackArchive(junk, join(dir, "c")).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure instanceof UpdateError && failure.variant.kind).toBe("Io");
      expect(inside("./web/a.js")).toBe(true);
      expect(inside("../etc/passwd")).toBe(false);
      expect(inside("/etc/passwd")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("links, devices, a pax global header and paths outside are refused, and nothing lands outside", async () => {
    const dir = tempdir();
    try {
      const omzero: Member = { path: "omzero", data: "o" };
      const global = paxRecord("comment", "0123456789abcdef");
      const cases: [string, Member[], string][] = [
        ["symlink", [omzero, { path: "web", type: "2", link: "/etc" }], SPECIAL],
        ["hardlink", [omzero, { path: "h", type: "1", link: "omzero" }], SPECIAL],
        ["chardev", [{ path: "c", type: "3" }, omzero], SPECIAL],
        ["blockdev", [{ path: "b", type: "4" }, omzero], SPECIAL],
        ["fifo", [omzero, { path: "f", type: "6" }], SPECIAL],
        ["contiguous", [{ path: "omzero", type: "7", data: "o" }], SPECIAL],
        ["pax global first", [{ path: "g", type: "g", data: global }, omzero], SPECIAL],
        ["pax global last", [omzero, { path: "g", type: "g", data: global }], SPECIAL],
        ["absolute", [omzero, { path: join(dir, "abs-escape"), data: "x" }], OUTSIDE],
        ["dot dot", [omzero, { path: "../dotdot-escape", data: "x" }], OUTSIDE],
        ["dot dot inside", [omzero, { path: "web/../../inner-escape", data: "x" }], OUTSIDE],
      ];
      for (const [name, members, why] of cases) {
        const archive = join(dir, `${name}.tar.gz`);
        tarOf(archive, members);
        const to = join(dir, "out", name);
        expect([name, (await archiveError(() => unpackArchive(archive, to))).variant.why]).toEqual([name, why]);
      }
      expect(existsSync(join(dir, "abs-escape"))).toBe(false);
      expect(existsSync(join(dir, "out", "dotdot-escape"))).toBe(false);
      expect(existsSync(join(dir, "out", "inner-escape"))).toBe(false);
      // A pax global header does not stop reading one file.
      const archive = join(dir, "pax global first.tar.gz");
      expect(new TextDecoder().decode(await readArchiveFile(archive, "omzero"))).toBe("o");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a target reached through a linked directory unpacks inside it", async () => {
    const dir = tempdir();
    try {
      const archive = join(dir, "omzero.tar.gz");
      tarball(archive, [["omzero", "o"], ["web/a/b.js", "b"]], []);
      mkdirSync(join(dir, "real"));
      symlinkSync(join(dir, "real"), join(dir, "linked"));
      await unpackArchive(archive, join(dir, "linked", "release"));
      expect(readFileSync(join(dir, "real", "release", "web/a/b.js"), "utf8")).toBe("b");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a large archive unpacks without holding the event loop", async () => {
    const dir = tempdir();
    try {
      const archive = join(dir, "big.tar.gz");
      const data = randomBytes(24 << 20);
      tarOf(archive, [
        { path: "omzero", data },
        { path: "web/big.bin", data },
      ]);
      expect(statSync(archive).size).toBeGreaterThan(20 << 20);
      let ticks = 0;
      const timer = setInterval(() => {
        ticks += 1;
      }, 1);
      try {
        await unpackArchive(archive, join(dir, "release"));
        await readArchiveFile(archive, "omzero");
      } finally {
        clearInterval(timer);
      }
      expect(statSync(join(dir, "release", "web/big.bin")).size).toBe(24 << 20);
      expect(ticks).toBeGreaterThan(5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
