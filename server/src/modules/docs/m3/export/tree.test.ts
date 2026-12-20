import { afterAll, describe, expect, spyOn, test } from "bun:test";

import { Zip, ZipDeflate } from "fflate";

import { NIL_UUID, OmzError, shutdownBlocking, uuidFromU128 } from "../../../../core/index.ts";
import { deflated, zipFiles } from "../../blocking_export.ts";
import { MAX_ZIP_BYTES } from "./index.ts";
import { type Node, ExportZip, dirs, withinCap } from "./tree.ts";
import { checkWithTools, expectRustView, readZip, RUST_ENTRY, structure } from "./zip_check.ts";

/**
 * The reference archive the structure is compared with.
 * The Rust `zip` crate 9.9.0 wrote it for these three entries, with the workspace's `deflate-flate2` feature,
 * using `SimpleFileOptions::default().compression_method(Deflated)`.
 */
const RUST_ZIP =
  "504b030414000000080000002100942da326120000002000000016000000726f6f742d35363738396162632f696e6465782e6d64535608" +
  "cacf2fe1e2ca48cdc9c957c020b900504b030414000008080000002100aa7fbe870c0000000a00000025000000726f6f742d3536373839" +
  "6162632fc3bc6ec3af2d30303030666565642f696e6465782e6d645356383c27eff07a2e2e2e00504b0304140000000800000021000000" +
  "000002000000000000000a000000652f696e6465782e6d640300504b0102140314000000080000002100942da326120000002000000016" +
  "0000000000000000000000a48100000000726f6f742d35363738396162632f696e6465782e6d64504b0102140314000008080000002100" +
  "aa7fbe870c0000000a000000250000000000000000000000a48146000000726f6f742d35363738396162632fc3bc6ec3af2d3030303066" +
  "6565642f696e6465782e6d64504b01021403140000000800000021000000000002000000000000000a0000000000000000000000a48195" +
  "000000652f696e6465782e6d64504b05060000000003000300cf000000bf0000000000";

function node(id: string, parent_id: string | null, title: string): Node {
  return { id, parent_id, title, bad: false };
}

afterAll(async () => {
  await shutdownBlocking();
});

describe("tree", () => {
  test("folders nest under their parents with a short id", () => {
    const root = uuidFromU128(0x1234_5678_9abcn);
    const child = uuidFromU128(0xdead_beefn);
    const stray = uuidFromU128(0xfeedn);
    const found = dirs([node(root, null, "Root Page"), node(child, root, "Child"), node(stray, NIL_UUID, "Stray")]);
    expect(found.get(root)).toBe("root-page-56789abc");
    expect(found.get(child)).toBe("root-page-56789abc/child-deadbeef");
    expect(found.get(stray)).toBe("stray-0000feed");
  });

  test("the zip has the rust zip crate's structure", async () => {
    const writer = new ExportZip();
    const sizes: number[] = [];
    for (const [name, body] of [
      ["root-56789abc/index.md", "# Root\n\nhello hello hello hello\n"],
      ["root-56789abc/ünï-0000feed/index.md", "# Ünï\n\n\n"],
      ["e/index.md", ""],
    ] as const) {
      writer.add(name, deflated(new TextEncoder().encode(body)));
      sizes.push(writer.written());
    }
    const bytes = await writer.finish();
    const ours = await readZip(bytes);
    const rust = await readZip(Buffer.from(RUST_ZIP, "hex"));
    // These equal the Rust archive's: entry order, names, UTF-8 flags, method, 1980-01-01 00:00 timestamps,
    // unix 0644 modes, CRCs, sizes, local headers and the unpacked bytes.
    // The local headers hold the CRC and sizes in place, with no data descriptor.
    // Only the deflate streams may differ. On these small texts they do not.
    expect(structure(ours)).toEqual(structure(rust));
    expect(ours.map((e) => e.local)).toEqual(rust.map((e) => e.local));
    expect(Buffer.from(bytes).toString("hex")).toBe(RUST_ZIP);
    expect(ours.map((e) => e.name)).toEqual([
      "root-56789abc/index.md",
      "root-56789abc/ünï-0000feed/index.md",
      "e/index.md",
    ]);
    for (const entry of ours) {
      expect(entry).toMatchObject(RUST_ENTRY);
    }
    expect(ours.map((e) => e.flags)).toEqual([0, 0x0800, 0]);
    expect(ours.map((e) => e.descriptor)).toEqual([false, false, false]);
    expect(rust.map((e) => e.descriptor)).toEqual([false, false, false]);
    expectRustView(checkWithTools(Buffer.from(RUST_ZIP, "hex")), rust);
    expectRustView(checkWithTools(bytes), ours);
    // The reader is strict: a timestamp that is not Rust's is caught.
    const altered = Buffer.from(RUST_ZIP, "hex");
    altered[12] = 0x22;
    await expect(readZip(altered)).rejects.toThrow("bad zip");
    // The size check counts what the Rust writer's cursor held at each check.
    // That is the entries before, this entry's local header, and none of its small deflate stream.
    // flate2 had not flushed that stream yet.
    expect(sizes).toEqual([52, 137, 189]);
    expect(sizes).toEqual(ours.map((e) => e.offset + 30 + Buffer.from(e.local.name, "hex").length));
    // A streaming writer's layout (data descriptors) is seen and is not Rust's.
    const parts: Uint8Array[] = [];
    const stream = new Zip((error, chunk) => {
      if (error !== null) throw error;
      parts.push(chunk);
    });
    // One time for the entry. Given none, fflate reads the clock for each header,
    // and two reads can straddle a DOS two-second tick.
    // The clock here moves 2 s at each read, so a header that read it would not match.
    let clock = Date.UTC(2026, 0, 1, 11, 6, 10);
    const tick = spyOn(Date, "now").mockImplementation(() => (clock += 2000));
    try {
      const file = new ZipDeflate("e/index.md", { level: 6 });
      file.mtime = new Date(2000, 0, 1, 12, 0, 0);
      stream.add(file);
      file.push(new TextEncoder().encode("x"), true);
      stream.end();
    } finally {
      tick.mockRestore();
    }
    const [streamed] = await readZip(Buffer.concat(parts));
    expect(streamed?.descriptor).toBe(true);
    expect(streamed).not.toMatchObject(RUST_ENTRY);
  });

  test("standard tools open a large zip with the rust layout", async () => {
    const writer = new ExportZip();
    const expected: [string, Uint8Array][] = [];
    const streams: number[] = [];
    let seed = 0x2545f491;
    // xorshift32: noise deflate cannot squeeze much.
    const random = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed >>> 0;
    };
    for (let i = 0; i < 300; i += 1) {
      const name = `root-56789abc/${i % 3 === 0 ? "ünï" : "page"}-${String(i).padStart(8, "0")}/index.md`;
      // Text that compresses (repeated words) mixed with noise; every tenth entry is over flate2's 32 KiB buffer.
      const words: string[] = [];
      const length = i % 10 === 0 ? 80_000 : 200 + (i % 7) * 50;
      let written = 0;
      while (written < length) {
        const word = i % 2 === 0 && i % 20 !== 0 ? `word${random() % 97}` : random().toString(36);
        words.push(word);
        written += word.length + 1;
      }
      const body = new TextEncoder().encode(`# Page ${i}\n\n${words.join(" ")}\n`);
      const file = deflated(body);
      writer.add(name, file);
      streams.push(30 + Buffer.byteLength(name) + file.bytes.length);
      expected.push([name, body]);
    }
    // Over 64 KiB of text: written in the blocking pool.
    const bytes = await writer.finish();
    expect(bytes.length).toBeGreaterThan(1 << 20);
    const entries = await readZip(bytes);
    expect(entries.map((e) => e.name)).toEqual(expected.map(([name]) => name));
    entries.forEach((entry, i) => {
      expect(entry).toMatchObject(RUST_ENTRY);
      expect(Buffer.from(entry.data).equals(Buffer.from(expected[i]?.[1] ?? new Uint8Array()))).toBe(true);
    });
    expectRustView(checkWithTools(bytes), entries);
    // The size check after the last entry counts every entry before it whole.
    // It adds the last entry's local header and the part of its stream past flate2's 32 KiB buffer.
    // Lengths come from the pool's zlib streams. The archive's own deflater, fflate, writes other lengths.
    const lastName = Buffer.byteLength((expected.at(-1) as [string, Uint8Array])[0]);
    const lastStream = (streams.at(-1) as number) - 30 - lastName;
    const before = streams.slice(0, -1).reduce((n, s) => n + s, 0);
    expect(writer.written()).toBe(before + 30 + lastName + Math.max(lastStream - 32 * 1024, 0));
  }, 60_000);

  test("a repeated name fails as the zip crate does", () => {
    const writer = new ExportZip();
    const empty = deflated(new Uint8Array());
    writer.add("a/index.md", empty);
    expect(() => writer.add("a/index.md", empty)).toThrow();
    // The archive task refuses one too (the writer never hands it one).
    const stream = deflated(new Uint8Array()).bytes;
    expect(() => zipFiles({ files: [["a/index.md", stream], ["a/index.md", stream]] })).toThrow();
  });

  test("an export over 64 MiB is refused as too large", () => {
    withinCap(MAX_ZIP_BYTES);
    let refused: unknown;
    try {
      withinCap(MAX_ZIP_BYTES + 1);
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(OmzError);
    const error = refused as OmzError;
    expect([error.status(), error.code, error.message]).toEqual([413, "docs_too_large", "the export is larger than 64 MiB"]);
    // The count stays under the cap while the last entry's stream is within flate2's buffer, as Rust's did.
    const writer = new ExportZip();
    const name = "big-00000001/index.md";
    const stream = new Uint8Array(MAX_ZIP_BYTES - 30 - name.length + 32 * 1024);
    writer.add(name, { bytes: stream, size: stream.length, crc: 0 });
    expect(writer.written()).toBe(MAX_ZIP_BYTES);
    withinCap(writer.written());
    writer.add("next-00000002/index.md", deflated(new Uint8Array()));
    expect(writer.written()).toBe(MAX_ZIP_BYTES + 32 * 1024 + 30 + 22);
    expect(() => withinCap(writer.written())).toThrow("the export is larger than 64 MiB");
  });
});
